import type { Knex } from 'knex';
import { appliedImpact, hasImpact, loadImpacts } from '../attention/serviceImpact.js';
import { criterionCandidateMin, loadCriterionImpacts } from '../attention/criterionImpact.js';
import type { getDb } from '../../db/index.js';
import type { AckScope } from '../../services/PgEventSource.js';
import { NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';
import { hasNormalSkip } from '../pipeline/normalSkip.js';
import { repeatedFailuresSQL, UNIT_LOOKBACK_MINUTES, UNIT_OUTCOME_SQL } from '../pipeline/repeatedFailures.js';
import { effectiveScoreSql, loadScorePolicy, PORT_SECURITY_EVIDENCE_SQL } from '../pipeline/systemScore.js';

export { DEFAULT_W_META } from '../pipeline/systemScore.js';

export type AckRefresh = AckScope & { ackAt: string | null };
type RecalcOptions = { range?: { lo: string; hi: string }; ack?: AckRefresh[]; onPending?: () => void; onSkipped?: () => void };

// Probe only an incomplete, already published window. A group selects its
// template or a singleton; a range includes both endpoints. In guarded PG
// mode a previous unit or port witness can affect a later window.
function affected(es: boolean, prior = false) {
  const stamp = es ? 'e.event_timestamp' : 'e.timestamp';
  const id = es ? 'e.es_event_id' : 'e.id::text';
  return `EXISTS (
    SELECT FROM ${es ? 'es_event_metadata' : 'events'} e, requests r
    WHERE e.system_id=p.system_id AND ${stamp}<p.to_ts
      AND ${stamp}>=${prior ? `p.from_ts-interval '${UNIT_LOOKBACK_MINUTES} minutes'` : 'p.from_ts'}
      ${prior ? `AND (e.timestamp>=p.from_ts OR ${UNIT_OUTCOME_SQL} OR
        (e.timestamp>=p.to_ts-interval '30 minutes' AND e.message LIKE '%PORT_SECURITY-2-PSECURE_VIOLATION:%'))` : ''}
      AND e.acknowledged_at IS NOT DISTINCT FROM r."ackAt"
      AND CASE WHEN r."groupKey" IS NULL THEN
        (r."from" IS NULL OR ${stamp}>=r."from") AND ${stamp}<=r."to"
      ELSE coalesce(e.template_id::text,${id})=r."groupKey" END
  )`;
}

// ── Global mutex: prevents concurrent CTE+UPDATE deadlocks ──────────────
// All callers (pipeline, ack/unack, re-evaluate, recalculate, mark-OK)
// are serialized through this single promise chain.
let _recalcMutex: Promise<void> = Promise.resolve();

/**
 * Recalculate effective_scores for recent windows belonging to a system.
 * Called after ack/unack to ensure the score bars reflect the change immediately.
 *
 * Internally serialized via a global promise mutex to prevent PostgreSQL
 * deadlocks when concurrent callers update the same effective_scores rows.
 */
export async function recalcEffectiveScores(
  db: ReturnType<typeof getDb>,
  systemId: string | null,
  options?: RecalcOptions,
): Promise<number> {
  const wait = _recalcMutex;
  let unlock!: () => void;
  _recalcMutex = new Promise<void>(r => { unlock = r; });
  await wait;
  try {
    return await _recalcImpl(db, systemId, options);
  } finally {
    unlock();
  }
}

type ImpactCandidate = { window_id: string; system_id: string; criterion_id: number; new_max: number; value: number };

// A whole-window classifier can include successful attempts whose sparse
// zeroes do not appear in the maxima query. Reuse the live classifier in
// the same snapshot, with bounded inputs per call and no model requests.
async function recalcImpacts(trx: Knex.Transaction, candidates: ImpactCandidate[]): Promise<number> {
  let updated = 0;
  const batchSize = 8;
  // Group by window, not by criterion. Five qualifying non-operational
  // axes in one window should lead to just one read of their evidence.
  const byWindow = new Map<string, ImpactCandidate[]>();
  for (const row of candidates) {
    const rows = byWindow.get(row.window_id);
    if (rows) rows.push(row);
    else byWindow.set(row.window_id, [row]);
  }
  const windows = [...byWindow.keys()];
  for (let i = 0; i < windows.length; i += batchSize) {
    const batch = windows.slice(i, i + batchSize).flatMap(id => byWindow.get(id)!);
    const serviceIds = batch.filter(r => r.criterion_id === 6).map(r => r.window_id);
    const otherIds = [...new Set(batch.filter(r => r.criterion_id !== 6).map(r => r.window_id))];
    const service = serviceIds.length ? await loadImpacts(trx, serviceIds) : undefined;
    const others = otherIds.length ? await loadCriterionImpacts(trx, otherIds) : undefined;
    const values = batch.map(row => {
      const proof = row.criterion_id === 6
        ? service?.get(row.window_id) : others?.get(row.window_id)?.get(row.criterion_id);
      const impact = appliedImpact(row.value, proof);
      return {
        window_id: row.window_id, system_id: row.system_id, criterion_id: row.criterion_id, max_event_score: row.new_max,
        effective_value: impact?.floor ?? row.value, impact,
      };
    });
    // Cast through the target row type so REAL scores and UUIDs use the
    // same precision and index operators as they do during publication.
    const result = await trx.raw(`
      UPDATE effective_scores eff
      SET max_event_score = m.max_event_score, effective_value = m.effective_value,
          impact = m.impact, updated_at = NOW()
      FROM jsonb_populate_recordset(NULL::effective_scores, ?::jsonb) m
      WHERE eff.window_id = m.window_id AND eff.system_id = m.system_id AND eff.criterion_id = m.criterion_id
        AND (eff.max_event_score IS DISTINCT FROM m.max_event_score
          OR eff.effective_value IS DISTINCT FROM m.effective_value
          OR eff.impact IS DISTINCT FROM m.impact)
    `, [JSON.stringify(values)]);
    updated += Number(result.rowCount ?? 0);
  }
  return updated;
}

/** Recompute materialized rows only. A provisional score has no meta result
 * and belongs to the dashboard, never to a previous or unrelated interval. */
async function _recalcImpl(
  db: ReturnType<typeof getDb>,
  systemId: string | null,
  options?: RecalcOptions,
): Promise<number> {
  let windowDays = 7;
  try {
    const cfgRow = await db('app_config').where({ key: 'dashboard_config' }).first('value');
    if (cfgRow?.value) {
      const parsed = typeof cfgRow.value === 'string' ? JSON.parse(cfgRow.value) : cfgRow.value;
      const d = Number(parsed.score_display_window_days);
      if (d > 0 && d <= 90) windowDays = d;
    }
  } catch { /* use default */ }

  const since = new Date(Date.now() - windowDays * 86_400_000).toISOString();

  const params: Array<string> = [since];
  if (systemId) params.push(systemId);
  // Include every window whose unit or port lookback can contain the change.
  const bounds = options?.range
    ? `AND w.to_ts > ?::timestamptz AND w.from_ts <= ?::timestamptz + interval '${UNIT_LOOKBACK_MINUTES} minutes'` : '';
  if (options?.range) params.push(options.range.lo, options.range.hi);
  // Remember late, unscored neighbours in the same snapshot that excluded
  // the window. A second read could miss a score committed in between.
  // Rotate the generation also on retry: new inputs may have arrived
  // between the scheduler's inexpensive readiness probe and this statement.
  const track = !!(options?.range || options?.ack);
  if (options?.ack) params.push(JSON.stringify(options.ack));
  // Only the dashboard asks about all incomplete windows. An ACK still
  // tracks just the affected ones, even when the two requests share a run.
  const inspect = !!options?.onSkipped;
  const remember = (guarded: boolean) => track ? `
    ${options?.ack ? `, requests AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(?::jsonb) AS r("groupKey" text,"from" timestamptz,"to" timestamptz,"ackAt" timestamptz)
    )` : ''}
    , saved AS (
      INSERT INTO app_config AS a(key,value)
      SELECT 'ack-recalc:'||p.system_id::text,
             jsonb_build_object('lo',min(p.lo),'hi',max(p.hi),'generation',gen_random_uuid(),'due',now())
      FROM per_window p WHERE p.lo IS NOT NULL
        ${options?.ack ? `AND CASE WHEN p.event_source='elasticsearch'
          THEN ${systemId ? affected(true) : 'false'} ELSE ${affected(false,guarded)} END` : ''}
      GROUP BY p.system_id ORDER BY p.system_id
      ON CONFLICT (key) DO UPDATE SET value=excluded.value || jsonb_build_object(
        'lo',greatest(now()-interval '7 days',least((a.value->>'lo')::timestamptz,(excluded.value->>'lo')::timestamptz)),
        'hi',greatest((a.value->>'hi')::timestamptz,(excluded.value->>'hi')::timestamptz),
        'due',coalesce((a.value->>'due')::timestamptz,now()))
      RETURNING 1
    )` : '';
  // Mark OK preserves stored scores. Check rules on every refresh, including
  // ACK and Undo. Zeroes cannot change a maximum or confirm a security hit.
  const normalFilter = `
    AND CASE WHEN e.scored_at IS NULL THEN true WHEN s.score > 0 THEN NOT ${hasNormalSkip('e')} ELSE false END
    AND ${NOT_NORMAL_SQL}`;

  // Read the revision, maxima and operation evidence in one snapshot.
  // Never commit a temporary baseline followed by a separate correction.
  return db.transaction(async trx => {
    await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    // Bound waits on DDL or concurrent maintenance. A SQL error aborts the
    // whole recalculation, and the queue can continue with the next batch.
    await trx.raw("SET LOCAL lock_timeout = '5s'");
    await trx.raw("SET LOCAL statement_timeout = '90s'");
    const policy = await loadScorePolicy(trx);
    const column = await hasImpact(trx);
    const checkImpact = column && policy.mode === 'guarded';
    const report = track || inspect || checkImpact;
    // Cheap necessary conditions only. A high score on one axis never
    // qualifies another axis. The classifiers verify scope and timing.
    const potential = checkImpact ? `ARRAY[${[1,2,3,4,5,6].map(id =>
      `COUNT(*) FILTER (WHERE criterion_id = ${id} AND score >= ${id === 6 ? 0.35 : criterionCandidateMin(id)}::real)`
    ).join(', ')}] AS potential,` : '';
    const result = await trx.raw(`
    WITH scoped AS (
      SELECT w.id, w.system_id, w.from_ts, w.to_ts, w.trigger, ms.event_source
      FROM windows w JOIN monitored_systems ms ON ms.id = w.system_id
      WHERE w.to_ts >= ? AND w.to_ts <= NOW() AND w.trigger <> 'manual' ${systemId ? 'AND w.system_id = ?' : ''}
        ${bounds}
        AND EXISTS (SELECT 1 FROM effective_scores e WHERE e.window_id = w.id AND e.system_id = w.system_id)
    -- PG can inline a single-use CTE and put the evidence scan after
    -- the join to all six stored criteria. Evaluate each window once.
    ), per_window AS MATERIALIZED (
      SELECT ${options?.ack || checkImpact ? 'w.*' : 'w.id, w.system_id'}, agg.*, sustained.*
      FROM scoped w
      CROSS JOIN LATERAL (
        SELECT COALESCE(BOOL_OR(hit), FALSE) AS confirmed_security,
               COALESCE(BOOL_OR(pending), FALSE) AS has_pending,
               ${track ? `MIN(stamp) FILTER(WHERE pending AND stamp>=now()-interval '7 days') AS lo,
               MAX(stamp) FILTER(WHERE pending AND stamp>=now()-interval '7 days') AS hi,` : ''}
               ${potential}
               MAX(score) FILTER (WHERE criterion_id = 1) AS c1,
               MAX(score) FILTER (WHERE criterion_id = 2) AS c2,
               MAX(score) FILTER (WHERE criterion_id = 3) AS c3,
               MAX(score) FILTER (WHERE criterion_id = 4) AS c4,
               MAX(score) FILTER (WHERE criterion_id = 5) AS c5,
               MAX(score) FILTER (WHERE criterion_id = 6) AS c6
        FROM (
          SELECT s.criterion_id, s.score, e.scored_at IS NULL AS pending,
                 ${track ? 'e.timestamp AS stamp,' : ''}
                 ${PORT_SECURITY_EVIDENCE_SQL} AS hit
          FROM events e LEFT JOIN event_scores s
            ON s.event_id = e.id::text AND s.score_type = 'event'
          WHERE w.event_source IS DISTINCT FROM 'elasticsearch'
            AND e.system_id = w.system_id AND e.acknowledged_at IS NULL
            AND e.timestamp >= w.from_ts AND e.timestamp < w.to_ts
            ${normalFilter}
          UNION ALL
          SELECT s.criterion_id, s.score, em.scored_at IS NULL AS pending,
                 ${track ? 'em.event_timestamp AS stamp,' : ''} FALSE AS hit
          FROM es_event_metadata em LEFT JOIN event_scores s
            ON s.event_id = em.es_event_id AND s.score_type = 'event'
          WHERE w.event_source = 'elasticsearch'
            AND em.system_id = w.system_id AND em.acknowledged_at IS NULL
            AND em.event_timestamp >= w.from_ts AND em.event_timestamp < w.to_ts
            AND CASE WHEN em.scored_at IS NOT NULL AND s.score > 0 THEN NOT ${hasNormalSkip('em',true)} ELSE true END
        ) eligible
      ) agg
      LEFT JOIN LATERAL (${policy.mode === 'guarded' ? repeatedFailuresSQL :
        'SELECT false AS repeated_port, false AS repeated_unit'}) sustained
        ON w.event_source IS DISTINCT FROM 'elasticsearch'
    ), maxima AS (
      SELECT eff.window_id, eff.system_id, eff.criterion_id, eff.meta_score AS orig_meta,
             p.confirmed_security, p.repeated_port, p.repeated_unit,
             ${checkImpact ? `(p.trigger='time' AND p.event_source='postgresql' AND p.potential[eff.criterion_id] >= 3) IS TRUE AS candidate,` : ''}
             COALESCE((ARRAY[p.c1,p.c2,p.c3,p.c4,p.c5,p.c6])[eff.criterion_id], 0) AS new_max
      FROM per_window p JOIN effective_scores eff ON eff.window_id = p.id AND eff.system_id = p.system_id
      WHERE p.has_pending IS FALSE
    ), baseline AS (
      SELECT *, (${effectiveScoreSql(policy)})::real AS value FROM maxima
    ), computed AS (
      SELECT *, ${checkImpact ? `candidate AND value < CASE WHEN criterion_id = 6 THEN 0.80::real ELSE 0.75::real END`
        : 'false'} AS examine
      FROM baseline
    )
    ${remember(policy.mode === 'guarded')}
    ${report ? ', changed AS (' : ''}
    UPDATE effective_scores eff SET max_event_score = m.new_max,
      effective_value = m.value, updated_at = NOW() ${column ? ', impact = NULL' : ''}
    FROM computed m
    WHERE eff.window_id = m.window_id AND eff.system_id = m.system_id
      AND eff.criterion_id = m.criterion_id AND NOT m.examine
      AND (eff.max_event_score IS DISTINCT FROM m.new_max
           OR eff.effective_value::real IS DISTINCT FROM m.value
           ${column ? 'OR eff.impact IS NOT NULL' : ''})
    ${report ? `RETURNING 1)
    SELECT count(*) AS updated
      ${checkImpact ? `, (SELECT jsonb_agg(jsonb_build_object(
        'window_id',window_id, 'system_id',system_id, 'criterion_id',criterion_id, 'new_max',new_max, 'value',value)
        ORDER BY system_id,window_id,criterion_id) FROM computed WHERE examine) AS candidates` : ''}
      ${track ? ', EXISTS(SELECT FROM saved) AS waiting' : ''}
      ${inspect ? ', EXISTS(SELECT FROM per_window WHERE has_pending) AS skipped' : ''}
    FROM changed` : ''}
    `, params);
    if (report) {
      const extra = await recalcImpacts(trx, result.rows[0].candidates ?? []);
      if (result.rows[0].skipped) options?.onSkipped?.();
      if (result.rows[0].waiting) options?.onPending?.();
      return Number(result.rows[0].updated) + extra;
    }
    return Number(result.rowCount ?? 0);
  });
}
