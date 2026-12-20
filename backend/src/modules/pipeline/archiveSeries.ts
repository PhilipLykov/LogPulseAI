import { createHash } from 'node:crypto';
import { isIPv4 } from 'node:net';
import type { Knex } from 'knex';
import type { WindowEvidence } from '../../services/EventSource.js';
import { CRITERIA } from '../../types/index.js';
import { OPENAI_URL } from '../llm/modelProfiles.js';
import { observedOutcome } from './outcomePolicy.js';
import type { ScorePolicy } from './systemScore.js';

// Narrow eligibility only. A matching envelope cannot bypass model calibration.
const leaseProfile = [0, 0, 0.1, 0.1, 0, 0.3];
const portName = / on port ((?:GigabitEthernet|Gi|FastEthernet|Fa|TenGigabitEthernet|Te|Ethernet|Eth)\d{1,3}(?:\/\d{1,3}){1,3})\.?$/;
const lease = /^(?:- - )?offering lease ([\d.]+) for (?:[\da-f]{2}:){5}[\da-f]{2} without success\.?$/i;
const MAX_ROWS = 64;

type Window = { id: string; system_id: string; from_ts: string; to_ts: string; trigger: string };
type Series = { summary: string; id: string; message: string; severity: string; count: number; profile: number[] };

/** Cheap eligibility only. A representative never proves that a whole interval is safe. */
export function archiveCandidate(data: WindowEvidence, policy: ScorePolicy): Series | undefined {
  if (policy.mode !== 'guarded' || policy.repeatedUnit !== false || data.pending !== 0 ||
      !Number.isSafeInteger(data.active) || data.active < 1 || data.active > MAX_ROWS || data.examples.length !== 1) return;
  const row = data.examples[0];
  if (!row.id || row.count !== data.active || row.acknowledged !== false || !row.message ||
      row.message.length > 256 || row.message.trim() !== row.message || /[\r\n]/.test(row.message)) return;
  const matches = (profile: number[]) => CRITERIA.every(({ slug, id }) =>
    [data.maxima[slug], row.scores[slug]].every(score =>
      Number.isFinite(score) && Math.fround(score) === Math.fround(profile[id - 1])));
  const { id, message, severity, count } = row;
  if (severity === 'critical' && policy.repeatedPort === true && observedOutcome(message)?.it_security === 0.75) {
    const port = portName.exec(message)?.[1];
    const profile = CRITERIA.map(c => Number(data.maxima[c.slug]?.toFixed(6)));
    const [security,performance,prediction,anomaly,audit,operations] = profile;
    if (!matches(profile) || profile.some(x => x < 0) || security < 0.7 || security > 0.8 ||
        performance !== 0 || prediction > 0.1 || anomaly > 0.7 || audit > 0.6 || operations > 0.4) return;
    if (port && data.confirmedPortSecurity === (security >= 0.8)) {
      const summary = `Historical aggregate. Port Security logged ${count} violation record${count === 1 ? '' : 's'} on ${port} in this window. Violations recurred on that port.`;
      return { id, message, severity, count, profile, summary };
    }
  }
  if (severity === 'warning' && policy.repeatedPort === false && data.confirmedPortSecurity === false &&
      isIPv4(lease.exec(message)?.[1] ?? '') && matches(leaseProfile)) {
    const summary = `Historical aggregate. ${count} unsuccessful DHCP lease offer${count === 1 ? '' : 's'} for one client. Client availability is unknown.`;
    return { id, message, severity, count, profile: leaseProfile, summary };
  }
}

/**
 * Run in the same transaction as publication. Read the raw interval, including
 * suppressed and ACK rows, capped at the expected size plus one. Require the
 * persisted historical job: the dispatcher can also mark a late live job as
 * historical just to suppress its alert. Reject custom rules even during a
 * config cache refresh. Positive scores are sparse in event_scores.
 */
export async function verifyArchiveSeries(trx: Knex.Transaction, window: Window, series: Series, context: unknown = null): Promise<string | undefined> {
  const { rows } = await trx.raw(`
    WITH source_rows AS MATERIALIZED (
      SELECT id,system_id,host,program,service,facility,source_ip,log_source_id,connector_id,template_id,
             (message = ? AND severity = ? AND scored_at IS NOT NULL AND acknowledged_at IS NULL) AS eligible
      FROM events
      WHERE system_id=? AND timestamp>=? AND timestamp<?
      LIMIT ? FOR SHARE
    )
    SELECT min(jsonb_build_array(e.log_source_id,e.host,e.program,e.service,e.facility,e.source_ip,e.connector_id,e.template_id)::text) origin,
      (EXTRACT(EPOCH FROM (?::timestamptz - ?::timestamptz)) * 1000000)::bigint::text AS duration_us,
      (SELECT jsonb_build_object(
         'policy', jsonb_object_agg(key,value) FILTER (WHERE key <> 'openai_base_url'),
         'endpoint', encode(sha256(convert_to(
           max(rtrim(value #>> '{}','/')) FILTER (WHERE key='openai_base_url'
             AND jsonb_typeof(value)='string' AND (value #>> '{}') ~ '[^[:space:]]'),
           'UTF8')), 'hex'))
       FROM app_config WHERE key IN ('openai_model','openai_base_url','openai_reasoning_effort',
         'task_model_config','privacy_config','pipeline_config')) settings,
      count(*)=? AND count(DISTINCT e.id)=? AND bool_or(e.id::text=?)
      AND count(DISTINCT (e.log_source_id,e.host,e.program,e.service,e.facility,e.source_ip,e.connector_id,e.template_id))=1
      AND bool_and(e.eligible IS TRUE AND e.template_id IS NOT NULL AND e.log_source_id IS NOT NULL
        AND EXISTS (SELECT FROM log_sources l WHERE l.id=e.log_source_id AND l.system_id=e.system_id)
        AND (COALESCE(trim(e.host),'') NOT IN ('','-') OR COALESCE(trim(e.source_ip::text),'') NOT IN ('','-'))
        AND scores.ok IS TRUE) AS verified
    FROM source_rows e
    CROSS JOIN LATERAL (
      SELECT count(*)=count(DISTINCT s.criterion_id) AND count(*) FILTER (WHERE s.score>0)=?
        AND bool_and(s.score IS NOT NULL AND s.criterion_id BETWEEN 1 AND 6
          AND s.score::real=(ARRAY[${series.profile.map(() => '?::real').join(',')}])[s.criterion_id]) AS ok
      FROM event_scores s WHERE s.event_id=e.id::text AND s.score_type='event'
    ) scores
    HAVING EXISTS (
      SELECT FROM analysis_jobs j JOIN windows w ON w.id=j.window_id AND w.system_id=j.system_id
      JOIN monitored_systems ms ON ms.id=w.system_id AND ms.event_source='postgresql'
      WHERE j.window_id=? AND j.system_id=? AND j.historical AND NOT j.held
        AND j.lease_id IS NOT NULL AND j.available_at>now() AND j.to_ts=w.to_ts
        AND w.trigger='time' AND w.from_ts=? AND w.to_ts=? AND w.to_ts<=now()
    ) AND NOT EXISTS (
      SELECT FROM app_config WHERE (key IN ('scoring_system_prompt','meta_system_prompt','rag_system_prompt')
        OR starts_with(key,'criterion_guide_')) AND value NOT IN ('null'::jsonb,'""'::jsonb)
    )
  `, [series.message, series.severity, window.system_id, window.from_ts, window.to_ts, series.count + 1,
    window.to_ts, window.from_ts, series.count, series.count, series.id,
    series.profile.filter(score => score > 0).length, ...series.profile,
    window.id, window.system_id, window.from_ts, window.to_ts]);
  if (rows[0]?.verified !== true) return;
  // Match resolveAiConfig precedence. A gateway URL can embed credentials:
  // hash it where it lives, never send an environment secret as a SQL binding.
  const endpoint = rows[0].settings.endpoint ?? createHash('sha256')
    .update((process.env.OPENAI_BASE_URL?.trim() || OPENAI_URL).replace(/\/+$/, '')).digest('hex');
  // Inclusive upper bounds 1, 2, 4, 8, 16, 32, 64 keep 15 and 16 together
  // but never reuse confirmations across a doubling at the same duration.
  const volumeBand = Math.ceil(Math.log2(series.count));
  // Raw evidence never leaves the current analysis. Retain only a bounded
  // in-process signature, de-identified counters and the last sampled window.
  return createHash('sha256').update(JSON.stringify([window.system_id, rows[0].origin, series.message,
    series.severity, series.profile, rows[0].duration_us, volumeBand, endpoint,
    rows[0].settings.policy, context])).digest('hex');
}

type Calibration = { until: number; windowId: string; confirmations: number; remaining: number };

export class SeriesCalibration {
  private readonly state = new Map<string, Calibration>();

  take(key: string, windowId: string, now = Date.now()): boolean {
    const entry = this.state.get(key);
    if (!entry || now >= entry.until || entry.confirmations < 2 ||
        entry.windowId === windowId || entry.remaining <= 0) return false;
    entry.remaining--;
    return true;
  }

  // Learn only from separately published model responses. Local digests,
  // missing axes, model failures and repeats of one window cannot teach us.
  observe(key: string, windowId: string, actual: Record<string,number>, expected: Record<string,number>, now = Date.now()) {
    const previous = this.state.get(key);
    if (!CRITERIA.every(({slug}) => Number.isFinite(actual[slug]) &&
        Math.abs(actual[slug]-expected[slug]) < 0.0001)) {
      this.state.delete(key);
      return;
    }
    if (previous && previous.until > now && previous.windowId === windowId) return;
    const confirmations = previous && previous.until > now ? Math.min(2,previous.confirmations + 1) : 1;
    this.state.delete(key);
    if (this.state.size >= 128) this.state.delete(this.state.keys().next().value!);
    this.state.set(key,{ confirmations, remaining:8, windowId, until:now+30*60_000 });
  }
}

export const archiveCalibration = new SeriesCalibration();
