import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { TemplateEvent } from './dedup.js';
import type { ScoreResult } from '../llm/adapter.js';
import { CRITERIA } from '../../types/index.js';

export interface MetricObservation {
  key: string;
  at: number;
  values: number[];
}

// Only complete, typed statements about completed work. A new suffix, queue
// depth, overrun or loss is different evidence even if every duration matches.
const timing = /^Native radio timing: 0 over-budget loops \/ ([1-9]\d{1,5}), interval average ((?:0|[1-9]\d?)(?:\.\d{1,8})?) ms; interval maximum ((?:0|[1-9]\d?)(?:\.\d{1,8})?) ms; owner CPU average ((?:0|[1-9]\d?)(?:\.\d{1,8})?) ms; observer depth 0; TX gaps 0\. Timing overruns alone do not prove audio loss\.$/;
const completed = /^([A-Za-z][A-Za-z0-9_.-]{0,47}) (?:finished|completed) in ([1-9]\d{0,2})(?:\.(\d{1,6}))? ?ms\.$/;
const success = /^(?:startup|backup|sync|upload|download|snapshot|indexing|cleanup|compaction|export|import|refresh|scan|query)$/i;

export function metricObservation(e: TemplateEvent, context: string): MetricObservation | undefined {
  if (!context || !e.system_id || !e.log_source_id || e.connector_id !== null || e.access_on_time !== true ||
      !e.program || !/^[a-zA-Z][\w.-]{0,63}$/.test(e.program) || !e.host?.trim() || e.host.trim() !== e.host ||
      /^(?:unknown|localhost|-)$/i.test(e.host) || !e.source_ip || !isIP(e.source_ip) ||
      /^(?:0\.0\.0\.0|::)$/.test(e.source_ip) || !e.facility || e.facility === '-' ||
      e.severity !== 'info' || !e.timestamp || !/(?:Z|[+-]\d\d(?::?\d\d)?)$/.test(e.timestamp) ||
      e.message.length > 256 || /[\r\n]/.test(e.message)) return;
  const at = Date.parse(e.timestamp);
  if (!Number.isFinite(at)) return;
  let values: number[], family: string;
  const timingRow = timing.exec(e.message);
  if (timingRow) {
    values = timingRow.slice(1).map(Number);
    const [loops, average, peak, cpu] = values;
    if (loops < 100 || average <= 0 || cpu <= 0 || cpu > average || average > peak || peak >= 10) return;
    family = 'interval-timing';
  } else {
    const done = completed.exec(e.message);
    if (!done || !success.test(done[1])) return;
    values = [Number(done[2] + '.' + (done[3] ?? '0'))];
    family = e.message.replace(/\d+(?:\.\d+)?/, '<duration>');
  }
  const key = createHash('sha256').update(JSON.stringify([context,e.system_id,e.log_source_id,e.source_ip,
    e.host,e.service,e.facility,e.program,family])).digest('hex');
  return { key, at, values };
}

type Sample = Pick<MetricObservation, 'at' | 'values'> & { observed: number };
interface History {
  samples: Sample[];
  lastAt: number;
  reused: number;
  blockedUntil: number;
}

// Process-local, per Knex owner. Lookups are pure because the surrounding
// transaction can retry. Advance the chronology only after a committed write.
export class AdaptiveNumeric {
  private readonly entries = new Map<string,History>();

  constructor(private readonly capacity = 1024) {}

  private remember(key: string, state: History) {
    this.entries.delete(key);
    this.entries.set(key,state);
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
  }

  // Only used for a confirmed, original provider decision. No cache feedback.
  observe(row: MetricObservation, score: ScoreResult, now: number) {
    const prior = this.entries.get(row.key);
    if (!CRITERIA.every(c => score[c.slug] === 0)) {
      this.remember(row.key,{samples:[],lastAt:Math.max(row.at,prior?.lastAt ?? row.at),
        reused:0,blockedUntil:now+30*60_000});
      return false;
    }
    if (prior && (prior.blockedUntil > now || row.at <= prior.lastAt)) return false;
    const samples = (prior?.samples ?? []).slice(-15);
    samples.push({at:row.at, values:row.values, observed:now});
    this.remember(row.key,{samples,lastAt:row.at,reused:0,blockedUntil:0});
    return true;
  }

  covers(row: MetricObservation, now: number, ttlMs: number): boolean {
    const state = this.entries.get(row.key);
    const ttl = Math.min(ttlMs,30*60_000);
    if (!state || !(ttl > 0) || state.blockedUntil > now || state.reused >= 5 ||
        row.at <= state.lastAt || row.at - state.lastAt > 5*60_000) return false;
    let samples = state.samples.filter(s => now >= s.observed && now-s.observed < ttl &&
      row.at > s.at && row.at-s.at < ttl);
    // A reviewed outlier in a multi-measurement series must not widen the
    // normal range or disable a dense cluster for half an hour. Select the
    // central band without looking at the incoming value. Keep *whole* rows
    // so the joint pressure test still uses simultaneous measurements.
    if (row.values.length>1 && samples.length>=6) {
      const peaks=samples.map(s=>s.values[2]).sort((a,b)=>a-b);
      if (peaks.at(-1)!>2*peaks[0]) {
        const middle=Math.floor(peaks.length/2);
        const center=(peaks[middle]+peaks[peaks.length-1-middle])/2;
        samples=samples.filter(s=>s.values[2]>=center/Math.SQRT2 && s.values[2]<=center*Math.SQRT2);
        if (samples.length*2<=peaks.length || row.at-(samples.at(-1)?.at??0)>5*60_000) return false;
      }
    }
    // Six independent, temporally separated model decisions, across at least
    // one minute. Short duplicate bursts cannot establish a normal envelope.
    if (samples.length < 6 || samples.at(-1)!.at-samples[0].at < 60_000 ||
        new Set(samples.map(s=>Math.floor(s.at/10_000))).size < 6) return false;
    for (let i=0;i<row.values.length;i++) {
      const column = samples.map(s=>s.values[i]);
      const lo = Math.min(...column), hi = Math.max(...column);
      // Never extrapolate. Require a narrow range, even after a reviewed
      // spike. The sample count of a timing interval has its own tighter cap.
      if (!(lo > 0 && hi <= lo*(i === 0 && row.values.length > 1 ? 1.05 : 2) &&
            row.values[i] >= lo && row.values[i] <= hi)) return false;
    }
    // A new combination of simultaneous highs merits fresh analysis too.
    if (row.values.length > 1) {
      const largest = row.values.map((_,i)=>Math.max(...samples.map(s=>s.values[i])));
      const pressure = (v:number[])=>v[1]/largest[1]+v[2]/largest[2]+v[3]/largest[3];
      if (pressure(row.values) > Math.max(...samples.map(s=>pressure(s.values)))) return false;
    }
    return true;
  }

  used(row: MetricObservation) {
    const state = this.entries.get(row.key);
    if (state && row.at > state.lastAt) {
      state.lastAt = row.at;
      state.reused++;
    }
  }
}

const histories = new WeakMap<object,AdaptiveNumeric>();
export function adaptiveNumeric(db: object) {
  let history = histories.get(db);
  if (!history) histories.set(db,history=new AdaptiveNumeric());
  return history;
}
