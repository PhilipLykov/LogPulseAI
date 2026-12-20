import type { Knex } from 'knex';
import type { NormalizedEvent } from '../../types/index.js';
import { computeNormalizedHash, deliveryRemainder } from './normalize.js';
import { logOutcomeLevel } from './logOutcome.js';

export const PROBE_BOUNDARY_KEY = 'ingest_buildkit_probe_boundary_v1';
export const PRECISION_BOUNDARY_KEY = 'ingest_precision_boundary_v1';
type Cutover = { at: string; through: string };
type Boundary = Cutover & { probe?: Cutover };
type RecordKey = { normalized_hash:string; timestamp:string };

// Immutable markers shared by HTTP and pull ingestion. Only timestamps
// already possible on the older version need a compatibility lookup.
export async function loadPrecisionBoundary(db:Knex):Promise<Boundary> {
  const precision = await loadCutover(db, PRECISION_BOUNDARY_KEY);
  return { ...precision, probe: await loadCutover(db, PROBE_BOUNDARY_KEY) };
}

async function loadCutover(db:Knex, key:string):Promise<Cutover> {
  const lookup = () => db('app_config').where({key}).first('value');
  let saved = await lookup();
  if (!saved) {
    const {rows} = await db.raw(`
      SELECT now() AS started, greatest(now(),max("timestamp")) AS horizon
      FROM events WHERE "timestamp" > now()`);
    const value = {
      at: new Date(rows[0].started).toISOString(),
      through: new Date(rows[0].horizon).toISOString(),
    };
    await db('app_config').insert({key,value:JSON.stringify(value)}).onConflict('key').ignore();
    saved = await lookup();
  }
  const b = typeof saved?.value==='string' ? JSON.parse(saved.value) : saved?.value;
  if (typeof b?.at!=='string' || typeof b?.through!=='string' ||
      !Number.isFinite(Date.parse(b.at)) || !(Date.parse(b.through)>=Date.parse(b.at))) {
    throw new Error('Invalid delivery precision boundary');
  }
  return b;
}

export class DeliveryPrecision {
  private readonly previous = new Map<string,string>();
  private readonly oldProbes = new Map<string,string>();
  private readonly roundedProbes = new Map<string,string>();
  records = 0;
  legacyReplays = 0;
  constructor(private readonly boundary:Boundary) {}

  key(event:NormalizedEvent, route?:{system_id:string;log_source_id:string}) {
    const id = computeNormalizedHash(event,route);
    if (deliveryRemainder(event)) {
      this.records++;
      if (!this.previous.has(id)) this.previous.set(id,computeNormalizedHash(event,route,false,true));
    }
    // The old content parser promoted some probes to error. Check the old
    // digest without altering the current key or the independent AI cache.
    // Preserve PID, route, redaction, connector identity and clock precision.
    if (this.boundary.probe && event.timestamp <= this.boundary.probe.through &&
        event.program === 'dockerd' && event.severity === 'warning' &&
        logOutcomeLevel(event.message,event.program) === 'warning' && !this.oldProbes.has(id)) {
      const old = {...event,severity:'error'};
      this.oldProbes.set(id,computeNormalizedHash(old,route));
      if (deliveryRemainder(event) && event.timestamp <= this.boundary.through) {
        this.roundedProbes.set(id,computeNormalizedHash(old,route,false,true));
      }
    }
    return id;
  }

  // Count distinct additional keys within this delivery, including an exact
  // whole millisecond alongside fractional rows. Do not count HTTP retries.
  splits(unique:RecordKey[]) {
    if (!this.previous.size) return 0;
    const old = new Set(unique.map(r=>this.previous.get(r.normalized_hash) ?? r.normalized_hash));
    return unique.length-old.size;
  }

  async excludeLegacy<T extends RecordKey>(trx:Knex, chunk:T[]):Promise<T[]> {
    if (this.oldProbes.size && this.boundary.probe) {
      chunk = await this.excludeKeys(trx,chunk,this.oldProbes,this.boundary.probe);
      if (this.roundedProbes.size) chunk = await this.excludeKeys(trx,chunk,this.roundedProbes,this.boundary);
    }
    if (!this.previous.size) return chunk;
    return this.excludeKeys(trx,chunk,this.previous,this.boundary);
  }

  private async excludeKeys<T extends RecordKey>(trx:Knex, chunk:T[], keys:Map<string,string>, cutoff:Cutover):Promise<T[]> {
    const prior=chunk.filter(r=>keys.has(r.normalized_hash) && r.timestamp<=cutoff.through);
    if (!prior.length) return chunk;
    const times=prior.map(r=>r.timestamp).sort();
    // Bound each query to the chunk and use the old delivery index with its
    // original syslog identifiers. Post-upgrade millisecond events never
    // suppress a distinct fractional event, including on a later restart.
    const matches=await trx('events').whereIn('normalized_hash',prior.map(r=>keys.get(r.normalized_hash)!))
      .where('received_at','<=',cutoff.at)
      .whereBetween('timestamp',[times[0],times[times.length-1]])
      .select('normalized_hash');
    const known=new Set(matches.map(r=>r.normalized_hash));
    // The timestamp, route and redacted payload are already in each old key.
    const keep=chunk.filter(r=>!known.has(keys.get(r.normalized_hash)));
    this.legacyReplays+=chunk.length-keep.length;
    return keep;
  }
}
