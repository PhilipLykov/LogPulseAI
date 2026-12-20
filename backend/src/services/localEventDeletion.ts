import type { Knex } from 'knex';
import type { BulkDeleteFilters, BulkDeleteResult } from './EventSource.js';

// event_scores has no system_id. Reject the complete transaction if deleting
// a score would also change a retained event. The caller must let this error
// escape the transaction callback before returning an HTTP conflict.
export class AmbiguousEventOwner extends Error {
  readonly code = 'AMBIGUOUS_EVENT_OWNER';
  constructor() {
    super('This event ID belongs to multiple events. No data was deleted. Review the conflicting history.');
  }
}

/** Called after locking the system and draining its source rows. The owner
 * lock prevents score publication and new ES metadata until commit. */
export async function deleteSystemHistory(trx: Knex.Transaction, id: string): Promise<void> {
  // Keep the IDs on the server. In a data-modifying CTE the base table scans
  // see the same snapshot, including the rows marked for deletion.
  const { rows } = await trx.raw(`
    WITH local_rows AS (
      DELETE FROM events WHERE system_id=? RETURNING id::text AS key
    ), external_rows AS (
      DELETE FROM es_event_metadata WHERE system_id=? RETURNING es_event_id AS key
    ), scores AS (
      DELETE FROM event_scores WHERE event_id IN (
        SELECT key FROM local_rows UNION ALL SELECT key FROM external_rows
      ) RETURNING event_id
    )
    SELECT EXISTS (SELECT FROM scores s JOIN events e ON e.id::text=s.event_id
                    WHERE e.system_id IS DISTINCT FROM ?::uuid)
        OR EXISTS (SELECT FROM scores s JOIN es_event_metadata m ON m.es_event_id=s.event_id
                    WHERE m.system_id IS DISTINCT FROM ?::uuid) AS ambiguous
  `, [id, id, id, id]);
  if (rows[0].ambiguous) throw new AmbiguousEventOwner();
}

/**
 * A privacy deletion addresses stored PG events only. Never erase a window
 * for another system, a remote store, or a partially selected period. Use
 * one snapshot for scores, matched events and fully covered windows. A race
 * with a score marker or an ACK aborts instead of publishing partial counts.
 */
export async function deleteStoredEvents(db: Knex, filters: BulkDeleteFilters): Promise<BulkDeleteResult> {
  const bounds: string[] = [];
  const windowBounds: string[] = [];
  const params: string[] = [];
  const windowParams: string[] = [];
  if (filters.from) {
    bounds.push('e."timestamp" >= ?'); windowBounds.push('w.from_ts >= ?');
    params.push(filters.from); windowParams.push(filters.from);
  }
  if (filters.to) {
    bounds.push('e."timestamp" <= ?'); windowBounds.push('w.to_ts <= ?');
    params.push(filters.to); windowParams.push(filters.to);
  }
  if (filters.system_id) {
    bounds.push('e.system_id = ?');
    params.push(filters.system_id);
  }
  if (!bounds.length) return { deleted_events: 0, deleted_scores: 0, deleted_windows: 0 };

  return db.transaction(async trx => {
    const { rows } = await trx.raw(`
      WITH removed AS (
        DELETE FROM events e USING monitored_systems ms
        WHERE ms.id=e.system_id AND COALESCE(ms.event_source,'postgresql')='postgresql'
          AND NOT EXISTS (SELECT FROM es_event_metadata m WHERE m.system_id=ms.id)
          AND ${bounds.join(' AND ')}
        RETURNING e.id, e.system_id, e."timestamp"
      ), scores AS (
        DELETE FROM event_scores s USING removed r WHERE s.event_id=r.id::text
        RETURNING r.id, r."timestamp"
      ), removed_windows AS (
        DELETE FROM windows w
        WHERE w.system_id IN (SELECT system_id FROM removed)
          ${windowBounds.length ? 'AND ' + windowBounds.join(' AND ') : ''}
          AND EXISTS (SELECT FROM events e WHERE e.system_id=w.system_id
            AND e."timestamp">=w.from_ts AND e."timestamp"<w.to_ts)
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM removed) AS events, (SELECT count(*) FROM scores) AS scores,
        (SELECT count(*) FROM removed_windows) AS windows,
        EXISTS (SELECT FROM scores s JOIN events e ON e.id=s.id AND e."timestamp"<>s."timestamp")
        OR EXISTS (SELECT FROM scores s JOIN es_event_metadata m ON m.es_event_id=s.id::text) AS ambiguous
    `, [...params, ...windowParams]);
    const result = rows[0];
    if (result.ambiguous) throw new AmbiguousEventOwner();
    return {
      deleted_events: Number(result.events),
      deleted_scores: Number(result.scores),
      deleted_windows: Number(result.windows),
    };
  }, { isolationLevel: 'repeatable read' });
}
