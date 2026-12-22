import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import type { WindowEvidence } from '../../services/EventSource.js';

type Sample = WindowEvidence['examples'][number];
type Header = { system_id:string; from_ts:string; to_ts:string };
type Baseline = { end:string; duration:number; context:string; id:string; summary:string;
  counts:Map<string,number>; depth:number; expires:number };
export type MetaDelta = { previousCounts: (number | null)[]; previouslyVisible:number; used?:boolean };
export const metaStats = { meta_full:0, meta_delta:0, meta_repeat_rows:0, meta_delta_rows:0,
  meta_full_input:0, meta_delta_input:0, meta_saved_chars:0 };
const digest = (x:unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
// Sender indices H1 etc. are scoped to one prompt. Bind to the actual sender
// before masking, without making a stable host identifier part of any payload.
const senders = new WeakMap<Sample,string>();
export function bindMetaSender(row:Sample, raw:{ source_ip?:string; connector_id?:string; service?:string }) {
  if (row.sourceId && (row.host || raw.source_ip || raw.connector_id || raw.service)) {
    senders.set(row,digest([row.sourceId,row.host,raw.source_ip,raw.connector_id,raw.service]));
  }
  return row;
}

const MAX_SYSTEMS=128;
const baselines = new WeakMap<Knex,Map<string,Baseline>>();
export function prepareMetaStep(db:Knex, w:Header, context:unknown, rows:Sample[],
    predecessor?:{id:string; summary:string}, now=Date.now()) {
  const duration=Date.parse(w.to_ts)-Date.parse(w.from_ts);
  if (!(duration>0 && duration<=3600000) || !rows.length || rows.length>500 ||
      rows.some(r=>r.acknowledged || !senders.has(r) || !Number.isSafeInteger(r.count) || r.count<=0)) return;
  const signature=digest(context);
  const keys=rows.map(r=>digest([senders.get(r),r.program,r.severity,r.message,r.scores]));
  const counts=new Map(keys.map((key,i)=>[key,rows[i].count]));
  // Ambiguous repeated keys cannot identify an observation across windows.
  if (counts.size!==rows.length) return;
  let state=baselines.get(db);
  if (!state) baselines.set(db,state=new Map());
  const last=state.get(w.system_id);
  const eligible=last && predecessor && last.end===w.from_ts && duration===last.duration &&
    last.expires>now && last.depth<3 && last.id===predecessor.id &&
    last.context===signature && last.summary===digest(predecessor.summary);
  const delta:MetaDelta|undefined=eligible ? {
    previousCounts:keys.map(k=>last!.counts.get(k)??null), previouslyVisible:last!.counts.size,
  } : undefined;
  return {delta, publish(id:string,summary:string,input:number) {
    // Only called after the transaction with all six scores commits.
    if (delta?.used) {
      metaStats.meta_delta++;
      metaStats.meta_delta_rows+=rows.length;
      metaStats.meta_repeat_rows+=delta.previousCounts.filter(x=>x!==null).length;
      metaStats.meta_delta_input+=input;
    } else {
      metaStats.meta_full++;
      metaStats.meta_full_input+=input;
    }
    const current=state.get(w.system_id);
    if (current && current.end>=w.to_ts) return;
    state.delete(w.system_id);
    if (state.size>=MAX_SYSTEMS) state.delete(state.keys().next().value!);
    state.set(w.system_id,{ end:w.to_ts,duration,context:signature,id,summary:digest(summary),
      counts,depth:delta?.used ? last!.depth+1 : 0,expires:now+3_600_000 });
  }};
}
