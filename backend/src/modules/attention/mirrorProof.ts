import { createHash } from 'node:crypto';
import { operationFact, type OperationFact } from './operationFact.js';

export type MirrorRow = {
  id:string; system_id:string; log_source_id:string; program:string|null;
  host:string|null; source_ip:string|null; service:string|null; connector_id:string|null;
  timestamp:Date|string; message:string; score:number; trace_id?:string|null; span_id?:string|null;
  blocked?:boolean;
};
export type MirrorProof = {
  key:string; family:string; status?:number; first:number; last:number; observations:number;
  systems:{system_id:string;ids:string[]}[];
};

const digest=(...parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const nonLive=/(?:^|[\s_.@/+:~-])(?:example|demo|test|replay|mock|simulated?|simulation|simulator|dry[-_]run)(?:[\s_.@/+:~-]|$)/i;
const missing=/^(?:-|unknown|localhost|0\.0\.0\.0|::|null|none|undefined|filtered|redacted|masked|hidden|n\/a)$/i;
const known=(v?:string|null):v is string=>typeof v==='string'&&!!v&&v===v.trim()&&!missing.test(v)&&!nonLive.test(v);
const uuid=/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const opaque=(v:unknown):v is string=>typeof v==='string' && known(v) && !/^0+$/.test(v.replace(/-/g,'')) &&
  (uuid.test(v) || /^[a-z\d_:@./+-]{16,255}$/i.test(v) && /[a-z]/i.test(v) && /\d/.test(v) && new Set(v).size>=6);

// A scope can have one identified emitter per system. A new emitter, service
// or connector inside this interval needs a fresh, unambiguous comparison.
function sender(r:MirrorRow) {
  const program=r.program?.replace(/\[\d+\]$/,'');
  if(!known(r.system_id)||!known(r.log_source_id)||!known(program)||/^\d+$/.test(program)||
    !known(r.host)&&!known(r.source_ip)||[r.host,r.source_ip,r.service].some(v=>v&&nonLive.test(v)))return;
  return digest(r.system_id,r.log_source_id,r.connector_id,r.service,r.host,r.source_ip,program);
}

type Detail={status?:number; object?:string; request?:string; signature:string};
// operationFact already checked the grammar. Compare the original item and
// status as well: a normalized HTTP route alone drops both. Only gateway
// envelopes have comparable fields here. Access log successes still veto.
function detail(message:string,op:OperationFact):Detail|undefined {
  const text=message.replace(/^- - /,'');
  if(op.family==='operation') {
    const obj=JSON.parse(text);
    const object=obj.object_id??obj.resource_id??obj.item_id??obj.target;
    const request=obj.request_id??obj.requestId;
    if([object,request].some(v=>typeof v==='string'&&nonLive.test(v)))return;
    // The original field names distinguish target-only, item and resource
    // namespaces. Key order is irrelevant. No arbitrary additional fields.
    return {object,request,signature:digest(Object.keys(obj).sort().map(k=>[k,obj[k]]))};
  }
  const prefix='Gateway request failed ';
  if(op.family!=='http'||!text.startsWith(prefix))return;
  const body=text.slice(prefix.length);
  const kv=/^http_status=(5\d\d) method=([A-Z]+) path=(\S+)(?: reason=(.+))?$/.exec(body);
  const obj=kv?{status:kv[1],method:kv[2],path:kv[3],reason:kv[4]}:JSON.parse(body);
  const status=Number(obj.status??obj.http_status??obj.statusCode);
  const leaf=obj.path.slice(obj.path.lastIndexOf('/')+1);
  const request=obj.request_id??obj.requestId;
  if(request&&nonLive.test(request))return;
  return {status,object:uuid.test(leaf)?leaf:undefined,request,
    signature:digest(status,obj.method,obj.path,request,obj.reason,obj.duration_ms??obj.durationMs)};
}

type Entry={at:number; object?:string; request?:string; ids:string[]};
type Stream={system:string; source:string; service:string|null; entries:Map<string,Entry>};
type Series={family:string; status?:number; veto:boolean; streams:Map<string,Stream>; requests:Map<string,string>};

function record(s:Series,r:MirrorRow,op:OperationFact) {
  const owner=sender(r);
  const at=+new Date(r.timestamp);
  if(!owner||!Number.isFinite(at)||op.outcome!=='failure'||r.blocked||
    !Number.isFinite(r.score)||Math.fround(r.score)<Math.fround(.35)||r.score>1||
    (r.trace_id!=null&&!known(r.trace_id))||(r.span_id!=null&&!known(r.span_id)))return false;
  const d=detail(r.message,op);
  if(!d||(!opaque(d.object)&&!opaque(d.request))||s.status!==undefined&&s.status!==d.status)return false;
  s.status=d.status;
  // Preserve sub-millisecond precision if the caller supplied SQL text.
  // Two observations inside a single millisecond never add a time witness.
  const fraction=typeof r.timestamp==='string'?/\.(\d{4,})/.exec(r.timestamp)?.[1]:'';
  const token=digest(at,fraction?.slice(3).replace(/0+$/,'')??'',d.signature,r.trace_id,r.span_id);
  if(op.request) {
    const old=s.requests.get(op.request);
    if(old&&old!==token)return false;
    s.requests.set(op.request,token);
  }
  let stream=s.streams.get(owner);
  if(!stream) {
    if(s.streams.size>=2)return false;
    stream={system:r.system_id,source:r.log_source_id,service:r.service,entries:new Map()};
    s.streams.set(owner,stream);
  }
  const entry=stream.entries.get(token);
  if(entry)entry.ids.push(r.id);
  else stream.entries.set(token,{at,object:d.object,request:d.request,ids:[r.id]});
  return true;
}

// A burst of many objects followed by retries of just one object is
// insufficient. Build a conservative three-item witness in time order.
function independent(entries:Entry[],field:'object'|'request') {
  const points:{at:number; key:string}[]=[];
  for(const e of entries) {
    const id=e[field];
    if(opaque(id))points.push({at:e.at,key:uuid.test(id)?id.toLowerCase():id});
  }
  // Three distinct candidate IDs at each extreme suffice: at most two
  // are disqualified by the middle point and the opposite endpoint.
  const edge=(step:1|-1)=>{
    const choices=new Map<string,number>();
    for(let i=step===1?0:points.length-1;points[i]&&choices.size<3;i+=step) {
      const {key,at}=points[i];
      if(!choices.has(key))choices.set(key,at);
    }
    return choices;
  };
  const early=edge(1),late=edge(-1);
  if(early.size<3)return false;
  for(const [left,first] of early)for(const [right,last] of late) {
    if(left===right||last-first<30000)continue;
    if(points.some(p=>first<p.at&&p.at<last&&p.key!==left&&p.key!==right))return true;
  }
  return false;
}

// No pairwise similarity graph. Require an exact two-way match of the full
// observation sets, including time, subject, status and any request/trace.
// Multiple deliveries of an observation retain all IDs but contribute once.
function prove(action:string,s:Series):MirrorProof|undefined {
  if(s.veto||s.streams.size!==2)return;
  const keys=Array.from(s.streams.keys()).sort();
  const [a,b]=keys.map(k=>s.streams.get(k)!);
  if(a.system===b.system||a.source===b.source||a.service!==b.service||
     a.entries.size<3||a.entries.size!==b.entries.size)return;
  for(const token of a.entries.keys())if(!b.entries.has(token))return;
  const ordered=Array.from(a.entries.keys()).sort((x,y)=>a.entries.get(x)!.at-a.entries.get(y)!.at||x.localeCompare(y));
  const entries=ordered.map(k=>a.entries.get(k)!);
  if(!independent(entries,'object')&&!independent(entries,'request'))return;
  const first=entries[0].at,last=entries.at(-1)!.at;
  return {key:digest('mirror-v1',keys,s.family,action,s.status),family:s.family,
    ...(s.status==null?{}:{status:s.status}),first,last,observations:ordered.length,
    systems:[a,b].map(v=>({system_id:v.system,ids:ordered.flatMap(k=>v.entries.get(k)!.ids.sort())}))};
}

/** Compare the same complete event-time interval on both sides. A mirror
 * proves shared observations only. It supplies no causal or recovery edge. */
export function mirrorProofs(rows:MirrorRow[]):MirrorProof[] {
  const all=new Map<string,Series>(),seen=new Set<string>();
  for(const r of rows) {
    if(!r.id||seen.has(r.id))return [];
    seen.add(r.id);
    // Decode even for a blocked or simulated emitter. A conflicting result
    // must not vanish from an otherwise attractive match.
    const op=operationFact({message:r.message});
    if(!op||(op.family!=='http'&&op.family!=='operation'))continue;
    let s=all.get(op.action);
    if(!s) {
      s={family:op.family,veto:false,streams:new Map(),requests:new Map()};
      all.set(op.action,s);
    }
    if(!s.veto&&!record(s,r,op))s.veto=true;
  }
  const proofs:MirrorProof[]=[];
  for(const [action,s] of all) {
    const proof=prove(action,s);
    if(proof)proofs.push(proof);
  }
  return proofs.sort((a,b)=>a.key.localeCompare(b.key));
}
