import { appliedImpact, type ServiceImpact } from '../attention/serviceImpact.js';
import type { Knex } from 'knex';
import { portEntitySQL } from './repeatedFailures.js';
import { DEADLINE_RISK, UNAVAILABLE_RISK } from '../ingest/operationalImpact.js';
import { criterionCandidateMin, type CriterionImpacts } from '../attention/criterionImpact.js';
import { CRITERIA, type CriterionSlug } from '../../types/index.js';

export const DEFAULT_W_META = 0.7;
export type ScoreMode = 'blend' | 'guarded';
export interface ScorePolicy {
  mode?: ScoreMode;
  impactColumn?: boolean;
  impact?: ServiceImpact;
  criterionImpacts?: CriterionImpacts;
  wMeta?: number;
  criterion?: CriterionSlug;
  /** Only set when this same eligible event scores >= 0.80 for IT security. */
  securityEvidence?: 'cisco_port_security';
  repeatedPort?: boolean;
  repeatedUnit?: boolean;
  /** Current, eligible proof and its own score on the corresponding axis. */
  confirmedImpact?: boolean;
  confirmedDeadline?: boolean;
}

// PG stores per-event scores as REAL. Compare using its precision so a stored
// 0.90 (0.899999976...) receives the same treatment as the model's 0.90.
const VERY_HIGH = Math.fround(0.90);
export const HIGH_FLOOR = 0.80;

// Both SQL paths bind evidence to the same event and criterion. Never let a
// low-scoring violation boost an unrelated high-scoring event in the window.
export const PORT_SECURITY_EVIDENCE_SQL = `
  CASE WHEN s.criterion_id = 1 AND s.score >= 0.80
          AND e.acknowledged_at IS NULL AND e.scored_at IS NOT NULL
       THEN ${portEntitySQL} IS NOT NULL
       ELSE FALSE END`;

function weight(value?: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0.5 && value <= 1
    ? value : DEFAULT_W_META;
}

export async function loadScorePolicy(db: Knex, override?: number): Promise<ScorePolicy> {
  const row = await db('app_config').where({ key: 'pipeline_config' }).first('value');
  const config = typeof row?.value === 'string' ? JSON.parse(row.value) : row?.value;
  const env = process.env.LOGPULSE_SCORE_MODE;
  const mode = (env === 'blend' || env === 'guarded') ? env : config?.effective_score_mode;
  return {
    wMeta: weight(override ?? Number(config?.effective_score_meta_weight)),
    mode: mode === 'guarded' ? 'guarded' : 'blend',
  };
}

/** One criterion, one window. Null means unavailable, never a measured zero. */
export function calculateEffectiveScore(
  meta: number | null,
  maxEvent: number | null,
  policy: ScorePolicy = {},
): number | null {
  for (const value of [meta, maxEvent]) {
    if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1)) {
      throw new RangeError('Expected a score in [0, 1] or null');
    }
  }
  if (meta === null) return maxEvent;
  if (maxEvent === null) return meta;
  const w = weight(policy.wMeta);
  const blend = w * meta + (1 - w) * maxEvent;
  if (policy.mode === 'guarded' && policy.criterion === 'operational_risk' &&
      policy.confirmedImpact && maxEvent >= Math.fround(UNAVAILABLE_RISK)) {
    return Math.max(blend, UNAVAILABLE_RISK);
  }
  if (policy.mode === 'guarded' && policy.criterion === 'failure_prediction' &&
      policy.confirmedDeadline && maxEvent >= Math.fround(DEADLINE_RISK)) {
    return Math.max(blend, DEADLINE_RISK);
  }
  // No promotion based on severity strings, message volume or another criterion.
  const confirmed = policy.criterion === 'it_security'
    && policy.securityEvidence === 'cisco_port_security' && maxEvent >= HIGH_FLOOR;
  // An isolated prediction or anomaly must not page on the strength of one
  // model maximum. Only a direct security/health risk with corroborating
  // context, or a matching device violation, may lift a low blend.
  const direct = policy.criterion === 'it_security' || policy.criterion === 'operational_risk';
  const corroborated = direct && maxEvent >= VERY_HIGH && meta >= 0.5;
  const sustained = (policy.criterion === 'it_security' && policy.repeatedPort)
    || (policy.criterion === 'operational_risk' && policy.repeatedUnit);
  return policy.mode === 'guarded' && (corroborated || confirmed || sustained)
    ? Math.max(blend, HIGH_FLOOR) : blend;
}

// Keep the underlying meta and peak intact. A recalculation may withdraw
// the corroboration without paying for another model response.
export function scoredWindow(meta:number,maxEvent:number,policy:ScorePolicy) {
  const base=calculateEffectiveScore(meta,maxEvent,policy)!;
  const axis=CRITERIA.find(c=>c.slug===policy.criterion)?.id;
  const proof=axis&&axis!==6 ? policy.criterionImpacts?.get(axis) : undefined;
  const candidate=axis===6 && maxEvent>=Math.fround(.35) && policy.impact?.kind!=='criterion'
    ? policy.impact : proof?.kind==='criterion' && axis!=null && proof.axis===axis &&
      Math.fround(maxEvent)>=Math.fround(criterionCandidateMin(axis)) && proof.floor<=.75
      ? proof : undefined;
  const impact=policy.mode==='guarded' ? appliedImpact(base,candidate) : null;
  return {effective_value:impact?.floor??base,...(policy.impactColumn?{impact}: {})};
}

/** SQL counterpart for complete rows only. Identifiers are internal to recalcScores. */
export function effectiveScoreSql(policy: ScorePolicy): string {
  const w = weight(policy.wMeta);
  const blend = `(${w}::float8 * orig_meta + ${1 - w}::float8 * new_max)`;
  // recalcScores materializes per_window once for all criteria. Reuse its
  // eligible witnesses, with no second scan of events or carry-over across windows.
  return policy.mode !== 'guarded' ? blend
    : `CASE WHEN criterion_id = 6 AND new_max >= ${UNAVAILABLE_RISK}::real
                 AND (system_id, window_id) IN (SELECT system_id, id FROM per_window WHERE confirmed_impact)
            THEN GREATEST(${blend}, ${UNAVAILABLE_RISK})
            WHEN criterion_id = 3 AND new_max >= ${DEADLINE_RISK}::real
                 AND (system_id, window_id) IN (SELECT system_id, id FROM per_window WHERE confirmed_deadline)
            THEN GREATEST(${blend}, ${DEADLINE_RISK})
            WHEN (criterion_id IN (1, 6) AND orig_meta >= 0.5 AND new_max >= ${VERY_HIGH}::float8)
               OR (criterion_id = 1 AND confirmed_security AND new_max >= ${HIGH_FLOOR})
               OR (criterion_id = 1 AND repeated_port)
               OR (criterion_id = 6 AND repeated_unit)
            THEN GREATEST(${blend}, ${HIGH_FLOOR}) ELSE ${blend} END`;
}
