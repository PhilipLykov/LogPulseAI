import { skipMatch } from '../pipeline/normalSkip.js';
import type { Knex } from 'knex';
import { logger } from '../../config/logger.js';
import { localTimestamp } from '../../config/index.js';
import {
  type LlmErrorKind,
  type LlmRequestError,
  shouldPausePipeline,
} from './llmErrors.js';

const HEALTH_KEY = 'llm_provider_health';
const RECOVERY_FLAG_KEY = 'llm_quota_recovery_v1';
const RECOVERY_FLAG_V2_KEY = 'llm_quota_recovery_v2';

const MIN_PAUSE_MS = 2 * 60_000;
const MAX_PAUSE_MS = 60 * 60_000;
const AUTH_PAUSE_MS = 15 * 60_000;

/** Must match dashboard default score_display_window_days and scoring lookback. */
export const POISON_REPAIR_LOOKBACK_DAYS = 7;

/** Rows per UPDATE so startup cannot materialise millions of IDs in one query. */
export const POISON_REPAIR_BATCH_SIZE = 2000;

/**
 * Written by skip_zero_score_meta when every event in a window has max score 0.
 * Poisoned quota-outage windows used the same text, so recovery deletes it.
 */
export const ZERO_SCORE_WINDOW_SUMMARY =
  'All events in this window scored as routine. No significant issues detected.';

export interface LlmProviderHealth {
  state: 'ok' | 'paused';
  reason: LlmErrorKind | null;
  message: string;
  pause_until: string | null;
  last_error_at: string | null;
  consecutive_failures: number;
  recovered_at: string | null;
  /** Ignore late failures from requests started before an operator reset. */
  manual_resume_at?: string;
  /** A newer failure may start before this successful probe finishes. */
  recovery_probe_started_at?: string;
}

export interface PoisonScoreRepairResult {
  skipped: boolean;
  templatesCleared: number;
  eventsReopened: number;
  esEventsReopened: number;
  windowsReopened: number;
}

const HEALTH_DEFAULTS: LlmProviderHealth = {
  state: 'ok',
  reason: null,
  message: '',
  pause_until: null,
  last_error_at: null,
  consecutive_failures: 0,
  recovered_at: null,
};

function parseHealth(raw: unknown): LlmProviderHealth {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return { ...HEALTH_DEFAULTS }; }
  }
  if (!value || typeof value !== 'object') return { ...HEALTH_DEFAULTS };
  return { ...HEALTH_DEFAULTS, ...(value as Partial<LlmProviderHealth>) };
}

export async function getLlmHealth(db: Knex): Promise<LlmProviderHealth> {
  try {
    const row = await db('app_config').where({ key: HEALTH_KEY }).first('value');
    if (!row) return { ...HEALTH_DEFAULTS };
    return parseHealth(row.value);
  } catch (err: any) {
    logger.warn(`[${localTimestamp()}] Failed to read LLM provider health: ${err.message}`);
    return { ...HEALTH_DEFAULTS };
  }
}

// Serialize the short read/decide/write transition across workers and replicas.
// Never hold this lock while calling the provider or repairing old scores.
async function transitionHealth(
  db: Knex,
  decide: (previous: LlmProviderHealth) => LlmProviderHealth | undefined,
) {
  return db.transaction(async trx => {
    await trx('app_config').insert({ key: HEALTH_KEY, value: JSON.stringify(HEALTH_DEFAULTS) })
      .onConflict('key').ignore();
    const row = await trx('app_config').where({ key: HEALTH_KEY }).forUpdate().first('value');
    const previous = parseHealth(row.value);
    const next = decide(previous);
    if (next) {
      await trx('app_config').where({ key: HEALTH_KEY }).update({ value: JSON.stringify(next) });
    }
    return { previous, current: next ?? previous, changed: !!next };
  });
}

/** True when the pipeline must not call the LLM (quota/auth pause still in force). */
export function isLlmPaused(health: LlmProviderHealth, now = Date.now()): boolean {
  if (health.state !== 'paused' || !health.pause_until) return false;
  const until = Date.parse(health.pause_until);
  if (!Number.isFinite(until)) return false;
  return now < until;
}

export async function legacyScoreRepairDone(db: Knex): Promise<boolean> {
  return !!(await db('app_config').where({ key: RECOVERY_FLAG_V2_KEY }).first('key'));
}

export async function invalidateTemplateScoreCache(db: Knex): Promise<number> {
  const result = await db('message_templates')
    .whereNotNull('last_scored_at')
    .update({
      last_scored_at: null,
      cached_scores: null,
    });
  return Number(result) || 0;
}

function nextPauseMs(kind: LlmErrorKind, consecutiveFailures: number): number {
  if (kind === 'auth') return AUTH_PAUSE_MS;
  const exp = Math.min(MAX_PAUSE_MS, MIN_PAUSE_MS * (2 ** Math.max(0, consecutiveFailures - 1)));
  return exp;
}

function countFromRaw(result: { rows?: Array<{ cnt?: number }>; rowCount?: number | null }): number {
  const fromRow = Number(result.rows?.[0]?.cnt);
  if (Number.isFinite(fromRow)) return fromRow;
  return Number(result.rowCount) || 0;
}

/** Clear scored_at in small commits so the HTTP server is not blocked by one giant UPDATE. */
async function reopenPgZeroScoreEvents(db: Knex, cutoff: string): Promise<number> {
  let total = 0;
  for (;;) {
    const result = await db.raw(`
      UPDATE events e
      SET scored_at = NULL
      FROM (
        SELECT e2.id, e2.timestamp, e2.scored_at
        FROM events e2
        WHERE e2.scored_at IS NOT NULL
          AND e2.acknowledged_at IS NULL
          AND e2.timestamp >= ?
          AND NOT EXISTS (
            SELECT 1 FROM event_scores es
            WHERE es.event_id = e2.id::text
              AND ((es.score > 0 AND es.score_type = 'event') OR ${skipMatch('e2',false,'es')})
          )
        LIMIT ?
      ) s
      WHERE e.id = s.id AND e.timestamp = s.timestamp AND e.scored_at = s.scored_at AND e.acknowledged_at IS NULL
    `, [cutoff, POISON_REPAIR_BATCH_SIZE]);
    const n = Number(result.rowCount) || 0;
    total += n;
    if (n === 0) break;
    logger.info(
      `[${localTimestamp()}] Quota-poison recovery v2: reopened ${total} PostgreSQL events so far…`,
    );
    if (n < POISON_REPAIR_BATCH_SIZE) break;
  }
  return total;
}

async function reopenEsZeroScoreEvents(db: Knex, cutoff: string): Promise<number> {
  const hasEsMeta = await db.schema.hasTable('es_event_metadata');
  if (!hasEsMeta) return 0;
  let total = 0;
  for (;;) {
    const result = await db.raw(`
      UPDATE es_event_metadata m
      SET scored_at = NULL
      FROM (
        SELECT m2.system_id, m2.es_event_id, m2.scored_at
        FROM es_event_metadata m2
        WHERE m2.scored_at IS NOT NULL
          AND m2.acknowledged_at IS NULL
          AND COALESCE(m2.event_timestamp, m2.scored_at, m2.created_at) >= ?
          AND NOT EXISTS (
            SELECT 1 FROM event_scores es
            WHERE es.event_id = m2.es_event_id
              AND ((es.score > 0 AND es.score_type = 'event') OR ${skipMatch('m2',true,'es')})
          )
        LIMIT ?
      ) s
      WHERE m.system_id = s.system_id AND m.es_event_id = s.es_event_id
        AND m.scored_at = s.scored_at AND m.acknowledged_at IS NULL
    `, [cutoff, POISON_REPAIR_BATCH_SIZE]);
    const n = Number(result.rowCount) || 0;
    total += n;
    if (n === 0) break;
    if (n < POISON_REPAIR_BATCH_SIZE) break;
  }
  return total;
}

/**
 * Record a provider failure. Quota and auth open a pause so we do not
 * keep marking events as scored with fake zeros.
 */
export async function recordLlmFailure(
  db: Knex, err: LlmRequestError, requestStartedAtMs?: number,
): Promise<LlmProviderHealth> {
  if (!shouldPausePipeline(err.kind)) return getLlmHealth(db);

  const { current, changed } = await transitionHealth(db, prev => {
    if (requestStartedAtMs !== undefined && prev.manual_resume_at &&
        requestStartedAtMs <= Date.parse(prev.manual_resume_at)) return;

    if (requestStartedAtMs !== undefined && prev.recovery_probe_started_at &&
        requestStartedAtMs < Date.parse(prev.recovery_probe_started_at)) return;

    const now = Date.now();
    // One burst of concurrent requests counts as a single failed probe.
    // A late sibling can finish even after the cooldown has expired.
    // A rejected key still takes precedence over quota in the same burst.
    const sameWave = isLlmPaused(prev, now) ||
      (requestStartedAtMs !== undefined && isLlmPaused(prev, requestStartedAtMs));
    if (sameWave && (prev.reason === err.kind || (prev.reason === 'auth' && err.kind === 'quota'))) return;

    const failures = (prev.consecutive_failures || 0) + 1;
    // A concurrent quota response must not shorten an existing auth pause.
    const until = Math.max(now + nextPauseMs(err.kind, failures), Date.parse(prev.pause_until ?? '') || 0);
    return {
      ...prev,
      state: 'paused',
      reason: err.kind,
      message: err.userMessage,
      pause_until: new Date(until).toISOString(),
      last_error_at: new Date(now).toISOString(),
      consecutive_failures: failures,
    };
  });
  if (changed) {
    logger.warn(
      '[' + localTimestamp() + '] LLM provider paused (' + current.reason + ') until ' +
      current.pause_until + ' (failure ' + current.consecutive_failures + '). Unresolved events will stay unscored.',
    );
  }
  return current;
}

/**
 * Only a request STARTED after cooldown may close a circuit automatically.
 * Checking finish time would let an earlier slow 200 override a later 429/401.
 * A caller without a known start time cannot prove that it probed the new state.
 */
export async function recordLlmSuccess(db: Knex, requestStartedAtMs?: number): Promise<void> {
  if (requestStartedAtMs === undefined || !Number.isFinite(new Date(requestStartedAtMs).getTime()) ||
      requestStartedAtMs > Date.now()) return;
  const canRecover = (health: LlmProviderHealth) =>
    (health.state === 'paused' || health.consecutive_failures > 0) &&
    (!health.last_error_at || requestStartedAtMs > Date.parse(health.last_error_at)) &&
    !isLlmPaused(health, requestStartedAtMs) && !isLlmPaused(health);
  // Cheap read on the normal success path. Re-check under the lock to avoid
  // overwriting a failure or an explicit resume between this read and the write.
  if (!canRecover(await getLlmHealth(db))) return;
  const { previous: prev, changed } = await transitionHealth(db, current => {
    if (!canRecover(current)) return;
    return {
      ...HEALTH_DEFAULTS, manual_resume_at: current.manual_resume_at,
      recovery_probe_started_at: new Date(requestStartedAtMs).toISOString(), recovered_at: new Date().toISOString(),
    };
  });
  if (!changed) return;

  // v2 repairs legacy all-zero results once. Modern failed requests never
  // publish a score, so a recovery does not invalidate other systems.
  const repair = await repairPoisonedZeroScores(db);
  logger.info(
    `[${localTimestamp()}] LLM provider recovered after ${prev.consecutive_failures} failure(s); ` +
    `cleared ${repair.templatesCleared} cached template scores; reopened events=${repair.eventsReopened}, ` +
    `windows=${repair.windowsReopened}.`,
  );
}

/** Resume one observed outage. Modern failures never populate the cache. */
export async function resumeLlmProvider(db: Knex): Promise<{
  health: LlmProviderHealth;
  cleared: number;
  repair: PoisonScoreRepairResult;
}> {
  // A read error must fail the operator request, not report a healthy state.
  const row = await db('app_config').where({ key: HEALTH_KEY }).first('value');
  const before = parseHealth(row?.value);
  if (before.state !== 'paused' && !before.consecutive_failures) {
    return { health: before, cleared: 0, repair: skippedRepair() };
  }
  const repair = await repairPoisonedZeroScores(db);
  const cleared = repair.templatesCleared;
  const { current: health, changed } = await transitionHealth(db, current => {
    // A later failure or a concurrent successful recovery takes precedence.
    if (current.state !== before.state || current.pause_until !== before.pause_until ||
        current.last_error_at !== before.last_error_at ||
        current.consecutive_failures !== before.consecutive_failures) return;
    const resumed = new Date().toISOString();
    return { ...HEALTH_DEFAULTS, recovered_at: resumed, manual_resume_at: resumed };
  });
  if (changed) logger.info(
    `[${localTimestamp()}] LLM provider pause cleared by operator; ${cleared} template caches invalidated; ` +
    `reopened events=${repair.eventsReopened} es=${repair.esEventsReopened} windows=${repair.windowsReopened}.`,
  );
  return { health, cleared, repair };
}

function skippedRepair(): PoisonScoreRepairResult {
  return { skipped: true, templatesCleared: 0, eventsReopened: 0, esEventsReopened: 0, windowsReopened: 0 };
}

/**
 * Reopen events and windows that were stored as all-zero / "routine" during a
 * provider outage. Template-cache clear alone is not enough: scored_at and
 * skip_zero_score_meta rows keep the dashboard at 0 until they are removed.
 *
 * Runs once (flag llm_quota_recovery_v2). Does not touch events that already
 * have a positive event_score or an explicit Mark as OK exclusion.
 */
export async function repairPoisonedZeroScores(db: Knex): Promise<PoisonScoreRepairResult> {
  const empty = skippedRepair();

  try {
    if (await legacyScoreRepairDone(db)) return empty;

    const cutoff = new Date(
      Date.now() - POISON_REPAIR_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();

    const templatesCleared = await invalidateTemplateScoreCache(db);
    const eventsReopened = await reopenPgZeroScoreEvents(db, cutoff);
    const esEventsReopened = await reopenEsZeroScoreEvents(db, cutoff);

    const windowsResult = await db.raw(`
      WITH queued AS (
        -- The window INSERT trigger cannot observe deletion of meta_results.
        -- Queue and reopen atomically. Skip active leases and held jobs. History
        -- must not send retroactive alerts or supersede current findings.
        INSERT INTO analysis_jobs AS queue (window_id, system_id, to_ts, historical)
        SELECT w.id, w.system_id, w.to_ts, true
        FROM windows w
        WHERE w.trigger = 'time' AND w.to_ts >= ? AND w.to_ts <= now()
          AND EXISTS (
            SELECT 1 FROM meta_results m WHERE m.window_id = w.id AND m.summary = ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM meta_results m WHERE m.window_id = w.id AND m.summary <> ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM effective_scores e WHERE e.window_id = w.id AND e.effective_value > 0
          )
        ON CONFLICT (window_id) DO UPDATE
        SET historical = true, available_at = now(), lease_id = NULL, problem = NULL
        WHERE NOT queue.held AND (queue.lease_id IS NULL OR queue.available_at <= now())
        RETURNING window_id
      ), del_eff AS (
        DELETE FROM effective_scores WHERE window_id IN (SELECT window_id FROM queued)
      ), del_meta AS (
        DELETE FROM meta_results WHERE window_id IN (SELECT window_id FROM queued)
        RETURNING window_id
      )
      SELECT COUNT(DISTINCT window_id)::int AS cnt FROM del_meta
    `, [cutoff, ZERO_SCORE_WINDOW_SUMMARY, ZERO_SCORE_WINDOW_SUMMARY]);
    const windowsReopened = countFromRaw(windowsResult);

    await db.raw(`
      INSERT INTO app_config (key, value) VALUES (?, ?::jsonb)
      ON CONFLICT (key) DO NOTHING
    `, [RECOVERY_FLAG_V2_KEY, JSON.stringify({
      done_at: new Date().toISOString(),
      templatesCleared,
      eventsReopened,
      esEventsReopened,
      windowsReopened,
    })]);

    logger.warn(
      `[${localTimestamp()}] Quota-poison recovery v2: cleared ${templatesCleared} template caches, ` +
      `reopened ${eventsReopened} PG events, ${esEventsReopened} ES events, ` +
      `${windowsReopened} all-zero analysis windows (lookback ${POISON_REPAIR_LOOKBACK_DAYS}d).`,
    );

    return {
      skipped: false,
      templatesCleared,
      eventsReopened,
      esEventsReopened,
      windowsReopened,
    };
  } catch (err: any) {
    logger.warn(`[${localTimestamp()}] Quota-poison recovery v2 skipped: ${err.message}`);
    return empty;
  }
}

/**
 * One-time repair for the pre-fix behaviour: failed LLM calls wrote all-zero
 * scores into the template cache. If recent usage rows have zero tokens, the
 * cache is almost certainly poisoned and must be cleared so scoring resumes
 * after a balance refill.
 *
 * v1 only cleared caches. v2 also reopens scored-at zeros and synthetic
 * "all routine" windows so the dashboard is not stuck at 0%.
 */
export async function runQuotaPoisonRecovery(db: Knex): Promise<void> {
  try {
    const flag = await db('app_config').where({ key: RECOVERY_FLAG_KEY }).first('key');
    if (!flag) {
      const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
      const poisoned = await db('llm_usage')
        .where({ run_type: 'per_event' })
        .where('token_input', 0)
        .where('token_output', 0)
        .where('created_at', '>=', since)
        .first('id');

      let cleared = 0;
      if (poisoned) {
        cleared = await invalidateTemplateScoreCache(db);
        logger.warn(
          `[${localTimestamp()}] Quota-poison recovery: cleared ${cleared} template score caches ` +
          `after detecting zero-token scoring runs (failed LLM calls that were stored as zeros).`,
        );
      }

      await db.raw(`
        INSERT INTO app_config (key, value) VALUES (?, ?::jsonb)
        ON CONFLICT (key) DO NOTHING
      `, [RECOVERY_FLAG_KEY, JSON.stringify({ done_at: new Date().toISOString(), cleared })]);
    }
  } catch (err: any) {
    logger.warn(`[${localTimestamp()}] Quota-poison recovery skipped: ${err.message}`);
  }

  await repairPoisonedZeroScores(db);
}
