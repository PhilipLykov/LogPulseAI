import type { Knex } from 'knex';
import type { BulkDeleteResult } from '../../services/EventSource.js';

const BATCH = 1000;
type Source = 'postgresql' | 'elasticsearch';

/** Earlier batches have committed. Keep their counts when reporting a later failure. */
export class RetentionStopped extends Error {
  constructor(readonly committed: BulkDeleteResult, cause: unknown) {
    const code = cause instanceof Error && 'code' in cause ? String(cause.code) : '';
    // Knex can include SQL text and parameter values in the database message.
    const message = /^[A-Z0-9]{5}$/.test(code) ? `Database rejected retention batch (${code})`
      : cause instanceof Error && !code ? cause.message : 'Retention interrupted';
    super(message, { cause });
  }
}

// event_scores.event_id is shared by both sources without a system ID. The
// events PK is (id, timestamp) and the ES metadata PK is (system_id, es_event_id).
// Fail the entire batch on any ambiguous ID, even across storage backends.
// Never turn timestamps into JS Dates when joining the composite PG key.
function expireSql(es: boolean): string {
  const candidates = es
    ? `SELECT system_id,es_event_id AS score_id FROM es_event_metadata
       WHERE system_id=? AND created_at<? ORDER BY created_at`
    : `SELECT system_id,id,"timestamp",id::text AS score_id FROM events
       WHERE system_id=? AND "timestamp"<? ORDER BY "timestamp"`;
  // Preserve the exact lowercase, hyphenated spelling of uuid::text. ES IDs
  // are arbitrary strings. Convert only valid candidates, leaving the UUID
  // index on each PG partition available for point lookups.
  const pgConflict = es
    ? `e.id = CASE WHEN c.score_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   THEN c.score_id::uuid END`
    : 'e.id=c.id AND e."timestamp"<>c."timestamp"';
  const esConflict = es ? 'AND m.system_id<>c.system_id' : '';
  // Keep the PG lookup on the exact partition key and id. A system may
  // have thousands of events at one timestamp. The ES primary key starts
  // with system_id and needs the equality as an index condition.
  const owner = es ? 'x.system_id=c.system_id' : 'x.system_id IS NOT DISTINCT FROM c.system_id';
  const remove = es
    ? 'DELETE FROM es_event_metadata x USING candidates c WHERE x.es_event_id=c.score_id'
    : 'DELETE FROM events x USING candidates c WHERE x.id=c.id AND x."timestamp"=c."timestamp"';
  return `
    WITH candidates AS MATERIALIZED (
      ${candidates} LIMIT ${BATCH} FOR UPDATE
    ), ownership AS MATERIALIZED (
      SELECT EXISTS (SELECT FROM candidates c JOIN events e ON ${pgConflict})
        OR EXISTS (SELECT FROM candidates c JOIN es_event_metadata m ON m.es_event_id=c.score_id ${esConflict})
        AS ambiguous
    ), removed AS (
      ${remove} AND ${owner} AND NOT (SELECT ambiguous FROM ownership)
      RETURNING c.score_id
    ), scores AS (
      DELETE FROM event_scores s USING removed r WHERE s.event_id=r.score_id RETURNING 1
    )
    SELECT ambiguous, (SELECT count(*)::int FROM candidates) AS selected,
      (SELECT count(*)::int FROM removed) AS removed,
      (SELECT count(*)::int FROM scores) AS scores
    FROM ownership`;
}

/**
 * Each batch revalidates the current policy. A config read failure or source
 * change must not silently substitute a shorter default. Repeatable read aborts
 * on concurrent changes to selected rows. Newly inserted rows are outside this
 * snapshot, and a failed score delete rolls back its events in the same batch.
 */
export async function expireEvents(
  db: Knex, source: Source, systemId: string, cutoffIso: string,
): Promise<BulkDeleteResult> {
  const committed = { deleted_events: 0, deleted_scores: 0 };
  const es = source === 'elasticsearch';
  const sql = expireSql(es);
  const requested = Date.parse(cutoffIso);
  if (!Number.isFinite(requested)) throw new Error('Invalid retention cutoff');
  for (;;) {
    try {
      const batch = await db.transaction(async tx => {
        await tx.raw("SET LOCAL lock_timeout='500ms'");
        await tx.raw("SET LOCAL statement_timeout='15s'");
        await tx.raw('SET LOCAL row_security=off');
        const system = await tx('monitored_systems').where({ id: systemId })
          .first('retention_days', 'event_source').forShare();
        if (!system || (system.event_source ?? 'postgresql') !== source) {
          throw new Error('Retention source mismatch');
        }
        let days = system.retention_days;
        if (days == null) {
          const config = await tx('app_config').where({ key: 'default_retention_days' }).first('value').forShare();
          const value = config?.value;
          days = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
          if (!(days > 0)) throw new Error('Missing or invalid default retention');
        }
        if (!Number.isSafeInteger(days)) throw new Error('Invalid retention period');
        if (days <= 0) return null;
        const cutoff = new Date(Math.min(requested, Date.now() - days * 86_400_000)).toISOString();
        const result = (await tx.raw(sql, [systemId, cutoff])).rows[0];
        if (result.ambiguous) throw new Error('Ambiguous event ID ownership. Retention batch stopped.');
        if (result.selected !== result.removed) throw new Error('Incomplete retention batch');
        return result;
      }, { isolationLevel: 'repeatable read' });
      if (!batch) return committed;
      if (!es) committed.deleted_events += batch.removed;
      committed.deleted_scores += batch.scores;
      if (batch.removed < BATCH) return committed;
    } catch (cause) {
      throw new RetentionStopped(committed, cause);
    }
  }
}
