import {pressureProofs} from './pressureStore.js';
import type {Condition} from './pressure.js';
import {connectivityProof} from './continuityStore.js';
import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { operationFact } from './operationFact.js';
import { NORMAL_MATCH_SQL } from '../pipeline/normalBehavior.js';
import { VERIFIED_ASSESSMENT_SQL } from '../pipeline/normalSkip.js';

export type ServiceImpact = {
  version:1; base:number; floor:number; kind:'operation'|'fleet'|'criterion'|'connectivity'|'pressure'; condition?:Condition; axis?:number; basis?:'objects'|'emitters'|'pattern'; measurement?:'report_age'; failures:number; successes:number;
  subjects:number; instants:number; span_seconds:number; rate:number|null; reason:string;
  refs:string[]; fingerprint:string;
};
export type ImpactEvent = {
  id:string; system_id:string; log_source_id?:string|null; template_id?:string|null;
  host?:string|null; source_ip?:string|null; program?:string|null; service?:string|null; connector_id?:string|null;
  timestamp:Date|string; message:string; score:number; blocked?:boolean; pending?:boolean;
};
type Outcome = {hostname?:string;subject?:string;request?:string;failure:boolean;at:number;id:string;score:number};
type Group = {kind:ServiceImpact['kind']; facts:Map<string,Outcome>; discarded:Set<string>; partial:boolean; omittedSuccess?:boolean};
const hash=(parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const known=(x?:string|null)=>!!x?.trim()&&!/^(?:-|unknown|localhost|0\.0\.0\.0|::|null|none|redacted|masked|hidden|n\/a)$/i.test(x.trim());
const capable=Math.fround(.35);
const limit=4096;

// A lower bound for the observed failure fraction prevents a small denominator
// from dominating the decision. This cannot establish log completeness or SLA.
export function lowerFraction(bad:number,total:number) {
  if(total<=0||bad<=0||bad>total) return 0;
  const z=1.96,p=bad/total,q=z*z/total;
  return (p+q/2-z*Math.sqrt((p*(1-p)+q/4)/total))/(1+q);
}

function summarize(key:string,g:Group,end:number):ServiceImpact|undefined {
  const facts=[...g.facts.values()].sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id));
  const failures=facts.filter(f=>f.failure);
  if(failures.length<3) return;
  const successes=facts.length-failures.length;
  const instants=new Set(failures.map(f=>f.at)).size;
  const last=failures[failures.length-1];
  const span_seconds=Math.floor((last.at-failures[0].at)/1000);
  if(instants<3||span_seconds<30) return;
  // A later success can limit the measured spread, but cannot close
  // an incident. Preserve terminal failure and success counts separately.
  const affected=new Map<string,Outcome>();
  for(const f of facts) if(f.subject) {
    if(f.failure) affected.set(f.subject,f);
    else if((affected.get(f.subject)?.at??Infinity)<f.at) affected.delete(f.subject);
  }
  const subjects=g.kind==='fleet'
    ? Math.min(affected.size,new Set([...affected.values()].map(f=>f.hostname)).size)
    : affected.size;
  if(subjects<3||g.omittedSuccess) return;
  const rate=!successes?null:failures.length/facts.length;
  const lower=rate===null?0:lowerFraction(failures.length,facts.length);
  if(rate!==null&&(rate<.05||lower<.02)) return;
  const broad=subjects>=5&&instants>=5&&span_seconds>=90;
  const sustained=broad&&subjects>=8&&instants>=8&&span_seconds>=180;
  // A mixed, identified outcome stream is needed to reach the action tier.
  // Never extrapolate availability from an error log or an unstructured burst.
  const occupied=new Set(failures.map(f=>Math.floor((f.at-failures[0].at)/30000))).size;
  const strong=!g.partial&&occupied>=4&&g.kind==='operation'&&broad&&subjects>=6&&instants>=8&&span_seconds>=120&&
    failures.length>=10&&successes>=2&&rate!==null&&rate>=.30&&lower>=.20&&
    facts.every(f=>f.request)&&end-last.at<=90000&&new Set([...affected.values()].map(f=>f.at)).size>=5;
  const floor=strong ? .8 : sustained ? .75 : broad ? .70 : .65;
  const reason=g.kind==='fleet'?'Same elevated pattern across independent emitters. Service impact unverified.':
    strong?'Sustained failures across distinct items with a high observed failure fraction.':
    rate===null?'Repeated failures on distinct items. Overall traffic and availability are unknown.':
    'Repeated failures across distinct items. Fraction covers recorded outcomes only.';
  const refs=[...new Set([last.id,failures[0].id,...Array.from(affected.values(),f=>f.id)])].slice(0,6);
  // Include all outcomes and observations, not just example IDs. An ACK,
  // changed outcome, sender or late success invalidates a queued proof.
  const fingerprint=hash([key,g.partial,facts.map(f=>[f.id,f.at,f.subject,f.request,f.failure,f.score])]);
  return {version:1,base:0,floor,kind:g.kind,failures:failures.length,successes,subjects,
    instants,span_seconds,rate,reason,refs,fingerprint};
}

export function assessImpact(rows:ImpactEvent[],end:number):ServiceImpact|undefined {
  if(!Number.isFinite(end)||rows.length>limit||rows.some(r=>r.pending)) return;
  const seen=new Set<string>();
  const groups=new Map<string,Group>();
  for(const row of rows) {
    if(seen.has(row.id)) return; // ambiguous event ownership
    seen.add(row.id);
    const at=+new Date(row.timestamp);
    if(!row.log_source_id||!Number.isFinite(at)||at>=end||(!known(row.host)&&!known(row.source_ip)&&!known(row.service))) continue;
    const program=(row.program??'').replace(/\[\d+\]$/,'');
    const scope=[row.system_id,row.log_source_id,row.connector_id,row.service,program];
    const op=operationFact(row);
    const score=Math.fround(row.score);
    let key:string,fact:Outcome,kind:Group['kind'];
    if(op) {
      kind='operation';
      // Keep access logs and failure notifications separate. A mirrored
      // failure cannot become the numerator of another emitter's successes.
      const format=op.family==='http'&&/^(?:- - )?Gateway request failed /.test(row.message)?'gateway':op.family;
      key=hash([...scope,row.host,row.source_ip,format,op.action]);
      fact={id:row.id,at,score,subject:op.subject,request:op.request,failure:op.outcome==='failure'};
    } else {
      // Unknown producer formats: never interpret template variation as
      // different resources. Require distinct named and addressed emitters.
      if(!row.template_id||!known(program)||!known(row.host)||!known(row.source_ip)||score<Math.fround(.60)
         ||/(?:^|[_.@/-])(?:mock|test|demo|simulation|replay)(?:[_.@/-]|$)/i.test(program)) continue;
      kind='fleet';
      key=hash([...scope,'fleet',row.template_id]);
      fact={id:row.id,at,score,hostname:hash([row.host?.toLowerCase()]),subject:hash([row.source_ip]),failure:true};
    }
    let group=groups.get(key);
    if(!group) {
      group={kind,facts:new Map(),discarded:new Set(),partial:false};
      groups.set(key,group);
    }
    if(row.blocked||!Number.isFinite(score)||score>1||score<0||fact.failure&&score<capable) {
      if(!fact.failure) group.omittedSuccess=true;
      group.partial=true;
      continue;
    }
    const token=fact.request??hash([fact.subject,at]);
    if(group.discarded.has(token)) continue;
    const prior=group.facts.get(token);
    if(prior) {
      if(prior.subject!==fact.subject||prior.failure!==fact.failure) {
        if(prior.failure!==fact.failure) group.omittedSuccess=true;
        group.facts.delete(token);
        group.discarded.add(token);
        group.partial=true;
      }
      continue;
    }
    group.facts.set(token,fact);
  }
  let best:ServiceImpact|undefined;
  for(const [key,g] of groups) {
    if(g.facts.size<3) continue;
    const proof=summarize(key,g,end);
    if(proof&&(!best||proof.floor>best.floor||proof.floor===best.floor&&
        (proof.subjects>best.subjects||proof.subjects===best.subjects&&proof.fingerprint<best.fingerprint))) best=proof;
  }
  return best;
}

export function appliedImpact(base:number,impact?:ServiceImpact):ServiceImpact|null {
  return impact&&Math.fround(impact.floor)>Math.fround(base)?{...impact,base:Math.fround(base)}:null;
}

export async function hasImpact(db:Knex):Promise<boolean> {
  const result=await db.raw("SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass('effective_scores') AND attname='impact' AND NOT attisdropped) AS present");
  return !!result.rows[0]?.present;
}

// Scan each complete scheduled window once, including successes with sparse
// zero scores. Never infer a rate from a truncated window or a prompt sample.
export async function loadImpacts(db:Knex,ids:string[]) {
  const out=new Map<string,ServiceImpact>();
  if(!ids.length) return out;
  for(let offset=0;offset<ids.length;offset+=8) {
    const {rows}=await db.raw(`
      WITH rules AS MATERIALIZED (
        SELECT system_id,pattern_regex,program_pattern,host_pattern,
          coalesce(to_jsonb(n)->>'attention_mode','ignore') AS mode
        FROM normal_behavior_templates n WHERE n.enabled
      )
      SELECT w.id AS window_id,w.to_ts AS until,e.volume,e.id,e.system_id,e.log_source_id,e.template_id,
        e.host,e.source_ip,e.service,e.connector_id,e.program,e.timestamp,
        CASE WHEN octet_length(e.message)<=4096 THEN e.message END AS message,
        coalesce(peak.score,0) AS score,
        (e.acknowledged_at IS NULL AND e.scored_at IS NULL AND NOT coalesce(policy.muted,false)) AS pending,
        (e.acknowledged_at IS NOT NULL OR NOT ${VERIFIED_ASSESSMENT_SQL} OR coalesce(policy.blocked,false)) AS blocked
      FROM windows w JOIN monitored_systems ms ON ms.id=w.system_id
      CROSS JOIN LATERAL (
        SELECT z.*,count(*) OVER () AS volume FROM (
          SELECT x.id,x.system_id,x.log_source_id,x.template_id,x.host,x.source_ip,x.service,x.connector_id,
                 x.program,x.timestamp,x.message,x.scored_at,x.acknowledged_at
          FROM events x WHERE x.system_id=w.system_id AND x.timestamp>=w.from_ts AND x.timestamp<w.to_ts
          LIMIT ${limit+1}
        ) z
      ) e
      LEFT JOIN LATERAL (
        SELECT max(s.score) AS score FROM event_scores s WHERE s.event_id=e.id::text
          AND s.score_type='event' AND s.criterion_id=6
      ) peak ON true
      LEFT JOIN LATERAL (
        SELECT bool_or(n.mode='ignore') AS muted,bool_or(n.mode<>'important') AS blocked
        FROM rules n WHERE (n.system_id IS NULL OR n.system_id=w.system_id) AND ${NORMAL_MATCH_SQL}
      ) policy ON true
      WHERE w.id=ANY(?::uuid[]) AND w.trigger='time' AND ms.event_source='postgresql'
        AND w.to_ts>w.from_ts AND w.to_ts<=w.from_ts+interval '30 minutes'
        AND e.volume<=${limit}
        AND (e.scored_at IS NULL OR octet_length(e.message)>4096
          OR left(e.message,1)='{' OR left(e.message,5)='- - {'
          OR e.message LIKE 'Gateway request failed %' OR e.message LIKE '- - Gateway request failed %'
          OR e.message LIKE '% HTTP/%' OR e.program LIKE 'postfix%'
          OR (peak.score>=.60::real AND e.template_id IS NOT NULL))
      ORDER BY w.id,e.timestamp,e.id
    `,[ids.slice(offset,offset+8)]);
    const batches=new Map<string,ImpactEvent[]>();
    for(const row of rows) {
      let batch=batches.get(row.window_id);
      if(!batch) {batch=[];batches.set(row.window_id,batch);}
      batch.push(row);
    }
    for(const [id,batch] of batches) {
      if(batch.length>limit||batch.some(r=>r.message===null)) continue;
      const proof=assessImpact(batch,+new Date((batch[0] as ImpactEvent&{until:Date}).until));
      if(proof) out.set(id,proof);
    }
  }
  if((await db.raw("SELECT to_regclass('attention_incidents') AS tab")).rows[0]?.tab){
    await pressureProofs(db,ids,out);
    const related=await db('windows as w').join('attention_incidents as i','i.system_id','w.system_id')
      .whereIn('w.id',ids).where({'i.kind':'connectivity','i.level':'action','i.state':'open'})
      .whereRaw("i.first_seen<w.to_ts AND i.last_seen>=w.from_ts AND i.first_seen>=w.from_ts-interval '45 seconds'")
      .distinct('w.id');
    for(const {id} of related){
      const proof=await connectivityProof(db,id);
      if(proof&&proof.floor>(out.get(id)?.floor??0))out.set(id,proof);
    }
  }
  return out;
}

// The number references a concrete representative. A clipped example list
// can omit the whole group. Never attach its scope to a different record.
export function impactHint(impact:ServiceImpact|undefined,examples:{id:string;acknowledged?:boolean}[]) {
  if(!impact) return;
  const ref=examples.findIndex(e=>!e.acknowledged&&impact.refs.includes(e.id));
  if(ref<0) return;
  if(impact.kind==='pressure'||impact.kind==='connectivity')return 'Observed near #'+(ref+1)+'. '+impact.reason+
    ' Do not infer a total outage, a failed device or recovery from silence.';
  const fraction=impact.rate===null?'Traffic denominator unknown.':
    impact.successes+' successes in the same observed stream. This is not an SLA sample.';
  return 'Window evidence for #'+(ref+1)+' only: '+impact.failures+' failure observations across '+
    impact.subjects+(impact.kind==='operation'?' distinct items':' distinct emitters')+
    ', '+impact.instants+' times spanning '+impact.span_seconds+'s. '+fraction+
    ' Separate actual failed work from service-wide impact. Consider fallback, dependencies and the source context. A span does not prove continuous failure or recovery.';
}
