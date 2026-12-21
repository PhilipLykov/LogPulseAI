import type {Knex} from 'knex';
import {dependencySignals,type DependencyHint,type DependencyRow} from './dependencySignals.js';
import {hostCandidate,hostPlan,hostingHint,type Sender,type Source} from './dependencyHost.js';
import type {Projection} from './correlation.js';
import {NORMAL_MATCH_SQL} from '../pipeline/normalBehavior.js';
import {VERIFIED_ASSESSMENT_SQL} from '../pipeline/normalSkip.js';

type Edge={system_id:string;depends_on:string};
type Review={
  system_id:string;as_of:string;from:string;
  status:'ready'|'partial'|'unsupported'|'unavailable';suggestions:DependencyHint[];
  shared:{system_id:string;first_seen:string;last_seen:string;observations:number}[];
};
type Mirrors=(trx:Knex,at:Date)=>Promise<Projection>;
const cap=4096;
const delay=120_000,lookback=2*3600_000;
const iso=(ms:number)=>new Date(ms).toISOString();

// Neither an existing path nor its reverse is a useful direct-link suggestion.
// The normal versioned config PUT remains the only way to accept a link.
export function eligibleProviders(system:string,pool:string[],edges:Edge[]){
  const result=new Set(pool);
  for(const reverse of [true,false]){
    const next=new Map<string,string[]>();
    for(const {system_id,depends_on} of edges){
      const [a,b]=reverse?[depends_on,system_id]:[system_id,depends_on];
      const list=next.get(a)??[];list.push(b);next.set(a,list);
    }
    const seen=new Set([system]);
    for(const node of seen){
      result.delete(node);
      for(const other of next.get(node)??[])seen.add(other);
    }
  }
  return result;
}

// Candidate predicates are constants. Apply the size limits before per-row
// checks. A blocked trace or alternative provider must remain visible as a veto.
const columns=`e.id,e.system_id,e.log_source_id,e.connector_id,e.host,e.program,e.source_ip,e.service,
  e.timestamp,e.received_at,e.scored_at,e.acknowledged_at,e.trace_id,e.span_id,
  CASE WHEN octet_length(e.message)<=4096 THEN e.message END message`;
async function assess(t:Knex,query:string,params:(string|string[])[]){
  const {rows}=await t.raw(`WITH candidates AS MATERIALIZED (${query} LIMIT ${cap+1}),
    valid AS MATERIALIZED (
      SELECT count(*)<=${cap} AND count(message)=count(*) AND sum(octet_length(message))<=4194304 ok
      FROM candidates
    ), rules AS MATERIALIZED (
      SELECT system_id,program_pattern,host_pattern,pattern_regex FROM normal_behavior_templates WHERE enabled
    )
    SELECT e.id,e.system_id,e.log_source_id,e.connector_id,e.host,e.program,e.source_ip,e.service,
      e.timestamp,e.trace_id,e.span_id,e.message,(
      l.id IS NULL OR coalesce(l.updated_at,l.created_at) IS NULL OR coalesce(l.updated_at,l.created_at)>e.timestamp OR
      e.received_at IS NULL OR e.received_at-e.timestamp NOT BETWEEN interval '-30 seconds' AND interval '90 seconds'
      OR e.acknowledged_at IS NOT NULL OR NOT ${VERIFIED_ASSESSMENT_SQL} OR
      e.timestamp<>date_trunc('milliseconds',e.timestamp) OR
      EXISTS (SELECT 1 FROM rules n WHERE (n.system_id=e.system_id OR n.system_id IS NULL) AND ${NORMAL_MATCH_SQL})
    ) AS blocked
    FROM candidates e LEFT JOIN log_sources l ON l.id=e.log_source_id AND l.system_id=e.system_id
    WHERE (SELECT ok FROM valid)
    UNION ALL SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,true
    FROM valid WHERE ok IS FALSE`,params);
  const events:DependencyRow[]=rows;
  if(events.some(e=>!e.id)||new Set(events.map(e=>e.id)).size!==events.length)return;
  return events;
}

function specific(selector:Source['selector']){
  return !!selector&&['host','source_ip','program','service'].some(k=>{
    const s=selector[k];
    return typeof s==='string'&&/^\^?[a-z0-9][a-z0-9_-]{1,}/i.test(s);
  });
}
type HistoryScope={providers:Set<string>;blocked:Set<string>;specificIds:Set<string>};
async function explore(t:Knex,result:Review,systems:string[],history?:HistoryScope){
  const {system_id:id,from}=result;
  const until=iso(Date.parse(result.as_of)-delay);
  const edges:Edge[]=await t('system_dependencies').select('system_id','depends_on').limit(5001);
  const sources:Source[]=await t('log_sources').select('id','system_id','selector','updated_at').limit(5001);
  if(edges.length>5000||sources.length>5000)return false;
  const eligible=history
    ?new Set(edges.filter(e=>e.system_id===id&&history.providers.has(e.depends_on)).map(e=>e.depends_on))
    :eligibleProviders(id,systems,edges);
  const specificIds=new Set(sources.filter(s=>specific(s.selector)).map(s=>s.id));
  if(history)history.specificIds=specificIds;
  if(!eligible.size||!sources.some(s=>s.system_id===id&&specificIds.has(s.id)))return true;
  const rows=await assess(t,`SELECT ${columns} FROM events e
    WHERE e.timestamp>=? AND e.timestamp<? AND (e.trace_id IS NOT NULL OR e.span_id IS NOT NULL
    OR e.service IS NOT NULL OR ((e.message LIKE '{%' OR e.message LIKE '- - {%') AND
    (strpos(e.message,'"target"')>0 OR strpos(e.message,'"available_replicas"')>0 OR
     strpos(e.message,'"request_id"')>0 OR strpos(e.message,'"requestId"')>0)))`,[from,until]);
  if(!rows)return false;
  for(const row of rows)if(!specificIds.has(row.log_source_id))row.blocked=true;
  if(history)for(const row of rows)if(row.blocked)history.blocked.add(row.system_id);
  const proposals=dependencySignals(id,rows,eligible);
  const app=hostCandidate(sources,id);
  if(!app&&!proposals.length)return true;
  // Check all identities before sampling the event links for host review.
  // A low-volume competing sender cannot disappear behind a busy service.
  const senders:Sender[]=(await t.raw(`
    SELECT DISTINCT system_id,log_source_id,host,source_ip,program,service,connector_id
    FROM events WHERE timestamp>=? AND timestamp<? LIMIT 2049`,[from,until])).rows;
  if(senders.length>2048)return false;
  const index=new Map(rows.map(r=>[r.id,r]));
  for(const hint of proposals){
    const request=index.get(hint.client_refs[0])!;
    const target=JSON.parse(request.message.replace(/^- - /,'')).target;
    if(senders.some(e=>e.host?.toLowerCase()===target&&e.system_id!==hint.depends_on))continue;
    result.suggestions.push(hint);
  }
  const plan=app&&hostPlan(id,sources,senders,eligible);
  if(!plan||result.suggestions.some(s=>s.depends_on===plan.owner))return true;
  // Sample at most one provider record per two minutes per program. Never
  // choose an alternative just because the representative was excluded.
  const witnesses=await assess(t,`
    (SELECT ${columns} FROM events e WHERE e.system_id=? AND e.timestamp>=? AND e.timestamp<?
      LIMIT ${cap+1})
    UNION ALL
    (SELECT DISTINCT ON (e.log_source_id,e.program,floor(extract(epoch FROM e.timestamp)/120)) ${columns}
      FROM events e WHERE e.system_id=? AND e.timestamp>=? AND e.timestamp<? AND
      (e.log_source_id=? OR (e.log_source_id=? AND e.program=ANY(?::text[])))
      ORDER BY e.log_source_id,e.program,floor(extract(epoch FROM e.timestamp)/120),e.timestamp,e.id)`,
    [id,from,until,plan.owner,from,until,plan.vm,plan.os,[...plan.base,...plan.runtime].map(s=>s.program!)]);
  if(!witnesses)return false;
  if(history)for(const row of witnesses)if(row.blocked)history.blocked.add(row.system_id);
  const host=hostingHint(plan,witnesses);
  if(host)result.suggestions.push(host);
  return true;
}

// Historical scans re-use the discovery predicates, but only test saved
// direct links. Never infer a link or count a missing log stream as absence.
// For a possible negative, inspect one deterministic receipt per quarter-hour
// on BOTH systems. Excluded rows cannot be replaced with convenient examples.
export async function savedEvidence(t:Knex,id:string,providers:string[],until:number){
  const result:Review={system_id:id,as_of:iso(until+delay),from:iso(until-lookback),
    status:'ready',suggestions:[],shared:[]};
  const scope:HistoryScope={providers:new Set(providers),blocked:new Set(),specificIds:new Set()};
  if(!await explore(t,result,[],scope))return;
  const positive=new Map(result.suggestions.map(h=>[h.depends_on,h]));
  const pending=providers.filter(p=>!positive.has(p));
  const active=new Set<string>(),continuous=new Set<string>();
  if(pending.length){
    const sample=await assess(t,`SELECT ${columns}
      FROM unnest(?::uuid[]) AS s(owner)
      CROSS JOIN generate_series(0,7) AS i(bucket)
      CROSS JOIN LATERAL (
        SELECT * FROM events
        WHERE system_id=s.owner
          AND timestamp>=?::timestamptz+i.bucket*interval '15 minutes'
          AND timestamp<?::timestamptz+(i.bucket+1)*interval '15 minutes'
        ORDER BY timestamp,id LIMIT 1
      ) e`,[[id,...pending],result.from,result.from]);
    if(!sample)return;
    const counts=new Map<string,number>();
    for(const row of sample){
      if(row.blocked||!scope.specificIds.has(row.log_source_id))continue;
      active.add(row.system_id);
      const count=(counts.get(row.system_id)??0)+1;
      counts.set(row.system_id,count);
      if(count===8&&!scope.blocked.has(row.system_id))continuous.add(row.system_id);
    }
  }
  return {positive,active,continuous};
}

// Isolated from scheduling and the notification path. The optional read
// uses the same snapshot as the observations it explains. No write access.
export async function dependencyReview(db:Knex,id:string,mirrors?:Mirrors):Promise<Review|undefined>{
  function init(at:Date):Review{
    return {system_id:id,as_of:at.toISOString(),from:iso(+at-delay-lookback),status:'ready',suggestions:[],shared:[]};
  }
  try{
    return await db.transaction(async t=>{
      await t.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      await t.raw("SET LOCAL statement_timeout='1800ms'");
      await t.raw("SET LOCAL lock_timeout='150ms'");
      const at=(await t.raw('SELECT now() AS stamp')).rows[0].stamp;
      const result=init(at);
      const systems:{id:string;event_source:string}[]=await t('monitored_systems').select('id','event_source').limit(5001);
      if(systems.length>5000)return {...result,status:'partial' as const};
      const selected=systems.find(s=>s.id===id);
      if(!selected)return;
      if(selected.event_source!=='postgresql')return {...result,status:'unsupported' as const};
      const pool=systems.filter(s=>s.event_source==='postgresql').map(s=>s.id);
      if(!await explore(t,result,pool))return {...result,suggestions:[],status:'partial' as const};
      if(mirrors){
        const projection=await mirrors(t,at);
        if(projection.correlation_status!=='ready')return {...result,suggestions:[],status:'partial' as const};
        for(const g of projection.groups){
          if(g.basis!=='mirror'||!g.systems.some(m=>m.system_id===id))continue;
          const other=g.systems.find(m=>m.system_id!==id)!;
          const existing=result.shared.find(s=>s.system_id===other.system_id);
          if(!existing)result.shared.push({system_id:other.system_id,observations:g.observations,first_seen:g.first_seen,last_seen:g.last_seen});
          else{
            existing.observations+=g.observations;
            if(g.first_seen<existing.first_seen)existing.first_seen=g.first_seen;
            if(g.last_seen>existing.last_seen)existing.last_seen=g.last_seen;
          }
        }
        result.suggestions=result.suggestions.filter(s=>!result.shared.some(m=>m.system_id===s.depends_on));
      }
      if(result.suggestions.length>12||result.shared.length>12)return {...result,suggestions:[],shared:[],status:'partial' as const};
      return result;
    });
  }catch{
    return {...init(new Date()),status:'unavailable'};
  }
}
