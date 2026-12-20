import type { Knex } from 'knex';
import { scoringRetries } from './scoringRetries.js';
import { vectorHealthSnapshot } from '../features/vectorHealth.js';
import { ingestLedger } from '../ingest/ingestFlow.js';
import { getLlmHealth, isLlmPaused } from '../llm/llmCircuit.js';

const SAMPLE_PER_SYSTEM = 128;

/**
 * Compare successive snapshots, not a single arbitrary "stalled" threshold.
 * The hour matches claimAnalysisJob's preference for recent work. Ages use
 * event or window time, not enqueue time, which the queue does not persist.
 *
 * PostgreSQL has indexes by (system_id, timestamp), including a partial one
 * for pending events, but not by scored_at or received_at. Sample only the
 * newest rows per system for those two markers. ES metadata is incomplete:
 * no inference about ES traffic and no request to the remote source here.
 */
export async function readQueueDiagnostics(db: Knex) {
  const health = await getLlmHealth(db);
  const { rows: [row] } = await db.raw(`
    WITH per_system AS (
      SELECT s.event_source IS DISTINCT FROM 'elasticsearch' AS local_events,
             recent.*, pending.event_at AS pending_at, job.to_ts AS window_end,
             c.scanned_until, t.last_claim
      FROM monitored_systems s
      LEFT JOIN window_scan_cursors c ON c.system_id = s.id
      LEFT JOIN analysis_turns t ON t.system_id = s.id
      CROSS JOIN LATERAL (
        SELECT count(*) AS sampled, max(e."timestamp") AS newest,
               max(e.received_at) FILTER (WHERE e.received_at <= now()) AS received,
               max(e.scored_at) FILTER (WHERE e.scored_at <= now()) AS scored
        FROM (
          SELECT "timestamp", received_at, scored_at FROM events
          WHERE s.event_source IS DISTINCT FROM 'elasticsearch' AND system_id = s.id
            AND "timestamp" BETWEEN now() - interval '1 hour' AND now()
          ORDER BY "timestamp" DESC LIMIT ?
        ) e
      ) recent
      LEFT JOIN LATERAL (
        SELECT "timestamp" AS event_at FROM events
        WHERE s.event_source IS DISTINCT FROM 'elasticsearch' AND system_id = s.id
          AND scored_at IS NULL AND acknowledged_at IS NULL
          AND "timestamp" BETWEEN now() - interval '1 hour' AND now()
        ORDER BY "timestamp" LIMIT 1
      ) pending ON TRUE
      LEFT JOIN LATERAL (
        SELECT to_ts FROM analysis_jobs
        WHERE system_id = s.id AND NOT held AND NOT historical
          AND to_ts BETWEEN now() - interval '1 hour' AND now()
        ORDER BY to_ts, window_id LIMIT 1
      ) job ON TRUE
    ), snapshot AS (
      SELECT count(*) FILTER (WHERE local_events)::int AS pg_systems,
             coalesce(sum(sampled),0)::int AS sampled, max(newest) AS latest_event,
             max(received) AS latest_receipt, max(scored) AS latest_score,
             min(pending_at) AS oldest_pending, min(window_end) AS oldest_window,
             max(scanned_until) FILTER (WHERE scanned_until <= now()) AS scanned_until,
             max(last_claim) FILTER (WHERE last_claim <= now()) AS last_claim
      FROM per_system
    )
    SELECT now() AS observed_at, now() - interval '1 hour' AS period_start, snapshot.*,
           (SELECT last_scored_at FROM message_templates WHERE last_scored_at <= now()
            ORDER BY last_scored_at DESC LIMIT 1) AS last_template_score,
           m.created_at AS last_meta, w.to_ts AS last_meta_window_end
    FROM snapshot
    LEFT JOIN (SELECT created_at, window_id FROM meta_results WHERE created_at <= now()
               ORDER BY created_at DESC LIMIT 1) m ON TRUE
    LEFT JOIN windows w ON w.id = m.window_id
  `, [SAMPLE_PER_SYSTEM]);

  const observed = new Date(row.observed_at).getTime();
  const ageSeconds = (at: Date | string | null) => at == null ? null
    : Math.floor((observed - new Date(at).getTime()) / 1000);

  return {
    observed_at: row.observed_at,
    scoring_retries: scoringRetries(db).snapshot(),
    ingest: ingestLedger.snapshot(),
    vector_index: vectorHealthSnapshot(db),
    period_start: row.period_start,
    // A recorded pause can coexist with idle inputs. Its absence is not
    // a provider health check. Never forward raw provider error messages.
    provider_pause: isLlmPaused(health, observed) ? {
      reason: health.reason === 'quota' || health.reason === 'auth' ? health.reason : 'unknown',
      until: health.pause_until,
    } : null,
    postgres: {
      systems: row.pg_systems,
      input: !row.pg_systems ? 'not_applicable' : row.latest_event ? 'events_in_period' : 'no_events_in_period',
      latest_event_at: row.latest_event,
      oldest_pending_event_at: row.oldest_pending,
      oldest_pending_event_age_seconds: ageSeconds(row.oldest_pending),
      sample: {
        newest_per_system_limit: SAMPLE_PER_SYSTEM,
        events: row.sampled,
        latest_received_at: row.latest_receipt,
        latest_scored_at: row.latest_score,
        latest_score_age_seconds: ageSeconds(row.latest_score),
      },
    },
    // All stores. Includes leased and deferred work still in the live queue.
    oldest_active_window_end: row.oldest_window,
    oldest_active_window_age_seconds: ageSeconds(row.oldest_window),
    // Global high-water marks can advance on another system or on backfill.
    // Keep the actual result window alongside its write time.
    progress: {
      scanned_until: row.scanned_until,
      last_claim_at: row.last_claim,
      last_template_score_at: row.last_template_score,
      last_meta_at: row.last_meta,
      last_meta_window_end: row.last_meta_window_end,
    },
  };
}
