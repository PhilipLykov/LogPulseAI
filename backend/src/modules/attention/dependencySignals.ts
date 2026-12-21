import { measuredReturn, operationalImpact } from '../ingest/operationalImpact.js';
import { operationFact } from './operationFact.js';

export type DependencyRow = {
  id:string; system_id:string; log_source_id:string; host:string|null; source_ip:string|null;
  program:string|null; service:string|null; connector_id:string|null; timestamp:Date|string;
  message:string; trace_id:string|null; span_id:string|null; blocked:boolean;
};
export type DependencyHint = {
  depends_on:string; basis:'trace'|'target'|'host'; observations:number; first_seen:string;
  last_seen:string; client_refs:string[]; provider_refs:string[];
};

type Event = DependencyRow;
type Call = { row:Event; action:string; request?:string };
type Identity = { owners:Set<string>; reports:Event[] };
const time=(r:Event)=>+new Date(r.timestamp);
const order=(a:Event,b:Event)=>time(a)-time(b)||a.id.localeCompare(b.id);
const scope=(e:Event)=>JSON.stringify([e.system_id,e.log_source_id,e.connector_id,e.program,e.service,e.host,e.source_ip]);
const unusable=/(?:^|[\s.\/_@:+-])(?:test|testing|demo|example|simulated?|simulation|simulator|staging|sandbox|replay|fixture|mock|dry[-_]run|unknown|localhost|default|masked|redacted|none|null|undefined)(?:$|[\s.\/_@:+\[\]-])/i;
const known=(v:string|null)=>!!v&&v.trim()===v&&!unusable.test(v)&&!['-','0.0.0.0','::','::1'].includes(v)&&!/^127\./.test(v);
const credible=(r:Event)=>r.blocked===false&&!!r.log_source_id&&known(r.program)&&
  !/^\d+$/.test(r.program!)&&(known(r.host)||known(r.source_ip))&&
  [r.service,r.host,r.source_ip].every(v=>v==null||known(v));
const endpoint=(target:string)=>known(target)&&target.length<=128&&/^[a-z]/.test(target)&&
  target.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s));
const hex=(s:string|null,n:number):s is string=>!!s&&s.length===n&&/^[a-f0-9]+$/.test(s)&&
  new Set(s).size>=6&&!/^(.{1,8})\1+$/.test(s);
const requestId=(s:string)=>/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s)&&
  hex(s.replaceAll('-',''),32);
const traced=(row:Event)=>row.trace_id!=null||row.span_id!=null;
const series=(rows:Event[])=>new Set(rows.map(time)).size>=3&&time(rows.at(-1)!)-time(rows[0])>=120_000;
const refs=(rows:Event[])=>[rows[0].id,rows[Math.floor(rows.length/2)].id,rows.at(-1)!.id];

function append<T>(index:Map<string,T[]>,key:string,value:T) {
  const list=index.get(key)??[];
  list.push(value);
  index.set(key,list);
}

// Direction comes from an explicit operation target. A host is useful for
// detecting an alternative owner but cannot by itself establish a service.
// Count conflicting identities and trace records before filtering access,
// operator exclusions or already configured edges.
export function dependencySignals(system:string,rows:DependencyRow[],eligible:Set<string>):DependencyHint[] {
  if(!system||!eligible.size)return [];
  const ids=new Set<string>(), identities=new Map<string,Identity>();
  const calls=new Map<string,Call[]>(), traces=new Map<string,Event[]>();
  const requests=new Map<string,number>(), spans=new Map<string,number>();
  const invalid=new Set<string>();
  function claim(name:string,row:Event,report:boolean) {
    const key=name.toLowerCase();
    const identity=identities.get(key)??{owners:new Set<string>(),reports:[]};
    identity.owners.add(row.system_id);
    if(report) {
      if(name!==key||!credible(row))invalid.add(key);
      identity.reports.push(row);
    }
    identities.set(key,identity);
  }

  for(const row of rows) {
    if(!row.id||!row.system_id||ids.has(row.id)||!Number.isFinite(time(row))||typeof row.message!=='string')return [];
    ids.add(row.id);
    if(row.trace_id)append(traces,row.trace_id.toLowerCase(),row);
    if(row.span_id) {
      const span=row.span_id.toLowerCase();
      spans.set(span,(spans.get(span)??0)+1);
    }
    if(row.host)claim(row.host,row,false);
    if(row.service)claim(row.service,row,true);
    if(row.message.startsWith('{')&&row.message.includes('"available_replicas"')) {
      const resource=(operationalImpact(row.message,row.program)??measuredReturn(row.message,row.program))?.resource;
      if(resource&&resource!==row.service) {
        // A third party monitoring someone else's resource isn't its owner.
        if(row.service)invalid.add(row.service.toLowerCase());
        if(row.service||!resource.includes('.')||row.host!==resource)invalid.add(resource.toLowerCase());
        claim(resource,row,true);
      }
    }
    if(!(row.message.startsWith('{')||row.message.startsWith('- - {')))continue;
    // The decoder enforces the flat scalar contract, including all aliases,
    // duplicate keys and explicit final outcomes. Parse only accepted rows.
    const op=operationFact({message:row.message});
    if(op?.family!=='operation')continue;
    const obj=JSON.parse(row.message.replace(/^- - /,''));
    const request=obj.request_id??obj.requestId;
    if(request!=null){
      const id=String(request).toLowerCase();
      requests.set(id,(requests.get(id)??0)+1);
    }
    if(typeof obj.target!=='string')continue;
    const target=obj.target.toLowerCase();
    if(row.system_id!==system) {
      // A provider logging copies of its own client's operation does not
      // independently identify a receiving service.
      if(row.service?.toLowerCase()===target)invalid.add(target);
      continue;
    }
    if(obj.target!==target||!credible(row)||!operationFact(row))invalid.add(target);
    append(calls,target,{row,request,action:op.action});
  }

  const proposed=new Map<string,DependencyHint>(), ambiguous=new Set<string>();
  for(const [target,attempts] of calls) {
    const identity=identities.get(target);
    if(!endpoint(target)||invalid.has(target)||!identity||identity.owners.size!==1||attempts.length<3)continue;
    const [provider]=identity.owners;
    if(provider===system||!eligible.has(provider)||identity.reports.length<3)continue;
    const reports=identity.reports.sort(order), owner=reports[0];
    const client=attempts[0].row, isTrace=traced(client);
    if(client.log_source_id===owner.log_source_id||
       (!(client.host&&owner.host)&&!(client.source_ip&&owner.source_ip))||
       (client.host&&client.host.toLowerCase()===owner.host?.toLowerCase())||
       (client.source_ip&&client.source_ip===owner.source_ip)||
       reports.some(r=>scope(r)!==scope(owner))||
       attempts.some(({row,action,request})=>scope(row)!==scope(client)||action!==attempts[0].action||
         traced(row)!==isTrace||(request!=null||!isTrace)&&
         (typeof request!=='string'||!requestId(request)||requests.get(request)!==1)))continue;
    const clients=attempts.map(a=>a.row).sort(order);
    if(!series(clients)||new Set(clients.map(time)).size!==clients.length)continue;
    let witnesses:Event[];
    if(isTrace) {
      const knownReports=new Set(reports.map(r=>r.id));
      witnesses=[];
      for(const row of clients) {
        if(!hex(row.trace_id,32)||!hex(row.span_id,16)||spans.get(row.span_id)!==1)break;
        const pair=traces.get(row.trace_id);
        if(pair?.length!==2)break;
        const other=pair[0]===row?pair[1]:pair[0];
        if(!knownReports.has(other.id)||other.trace_id!==row.trace_id||
           !hex(other.span_id,16)||spans.get(other.span_id)!==1||
           time(row)<=time(other)||time(row)-time(other)>5000)break;
        witnesses.push(other);
      }
      if(witnesses.length!==clients.length||!series(witnesses)||
         witnesses.some((r,i)=>i>0&&time(r)<=time(witnesses[i-1])))continue;
    } else {
      // Without a distributed trace we can only infer repeated use of
      // an independently reporting service. Never claim request pairing.
      if(reports.some(traced))continue;
      witnesses=reports.filter(r=>time(r)>=time(clients[0])-60000&&time(r)<=time(clients.at(-1)!)+60000);
      if(!series(witnesses)||time(witnesses[0])>time(clients[0])+60000||
         time(witnesses.at(-1)!)<time(clients.at(-1)!)-60000)continue;
    }
    if(proposed.has(provider))ambiguous.add(provider);
    proposed.set(provider,{depends_on:provider,basis:isTrace?'trace':'target',observations:clients.length,
      first_seen:new Date(clients[0].timestamp).toISOString(),last_seen:new Date(clients.at(-1)!.timestamp).toISOString(),
      client_refs:refs(clients),provider_refs:refs(witnesses)});
  }
  return [...proposed.values()].filter(h=>!ambiguous.has(h.depends_on))
    .sort((a,b)=>a.depends_on.localeCompare(b.depends_on));
}
