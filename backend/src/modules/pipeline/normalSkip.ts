import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import type { LogEvent } from '../../services/EventSource.js';

// A queue completion is not necessarily a measured zero. Persist only
// confirmed exclusions. Legacy completions retain their original semantics.
// event_scores requires a valid FK even for a non-score record. Slot 1
// is reserved *within this type*, never read as a criterion assessment.
export const NORMAL_SKIP = 'normal_skip_v1';
const slot = 1;
export const NORMAL_SKIP_FORMAT = 'normal_skip_format';

// Roll out a compatible reader before any writer. The database records the
// format once for all workers, including a rollback to this release. Never
// infer it from the absence of scores, a cached flag, or an empty database.
// A later release can activate v1 after every reader has been upgraded.
export async function normalSkipWritesEnabled(trx: Knex): Promise<boolean> {
  const row = await trx('app_config').where({key:NORMAL_SKIP_FORMAT}).first('value');
  if (!row) return false;
  if (row.value !== 1) throw new Error('Unsupported normal skip format');
  return true;
}

// Both the score key and ES metadata use varchar(255), counted in Unicode
// code points by PG. Never truncate, coerce an invalid surrogate or pass a
// NUL to the driver (including jsonb_to_recordset).
export function supportsExternalId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 510 &&
    !/[\u0000\uD800-\uDFFF]/u.test(id) && (id.length <= 255 || [...id].length <= 255);
}

// _id can be reused by another backing index, even at the same timestamp.
// Keep the index and connection off public LogEvent objects. Only a digest
// of the identification and rule inputs is ever retained in the database.
const origins = new WeakMap<object, readonly [string, string | null]>();
export function rememberOrigin(event: LogEvent, connection: string, index: unknown) {
  origins.set(event,[connection,typeof index === 'string' ? index : null]);
}
export function externalProof(e: Partial<LogEvent>) {
  return createHash('sha256').update(JSON.stringify([
    'normal-es-v1',origins.get(e),e.system_id,e.id,e.timestamp,e.message,e.host,e.program,
    e.severity,e.service,e.source_ip,e.facility,e.trace_id,e.span_id,
  ])).digest('hex');
}

// event_id already has an index. Bind the row to a backend, owner and exact
// event time as well. Epoch numeric preserves PG microseconds across zones.
// created_at must match the same completion, so an explicit reset followed
// by a later measurement cannot inherit a previous exclusion.
type Owner = 'e' | 'x' | 'e2' | 'm2' | 'em';
function identity(alias: Owner, external: boolean, proof?: string) {
  const stamp = external ? 'event_timestamp' : 'timestamp';
  return `jsonb_build_array('${external ? 'es' : 'pg'}',${alias}.system_id,extract(epoch FROM ${alias}.${stamp})${proof ? ', '+proof : ''})`;
}

export function skipMatch(owner: Owner, external = false, score: 's'|'es' = 's'): string {
  // The caller already matched event_id. Avoid building JSON on ordinary
  // event scores, the common path for aggregating a busy system.
  const proof = external ? `${score}.reason_codes->>3` : undefined;
  return `(${score}.score_type='${NORMAL_SKIP}' AND ${score}.criterion_id=${slot}
    AND ${score}.score=0 AND ${score}.created_at=${owner}.scored_at
    AND CASE WHEN ${score}.score_type='${NORMAL_SKIP}'
      THEN ${score}.reason_codes=${identity(owner,external,proof)}${proof ? ` AND (${proof}) ~ '^[a-f0-9]{64}$'` : ''}
      ELSE FALSE END)`;
}

// Secondary witnesses lack the main evidence join. Use only bounded
// probes into the existing (event_id,criterion_id,score_type) index.
export function hasNormalSkip(owner: 'e'|'x'|'em', external = false): string {
  const id = external ? 'es_event_id' : 'id::text';
  return `COALESCE((SELECT true FROM event_scores s
    WHERE s.event_id=${owner}.${id} AND ${skipMatch(owner,external)} LIMIT 1), false)`;
}
export const VERIFIED_ASSESSMENT_SQL = `(e.scored_at IS NOT NULL AND NOT ${hasNormalSkip('e')})`;
export const EVENT_OR_SKIP_JOIN = `s.event_id=e.id::text AND (s.score_type='event' OR ${skipMatch('e')})`;

// pg_marks/es_marks return only rows whose completion was actually written.
// Never replace a marker belonging to another owner or a different timestamp.
// The caller verifies the affected count and rolls back on a conflict.
export const recordNormalSkips = `
  , recorded AS (
    INSERT INTO event_scores AS prior (id,event_id,criterion_id,score_type,score,reason_codes,created_at)
    SELECT gen_random_uuid(),event_id,${slot},'${NORMAL_SKIP}',0,owner,scored_at FROM (
      SELECT e.id::text AS event_id,${identity('e',false)} AS owner,e.scored_at FROM pg_marks e
      UNION ALL
      SELECT x.es_event_id,${identity('x',true,'t.proof')},x.scored_at FROM es_marks x
      JOIN selected t ON t.es AND t.id=x.es_event_id AND t.system_id=x.system_id AND t.proof IS NOT NULL
    ) marks WHERE true
    ON CONFLICT (event_id,criterion_id,score_type) DO UPDATE
      SET created_at=EXCLUDED.created_at
      WHERE prior.score=0 AND prior.reason_codes=EXCLUDED.reason_codes
    RETURNING 1
  ) SELECT count(*)::int AS marked FROM recorded`;
