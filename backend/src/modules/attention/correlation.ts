import {configuredEdges,decisionFor,type Assignment} from './topologyRoles.js';
import type {Knex} from 'knex';
import {v5 as uuid} from 'uuid';
import {causeProofs, type CauseIncident} from './causeProof.js';
import {mirrorProofs, type MirrorRow} from './mirrorProof.js';
import {NORMAL_MATCH_SQL} from '../pipeline/normalBehavior.js';
import {VERIFIED_ASSESSMENT_SQL} from '../pipeline/normalSkip.js';

type Edge={system_id:string;depends_on:string}&Partial<Assignment>;
type Owner={system_id:string;incident_ids:string[];evidence:string[];role:'cause'|'affected'|'observer'};
export type IncidentGroup={
  id:string;basis:'mirror'|'dependency';confirmed?:boolean;http_status?:number;cause_system_id:string|null;
  first_seen:string;last_seen:string;observations:number;reason:string;systems:Owner[];
};
export type Projection={groups:IncidentGroup[];correlation_status:'ready'|'partial'|'unavailable'};
type Anchor={system_id:string;refs:string[]};
const keyspace='edcfb757-9ded-485b-a4ad-7e2062b0492d';
const limit=4096;
const iso=(ms:number)=>new Date(ms).toISOString();
const empty=(status:Projection['correlation_status']='ready'):Projection=>({groups:[],correlation_status:status});

// Groups never become event owners. A card participates only when its
// entire retained evidence belongs to that proof and to that one owner.
export function projectGroups(incidents:CauseIncident[],rows:MirrorRow[],edges:Edge[],
                              anchors:Anchor[],cutoff:number):IncidentGroup[] {
  const byId=new Map(incidents.map(i=>[i.id,i]));
  const linked=new Set(incidents.flatMap(i=>i.parent_id?[i.parent_id]:[]));
  const owners=new Map<string,CauseIncident[]>();
  for(const i of incidents)for(const id of i.evidence){
    const list=owners.get(id)??[];
    list.push(i);owners.set(id,list);
  }
  const proposed:IncidentGroup[]=[];
  const active=incidents.filter(i=>i.state!=='resolved');
  for(const p of causeProofs(active,rows,edges)){
    const head=byId.get(p.root);
    if(!head)continue;
    const members=new Map<string,Owner>();
    for(const id of [p.root,...p.children]){
      const i=byId.get(id);
      const support=p.support?.[id]??[];
      if(!i || support.some(e=>owners.has(e)) || i.parent_id || linked.has(id) || i.state!=='open' ||
         !i.evidence.length || i.evidence.some(e=>owners.get(e)?.length!==1)) {
        members.clear();break;
      }
      const member:Owner=members.get(i.system_id)??{system_id:i.system_id,incident_ids:[],evidence:[],
        role:id===p.root?'cause':'affected'};
      member.incident_ids.push(i.id);
      member.evidence.push(...i.evidence,...support);
      members.set(i.system_id,member);
    }
    if(members.size<2)continue;
    proposed.push({id:uuid('cause:'+head.id,keyspace),basis:'dependency',cause_system_id:head.system_id,
      reason:p.reason,first_seen:iso(p.first),last_seen:iso(p.last),observations:p.observations,
      systems:[...members.values()].map(m=>({...m,evidence:m.evidence.slice(-8)}))});
  }

  // An identical observation from a second collector is not evidence
  // of propagation. Require two independently assessed review streams.
  const anchorsBySystem=new Map<string,Set<string>>();
  for(const a of anchors){
    const refs=anchorsBySystem.get(a.system_id)??new Set<string>();
    for(const id of a.refs)refs.add(id);
    anchorsBySystem.set(a.system_id,refs);
  }
  for(const p of mirrorProofs(rows.filter(r=>+new Date(r.timestamp)<cutoff))){
    if(p.last<cutoff-300_000)continue;
    const members:Owner[]=[];
    for(const s of p.systems){
      const ids=new Set(s.ids);
      const cards=[...new Set(s.ids.flatMap(id=>owners.get(id)??[]))];
      if(cards.some(i=>i.system_id!==s.system_id||i.state!=='open'||i.level!=='review'||
          i.kind!=='check'||i.parent_id||linked.has(i.id)||i.data?.axis!==6||i.data?.strong!==false||i.data?.family||i.count!==i.evidence.length||
          +new Date(i.first_seen)<p.first || +new Date(i.last_seen)>p.last ||
          i.evidence.some(e=>!ids.has(e)||owners.get(e)?.length!==1)))break;
      if(!cards.length && !s.ids.some(id=>anchorsBySystem.get(s.system_id)?.has(id)))break;
      members.push({system_id:s.system_id,role:'observer',incident_ids:cards.map(i=>i.id).sort(),
        evidence:s.ids.slice(-8)});
    }
    if(members.length!==2)continue;
    const label=p.family==='http'&&p.status?'HTTP '+p.status:'Operation failed';
    proposed.push({id:uuid('mirror:'+p.key,keyspace),basis:'mirror',cause_system_id:null,
      ...(p.status?{http_status:p.status}:{}),
      reason:label+'. Both sources report the same failures at the same times for matching items or requests. The fault location is unknown.',
      first_seen:iso(p.first),last_seen:iso(p.last),observations:p.observations,systems:members});
  }
  // Ambiguity is symmetric. Never let iteration order select a winner.
  const use=new Map<string,number>();
  const claims=(g:IncidentGroup)=>[g.id,...g.systems.flatMap(m=>[...m.incident_ids,...m.evidence])];
  for(const group of proposed)for(const id of claims(group))use.set(id,(use.get(id)??0)+1);
  return proposed.filter(g=>claims(g).every(k=>use.get(k)===1))
    .sort((a,b)=>b.last_seen.localeCompare(a.last_seen)||a.id.localeCompare(b.id));
}

// Caller provides a common snapshot with the incident board. Wait for
// normal ingestion skew before comparing two complete observation sets.
// Include new arrivals through the snapshot when checking causal context.
export async function loadProjection(t:Knex,incidents:CauseIncident[],at:Date,
                                     graph?:Awaited<ReturnType<typeof configuredEdges>>):Promise<Projection>{
  const now=+at,cutoff=Math.floor(now/30_000)*30_000-90_000;
  const start=iso(cutoff-600_000);
  const closed=incidents.filter(i=>i.state==='resolved');
  // A hidden, recently closed card might own a candidate's observations.
  // The history display cap must never resurrect an operator decision.
  if(incidents.length>2000 || closed.length>=100 && closed.every(i=>+new Date(i.last_seen)>=Date.parse(start)))return empty('partial');
  const open=incidents.filter(i=>i.state==='open'&&i.level!=='history'&&+new Date(i.last_seen)>=Date.parse(start));
  const {edges:configured,revision,invalid}=graph??await configuredEdges(t);
  // Deleting a standby may leave a broken pool. Preserve its edges as
  // vetoes (cycles and competing providers), but never treat the surviving
  // provider as a sole cause. Unrelated clients can still be diagnosed.
  const edges=invalid.size?configured.map(e=>invalid.has(e.system_id)
    ?{...e,role:'optional' as const,pool:null}:e):configured;
  const causeSystems=new Set<string>();
  const seen=new Set(open.map(i=>i.system_id));
  for(const e of edges)if(seen.has(e.system_id)&&seen.has(e.depends_on)){
    causeSystems.add(e.system_id);causeSystems.add(e.depends_on);
  }
  const anchors:Anchor[]=(await t.raw(`
    SELECT w.system_id,x.impact->'refs' AS refs
    FROM windows w JOIN effective_scores x ON x.window_id=w.id AND x.system_id=w.system_id
    JOIN monitored_systems m ON m.id=w.system_id AND m.event_source='postgresql'
    WHERE w.trigger='time' AND w.to_ts>? AND w.to_ts<=? AND w.from_ts>=?::timestamptz-interval '30 minutes'
      AND x.criterion_id=6 AND x.impact->>'kind'='operation' AND x.effective_value>=0.65::real
    LIMIT 513`,[start,at,start])).rows;
  if(anchors.length>512||anchors.some(a=>!Array.isArray(a.refs)))return empty('partial');
  const possible=new Set([...anchors.map(a=>a.system_id),...open.filter(i=>i.kind==='check'&&i.level==='review').map(i=>i.system_id)]);
  if(!causeSystems.size&&possible.size<2)return empty();
  // Only a shape prefilter. Check all systems, including third-party
  // observers. No sampling, truncation or selective omission of ACKs,
  // successful outcomes, unscored messages or operator exclusions.
  const {rows}=await t.raw(`
    WITH candidates AS MATERIALIZED (
      SELECT e.id,e.system_id,e.log_source_id,e.host,e.program,e.source_ip,e.service,e.connector_id,
        e.trace_id,e.span_id,e.timestamp,e.acknowledged_at,e.scored_at,e.received_at,
        CASE WHEN octet_length(e.message)<=4096 THEN e.message END AS message
      FROM events e JOIN monitored_systems m ON m.id=e.system_id AND m.event_source='postgresql'
      WHERE e.timestamp>=? AND e.timestamp<? AND
        (e.system_id=ANY(?::uuid[]) OR e.trace_id IS NOT NULL OR
         ((e.message LIKE '{%' OR e.message LIKE '- - {%') AND
          (strpos(e.message,'"operation"')>0 OR strpos(e.message,'"action"')>0 OR
           strpos(e.message,'"available_replicas"')>0)) OR
         e.message LIKE 'Gateway request failed %' OR e.message LIKE '- - Gateway request failed %' OR
         e.message LIKE '% HTTP/%')
      LIMIT ${limit+1}
    ), eligible AS MATERIALIZED (
      SELECT count(*)<=${limit} AND max(octet_length(message))<=4096
        AND count(*)=count(message) AND sum(octet_length(message))<=4194304 AS ready FROM candidates
    ), rules AS MATERIALIZED (
      SELECT system_id,pattern_regex,program_pattern,host_pattern FROM normal_behavior_templates WHERE enabled
    )
    SELECT c.* FROM (
      SELECT e.id,e.system_id,e.log_source_id,e.host,e.source_ip,e.program,e.service,e.connector_id,
        e.message,e.timestamp,e.trace_id,e.span_id,s.score,
        (e.log_source_id IS NULL OR e.acknowledged_at IS NOT NULL OR NOT ${VERIFIED_ASSESSMENT_SQL}
        OR e.timestamp<>date_trunc('milliseconds',e.timestamp) OR e.received_at IS NULL
        OR e.received_at-e.timestamp NOT BETWEEN interval '-30 seconds' AND interval '90 seconds'
        OR s.other_high OR EXISTS (
          SELECT 1 FROM rules n WHERE (n.system_id IS NULL OR n.system_id=e.system_id) AND ${NORMAL_MATCH_SQL}
        )) AS blocked
      FROM candidates e
      LEFT JOIN LATERAL (
        SELECT coalesce(max(score) FILTER(WHERE criterion_id=6),0) AS score,
          coalesce(bool_or(criterion_id<>6 AND score>=.65::real),false) AS other_high
        FROM event_scores WHERE event_id=e.id::text AND score_type='event'
      ) s ON true
      WHERE (SELECT ready FROM eligible)
    ) c
    UNION ALL SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,true
      FROM eligible WHERE ready IS FALSE`,[start,at,[...causeSystems]]);
  if(rows.some((r:MirrorRow)=>!r.id))return empty('partial');
  if(new Set(rows.map((r:MirrorRow)=>r.id)).size!==rows.length)return empty('partial');
  const groups=projectGroups(incidents,rows,edges,anchors,cutoff);
  const index=new Map(incidents.map(i=>[i.id,i]));
  for(const g of groups)if(g.basis==='dependency'){
    const owner=g.systems.find(m=>m.role==='cause');
    const root=owner&&index.get(owner.incident_ids[0]);
    if(root&&decisionFor(g,revision,root.data).confirmed)g.confirmed=true;
  }
  return {groups,correlation_status:'ready'};
}
