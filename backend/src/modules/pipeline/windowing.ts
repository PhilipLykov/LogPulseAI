import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getEventSource } from '../../services/eventSourceFactory.js';
import { logger } from '../../config/logger.js';

interface TimeWindow { id: string; system_id: string; from_ts: string; to_ts: string }
interface ScanOptions { windowMinutes?: number; stopped?: () => boolean }
const scans = new WeakMap<Knex, Promise<TimeWindow[]>>();
const EMPTY_SLOT_GRACE_MS = 5_000;

/** The minute timer and the AI pass can become due simultaneously. Share
 * the scan within a process and count new windows only once. */
export async function createWindows(
  db: Knex, options?: ScanOptions,
): Promise<TimeWindow[]> {
  const pending = scans.get(db);
  if (pending) {
    await pending;
    return [];
  }
  const scan = scanWindows(db, options);
  scans.set(db, scan);
  try { return await scan; }
  finally { scans.delete(db); }
}

/** Materialize only closed, nonempty intervals. Empty slots advance the
 * cursor too. No connection is held while waiting for external log stores. */
async function scanWindows(db: Knex, options?: ScanOptions): Promise<TimeWindow[]> {
  const mins = Number(options?.windowMinutes ?? 5);
  if (!Number.isInteger(mins) || mins < 1 || mins > 1440) throw new RangeError('Invalid window duration');
  const ms = mins * 60_000;
  const now = Date.now();
  // One cheap read on idle ticks, regardless of the number of systems.
  const systems = await db('monitored_systems as s')
    .leftJoin('window_scan_cursors as c', 'c.system_id', 's.id')
    // Keep the exact cursor for the compare-and-set. A JS Date truncates
    // PostgreSQL microseconds and can make every update affect zero rows.
    .select('s.*', db.raw(`to_char(c.scanned_until AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS scanned_until`));
  const created: TimeWindow[] = [];
  for (const system of systems) {
    if (options?.stopped?.()) break;
    try {
      const cursor = system.scanned_until;
      const last = cursor ?? (await db('windows').where({ system_id: system.id, trigger: 'time' })
        .orderBy('to_ts', 'desc').first(db.raw(`to_char(to_ts AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS to_ts`)))?.to_ts;
      const start = last ? new Date(last).getTime() : now - ms;
      const sourceIsEs = system.event_source === 'elasticsearch';
      const micros = typeof last === 'string' ? last.slice(-4, -1) : '000';
      const fractional = micros !== '000';
      const slots = Math.min(Math.floor((now - start - Number(fractional)) / ms), sourceIsEs ? 24 : 288);
      if (slots < 1) continue;
      const iso = (i: number) => {
        const stamp = new Date(start + i * ms).toISOString();
        return fractional ? stamp.slice(0, -1) + micros + 'Z' : stamp;
      };
      const indexes: number[] = [];
      if (sourceIsEs) {
        // The general factory falls back to local events on incomplete ES
        // settings. A local count cannot establish an external cursor.
        if (!system.es_connection_id || typeof system.es_config?.index_pattern !== 'string'
            || !system.es_config.index_pattern.trim()) {
          logger.error('Window scan skipped: incomplete Elasticsearch settings for system ' + system.id);
          continue;
        }
        const es = getEventSource(system, db);
        for (let i = 0; i < slots; i++) {
          if (options?.stopped?.()) return created;
          if (await es.countEventsInTimeRange(system.id, iso(i), iso(i + 1)) > 0) indexes.push(i);
        }
      } else {
        // One partition-pruned scan for all elapsed slots instead of N count(*) requests.
        const { rows } = await db.raw(`
          SELECT DISTINCT floor(extract(epoch FROM ("timestamp" - ?::timestamptz)) * 1000 / ?::bigint)::int AS slot
          FROM events WHERE system_id=? AND "timestamp" >= ? AND "timestamp" < ? ORDER BY slot
        `, [iso(0), ms, system.id, iso(0), iso(slots)]);
        for (const row of rows) indexes.push(row.slot);
      }
      // The newest slot may appear empty just before an ingest transaction
      // commits. Revisit it once it has had a chance to fill. Do not delay
      // nonempty slots or move the initial lower bound on the next scan.
      const holdEmptyTail = !sourceIsEs && indexes.at(-1) !== slots-1 &&
        now - (start + slots*ms) < EMPTY_SLOT_GRACE_MS + Number(fractional);
      const advanceThrough = holdEmptyTail ? slots-1 : slots;
      if (!advanceThrough && cursor != null) continue;
      const batch = indexes.map((i) => ({
        id: randomUUID(), system_id: system.id, from_ts: iso(i), to_ts: iso(i + 1), trigger: 'time',
      }));
      if (options?.stopped?.()) break;
      const committed = await db.transaction(async (trx) => {
        // PUT and DELETE lock the system FOR UPDATE before touching cursors.
        // Take the compatible reader lock only after the external count.
        // Even a stale empty scan could otherwise skip the new store's data.
        const owner = await trx('monitored_systems').where({id:system.id}).forKeyShare()
          .first('event_source', ...(sourceIsEs ? ['es_connection_id','es_config'] : []));
        if (!owner || owner.event_source !== system.event_source ||
            (sourceIsEs && (owner.es_connection_id !== system.es_connection_id ||
              !isDeepStrictEqual(owner.es_config, system.es_config)))) return false;

        // Compare-and-set serializes competing replicas without a session
        // lock or a transaction spanning the scan. A stale scan writes nothing.
        const advanced = cursor != null
          ? await trx('window_scan_cursors').where({ system_id: system.id, scanned_until: cursor })
              .update({ scanned_until: iso(advanceThrough) })
          : (await trx('window_scan_cursors')
              .insert({ system_id: system.id, scanned_until: iso(advanceThrough) })
              .onConflict('system_id').ignore().returning('system_id')).length;
        if (!advanced) return false;
        if (batch.length) await trx('windows').insert(batch);
        return true;
      });
      if (committed) created.push(...batch);
    } catch (err) {
      logger.error('Window scan failed for system ' + system.id, err);
    }
  }
  return created;
}
