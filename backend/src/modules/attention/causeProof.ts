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
  root:string; children:string[]; first:number; last:number; observations:number; reason:string;
};
type Edge = {system_id:string; depends_on:string};
const time=(at:Date|string)=>new Date(at).getTime();
const unusable=/(?:^|[\s_.:@/+-])(?:test|simulation|simulated?|simulator|staging|fixture|example|dry-run|demo|replay|mock|unknown|none|masked|redacted|null|localhost)(?:$|[\s_.:@/+\[\]-])/i;
const named=(s?:string|null)=>!!s && s.trim()===s && !['-','0.0.0.0','::'].includes(s) && !unusable.test(s);
const verifiedTrace=(id:string|null|undefined,size:number)=>!!id && id.length===size &&
  /^[a-f0-9]+$/.test(id) && !/^([0-9a-f])\1+$/.test(id);
const scope=(e:CauseRow)=>JSON.stringify([e.log_source_id,e.program,e.service,e.connector_id,e.host,e.source_ip]);

// Use the whole direct graph, including edges to currently quiet systems.
// A cycle anywhere makes this snapshot unsuitable for attributing a cause.
function dependencies(edges:Edge[]) {
  const parents=new Map<string,Set<string>>(), degree=new Map<string,number>();
  for (const {system_id:client,depends_on:server} of edges) {
    if(!client||!server||client===server)return;
    const set=parents.get(client)??new Set<string>();
    if(set.has(server))return;
    set.add(server);parents.set(client,set);
    if(!degree.has(client))degree.set(client,0);
    degree.set(server,(degree.get(server)??0)+1);
  }
  const queue=[...degree.keys()].filter(k=>!degree.get(k));
  for(const client of queue)for(const server of parents.get(client)??[]) {
    const n=degree.get(server)!-1; degree.set(server,n);
    if(!n)queue.push(server);
  }
  if(queue.length===degree.size)return parents;
}

// A trace associates work, not blame. Bind every failed operation to a
// target explicitly named by the producer. Object IDs and names in prose
// cannot replace the target. operationFact validates the entire flat record.
function operation(e:CauseRow) {
  const op=operationFact(e);
  if(op?.family!=='operation')return;
  const target=JSON.parse(e.message.replace(/^- - /,'')).target;
  if(typeof target==='string'&&named(target))return {...op,target};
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
  const actions=new Map<string,CauseIncident[]>(), claimed=new Set<string>();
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
      if(claimed.has(ref))return [];
      claimed.add(ref);
    }
  }
  for(const i of incidents)if(i.parent_id && i.state!=='resolved' && ids.get(i.parent_id)?.system_id===i.system_id) {
    local.add(i.id);local.add(i.parent_id);
  }
  // A third record with the same trace can represent a fork, a retry or
  // an intermediate service. Don't choose the closest two in that case.
  const returns=new Map<string,number>();
  function recordReturn(system:string,target:string,at:number) {
    const key=JSON.stringify([system,target]);
    returns.set(key,Math.max(returns.get(key)??-Infinity,at));
  }
  for(const e of rows) {
    if(!e.id||byId.has(e.id)||!Number.isFinite(time(e.timestamp)))return [];
    byId.set(e.id,e);
    const trace=e.trace_id?.toLowerCase();
    if(trace)usage.set(trace,(usage.get(trace)??0)+1);
    if(actions.has(e.system_id)) {
      const back=measuredReturn(e.message,e.program)?.resource ??
        /^(?:- - )?(?:Service|Endpoint|Resource) ([\w.:/-]{1,128}) (?:is |changed state to )?(?:up|available|restored)\.?$/i.exec(e.message)?.[1];
      if(back)recordReturn(e.system_id,back,time(e.timestamp));
    }
    if(e.message.startsWith('{')||e.message.startsWith('- - {')) {
      const op=operation(e);
      if(op?.outcome==='success')recordReturn(e.system_id,op.target,time(e.timestamp));
    }
  }
  const returned=(system:string,resource:string,since:number)=>
    (returns.get(JSON.stringify([system,resource]))??-Infinity)>=since;

  function witnesses(i:CauseIncident) {
    if(i.state!=='open'||local.has(i.id)||i.data?.axis!==6||i.data.family||i.data.impact||
       i.data.started!=null||i.data.firstFinish!=null||i.evidence.length<2||i.evidence.length>8||
       (i.count!=null&&i.count!==i.evidence.length))return;
    const found:CauseRow[]=[], traces=new Set<string>(), spans=new Set<string>();
    for(const id of i.evidence) {
      const e=byId.get(id);
      if(!e||e.system_id!==i.system_id||!e.log_source_id||e.blocked||!validScore(e)||
         !named(e.program)||!(named(e.host)||named(e.source_ip))||
         [e.service,e.host,e.source_ip].some(v=>v&&unusable.test(v))||
         !verifiedTrace(e.trace_id,32)||!verifiedTrace(e.span_id,16)||
         traces.has(e.trace_id!)||spans.has(e.span_id!)||usage.get(e.trace_id!)!==2||
         (found.length && scope(e)!==scope(found[0])))return;
      traces.add(e.trace_id!);spans.add(e.span_id!);found.push(e);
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
       [...parents.get(system)??[]].some(p=>actions.has(p)))continue;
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
    const upstream=[...parents.get(i.system_id)??[]].filter(p=>actions.has(p));
    const root=upstream.length===1&&roots.get(upstream[0]);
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
  return [...groups.values()].filter(g=>{
    g.children.sort();
    return clients.get(g.root)?.size===g.children.length&&g.observations===ids.get(g.root)!.evidence.length;
  }).sort((a,b)=>a.root.localeCompare(b.root));
}
