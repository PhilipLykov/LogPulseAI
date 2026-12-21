import type { Knex } from 'knex';
import { CRITERIA } from '../../types/index.js';
import { calculateEffectiveScore } from '../pipeline/systemScore.js';
import { NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';
import { EVENT_OR_SKIP_JOIN, hasNormalSkip, NORMAL_SKIP, VERIFIED_ASSESSMENT_SQL } from '../pipeline/normalSkip.js';

type ImpactFields = {
  version: 1;
  base: number;
  floor: number;
  failures: number;
  subjects: number;
  instants: number;
  span_seconds: number;
  reason: string;
};

type Impact = ImpactFields & (
  | { kind: 'operation' | 'fleet'; successes: number; rate: number | null }
  | { kind: 'criterion'; axis: number; basis: 'objects' | 'emitters' | 'pattern'; successes: 0; rate: null }
);

type Value = { effective: number; meta: number | null; max_event: number; impact?: Impact };

// Dashboard access does not imply access to evidence IDs. Keep a positive
// allowlist and reject a stale adjustment if the score or axis has changed.
function explanation(raw: unknown, axis: number, effective: number): Pick<Value,'impact'> {
  if (!raw || typeof raw !== 'object') return {};
  const data = raw as Impact;
  const { version, kind, base, floor, failures, successes, subjects, instants, span_seconds, rate, reason } = data;
  if (version !== 1 || !Number.isFinite(base) || !Number.isFinite(floor) || base < 0 || base >= floor || floor > 1 ||
      Math.fround(floor) !== Math.fround(effective) ||
      ![failures,successes,subjects,instants].every(n => Number.isSafeInteger(n) && n >= 0) ||
      !Number.isFinite(span_seconds) || span_seconds < 0 ||
      typeof reason !== 'string' || reason.length > 256) return {};
  const shared = { base, floor, failures, subjects, instants, span_seconds, reason };
  if (kind === 'criterion') {
    const { basis } = data;
    if (axis < 1 || axis > 5 || data.axis !== axis || ![.65,.70,.75].includes(floor) ||
        !['objects','emitters','pattern'].includes(basis) || (basis === 'pattern' ? subjects !== 1 : subjects < 1) ||
        rate !== null || successes !== 0) return {};
    return { impact: { ...shared, version, kind, axis, basis, successes, rate } };
  }
  if (axis !== 6 || (kind !== 'operation' && kind !== 'fleet') ||
      (rate !== null && (!Number.isFinite(rate) || rate < 0 || rate > 1))) return {};
  return { impact: { ...shared, version, kind, successes, rate } };
}
type Peak = Value & { window_id: string; from: Date; to: Date };
interface SystemScores {
  system_id: string;
  system_name: string;
  window_id: string;
  window_from: Date;
  window_to: Date;
  updated_at: Date;
  scores: Record<string, Value>;
  peak_scores: Record<string, Peak>;
  score_status: 'pending' | 'no_data' | 'ready' | 'provisional';
  event_only?: true;
}

/**
 * Resolve current scores and separately attributed peaks in one PG snapshot.
 * As in /dashboard/systems, pending or empty windows never inherit old scores.
 * The range selects window ends. Only systems with a matching window appear.
 */
export async function systemScores(db: Knex, since: string, until: string): Promise<SystemScores[]> {
  const activeInWindow = `e.system_id = w.system_id AND e.acknowledged_at IS NULL
    AND e.timestamp >= w.from_ts AND e.timestamp < w.to_ts AND ${NOT_NORMAL_SQL}`;
  const { rows } = await db.raw(`
    WITH eligible AS (
      SELECT id, system_id, from_ts, to_ts, created_at
      FROM windows
      WHERE trigger <> 'manual' AND to_ts >= ? AND to_ts <= LEAST(?::timestamptz, NOW())
    ), latest AS (
      SELECT DISTINCT ON (system_id) * FROM eligible ORDER BY system_id, to_ts DESC, id DESC
    ), current_windows AS (
      -- Completed assessments only need existence checks. Do not scan an
      -- entire busy window (or apply a regex per row) to count the evidence.
      SELECT w.*, ms.name, ms.event_source, assessment.*,
        CASE WHEN assessment.assessed AND NOT assessment.empty_meta AND ms.event_source IS DISTINCT FROM 'elasticsearch'
          THEN EXISTS (SELECT 1 FROM events e WHERE ${activeInWindow}
            AND ${VERIFIED_ASSESSMENT_SQL}) END AS active,
        CASE WHEN assessment.assessed AND NOT assessment.empty_meta AND ms.event_source IS DISTINCT FROM 'elasticsearch'
          THEN EXISTS (SELECT 1 FROM events e WHERE e.scored_at IS NULL AND ${activeInWindow}) END AS pending
      FROM latest w JOIN monitored_systems ms ON ms.id = w.system_id
      CROSS JOIN LATERAL (
        SELECT count(*)>0 AS assessed, bool_and(m.meta_scores='{}'::jsonb) AS empty_meta
        FROM meta_results m WHERE m.window_id=w.id
      ) assessment
    ), peaks AS (
      SELECT DISTINCT ON (s.system_id, s.criterion_id)
        s.system_id, s.criterion_id, s.window_id, w.from_ts, w.to_ts,
        s.effective_value, s.meta_score, s.max_event_score
      FROM eligible w JOIN effective_scores s ON s.window_id=w.id AND s.system_id=w.system_id
      ORDER BY s.system_id, s.criterion_id, s.effective_value DESC, w.to_ts DESC, w.id DESC
    ), provisional AS (
      -- Filter normal behaviour once, only for windows without a numerical
      -- assessment. The LEFT JOIN preserves compact zero scores and pending
      -- events even when event_scores has no rows for those event IDs.
      SELECT w.id, v.*
      FROM current_windows w CROSS JOIN LATERAL (
        SELECT count(*)>0 AS any_active, coalesce(bool_or(g.pending),false) AS any_pending,
          jsonb_object_agg(g.criterion_id,g.maximum) FILTER (WHERE g.criterion_id IS NOT NULL) AS maxima
        FROM (
          SELECT s.criterion_id, MAX(s.score) AS maximum, bool_or(e.scored_at IS NULL) AS pending
          FROM events e LEFT JOIN event_scores s ON ${EVENT_OR_SKIP_JOIN}
          WHERE ${activeInWindow} AND s.score_type IS DISTINCT FROM '${NORMAL_SKIP}'
            -- A numeric row sharing the ID with a verified skip must not
            -- survive as a foreign peak. Sparse zeroes need no extra probe.
            AND CASE WHEN s.score_type='event' THEN NOT ${hasNormalSkip('e')} ELSE TRUE END
          GROUP BY s.criterion_id
        ) g
      ) v
      WHERE (NOT w.assessed OR w.empty_meta) AND w.event_source IS DISTINCT FROM 'elasticsearch'
    )
    SELECT w.*, c.criterion_id, s.effective_value, s.meta_score, s.max_event_score,
      to_jsonb(s)->'impact' AS current_impact,
      to_jsonb(ps)->'impact' AS peak_impact,
      v.any_active,v.any_pending,v.maxima->>c.criterion_id::text AS maximum,
      p.window_id AS peak_id, p.from_ts AS peak_from, p.to_ts AS peak_to,
      p.effective_value AS peak_effective, p.meta_score AS peak_meta, p.max_event_score AS peak_max
    FROM current_windows w CROSS JOIN unnest(?::int[]) c(criterion_id)
    LEFT JOIN effective_scores s ON s.window_id=w.id AND s.system_id=w.system_id AND s.criterion_id=c.criterion_id
    LEFT JOIN peaks p ON p.system_id=w.system_id AND p.criterion_id=c.criterion_id
    -- Keep the wide evidence payload out of the peak sort. Fetch only
    -- the winning row per criterion, including during a rolling upgrade.
    LEFT JOIN effective_scores ps ON ps.window_id=p.window_id AND ps.system_id=p.system_id
      AND ps.criterion_id=p.criterion_id
    LEFT JOIN provisional v ON v.id=w.id
    ORDER BY w.name, w.system_id, c.criterion_id
  `, [since, until, CRITERIA.map(c => c.id)]);

  const systems = new Map<string, SystemScores>();
  for (const row of rows) {
    const criterion = CRITERIA.find(c => c.id === Number(row.criterion_id))!;
    const pending = row.any_pending ?? row.pending ?? false;
    let system = systems.get(row.system_id);
    if (!system) {
      system = {
        system_id: row.system_id, system_name: row.name ?? 'Unknown',
        window_id: row.id, window_from: row.from_ts, window_to: row.to_ts,
        updated_at: row.created_at, scores: {}, peak_scores: {},
        score_status: !row.assessed || pending ? 'pending' : 'no_data',
      };
      systems.set(row.system_id, system);
    }
    if (row.peak_id != null) {
      system.peak_scores[criterion.slug] = {
        ...explanation(row.peak_impact, criterion.id, Number(row.peak_effective)),
        window_id: row.peak_id, from: row.peak_from, to: row.peak_to,
        effective: Number(row.peak_effective), meta: Number(row.peak_meta), max_event: Number(row.peak_max),
      };
    }
    const complete = (row.any_active ?? row.active) && !pending;
    if (row.assessed && !row.empty_meta && row.effective_value != null && (complete || row.event_source === 'elasticsearch')) {
      system.score_status = 'ready';
      system.scores[criterion.slug] = {
        ...explanation(row.current_impact, criterion.id, Number(row.effective_value)),
        effective: Number(row.effective_value), meta: Number(row.meta_score), max_event: Number(row.max_event_score),
      };
    } else if ((!row.assessed || row.empty_meta) && complete) {
      // Exclude only verified normal skips. A completion marker alone
      // could describe an exclusion, even after the rule was removed.
      const max = Number(row.maximum ?? 0);
      system.score_status = 'provisional';
      // A completed empty report can gain events after Undo or a late arrival.
      // Preserve history. Its maxima do not imply a new report is pending.
      if (row.empty_meta) system.event_only = true;
      system.scores[criterion.slug] = { effective: calculateEffectiveScore(null, max)!, meta: null, max_event: max };
    }
  }
  return [...systems.values()];
}
