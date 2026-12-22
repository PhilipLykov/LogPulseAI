import type { Knex } from 'knex';
import { logger } from '../../config/logger.js';
import { isLlmRequestError, shouldPausePipeline } from '../llm/llmErrors.js';
import { WindowNotReadyError, WindowRulesBusyError, WindowRulesChangedError } from './metaAnalyze.js';
import {
  claimAnalysisJob, completeAnalysisJob, deferAnalysisJob, type AnalysisJob,
} from './analysisQueue.js';

export function windowConcurrency(value = process.env.LOGPULSE_WINDOW_CONCURRENCY): number {
  // A malformed setting must never raise the number of paid requests.
  const raw = value?.trim();
  return raw && /^[1-4]$/.test(raw) ? Number(raw) : 1;
}

// A sibling worker may have paused dispatch during evidence assembly.
export class WindowProviderPaused extends Error {}

interface WindowTasks {
  paused(): Promise<boolean>;
  analyze(job: AnalysisJob): Promise<void>;
  alert(job: AnalysisJob): Promise<void>;
}

// Retain the turn across time-limited passes on the same scheduler. A slow
// provider can exhaust the 90s budget in fewer than four starts every time.
const nextTurn = new WeakMap<Knex, number>();

/**
 * One dispatcher per pipeline leader. Claims are ordered; only work for
 * different systems overlaps. No connection or transaction is pinned per slot.
 * Both the start limit and the time budget apply to the entire pass.
 */
export async function runWindowWorkers(db: Knex, tasks: WindowTasks): Promise<number> {
  const limit = windowConcurrency();
  const deadline = Date.now() + 90_000;
  const active = new Set<Promise<void>>();
  let starts = 0;
  let analyzed = 0;
  let paused = false;
  const failures: unknown[] = [];

  async function processJob(job: AnalysisJob): Promise<void> {
    let metaDone = job.has_meta;
    try {
      if (!metaDone) {
        await tasks.analyze(job);
        metaDone = true;
        analyzed++;
      }
      // On retry, a committed meta result resumes directly at alert handoff.
      if (!job.historical) await tasks.alert(job);
    } catch (err) {
      // Latch pauses immediately, even if an older sibling subsequently succeeds.
      // Charge an unrelated failing job its own attempt, never the sibling's pause.
      const quota = !metaDone && (err instanceof WindowProviderPaused || (isLlmRequestError(err) && shouldPausePipeline(err.kind)));
      if (quota) paused = true;
      const reason = quota ? 'provider_pause'
        : err instanceof WindowRulesBusyError ? 'rules_busy'
        : err instanceof WindowRulesChangedError ? 'rules_changed'
        : err instanceof WindowNotReadyError ? 'waiting_events'
        : metaDone ? 'alert_error' : 'analysis_error';
      if (!await deferAnalysisJob(db, job, reason)) {
        logger.warn(`Window ${job.window_id} lease changed before deferral`);
      }
      if (reason === 'analysis_error' || reason === 'alert_error') {
        logger.error(`Pipeline job ${job.window_id}: ${reason}, attempt ${job.attempts + 1}`, err);
      }
      return;
    }
    if (!await completeAnalysisJob(db, job)) {
      logger.warn(`Window ${job.window_id} lease changed before completion`);
    }
  }

  try {
    if (await tasks.paused()) return 0;
    while (!paused && !failures.length && starts < 32 && Date.now() < deadline) {
      if (active.size >= limit) {
        await Promise.race(active);
        continue;
      }
      // Three live turns and one backlog-first turn. The latter already
      // falls back to live work if no eligible backlog head exists.
      const turn = nextTurn.get(db) ?? 0;
      const recent = turn !== 3;
      const runningBeforeClaim = active.size;
      const job = await claimAnalysisJob(db, recent)
        ?? (recent ? await claimAnalysisJob(db, false) : undefined);
      if (!job) {
        // Systems still in progress can have additional due jobs behind them.
        if (active.size < runningBeforeClaim) continue;
        if (!active.size) {
          nextTurn.delete(db);
          break;
        }
        await Promise.race(active);
        continue;
      }
      // The producer or another worker may have opened the circuit during SQL.
      if (await tasks.paused() || paused) {
        await deferAnalysisJob(db, job, 'provider_pause');
        break;
      }
      starts++;
      nextTurn.set(db, (turn + 1) % 4);
      const work = processJob(job)
        .catch(err => { failures.push(err); })
        .finally(() => active.delete(work));
      active.add(work);
    }
  } catch (err) {
    failures.push(err);
  } finally {
    // A DB error stops further dispatch. Never release the leader lock while
    // a previously started sibling can still write findings or alerts.
    await Promise.all(active);
  }
  if (failures.length) throw new AggregateError(failures, 'Window queue operation failed');
  return analyzed;
}
