import { logger } from '../../config/logger.js';
import type { getDb } from '../../db/index.js';
import { recalcEffectiveScores, type AckRefresh } from './recalcScores.js';
import { NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';
import { UNIT_LOOKBACK_MINUTES } from '../pipeline/repeatedFailures.js';

type Db = ReturnType<typeof getDb>;
type Outcome = { ok: true; updated_rows: number; pending_windows?: true; skipped_windows?: true } | { ok: false };
type Batch = {
  ack?: AckRefresh[];
  inspectSkipped?: boolean;
  result: Promise<Outcome>;
  finish: (outcome: Outcome) => void;
};
type Worker = { pending?: Batch };

const workers = new WeakMap<Db, Map<string | null, Worker>>();

/**
 * Undo or late neighbours can leave a published window incomplete. The first refresh
 * deliberately skips incomplete windows. Revisit one affected system per
 * scheduled scan, including after a restart or a failed refresh. No analysis
 * jobs, model calls or alert handoffs are created here.
 */
export async function refreshReopenedScores(db: Db): Promise<void> {
  const { rows } = await db.raw(`
    WITH next AS (
      SELECT key FROM app_config
      WHERE key LIKE 'ack-recalc:%' AND (value->>'due')::timestamptz <= now()
      ORDER BY (value->>'due')::timestamptz, key LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE app_config a SET value = a.value || jsonb_build_object('due', now()+interval '2 minutes')
    FROM next WHERE a.key=next.key
    RETURNING a.key, a.value->>'generation' AS generation, a.value->>'lo' AS lo, a.value->>'hi' AS hi
  `);
  const job = rows[0];
  if (!job) return;
  const systemId = job.key.slice('ack-recalc:'.length);
  if (!systemId || !job.generation || !job.lo || !job.hi) throw new Error('Invalid pending ACK refresh');
  const system = await db('monitored_systems').whereRaw('id::text = ?', [systemId]).first('event_source');
  if (system) {
    const es = system.event_source === 'elasticsearch';
    const stamp = es ? 'event_timestamp' : 'timestamp';
    // Probe only unscored inputs. Match the final refresh's local Mark OK
    // predicates so an excluded neighbour cannot keep deliveries waiting.
    // ES metadata has no message to match. Bound the regex independently
    // and release the connection before waiting on the recalculation.
    const pending = await db.transaction<boolean>(async trx => {
      await trx.raw("SET LOCAL statement_timeout = '3s'");
      const { rows } = await trx.raw(`
        SELECT 1 FROM windows w
        WHERE w.system_id=? AND w.trigger <> 'manual' AND w.to_ts<=now()
          AND w.to_ts>?::timestamptz AND w.from_ts<=?::timestamptz+interval '${UNIT_LOOKBACK_MINUTES} minutes'
          AND EXISTS (SELECT FROM effective_scores s WHERE s.window_id=w.id AND s.system_id=w.system_id)
          AND EXISTS (
            SELECT FROM ?? e WHERE e.system_id=w.system_id
              AND e.acknowledged_at IS NULL AND e.scored_at IS NULL
              AND e.?? >= greatest(w.from_ts,now()-interval '7 days') AND e.?? < w.to_ts
              ${es ? '' : 'AND ' + NOT_NORMAL_SQL}
          )
        LIMIT 1
      `, [systemId, job.lo, job.hi, es ? 'es_event_metadata' : 'events', stamp, stamp]);
      return rows.length > 0;
    });
    if (pending) return;
    await recalcEffectiveScores(db, systemId, { range: job });
  }
  // Do not consume an undo that committed during the check or recalculation.
  await db('app_config').where({ key: job.key }).whereRaw("value->>'generation' = ?", [job.generation]).del();
}

/**
 * A burst shares a single promise. Once a run has started, new ACKs belong
 * to the next run, even if the database has not returned the current result.
 * Failure is a resolved outcome so fire-and-forget callers remain safe.
 */
export function queueEffectiveScoreRecalc(
  db: Db, systemId: string | null, ack?: AckRefresh, options?: { inspectSkipped?: boolean },
): Promise<Outcome> {
  let scopes = workers.get(db);
  if (!scopes) workers.set(db, scopes = new Map());
  let worker = scopes.get(systemId);
  if (!worker) {
    worker = {};
    scopes.set(systemId, worker);
    const current = worker;
    setImmediate(async () => {
      while (current.pending) {
        const batch = current.pending;
        current.pending = undefined;
        try {
          let pending = false;
          let skipped = false;
          const updated = await recalcEffectiveScores(db, systemId, {
            ack: batch.ack,
            onPending: () => { pending = true; },
            onSkipped: batch.inspectSkipped ? () => { skipped = true; } : undefined,
          });
          batch.finish({ ok: true, updated_rows: updated,
            ...(pending ? { pending_windows: true } : {}),
            ...(skipped ? { skipped_windows: true } : {}),
          });
        } catch {
          batch.finish({ ok: false });
          logger.error('Effective score recalculation failed', { systemId });
        }
      }
      scopes.delete(systemId);
    });
  }
  if (!worker.pending) {
    let finish!: (outcome: Outcome) => void;
    const result = new Promise<Outcome>(resolve => { finish = resolve; });
    worker.pending = { result, finish };
  }
  if (options?.inspectSkipped) worker.pending.inspectSkipped = true;
  if (ack) (worker.pending.ack ??= []).push(ack);
  return worker.pending.result;
}
