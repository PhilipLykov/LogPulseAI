import { measuredReturn, operationalImpact } from '../ingest/operationalImpact.js';
import { operationFact } from './operationFact.js';

export type CauseRow = {
  id:string; system_id:string; log_source_id:string; program:string|null;
  host:string|null; source_ip:string|null; service:string|null; connector_id:string|null;
  timestamp:Date|string; message:string; score:number; trace_id?:string|null;
  span_id?:string|null; blocked?:boolean;
};
export type CauseIncident = {
  id:string; system_id:string; state:string; kind:string; level:string; parent_id:string|null;
  evidence:string[]; first_seen:Date|string; last_seen:Date|string; count?:number; resource?:string;
  data:{axis:number; strong:boolean; family?:string; impact?:string; started?:number; firstFinish?:number};
};
export type CauseProof = {
  root:string; children:string[]; first:number; last:number; observations:number; reason:string; support?:Record<string,string[]>;
};
type Edge = {
  system_id:string; depends_on:string;
  role?:'unspecified'|'required'|'optional'|'standby'; pool?:string|null;
};
const time=(at:Date|string)=>new Date(at).getTime();
const unusable=/(?:^|[\s_.:@/+-])(?:test|simulation|simulated?|simulator|staging|fixture|example|dry-run|demo|replay|mock|unknown|none|masked|redacted|null|localhost)(?:$|[\s_.:@/+\[\]-])/i;
const named=(s?:string|null)=>!!s && s.trim()===s && !['-','0.0.0.0','::'].includes(s) && !unusable.test(s);
const verifiedTrace=(id:string|null|undefined,size:number)=>!!id && id.length===size &&
  /^[a-f0-9]+$/.test(id) && !/^([0-9a-f])\1+$/.test(id);
const scope=(e:CauseRow)=>JSON.stringify([e.log_source_id,e.program,e.service,e.connector_id,e.host,e.source_ip]);

// Use the whole direct graph, including edges to currently quiet systems.
// A cycle anywhere makes this snapshot unsuitable for attributing a cause.
function dependencies(edges:Edge[]) {
  // Keep every edge for cycle and competing-action checks. Only the
  // boolean value controls whether an edge can support attribution.
  const parents=new Map<string,Map<string,boolean>>(), degree=new Map<string,number>();
  const pools=new Map<string,{required:number;standby:number}>();
  for (const {system_id:client,depends_on:server,role='unspecified',pool} of edges) {
    if(!client||!server||client===server)return;
    const links=parents.get(client)??new Map<string,boolean>();
    if(links.has(server))return;
    if(pool!=null) {
      if(typeof pool!=='string'||!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(pool)||
         (role!=='required'&&role!=='standby'))return;
      const key=JSON.stringify([client,pool]);
      const counts=pools.get(key)??{required:0,standby:0};
      counts[role]++;
      pools.set(key,counts);
    } else if(role!=='unspecified'&&role!=='required'&&role!=='optional')return;
    // A failed call to one member cannot establish that fallback failed.
    links.set(server,pool==null&&role!=='optional');
    parents.set(client,links);
    if(!degree.has(client))degree.set(client,0);
    degree.set(server,(degree.get(server)??0)+1);
  }
  for(const {required,standby} of pools.values())if(required!==1||!standby)return;
  const queue=[...degree.keys()].filter(k=>!degree.get(k));
  for(const client of queue)for(const server of parents.get(client)?.keys()??[]) {
    const n=degree.get(server)!-1; degree.set(server,n);
    if(!n)queue.push(server);
  }
  if(queue.length===degree.size)return parents;
}

// A trace associates work, not blame. Bind every failed operation to a
// target explicitly named by the producer. Object IDs and names in prose
// cannot replace the target. operationFact validates the entire flat record.
const qualified=(name:string)=>name.length<=90&&/^[a-z]/.test(name)&&name.split('.').length>=3&&
  name.split('.').every(part=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
const requestId=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function operation(e:CauseRow) {
  const op=operationFact(e);
  if(op?.family!=='operation')return;
  const {target,request_id}=JSON.parse(e.message.replace(/^- - /,''));
  const uuid=typeof request_id==='string'&&requestId.test(request_id)?request_id:undefined;
  if(typeof target==='string'&&named(target))return {...op,target,uuid};
}

type Pair = {row:CauseRow; target:string; at:number};
type Root = {incident:CauseIncident; traces:Map<string,Pair>; target:string};
const ROOT_KINDS=new Set(['service_unavailable','quorum_lost']);
const validScore=(e:CauseRow)=>Number.isFinite(e.score)&&e.score>=0&&e.score<=1;

// Caller supplies the complete bounded context for the chosen systems.
// Missing endpoints of an incident's evidence interval fail closed.
export function causeProofs(incidents:CauseIncident[], rows:CauseRow[], edges:Edge[]):CauseProof[] {
  if(!edges.length || !incidents.length || !rows.length)return [];
  const parents=dependencies(edges);
  if(!parents?.size)return [];
  const byId=new Map<string,CauseRow>(), usage=new Map<string,number>();
  const actions=new Map<string,CauseIncident[]>(),claimed=new Set<string>(),ambiguous=new Set<string>();
  const local=new Set<string>(),ids=new Map<string,CauseIncident>();
  for(const i of incidents) {
    if(!i.id || ids.has(i.id))return [];
    ids.set(i.id,i);
    if(i.state==='resolved')continue;
    if(i.level==='action') {
      const list=actions.get(i.system_id)??[];
      list.push(i);actions.set(i.system_id,list);
    }
    for(const ref of i.evidence) {
      // Shared ownership disqualifies these witnesses only. Two unrelated
      // incidents may legitimately cite the same log line on different axes.
      if(claimed.has(ref))ambiguous.add(ref);
      claimed.add(ref);
    }
  }
  for(const i of incidents)if(i.parent_id && i.state!=='resolved' && ids.get(i.parent_id)?.system_id===i.system_id) {
    local.add(i.id);local.add(i.parent_id);
  }
  // A third record with the same trace can represent a fork, a retry or
  // an intermediate service. Don't choose the closest two in that case.
  const measurements=new Map<string,number>(),symptoms=new Map<string,number>(),requestCount=new Map<string,number>();
  type Call={row:CauseRow;op:NonNullable<ReturnType<typeof operation>>};
  const operations=new Map<string,Call[]>();
  const returns=new Map<string,number>();
  function recordReturn(system:string,target:string,at:number) {
    const key=JSON.stringify([system,target.toLowerCase()]);
    returns.set(key,Math.max(returns.get(key)??-Infinity,at));
  }
  for(const e of rows) {
    if(!e.id||byId.has(e.id)||!Number.isFinite(time(e.timestamp)))return [];
    byId.set(e.id,e);
    const trace=e.trace_id?.toLowerCase();
    if(trace)usage.set(trace,(usage.get(trace)??0)+1);
    const symptom=/^Endpoint ([a-zA-Z0-9.-]+) is unavailable$/i.exec(e.message);
    if(symptom) {
      const key=JSON.stringify([e.system_id,symptom[1].toLowerCase()]);
      symptoms.set(key,(symptoms.get(key)??0)+1);
    }
    if(e.message.startsWith('{')&&e.message.includes('"available_replicas"')) {
      const target=(operationalImpact(e.message,e.program)??measuredReturn(e.message,e.program))?.resource?.toLowerCase();
      if(target)measurements.set(target,(measurements.get(target)??0)+1);
    }
    if(actions.has(e.system_id)||parents.has(e.system_id)) {
      const back=measuredReturn(e.message,e.program)?.resource ??
        /^(?:- - )?(?:Service|Endpoint|Resource) ([\w.:/-]{1,128}) (?:is |changed state to )?(?:up|available|restored)\.?$/i.exec(e.message)?.[1];
      if(back)recordReturn(e.system_id,back,time(e.timestamp));
    }
    if(e.message.startsWith('{')||e.message.startsWith('- - {')) {
      const op=operation(e);
      if(op) {
        const key=JSON.stringify([e.system_id,op.target.toLowerCase()]);
        const calls=operations.get(key)??[];
        calls.push({row:e,op});operations.set(key,calls);
        if(op.uuid)requestCount.set(op.uuid,(requestCount.get(op.uuid)??0)+1);
      }
      if(op?.outcome==='success')recordReturn(e.system_id,op.target,time(e.timestamp));
    }
  }
  const returned=(system:string,resource:string,since:number)=>
    (returns.get(JSON.stringify([system,resource.toLowerCase()]))??-Infinity)>=since;

  function witnesses(i:CauseIncident,traced=true) {
    if(i.state!=='open'||local.has(i.id)||i.data?.axis!==6||i.data.family||i.data.impact||
       i.data.started!=null||i.data.firstFinish!=null||i.evidence.length<2||i.evidence.length>8||
       (i.count!=null&&i.count!==i.evidence.length))return;
    const found:CauseRow[]=[], traces=new Set<string>(), spans=new Set<string>();
    for(const id of i.evidence) {
      const e=byId.get(id);
      if(!e||ambiguous.has(id)||e.system_id!==i.system_id||!e.log_source_id||e.blocked||!validScore(e)||
         !named(e.program)||!(named(e.host)||named(e.source_ip))||
         [e.service,e.host,e.source_ip].some(v=>v&&unusable.test(v))||
         (found.length && scope(e)!==scope(found[0])))return;
      if(traced) {
        if(!verifiedTrace(e.trace_id,32)||!verifiedTrace(e.span_id,16)||
           traces.has(e.trace_id!)||spans.has(e.span_id!)||usage.get(e.trace_id!)!==2)return;
        traces.add(e.trace_id!);spans.add(e.span_id!);
      } else if(e.trace_id!=null||e.span_id!=null)return;
      found.push(e);
    }
    const at=found.map(e=>time(e.timestamp));
    if(Math.min(...at)!==time(i.first_seen)||Math.max(...at)!==time(i.last_seen)||
       Math.max(...at)-Math.min(...at)<1000||Math.max(...at)-Math.min(...at)>900000)return;
    return found;
  }

  const roots=new Map<string,Root>();
  for(const [system,list] of actions) {
    const i=list[0];
    if(list.length!==1||!ROOT_KINDS.has(i.kind)||i.data?.strong!==true||i.parent_id||
       [...parents.get(system)?.keys()??[]].some(p=>actions.has(p)))continue;
    const found=witnesses(i);
    if(!found)continue;
    const traces=new Map<string,Pair>();
    let target:string|undefined;
    for(const row of found) {
      const loss=operationalImpact(row.message,row.program);
      if(!loss?.resource||!named(loss.resource)||loss.kind!==i.kind||row.score<.8||
         (i.resource!=null&&loss.resource!==i.resource)||(target&&target!==loss.resource))break;
      target=loss.resource;
      traces.set(row.trace_id!,{row,target,at:time(row.timestamp)});
    }
    if(target&&traces.size===found.length&&!returned(system,target,time(i.first_seen)))
      roots.set(system,{incident:i,traces,target});
  }

  const groups=new Map<string,CauseProof>();
  const clients=new Map<string,Set<string>>();
  for(const i of incidents) {
    if(i.level!=='review'||i.kind!=='check'||i.data?.strong!==false||actions.has(i.system_id))continue;
    const providers=parents.get(i.system_id);
    if(!providers)continue;
    const upstream=[...providers.keys()].filter(p=>actions.has(p));
    if(upstream.length!==1||!providers.get(upstream[0]))continue;
    const root=roots.get(upstream[0]);
    if(!root||(i.parent_id&&i.parent_id!==root.incident.id))continue;
    const found=witnesses(i);
    if(!found)continue;
    const requests=new Set<string>(), matches:Pair[]=[];
    let action:string|undefined;
    for(const row of found) {
      const match=root.traces.get(row.trace_id!),op=operation(row);
      if(!match||!op||op.outcome!=='failure'||op.target!==match.target||
         (match.row.service&&row.service ? match.row.service.toLowerCase()===row.service.toLowerCase() :
           match.row.host&&row.host ? match.row.host.toLowerCase()===row.host.toLowerCase() :
             !match.row.source_ip||!row.source_ip||match.row.source_ip===row.source_ip)||
         match.row.span_id===row.span_id||match.row.log_source_id===row.log_source_id||
         row.score<Math.fround(.65)||row.score>=.8||
         time(row.timestamp)<=match.at||time(row.timestamp)-match.at>5000||
         (action&&op.action!==action)||(op.request&&requests.has(op.request)))break;
      action=op.action;
      if(op.request)requests.add(op.request);
      matches.push(match);
    }
    if(matches.length!==found.length)continue;
    const first=Math.min(...matches.map(m=>m.at));
    if(Math.max(...matches.map(m=>m.at))-first<1000||returned(i.system_id,root.target,first))continue;
    const id=root.incident.id;
    const g=groups.get(id)??{root:id,children:[],first,last:time(i.last_seen),observations:0,
      reason:'A declared dependency lost availability before calls to that exact target failed in separate traces. Check the upstream service.'};
    g.children.push(i.id);g.first=Math.min(g.first,first);g.last=Math.max(g.last,time(i.last_seen));
    g.observations+=matches.length;
    groups.set(id,g);
    const children=clients.get(id)??new Set<string>();
    children.add(i.system_id);clients.set(id,children);
  }

  // With no traces, a client-side outage report alone might describe a
  // network path. Demand a measured outage at that exact provider AND
  // separate failed work from the same caller, inside the measured interval.
  const namedGroups=new Map<string,CauseProof>();
  const namedRoots=new Map<string,{incident:CauseIncident;row:CauseRow;first:number;last:number}>();
  for(const [system,list] of actions) {
    const i=list[0],target=i.resource;
    if(list.length!==1||i.kind!=='service_unavailable'||i.parent_id||i.data?.strong!==true||
       !target||!named(target)||!qualified(target)||parents.has(system))continue;
    const found=witnesses(i,false);
    if(!found||measurements.get(target)!==found.length)continue;
    const first=time(i.first_seen),last=time(i.last_seen),row=found[0];
    if((row.service!==target&&row.host!==target)||!named(row.host)||returned(system,target,first)||
       last-first<30000||last-first>180000)continue;
    let shape:string|undefined,prev=first;
    if(!found.sort((a,b)=>time(a.timestamp)-time(b.timestamp)).every(e=>{
      if(e.score<.8||!e.message.startsWith('{')||time(e.timestamp)-prev>90000)return false;
      const loss=operationalImpact(e.message,e.program);
      if(loss?.resource!==target||loss.kind!=='service_unavailable')return false;
      const {available_replicas,required_replicas,total_replicas}=JSON.parse(e.message);
      shape??=JSON.stringify([required_replicas,total_replicas]);
      prev=time(e.timestamp);
      return available_replicas===0&&shape===JSON.stringify([required_replicas,total_replicas]);
    })||new Set(found.map(e=>time(e.timestamp))).size!==found.length)continue;
    namedRoots.set(system,{incident:i,row,first,last});
  }
  for(const i of incidents) {
    const providers=parents.get(i.system_id);
    if(providers?.size!==1||i.level!=='review'||i.kind!=='availability'||i.parent_id||
       i.data?.strong!==false||actions.has(i.system_id))continue;
    const [upstream]=providers.keys();
    if(!providers.get(upstream))continue;
    const root=namedRoots.get(upstream);
    const target=root?.incident.resource;
    if(!root||!target||i.resource!==target||returned(i.system_id,target,root.first)||
       time(i.first_seen)<=root.first||time(i.last_seen)>=root.last||time(i.last_seen)-time(i.first_seen)<15000)continue;
    const found=witnesses(i,false);
    if(!found||found.length>4||symptoms.get(JSON.stringify([i.system_id,target]))!==found.length)continue;
    const sender=found[0],provider=root.row;
    if(!named(sender.host)||sender.host!.toLowerCase()===provider.host!.toLowerCase()||
       sender.host!.toLowerCase()===target||sender.service?.toLowerCase()===target||
       (sender.service&&sender.service.toLowerCase()===provider.service?.toLowerCase())||
       (sender.source_ip&&sender.source_ip===provider.source_ip)||sender.log_source_id===provider.log_source_id||
       found.some(e=>e.score<Math.fround(.65)||e.score>=.8||e.message!=='Endpoint '+target+' is unavailable'))continue;
    const calls=operations.get(JSON.stringify([i.system_id,target]));
    if(!calls||calls.length!==found.length)continue;
    const support:string[]=[];
    let action:string|undefined;
    for(const event of found) {
      const near=calls.filter(c=>Math.abs(time(c.row.timestamp)-time(event.timestamp))<=5000);
      if(near.length!==1)break;
      const {row,op}=near[0];
      if(op.outcome!=='failure'||!op.request||!op.uuid||requestCount.get(op.uuid)!==1||
         (action&&op.action!==action)||scope(row)!==scope(sender)||claimed.has(row.id)||
         row.blocked||row.trace_id!=null||row.span_id!=null||!validScore(row)||
         row.score<Math.fround(.35)||row.score>=Math.fround(.65)||
         time(row.timestamp)<=root.first||time(row.timestamp)>=root.last||support.includes(row.id))break;
      action=op.action;
      support.push(row.id);
    }
    if(support.length!==found.length)continue;
    const id=root.incident.id;
    const g:CauseProof=namedGroups.get(id)??{root:id,children:[],first:root.first,last:root.last,
      observations:0,support:{},reason:'The provider measured zero available replicas before and after independent failed calls. The client also reported that exact endpoint unavailable. Check the provider first.'};
    g.children.push(i.id);
    g.observations+=support.length;
    g.support![i.id]=support;
    namedGroups.set(id,g);
  }
  for(const g of namedGroups.values())g.children.sort();
  return [...groups.values()].filter(g=>{
    g.children.sort();
    return clients.get(g.root)?.size===g.children.length&&g.observations===ids.get(g.root)!.evidence.length;
  }).concat([...namedGroups.values()]).sort((a,b)=>a.root.localeCompare(b.root));
}
