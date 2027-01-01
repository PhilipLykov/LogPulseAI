import {rapidStatus} from '../attention/rapid.js';
import { metaStats } from '../pipeline/incrementalMeta.js';
import { randomUUID } from 'node:crypto';
import { writeFile, rename, unlink } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { vectorHealthSnapshot } from '../features/vectorHealth.js';
import { localPageStats } from '../pipeline/localPageStats.js';

// Each bucket counts distinct delivery keys in a request, including keys
// already present in PostgreSQL. Their sum is accepted - within_batch.
const buckets = ['batch_keys_1','batch_keys_2','batch_keys_3','batch_keys_4','batch_keys_5plus'] as const;
function newDiagnostics() {
  return {
    different_text:0, different_timestamp:0,
    different_envelope_time:0, different_payload:0, different_id:0, different_envelope:0,
    batch_keys_1:0, batch_keys_2:0, batch_keys_3:0, batch_keys_4:0, batch_keys_5plus:0,
  };
}
const diagnostics = Object.keys(newDiagnostics()) as (keyof ReturnType<typeof newDiagnostics>)[];

// A fixed-size process-local ledger. Only system IDs and counters, no raw log content.
export function newFlow() {
  return {
    http_2xx: 0, http_400: 0, http_401: 0, http_403: 0, http_413: 0, http_429: 0,
    http_503: 0, http_5xx: 0, http_other: 0, http_aborted: 0, http_timeout: 0, http_ms: 0,
    unicode_repaired: 0, db_encoding_failures: 0, db_failures: 0, discovery_failures: 0,
    batches: 0, large_flushes: 0, large_deferred: 0,
    raw: 0, merged: 0, expanded: 0, accepted: 0, inserted: 0,
    within_batch: 0, previously_seen: 0, separated: 0, invalid: 0, blank: 0,
    unmatched: 0, truncated: 0, clamped: 0, corrected: 0,
    aborted: 0, bad_requests: 0, oversized: 0, unsuccessful: 0, partial: 0,
    missing_level: 0, unstable_time: 0,
    syslog_v1: 0, syslog_invalid: 0, syslog_clock_fallback: 0, syslog_compat: 0,
    syslog_empty_recovered: 0,
    nm_groups: 0, nm_sequences: 0, nm_repeated_groups: 0, nm_ambiguous: 0,
    pg_sequences: 0, pg_ambiguous: 0,
    precise_records: 0, precision_splits: 0, legacy_replays: 0,
    ...newDiagnostics(),
  };
}
type Flow = ReturnType<typeof newFlow>;

export class IngestLedger {
  private readonly started = new Date().toISOString();
  private readonly totals = newFlow();
  private readonly sources = new Map<string,SourceFlow>();

  recordSources(batch:DeliveryBatch) {
    const totals = newDiagnostics();
    for (const [id,values] of batch.sources) {
      const key=this.sources.has(id) || this.sources.size<64 ? id : 'other';
      const flow=this.sources.get(key) ?? newSourceFlow();
      for(const k of Object.keys(values) as (keyof SourceFlow)[]) flow[k]+=values[k];
      for(const k of diagnostics) totals[k]+=values[k];
      this.sources.set(key,flow);
    }
    return totals;
  }
  private readonly perMinute = new Map<number, Flow>();

  record(values: Partial<Flow>, now = Date.now()) {
    const key = Math.floor(now / 60000);
    const minute = this.perMinute.get(key) ?? newFlow();
    this.perMinute.set(key, minute);
    for (const t of this.perMinute.keys()) if (t <= key - 15) this.perMinute.delete(t);
    for (const k of Object.keys(values) as (keyof Flow)[]) {
      const v = values[k] ?? 0;
      minute[k] += v;
      this.totals[k] += v;
    }
  }

  snapshot() {
    return {
      started: this.started, at: new Date().toISOString(), totals: { ...this.totals },
      sources: Array.from(this.sources, ([system_id,v])=>({system_id,...v})),
      minutes: [...this.perMinute].map(([k, v]) => ({ at: new Date(k*60000).toISOString(), ...v })),
    };
  }
}

export const ingestLedger = new IngestLedger();

// Also expose the same aggregates to the existing container operator. This
// snapshot lives in container RAM only. Never block ingest or log per event.
export function startFlowSnapshot(app: FastifyInstance) {
  if (process.platform !== 'linux') return;
  const target = '/dev/shm/logpulse-ingest.json';
  let busy = false;
  let warned = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    const temp = target + '.' + randomUUID();
    try {
      const snapshot = { ...ingestLedger.snapshot(), rapid: rapidStatus(), scoring: { ...localPageStats, ...metaStats }, vector_index: vectorHealthSnapshot() };
      await writeFile(temp, JSON.stringify(snapshot), { flag:'wx',mode:0o600 });
      await rename(temp, target);
    } catch {
      await unlink(temp).catch(() => {});
      if (!warned) app.log.warn('RAM ingest snapshot unavailable, see pipeline diagnostics');
      warned = true;
    } finally {
      busy = false;
    }
  }, 5000);
  timer.unref();
  app.addHook('onClose', async () => { clearInterval(timer); });
}

export function newSourceFlow() {
  return { accepted:0, within_batch:0, previously_seen:0, separated:0,
    ...newDiagnostics() };
}
type SourceFlow = ReturnType<typeof newSourceFlow>;

type Envelope = Record<string,unknown>;
function scalar(value:unknown) {
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}
function envelopeTime(event:Envelope) {
  return scalar(event.timestamp ?? event.time ?? event['@timestamp']);
}
function payload(event:Envelope) {
  for (const k of ['message','msg','short_message','body','log']) {
    if (typeof event[k] === 'string') return event[k];
  }
}
function ids(event:Envelope) {
  return [
    scalar(event.request_id ?? event.requestId ?? event.req_id ?? event.reqId),
    scalar(event.event_id ?? event.eventId ?? event.id),
    scalar(event.trace_id ?? event.traceId), scalar(event.span_id ?? event.spanId),
    scalar(event.external_id),
  ];
}
function differentIds(left:ReturnType<typeof ids>, right:ReturnType<typeof ids>) {
  return left.some((value,i)=>value!==right[i]);
}
const noIds=ids({});
// Parse only differing lines that collapsed to the same delivery key. For an
// expanded envelope inspect the individual line, not a sibling's identifiers.
function lineIds(text:unknown) {
  if (typeof text === 'string' && text.length <= 65536 && text.trimStart().startsWith('{')) {
    try { return ids(JSON.parse(text)); } catch { /* not a JSON event */ }
  }
  return noIds;
}
interface FirstDelivery {
  text:unknown;
  time:unknown;
  original:Envelope;
  lineIds?:ReturnType<typeof ids>;
  count:number;
}

// Track only the current request. Compare text before redaction in memory,
// never store or emit a fingerprint of an unredacted message. The normalized
// key already covers the system, log source and final timestamp.
export class DeliveryBatch {
  private readonly seen = new Map<string,FirstDelivery>();
  private readonly legacy = new Set<string>();
  readonly sources = new Map<string,SourceFlow>();
  private source(id:string) {
    let flow = this.sources.get(id);
    if (!flow) { flow = newSourceFlow(); this.sources.set(id,flow); }
    return flow;
  }
  take(id:string,key:string,entry:Envelope,legacyKey?:()=>string,original:Envelope=entry) {
    const s=this.source(id);
    s.accepted++;
    const text=entry.message ?? entry.body ?? entry.msg ?? entry.short_message;
    const time=entry.timestamp ?? entry['@timestamp'] ?? entry.time;
    const prior=this.seen.get(key);
    if (prior) {
      s.within_batch++;
      if (text!==prior.text) s.different_text++;
      if (time!==prior.time) s.different_timestamp++;
      // Compare against the first occurrence, using the original representation
      // (including clock precision). Differences can overlap, so count the union
      // once. Neither a difference nor equality proves transport replay.
      const clockChanged = envelopeTime(original)!==envelopeTime(prior.original);
      const payloadChanged = payload(original)!==payload(prior.original);
      const idChanged = differentIds(ids(original),ids(prior.original)) ||
        (text!==prior.text && differentIds(lineIds(text),prior.lineIds ??= lineIds(prior.text)));
      if (clockChanged) s.different_envelope_time++;
      if (payloadChanged) s.different_payload++;
      if (idChanged) s.different_id++;
      if (clockChanged || payloadChanged || idChanged) s.different_envelope++;
      if (prior.count < buckets.length) {
        s[buckets[prior.count-1]]--;
        s[buckets[prior.count]]++;
        prior.count++;
      }
      return false;
    }
    this.seen.set(key,{text,time,original,count:1});
    s.batch_keys_1++;
    const previous=legacyKey ? legacyKey() : key;
    if (this.legacy.has(previous)) s.separated++;
    this.legacy.add(previous);
    s.previously_seen++;
    return true;
  }
  inserted(id:string) { this.source(id).previously_seen--; }
  get separated() { return this.seen.size-this.legacy.size; }
}
