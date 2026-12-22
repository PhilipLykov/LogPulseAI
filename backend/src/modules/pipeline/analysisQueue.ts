import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';

export interface AnalysisJob {
  window_id: string;
  system_id: string;
  lease_id: string;
  to_ts: Date;
  attempts: number;
  historical: boolean;
  has_meta: boolean;
}

// Work priority is separate from incident authority. Five minutes is the
// end-time freshness budget, independent of the configured window duration.
// The boundary belongs to live. Use the database clock for both lanes.
const liveCutoff = "now() - interval '5 minutes'";

// A single statement claims work and rotates the served system. Never hold
// a transaction open across inference. The leader dispatches claims serially.
// Exclude a system until its current analysis AND alert handoff finish, even
// if a prior leader crashed. A deferred job is not an active lease.
export async function claimAnalysisJob(db: Knex, recent: boolean): Promise<AnalysisJob | undefined> {
  const result = await db.raw(`
    WITH choice AS (
      SELECT j.window_id
      FROM monitored_systems s
      LEFT JOIN analysis_turns t ON t.system_id=s.id
      CROSS JOIN LATERAL (
        SELECT a.window_id,a.to_ts,a.historical,a.available_at
        FROM analysis_jobs a WHERE a.system_id=s.id AND NOT a.held AND a.available_at <= now()
        ${recent ? `AND NOT a.historical AND a.to_ts >= ${liveCutoff}` : ''}
        ORDER BY a.to_ts,a.window_id LIMIT 1
      ) head
      JOIN analysis_jobs j ON j.window_id=head.window_id
      WHERE NOT j.held AND j.available_at<=now()
        AND NOT EXISTS (
          SELECT 1 FROM analysis_jobs busy
          WHERE busy.system_id=s.id AND NOT busy.held
            AND busy.lease_id IS NOT NULL AND busy.available_at>now()
        )
        -- A newer observation advances alert_state.observed_until and would
        -- turn a failed handoff into a historical result on retry. Keep that
        -- system in order through backoff and recovery of an expired lease.
        -- Give live inputs two minutes from their FIRST deferral to catch up.
        -- Do not let a missing input stall all future alerts for that system.
        AND NOT EXISTS (
          SELECT 1 FROM analysis_jobs prior
          WHERE prior.system_id=s.id AND NOT prior.held AND NOT prior.historical
            AND prior.to_ts<head.to_ts
            AND (prior.problem IS NOT NULL OR prior.lease_id IS NOT NULL)
            AND (prior.first_deferred_at > now()-interval '2 minutes'
              OR EXISTS (SELECT 1 FROM meta_results m WHERE m.window_id=prior.window_id))
        )
      -- Share capacity when one lane is empty. A busy system just served
      -- by the live lane must not lose its backlog slot to another live
      -- system. Prefer the longest waiting due head, so a deferred retry
      -- cannot monopolise the reserved turn. Keep each system in order.
      ORDER BY ${recent ? '' : `CASE WHEN head.historical OR head.to_ts < ${liveCutoff}
        THEN head.available_at END NULLS LAST,`}
        t.last_claim NULLS FIRST, head.to_ts, head.window_id
      LIMIT 1 FOR NO KEY UPDATE OF s, j SKIP LOCKED
    ), taken AS (
      UPDATE analysis_jobs a SET lease_id=?::uuid, available_at=now()+interval '10 minutes'
      FROM choice c WHERE a.window_id=c.window_id
      RETURNING a.*
    ), rotate_turn AS (
      INSERT INTO analysis_turns(system_id,last_claim) SELECT system_id,clock_timestamp() FROM taken
      ON CONFLICT (system_id) DO UPDATE SET last_claim=excluded.last_claim
    )
    SELECT t.window_id,t.system_id,t.lease_id,t.to_ts,t.attempts,
      (t.historical OR EXISTS (
        SELECT 1 FROM windows w JOIN meta_results m ON m.window_id=w.id
        WHERE w.system_id=t.system_id AND w.to_ts>t.to_ts AND w.trigger='time'
          -- An ACK-only or empty window is complete but cannot supersede
          -- an alert. Only the explicit no-data marker from metaAnalyze
          -- qualifies. Keep measured zeroes and legacy completion-only rows
          -- protective when replaying older queue snapshots.
          AND (to_jsonb(m)->'meta_scores') IS DISTINCT FROM '{}'::jsonb
      )) AS historical,
      EXISTS(SELECT 1 FROM meta_results m WHERE m.window_id=t.window_id) AS has_meta
    FROM taken t
  `, [randomUUID()]);
  return result.rows[0];
}

function owned(db: Knex, job: AnalysisJob) {
  return db('analysis_jobs').where({ window_id: job.window_id, lease_id: job.lease_id });
}

export async function completeAnalysisJob(db: Knex, job: AnalysisJob): Promise<boolean> {
  return (await owned(db, job).delete()) === 1;
}

export async function deferAnalysisJob(
  db: Knex, job: AnalysisJob, reason: 'waiting_events' | 'rules_busy' | 'rules_changed' | 'provider_pause' | 'analysis_error' | 'alert_error',
): Promise<boolean> {
  // A rule change requires a fresh snapshot even for an old archive job.
  const failed = reason === 'analysis_error' || reason === 'alert_error';
  // An interval outside the seven-day event scoring horizon cannot
  // become ready by polling the same unscored rows every thirty seconds.
  const expired = reason === 'waiting_events' && new Date(job.to_ts).getTime() < Date.now() - 7 * 86_400_000;
  const attempts = job.attempts + Number(failed);
  const seconds = failed ? Math.min(3600, 30 * 2 ** Math.min(7, attempts - 1)) : 30;
  return (await owned(db, job).update({
    first_deferred_at: db.raw('coalesce(first_deferred_at, now())'),
    lease_id: null, attempts, problem: expired ? 'expired_inputs' : reason, held: expired || attempts >= 8,
    available_at: db.raw("now() + ?::int * interval '1 second'", [seconds]),
  })) === 1;
}

/** A scheduler tick needs only the first entry in analysis_jobs_due.
 * Keep expired leases eligible, and compare against the database clock. */
export async function nextAnalysisWake(db: Knex): Promise<{ ready: boolean; next_due: Date | string | null }> {
  const { rows } = await db.raw(`
    SELECT available_at AS next_due, available_at <= now() AS ready
    FROM analysis_jobs
    WHERE NOT held
    ORDER BY available_at LIMIT 1
  `);
  return rows[0] ?? { ready: false, next_due: null };
}

export async function queueStatus(db: Knex) {
  const { rows } = await db.raw(`
    SELECT count(*) FILTER (WHERE NOT held AND available_at<=now())::int AS ready,
           count(*) FILTER (WHERE NOT held AND available_at<=now()
             AND NOT historical AND to_ts >= ${liveCutoff})::int AS live_ready,
           count(*) FILTER (WHERE NOT held AND available_at<=now()
             AND (historical OR to_ts < ${liveCutoff}))::int AS backlog_ready,
           count(*) FILTER (WHERE NOT held AND lease_id IS NOT NULL AND available_at>now())::int AS leased,
           count(*) FILTER (WHERE NOT held AND lease_id IS NULL AND available_at>now())::int AS deferred,
           count(*) FILTER (WHERE held AND problem='legacy_hold')::int AS legacy_held,
           count(*) FILTER (WHERE held AND problem IS DISTINCT FROM 'legacy_hold')::int AS failed,
           min(to_ts) FILTER (WHERE NOT held) AS oldest_window_end,
           min(available_at) FILTER (WHERE NOT held) AS next_due
    FROM analysis_jobs
  `);
  return rows[0];
}

/** One scoring/window producer per database, even if a second replica starts.
 *  The session-level lock is released on disconnect, including process exits. */
export async function withPipelineLeader<T>(db: Knex, run: () => Promise<T>): Promise<T | undefined> {
  const conn = await db.client.acquireConnection();
  let locked = false;
  try {
    try {
      const { rows } = await conn.query('SELECT pg_try_advisory_lock(54017, 36) AS acquired');
      locked = rows[0].acquired;
    } catch (error) {
      // The query may have succeeded before the connection error.
      conn.__knex__disposed = error || true;
      throw error;
    }
    if (locked) return await run();
  } finally {
    try {
      if (locked) await conn.query('SELECT pg_advisory_unlock(54017, 36)');
    } catch (error) {
      // Never return a possibly locked session to the pool.
      // Knex validation discards just this connection on checkout. Tarn's
      // pool.destroy() would tear down the entire pool, including other work.
      conn.__knex__disposed = error || true;
      throw error;
    } finally {
      await db.client.releaseConnection(conn);
    }
  }
}
