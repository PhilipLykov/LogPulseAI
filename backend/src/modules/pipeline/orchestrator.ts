import {prioritySelection,completedPriority} from '../attention/rapid.js';
import { startFindingReview } from './findingReview.js';
import type { Knex } from 'knex';
import { startRuleAudit } from '../normalBehavior/ruleAudit.js';
import { startTopologyHistory } from '../attention/topologyHistory.js';
import { startVectorWorker } from '../features/vectorStore.js';
import { localTimestamp } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { type LlmAdapter, OpenAiAdapter } from '../llm/adapter.js';
import { resolveAiConfig } from '../llm/aiConfig.js';
import { localPageStats } from './localPageStats.js';
import { runPerEventScoringJob } from './scoringJob.js';
import { scoringRetries } from './scoringRetries.js';
import { createWindows } from './windowing.js';
import { refreshReopenedScores } from '../events/recalcQueue.js';
import { nextAnalysisWake, withPipelineLeader } from './analysisQueue.js';
import { runWindowWorkers, WindowProviderPaused } from './windowWorkers.js';
import { metaAnalyzeWindow } from './metaAnalyze.js';
import { sweepAttention } from '../attention/windows.js';
import { evaluateAlerts, drainAlertOutbox } from '../alerting/evaluator.js';
import { runGroupingEngine } from '../discovery/groupingEngine.js';
import { getLlmHealth, isLlmPaused } from '../llm/llmCircuit.js';

/** Load pipeline config from app_config, falling back to defaults. */
async function loadPipelineConfig(db: Knex): Promise<{
  pipeline_min_interval_minutes: number;
  pipeline_max_interval_minutes: number;
  window_minutes: number;
  scoring_chunk_size: number;
  effective_score_meta_weight: number;
  normalize_sql_statements: boolean;
}> {
  const DEFAULTS = {
    pipeline_min_interval_minutes: 15,
    pipeline_max_interval_minutes: 120,
    window_minutes: 5,
    scoring_chunk_size: 5000,
    effective_score_meta_weight: 0.7,
    normalize_sql_statements: false,
  };
  try {
    const row = await db('app_config').where({ key: 'pipeline_config' }).first('value');
    if (!row) return DEFAULTS;
    const raw = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    if (raw && typeof raw === 'object') {
      const merged = { ...DEFAULTS, ...(raw as Record<string, unknown>) };
      // Backward compat: migrate old scoring_limit_per_run → scoring_chunk_size
      if ((raw as any).scoring_limit_per_run && !(raw as any).scoring_chunk_size) {
        merged.scoring_chunk_size = Math.max(1000, Number((raw as any).scoring_limit_per_run) || DEFAULTS.scoring_chunk_size);
      }
      return merged as typeof DEFAULTS;
    }
    return DEFAULTS;
  } catch {
    return DEFAULTS;
  }
}

/**
 * Sync the adapter's config from the DB (app_config table), falling
 * back to environment variables. Called before each pipeline run so
 * changes made via the UI take effect without a restart.
 */
async function syncAdapterConfig(db: Knex, llm: OpenAiAdapter): Promise<void> {
  const cfg = await resolveAiConfig(db);
  llm.updateConfig({
    apiKey: cfg.apiKey,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    reasoningEffort: cfg.reasoningEffort,
  });
}

interface PipelineResult {
  scored: number;
  windows: number;
  analyzed: number;
  retryMs?: number;
  batchWakeAt?: number;
}

async function workWindows(db: Knex, llm: LlmAdapter, weight: number) {
  return runWindowWorkers(db, {
    paused: async () => isLlmPaused(await getLlmHealth(db)),
    analyze: async job => {
      await metaAnalyzeWindow(db, llm, job.window_id, { wMeta: weight, historical: job.historical,
        canDispatch: async () => {
          if (isLlmPaused(await getLlmHealth(db))) throw new WindowProviderPaused();
          return true;
        },
      });
    },
    alert: async job => { await evaluateAlerts(db, job.window_id); },
  });
}

/** A scheduled paid failure already has a local delay. Do not charge that
 * delay to healthy senders, or sleep until the next window when time is up. */
export function pipelineRetryMs(
  backlog: { ready: boolean; next_due: Date | string | null },
  active: boolean,
  workerRejected: boolean,
  scoring: { errors: number; deferredErrors?: number; morePending?: boolean } | undefined,
  nextTemplateAt: string | null,
  now = Date.now(),
): number | undefined {
  if (workerRejected || (scoring?.errors ?? 0) > (scoring?.deferredErrors ?? 0)) return 30_000;
  if (backlog.ready || scoring?.morePending) return active ? 5_000 : 30_000;
  const due = [backlog.next_due, nextTemplateAt]
    .map(t => t == null ? NaN : new Date(t).getTime()).filter(Number.isFinite);
  if (due.length) return Math.max(5_000, Math.min(60_000, Math.min(...due) - now));
}

const SCAN_INTERVAL_MS = 60_000;
const LOCAL_MARGIN_MS = 15_000;
type PipelineOptions = { windowMinutes?: number; wMeta?: number; chunkSize?: number };
interface ScheduledPass {
  workersStartedAt?: number;
  priority?: () => Promise<boolean>;
  missedScanAt?: number;
  missedMidpointAt?: number;
  localMs: number;
  batchLive: boolean;
  stopped: () => boolean;
}

function timeForLocalPage(scanStartedAt: number) {
  // Never wrap a stale scan into a fresh interval. SQL can take longer than
  // the interval and the next scanner callback might already be queued.
  const age = Date.now() - scanStartedAt;
  return age >= 0 && age <= SCAN_INTERVAL_MS - LOCAL_MARGIN_MS;
}

async function localPage(db: Knex, llm: LlmAdapter, cfg: Awaited<ReturnType<typeof loadPipelineConfig>>) {
  return runPerEventScoringJob(db, llm, {
    localOnly: true, chunkSize: Math.min(cfg.scoring_chunk_size, 2000),
    normalizeSql: cfg.normalize_sql_statements,
  });
}

export function runPipeline(db: Knex, llm: LlmAdapter, options?: PipelineOptions): Promise<PipelineResult> {
  return runPass(db, llm, options);
}

let lastHousekeeping = 0;
async function runPass(
  db: Knex,
  llm: LlmAdapter,
  options?: PipelineOptions,
  pass?: ScheduledPass,
): Promise<PipelineResult> {
  const empty = { scored: 0, windows: 0, analyzed: 0 };
  const result = await withPipelineLeader(db, async () => {
    const cfg = await loadPipelineConfig(db);
    const windows = await createWindows(db, { windowMinutes: options?.windowMinutes ?? cfg.window_minutes });
    // Preserve this deadline if a slow sibling runs past it. A snapshot
    // taken only at the end would no longer include an already due retry.
    const wakeBefore = scoringRetries(db).snapshot().next_at;
    // Independent progress: a long per-event batch cannot hold up completed windows.
    // One producer and a bounded window dispatcher share the existing pool.
    if (pass) pass.workersStartedAt = Date.now();
    // The elected leader owns one event producer. Reuse it between pages
    // and while the independent window dispatcher is finishing a long call.
    // Do not grant a second lease or race a paid batch with another scorer.
    type Page = Awaited<ReturnType<typeof runPerEventScoringJob>>;
    let extraScored = 0;
    let inFlight: Promise<boolean> | undefined;
    let failed: Page | undefined;
    const focusedTurn = async (opening = false): Promise<boolean> => {
      if (!pass || pass.stopped() || failed || scoringRetries(db).size) return false;
      const ids = prioritySelection(Date.now());
      // Coalesce isolated arrivals into the regular page on entry.
      if (!ids.length || (opening && ids.length < 4)) return false;
      const began = performance.now();
      try {
        const page = await runPerEventScoringJob(db, llm, {
          priorityIds: ids, chunkSize: 512, normalizeSql: cfg.normalize_sql_statements,
          maxChunks: 1, passMs: 12_000, prioritizeLive: true,
        });
        extraScored += page.scored;
        if (page.errors || page.llmPaused) failed = page;
        // Partial pages have already retired the published IDs individually.
        completedPriority(page.morePending || failed ? [] : ids, page.scored, true);
        return true;
      } catch (err) {
        logger.error('Priority page deferred', err);
        failed = { scored: 0, errors: 1, llmPaused: false, templates: 0 };
        return false;
      } finally {
        pass.localMs += Math.floor(performance.now() - began);
      }
    };
    const produce = async () => {
      // A slow first request can leave another full burst waiting. Allow
      // exactly one refill before the ordinary page, even under continuous load.
      if (pass && await focusedTurn(true)) await focusedTurn(true);
      if (failed) return { ...failed, scored: 0 };
      const page = await runPerEventScoringJob(db, llm, {
        chunkSize: options?.chunkSize ?? cfg.scoring_chunk_size,
        normalizeSql: cfg.normalize_sql_statements, maxChunks: 1, passMs: 90_000, prioritizeLive: true,
        batchLive: pass?.batchLive,
      });
      if (pass && !page.errors && !page.llmPaused) {
        pass.priority = () => {
          if (inFlight) return Promise.resolve(false);
          inFlight = focusedTurn().finally(() => { inFlight = undefined; });
          return inFlight;
        };
        await pass.priority();
      }
      return page;
    };
    const [events, summaries] = await Promise.allSettled([
      produce(),
      workWindows(db, llm, options?.wMeta ?? cfg.effective_score_meta_weight),
    ]);
    if (pass) pass.priority = undefined;
    // A timer may have acquired the producer while the last window finished.
    if (inFlight) await inFlight;
    if (events.status === 'rejected') logger.error('Per-event processing failed', events.reason);
    if (summaries.status === 'rejected') logger.error('Window processing failed', summaries.reason);
    const scoring = events.status === 'fulfilled' ? {
      ...(failed ?? events.value), scored: events.value.scored + extraScored,
    } : undefined;
    const analyzed = summaries.status === 'fulfilled' ? summaries.value : 0;
    // Window analysis commits its own effective scores after all inputs are
    // ready. Never rescan the entire dashboard period on a scheduler tick.
    // Recalculation for explicit configuration and ACK changes is separate.
    if (Date.now() - lastHousekeeping >= 15 * 60_000) {
      lastHousekeeping = Date.now();
      try { await runGroupingEngine(db); }
      catch (err) { logger.warn('Discovery grouping failed', err); }
    }
    const backlog = await nextAnalysisWake(db);
    const active = (scoring?.scored ?? 0) > 0 || analyzed > 0;
    // Do not interpret a rejected worker as an idle queue. A failure needs
    // a bounded retry even when there are no closed windows yet.
    const wakeAfter = scoringRetries(db).snapshot().next_at;
    let retryMs = pipelineRetryMs(backlog, active,
      events.status === 'rejected' || summaries.status === 'rejected', scoring,
      wakeBefore && (!wakeAfter || wakeBefore < wakeAfter) ? wakeBefore : wakeAfter);
    let batchWakeAt = scoring?.batchWakeAt;
    if (batchWakeAt !== undefined && retryMs !== undefined && scoring?.errors === 0 &&
        summaries.status === 'fulfilled' && !wakeBefore && !wakeAfter) {
      retryMs = Math.min(retryMs, Math.max(2_000, batchWakeAt - Date.now()));
    }
    // The minute scanner cannot run a local page during this pass. Catch up
    // once under the same leader, only when about to enter ordinary idle.
    // localOnly rechecks provider pause/probe state before reading any events.
    // A newer minute scan supersedes the previous midpoint. Both paths
    // share the same deadline, error checks and one-page budget.
    const missedAt = pass?.missedScanAt ?? pass?.missedMidpointAt;
    if (pass && missedAt !== undefined && !pass.stopped() && retryMs === undefined &&
        scoring?.errors === 0 && !scoring.llmPaused && timeForLocalPage(missedAt)) {
      const midpoint = pass.missedScanAt === undefined;
      const began = performance.now();
      try {
        const page = await localPage(db, llm, cfg);
        if (midpoint && !page.llmPaused) {
          localPageStats.busy_midpoint_passes++;
          localPageStats.busy_midpoint_scored += page.scored;
          if (page.errors) localPageStats.busy_midpoint_errors++;
        }
        if (page.batchWakeAt !== undefined) {
          batchWakeAt = Math.min(batchWakeAt ?? Infinity, page.batchWakeAt);
        }
      } catch (err) {
        if (midpoint) localPageStats.busy_midpoint_errors++;
        logger.error('Local event scoring failed', err);
      }
      pass.localMs += Math.floor(performance.now() - began);
    }
    return { scored: scoring?.scored ?? 0, windows: windows.length, analyzed, retryMs,
      ...(batchWakeAt !== undefined ? { batchWakeAt } : {}) };
  });
  return result ?? { ...empty, retryMs: 30_000 };
}

/** Scanning persists closed intervals with or without a configured provider.
 * Only the scheduler decides whether a normal idle timer should wake up. */
export function startWindowScanner(db: Knex, afterScan?: (startedAt: number) => Promise<void>): { stop: () => void } {
  let stopped = false;
  let busy = false;
  async function scan() {
    if (stopped || busy) return;
    busy = true;
    const startedAt = Date.now();
    try {
      const cfg = await loadPipelineConfig(db);
      if (!stopped) await createWindows(db, { windowMinutes: cfg.window_minutes, stopped: () => stopped });
      if (!stopped && afterScan) await afterScan(startedAt);
      if (!stopped) {
        try { await sweepAttention(db); }
        catch (err) { logger.warn('Incident timer unavailable', (err as {code?:string}).code); }
      }
    } catch (err) {
      logger.error('Scheduled window scan failed', err);
    } finally {
      busy = false;
    }
  }
  const timer = setInterval(scan, SCAN_INTERVAL_MS);
  timer.unref();
  void scan();
  return { stop() { stopped = true; clearInterval(timer); } };
}

/**
 * Start an adaptive pipeline scheduler.
 * After each run the interval adapts based on activity:
 *   - activity (scored > 0 || analyzed > 0) → reset to min interval
 *   - idle → double current interval, capped at max
 * Syncs AI config from DB before each run and skips if no API key.
 */
export function startPipelineScheduler(
  db: Knex,
  llm: OpenAiAdapter,
): { stop: () => void; priority:(ids:string[])=>Promise<boolean> } {
  let running = false;
  let stopped = false;
  let currentTimer: ReturnType<typeof setTimeout> | null = null;
  let currentIntervalMs = 15 * 60_000; // will be overwritten on first config load
  // A closed window may arrive seconds after an idle tick has chosen to
  // sleep for two hours. Only advance a regular timer, never a provider
  // pause, an error retry or a scheduled drain. Recheck after the SQL await.
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleUntil = 0;
  let localRun: Promise<void> | undefined;
  let refreshing = false;
  let warm = false;
  let blocked: 'config' | 'pause' | undefined;
  let pass: ScheduledPass | undefined;
  let midpointTimer: ReturnType<typeof setTimeout> | undefined;
  const scanner = startWindowScanner(db, async startedAt => {
    // A quiet minute can still contain many cache hits. Use at most one
    // more local page, anchored to the scan rather than its SQL completion.
    // When a scan runs late, leave the remaining time for regular work.
    if (midpointTimer) clearTimeout(midpointTimer);
    midpointTimer = undefined;
    const untilHalf = startedAt + SCAN_INTERVAL_MS / 2 - Date.now();
    if (!stopped && untilHalf >= LOCAL_MARGIN_MS && untilHalf <= SCAN_INTERVAL_MS / 2) {
      const timer = setTimeout(async function midpoint() {
        if (midpointTimer !== timer || stopped) return;
        midpointTimer = undefined;
        // Work started AFTER the scan, so that scan was not missed.
        // Remember a busy midpoint under the current leader instead of
        // launching a competing read or waiting another half minute.
        // Skip recent reads and keep the original minute's safety margin.
        if (pass?.workersStartedAt !== undefined && pass.workersStartedAt > startedAt &&
            Date.now() - pass.workersStartedAt >= LOCAL_MARGIN_MS && timeForLocalPage(startedAt)) {
          pass.missedMidpointAt = startedAt;
        }
        try { await scoreDuringIdle(startedAt, true); }
        catch (err) { logger.error('Midpoint local scan failed', err); }
      }, untilHalf);
      midpointTimer = timer;
      timer.unref();
    }
    if (!stopped && !refreshing) {
      refreshing = true;
      void refreshReopenedScores(db)
        .catch(err => logger.error('Deferred event score refresh failed', err))
        .finally(() => { refreshing = false; });
    }
    // Earlier scans (including startup) are already covered by the regular
    // event read. Remember only the latest scan skipped by these workers.
    if (pass?.workersStartedAt !== undefined && startedAt >= pass.workersStartedAt) {
      pass.missedScanAt = startedAt;
    }
    // A provider can be resumed on another replica. Only recheck timers
    // parked specifically for a missing key or a provider pause. A failure,
    // paid retry or in-flight tick must keep its own deadline.
    if (blocked && currentTimer && !running && !stopped) {
      const pending = currentTimer;
      const why = blocked;
      const unchanged = () => !stopped && !running && currentTimer === pending && blocked === why;
      if (why === 'config') {
        const cfg = await resolveAiConfig(db);
        if (!unchanged()) return;
        llm.updateConfig({ apiKey: cfg.apiKey, model: cfg.model, baseUrl: cfg.baseUrl,
          reasoningEffort: cfg.reasoningEffort });
        if (!llm.isConfigured()) return;
      }
      const health = await getLlmHealth(db);
      if (!unchanged()) return;
      if (isLlmPaused(health)) {
        const eligible = () => unchanged() && why === 'pause' && health.reason === 'quota'
          && timeForLocalPage(startedAt) && Date.parse(health.pause_until!) - Date.now() >= LOCAL_MARGIN_MS;
        if (localRun || !eligible()) return;
        // Run at most once per completed minute scan. Keep the exact paid
        // wakeup and the same ownership lock as the foreground scheduler.
        localRun = withPipelineLeader(db, async () => {
          if (!eligible()) return;
          const cfg = await loadPipelineConfig(db);
          if (!eligible()) return;
          const before = performance.now();
          localPageStats.quota_passes++;
          try {
            const result = await runPerEventScoringJob(db, llm, {
              quotaOnly: true, chunkSize: Math.min(1000, cfg.scoring_chunk_size),
              normalizeSql: cfg.normalize_sql_statements,
            });
            if (result.errors) localPageStats.quota_errors++;
          } finally { localPageStats.quota_ms += Math.round(performance.now() - before); }
        }).then(() => {}).catch(() => {
          localPageStats.quota_errors++;
          logger.warn('Local quota pass deferred');
        });
        try { await localRun; } finally { localRun = undefined; }
        return;
      }
      // A read failure returns default health. Require positive evidence of
      // recovery before advancing a pause timer, even if a window is ready.
      if (why === 'pause' && (health.state !== 'ok' || !health.recovered_at)) return;
      clearTimeout(pending);
      blocked = undefined;
      scheduleIn(2_000);
      return;
    }
    await scoreDuringIdle(startedAt, false);
  });

  async function scoreDuringIdle(startedAt: number, between: boolean, priorityIds?:string[]) {
    const expected = idleTimer;
    if (!expected || stopped || running || currentTimer !== expected) return;
    if (between && (!warm || localRun || idleUntil - Date.now() < LOCAL_MARGIN_MS || !timeForLocalPage(startedAt))) return;
    const readyWindow = () => db('analysis_jobs').whereRaw('NOT held AND available_at <= now()')
      .first('window_id');
    const ready = await readyWindow();
    const sameIdleTimer = () => !stopped && !running && currentTimer === expected && idleTimer === expected;
    if (!sameIdleTimer()) return;
    if (!ready) {
      // Windows are sparse even with a busy sender. Spend the gap on one
      // local PG page. Only real misses may advance the next regular tick.
      let due: number | undefined;
      const eligible = () => sameIdleTimer() && timeForLocalPage(startedAt) && idleUntil - Date.now() >= LOCAL_MARGIN_MS;
      if (localRun || !eligible()) return;
      localRun = withPipelineLeader(db, async () => {
        if (!eligible()) return;
        const cfg = await loadPipelineConfig(db);
        if (!eligible()) return;
        // A different leader can enqueue a ready window between our
        // first read and acquiring leadership. The optional pass yields.
        if (between && (await readyWindow() || !eligible())) return;
        if (!between) {
          due = (await localPage(db, llm, cfg)).batchWakeAt;
          return;
        }
        const start = performance.now();
        localPageStats.midpoint_passes++;
        try {
          const page = priorityIds ? await runPerEventScoringJob(db,llm,{
            localOnly:true,priorityIds,chunkSize:512,normalizeSql:cfg.normalize_sql_statements,
          }) : await localPage(db, llm, cfg);
          localPageStats.midpoint_scored += page.scored;
          if (page.errors) localPageStats.midpoint_errors++;
          due = page.batchWakeAt;
        } catch (err) {
          localPageStats.midpoint_errors++;
          throw err;
        } finally {
          const elapsed = Math.round(performance.now() - start);
          localPageStats.midpoint_elapsed_ms += elapsed;
          localPageStats.midpoint_longest_ms = Math.max(localPageStats.midpoint_longest_ms, elapsed);
        }
      }).catch(err => logger.error('Local event scoring failed', err));
      try { await localRun; } finally { localRun = undefined; }
      // The regular timer or stop() may have won while SQL held the lock.
      if (!sameIdleTimer() || due === undefined) return;
      const delay = Math.max(2_000, due - Date.now());
      if (Date.now() + delay >= idleUntil) return;
      clearTimeout(expected);
      if (between) localPageStats.midpoint_wakes++;
      setIdleTimer(delay);
      return;
    }
    // A priority signal can wake a normal pass even when a ready window
    // prevented the cheap local read. A midpoint alone cannot do so.
    if (between && !(priorityIds && prioritySelection(Date.now()).length)) return;
    clearTimeout(expected);
    idleTimer = null;
    scheduleIn(2_000);
  }

  // Notification retries must also run during API quota pauses and empty ticks.
  let draining = false;
  const deliveryTimer = setInterval(async () => {
    if (stopped || draining) return;
    draining = true;
    try { await drainAlertOutbox(db); }
    catch (err) { logger.error('Alert delivery tick failed', err); }
    finally { draining = false; }
  }, 10_000);
  deliveryTimer.unref();
  const stopVectors = startVectorWorker(db);
  const stopHistory = startTopologyHistory(db);
  const stopAudit = startRuleAudit(db);
  const stopFindingReview=startFindingReview(db);

  async function tick() {
    idleTimer = null;
    blocked = undefined;
    if (stopped) return;
    if (running) {
      logger.warn(`[${localTimestamp()}] Pipeline: previous run still in progress, skipping.`);
      void scheduleNext(false);
      return;
    }
    running = true;
    try {
      // A delayed DB call may outlive the timer margin. Wait for our own
      // leader release instead of treating a local pass as another server.
      if (localRun) await localRun;
      if (stopped) return;
      await syncAdapterConfig(db, llm);

      if (!llm.isConfigured()) {
        void scheduleNext(false, false);
        return;
      }

      const health = await getLlmHealth(db);
      if (isLlmPaused(health)) {
        const until = health.pause_until ? Date.parse(health.pause_until) : NaN;
        const delay = Number.isFinite(until)
          ? Math.max(5_000, until - Date.now() + 1_000)
          : 60_000;
        logger.warn(
          `[${localTimestamp()}] Pipeline tick skipped: LLM provider paused` +
          `${health.reason ? ` (${health.reason})` : ''} until ${health.pause_until}. ` +
          `Retrying in ${Math.round(delay / 1000)}s.`,
        );
        blocked = 'pause';
        warm = false;
        void scheduleIn(delay);
        return;
      }

      pass = { localMs: 0, stopped: () => stopped, batchLive: warm };
      const result = await runPass(db, llm, undefined, pass);
      const healthAfter = await getLlmHealth(db);
      if (isLlmPaused(healthAfter)) {
        const until = healthAfter.pause_until ? Date.parse(healthAfter.pause_until) : NaN;
        const delay = Number.isFinite(until)
          ? Math.max(5_000, until - Date.now() + 1_000)
          : 60_000;
        logger.warn(
          `[${localTimestamp()}] Pipeline: LLM paused during this run; retrying in ${Math.round(delay / 1000)}s.`,
        );
        blocked = 'pause';
        warm = false;
        void scheduleIn(delay);
        return;
      }
      warm = true;
      if (result.retryMs !== undefined) {
        scheduleIn(result.retryMs);
        return;
      }
      const hadActivity = result.scored > 0 || result.analyzed > 0;
      void scheduleNext(hadActivity, true, pass.localMs, result.batchWakeAt);
    } catch (err) {
      logger.error(`[${localTimestamp()}] Pipeline tick error:`, err);
      scheduleIn(60_000);
    } finally {
      pass = undefined;
      running = false;
    }
  }

  function scheduleIn(ms: number) {
    if (stopped) return;
    currentTimer = setTimeout(tick, ms);
  }

  function setIdleTimer(delay: number, canWake = true) {
    currentTimer = setTimeout(tick, delay);
    idleUntil = Date.now() + delay;
    idleTimer = canWake ? currentTimer : null;
    if (!canWake) {
      blocked = 'config';
      warm = false;
    }
  }

  async function scheduleNext(hadActivity: boolean, canWake = true, localMs = 0, batchWakeAt?: number) {
    if (stopped) return;

    let minMs = 15 * 60_000;
    let maxMs = 120 * 60_000;
    try {
      const cfg = await loadPipelineConfig(db);
      minMs = Math.max(1, cfg.pipeline_min_interval_minutes) * 60_000;
      maxMs = Math.max(1, cfg.pipeline_max_interval_minutes) * 60_000;
    } catch { /* use defaults */ }

    if (stopped) return; // Re-check after async config load

    const prevMs = currentIntervalMs;
    if (hadActivity) {
      currentIntervalMs = minMs;
    } else {
      currentIntervalMs = Math.min(currentIntervalMs * 2, maxMs);
    }

    if (currentIntervalMs !== prevMs) {
      logger.debug(
        `[${localTimestamp()}] Pipeline scheduler: interval ${hadActivity ? 'reset' : 'backed off'} → ${Math.round(currentIntervalMs / 1000)}s`,
      );
    }

    // Keep adaptive backoff independent of the temporary live deadline.
    const remaining = Math.max(0, currentIntervalMs - localMs);
    setIdleTimer(batchWakeAt === undefined ? remaining :
      Math.min(remaining, Math.max(2_000, batchWakeAt - Date.now())), canWake);
  }

  // Kick-off: load config to set initial interval, then schedule first tick
  (async () => {
    try {
      const cfg = await loadPipelineConfig(db);
      currentIntervalMs = cfg.pipeline_min_interval_minutes * 60_000;
    } catch { /* keep default */ }

    logger.info(
      `[${localTimestamp()}] Pipeline scheduler started (adaptive ${Math.round(currentIntervalMs / 1000)}s–` +
      `reads min/max from DB).`,
    );
    if (!stopped) scheduleIn(2000);
  })();

  return {
    async priority(ids) {
      if (!ids.length || stopped || blocked) return false;
      if (running) return pass?.priority ? pass.priority() : false;
      if (!warm || localRun || !idleTimer) return false;
      if (idleUntil - Date.now() < LOCAL_MARGIN_MS) {
        // Not enough room for a local scan. Advance the regular timer,
        // leaving pauses, retries and cold starts on their own timers.
        if (idleUntil - Date.now() > 2_000 && currentTimer === idleTimer) {
          clearTimeout(idleTimer);
          setIdleTimer(2_000);
        }
        return false;
      }
      const before=localPageStats.midpoint_passes;
      await scoreDuringIdle(Date.now(),true,ids);
      return localPageStats.midpoint_passes>before;
    },
    stop: () => {
      stopped = true;
      scanner.stop();
      if (midpointTimer) clearTimeout(midpointTimer);
      stopHistory();
      stopAudit();
      stopFindingReview();
      stopVectors();
      clearInterval(deliveryTimer);
      if (currentTimer) clearTimeout(currentTimer);
      logger.info(`[${localTimestamp()}] Pipeline scheduler stopped.`);
    },
  };
}
