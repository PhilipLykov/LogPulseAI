import type { Knex } from 'knex';
import { NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';

import { isStorageFailure } from '../ingest/storageFailure.js';
export { isStorageFailure };

export interface StorageCandidate {
  message: string;
  timestamp: string | Date;
  host: string | null;
  log_source_id: string | null;
  source_ip: string | null;
}

/** The caller supplies one system and one time window. Group before counting.
 * Consecutive copies of the same timestamp count once. */
export function storageBursts(rows: Iterable<StorageCandidate>): number {
  const sources = new Map<string, Set<number>>();
  for (const row of rows) {
    if (!isStorageFailure(row.message)) continue;
    if (!row.log_source_id || ![row.source_ip, row.host].some(v => v?.trim() && v.trim() !== '-')) continue;
    const at = new Date(row.timestamp).getTime();
    if (!Number.isFinite(at)) continue;
    const k = JSON.stringify([row.log_source_id, row.host, row.source_ip]);
    const series = sources.get(k) ?? new Set<number>();
    series.add(at);
    sources.set(k, series);
  }
  let bursts = 0;
  for (const series of sources.values()) {
    if (series.size < 3) continue;
    let min = Infinity, max = -Infinity;
    for (const at of series) { min = Math.min(min, at); max = Math.max(max, at); }
    if (max - min >= 30000) bursts++;
  }
  return bursts;
}

/** Context for a confirmed opening only. Bounded query, no change to the actual score.
 * If there is too much material, evidence can be omitted without losing the alert. */
export async function storageExplanation(db: Knex, systemId: string, windowId: string): Promise<string> {
  const {rows} = await db.raw(`
    SELECT e.log_source_id, e.host, e.source_ip, e.message, e.timestamp
    FROM windows w JOIN events e ON w.system_id=e.system_id
      AND e.timestamp >= w.from_ts AND e.timestamp < w.to_ts
    WHERE w.id=? AND w.system_id=? AND e.scored_at IS NOT NULL AND e.acknowledged_at IS NULL
      AND octet_length(e.message)<=16384 AND e.message LIKE '%errno%'
      AND ${NOT_NORMAL_SQL}
    ORDER BY e.timestamp, e.id LIMIT 512
  `,[windowId,systemId]).timeout(2000,{cancel:false});
  return storageBursts(rows)>0
    ? ' Repeated storage-full errors (errno 28) were reported in this window. Check free space, inodes and quotas on the affected sender.'
    : '';
}
