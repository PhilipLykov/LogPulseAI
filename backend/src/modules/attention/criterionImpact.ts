import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { CRITERIA } from '../../types/index.js';
import { NORMAL_MATCH_SQL } from '../pipeline/normalBehavior.js';
import { VERIFIED_ASSESSMENT_SQL } from '../pipeline/normalSkip.js';
import { reportAge } from './reportAge.js';
import { operationFact } from './operationFact.js';
import type { ImpactEvent, ServiceImpact } from './serviceImpact.js';

export type CriterionEvent = Omit<ImpactEvent,'score'> & { scores:Record<number,number> };
export type CriterionImpacts = Map<number,ServiceImpact>;
type Basis = NonNullable<ServiceImpact['basis']>;
type Fact = {
  id:string; at:number; subject:string; request?:string; sender?:string; score:number;
  reportAge?:boolean; value?:number; limit?:number; direction?:'above'|'below';
};
type Group = {axis:number; basis:Basis; facts:Map<string,Fact>; ambiguous:boolean; typed:boolean};
const hash=(...parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const usable=(value?:string|null)=>!!value?.trim()&&!/^(?:-|unknown|localhost|0\.0\.0\.0|::|null|none|redacted|masked|hidden|n\/a)$/i.test(value.trim());
const fake=/(?:^|[\s_.@/+-])(?:demo|mock|example|simulation|simulated?|test|replay|dry[-_]run)(?:[\s_.@/+-]|$)/i;
const identifier=(v:unknown):v is string=>typeof v==='string'&&/^[a-z0-9][\w.:/@+-]{0,159}$/i.test(v)&&usable(v)&&!fake.test(v);
const labels=['','Security control','Performance','Early warning','Baseline deviation','Audit control'];
const caveats=['','Blocked activity does not establish compromise.','Check actual latency or throughput loss.',
  'Check the trend and time to intervene. No failure date is inferred.',
  'Compare with the expected range and operating schedule.','Confirm the applicable policy. A breach is unproven.'];
const maxRows=4096;
// Keep SQL preselection, publication and ACK/Undo on the same bounds.
// The lower pass for anomaly is reserved for measured report deadlines.
export const criterionCandidateMin=(axis:number)=>axis===4 ? .40 : .50;
const eligible=(n:number)=>Number.isFinite(n)&&Math.fround(n)>=.5&&n<=1;

// A portable input for measurements and explicit control outcomes. A label
// never creates a score: require the independently evaluated axis as well.
// Limit the grammar to flat scalar records, rejecting duplicate names.
function measurement(message:string) {
  const text=message.replace(/^- - /,'');
  if(!text.startsWith('{')||text.length>4096||/[\\\x00-\x1f\x7f]/.test(text)) return;
  let r:Record<string,unknown>;
  try {r=JSON.parse(text);} catch{return;}
  const keys=Object.keys(r);
  if(keys.length!==text.split(',').length||!identifier(r.signal)||!identifier(r.observation_id)||!identifier(r.object_id))return;
  const axis=CRITERIA.find(c=>c.slug===r.criterion)?.id;
  if(!axis||axis>5)return;
  const common={axis,subject:hash(r.object_id),request:hash(r.observation_id)};
  const fixed=['signal','observation_id','object_id','criterion'];
  if(axis===1||axis===5) {
    if(keys.some(k=>![...fixed,'outcome'].includes(k)))return;
    if(!['violation','denied','passed','allowed'].includes(String(r.outcome))||typeof r.outcome!=='string')return;
    return {...common,action:hash(r.signal),bad:r.outcome==='violation'||r.outcome==='denied'};
  }
  const {value,limit,unit,direction}=r;
  if(keys.some(k=>![...fixed,'value','limit','direction','unit'].includes(k))||
    typeof value!=='number'||typeof limit!=='number'||!Number.isFinite(value)||!Number.isFinite(limit)||
    (direction!=='above'&&direction!=='below')||!identifier(unit))return;
  return {...common,action:hash(r.signal,unit,direction,limit),bad:direction==='above'?value>limit:value<limit,
    metric:{value,limit,direction:direction as 'above'|'below'}};
}

function add(groups:Map<string,Group>,axis:number,basis:Basis,key:string,fact:Fact,typed:boolean,conflict=false) {
  let group=groups.get(key);
  if(!group){
    group={axis,basis,facts:new Map(),ambiguous:false,typed};
    groups.set(key,group);
  }
  if(conflict) { group.ambiguous=true; return; }
  const token=fact.request??hash(fact.at,fact.subject);
  const old=group.facts.get(token);
  if(old) {
    if(old.subject!==fact.subject||old.value!==fact.value||old.limit!==fact.limit||old.score!==fact.score)group.ambiguous=true;
    return;
  }
  group.facts.set(token,fact);
}

// Group adjacent observations, not a chain of incidents. Disallow one
// source with rapidly changing aliases from masquerading as a fleet.
function summarize(key:string,g:Group):ServiceImpact|undefined {
  if(g.ambiguous||g.facts.size<3)return;
  const facts=[...g.facts.values()].sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id));
  const axis=g.axis;
  const subjects=new Set(facts.map(f=>f.subject)).size;
  if(g.basis==='emitters'&&new Set(facts.map(f=>f.sender)).size!==subjects)return;
  const byTime=new Map(facts.map(f=>[f.at,f]));
  const instants=byTime.size;
  const span_seconds=Math.floor((facts.at(-1)!.at-facts[0].at)/1000);
  if(instants<3||span_seconds<30)return;
  const bands=new Set(facts.map(f=>Math.floor((f.at-facts[0].at)/30000))).size;
  const freshness=facts[0].reportAge===true;
  if(freshness) {
    // Compare each reporter against its own limit. A new limit for the
    // same reporter invalidates the comparison within this window.
    const limits=new Map<string,number>();
    for(const f of facts) {
      if(!f.reportAge||!f.limit||f.value==null||f.value<2*f.limit||
        (limits.has(f.subject)&&limits.get(f.subject)!==f.limit))return;
      limits.set(f.subject,f.limit);
    }
    if(axis!==4||subjects<3)return;
  }
  const strong=facts.filter(f=>f.score>=Math.fround(freshness ? .4 : .60));
  // A single resource needs actual independent samples. No generic log
  // count implies degradation, a forecast, an anomaly or a violation.
  const single=subjects===1;
  if(single) {
    if(!g.typed||instants<5||span_seconds<90||bands<4||strong.length<3||
       facts.some(f=>!f.request)||facts.length!==instants)return;
    if(axis===3) {
      // Require deterioration in the declared direction. Never infer a
      // deadline from observation frequency or one noisy excursion.
      const d=facts[0].direction==='above'?1:-1;
      if(facts.slice(1).some((f,i)=>d*(f.value!-facts[i].value!)<=0))return;
    }
  } else {
    if(subjects<3||bands<2||new Set(strong.map(f=>f.subject)).size<3)return;
    if(axis===3&&!g.typed&&subjects<5)return;
  }
  const basis=single?'pattern':g.basis;
  const broad=subjects>=5&&instants>=5&&span_seconds>=90&&bands>=4;
  const sustained=broad&&subjects>=8&&instants>=8&&span_seconds>=180&&bands>=6;
  // Each axis may draw attention independently. No review floor opens a
  // channel, nor does it assert an outage, compromise, ETA or violation.
  const floor=single||freshness ? .65 : sustained ? .75 : broad ? .70 : .65;
  const reason=freshness
    ? 'Multiple status reports are at least twice their allowed age. Check the reporting path. Service health is unknown.'
    : labels[axis]+(single?' observations repeated for one resource. ':
    basis==='emitters'?' pattern across independent senders. ':' evidence across multiple items. ')+caveats[axis];
  const refs=[...new Set([facts.at(-1)!.id,facts[0].id,...new Map(facts.map(f=>[f.subject,f.id])).values()])].slice(0,6);
  return {version:1,kind:'criterion',axis,basis,...(freshness?{measurement:'report_age' as const}:{}),base:0,floor,failures:facts.length,successes:0,rate:null,subjects,
    instants,span_seconds,reason,refs,fingerprint:hash('criterion-v1',axis,key,basis,facts)};
}

export function assessCriteria(rows:CriterionEvent[],until:number):CriterionImpacts {
  const best:CriterionImpacts=new Map();
  if(!Number.isFinite(until)||rows.length>maxRows||rows.some(e=>e.pending||e.message==null))return best;
  const groups=new Map<string,Group>();
  const seen=new Set<string>();
  for(const e of rows) {
    if(!e.id||seen.has(e.id))return new Map();
    seen.add(e.id);
    const at=+new Date(e.timestamp);
    if(!Number.isFinite(at)||at>=until||at<until-1800000||Buffer.byteLength(e.message)>4096)return new Map();
    const program=e.program?.replace(/\[\d+\]$/,'')??'';
    if(!usable(e.log_source_id)||!usable(e.system_id)||(!usable(e.host)&&!usable(e.source_ip))||
      fake.test(program)||!e.message.trim())continue;
    const scope=[e.system_id,e.log_source_id,e.connector_id,e.service,program];
    const source=[...scope,e.host?.toLowerCase(),e.source_ip];
    const age=reportAge(e.message);
    if(age && usable(program)) {
      const score=Math.fround(e.scores[4]??0);
      const key=hash(4,'report-age',source,age.format);
      const subject=hash(age.subject);
      if(age.age<2*age.limit||(!e.blocked&&Number.isFinite(score)&&score>=Math.fround(criterionCandidateMin(4))&&score<=1)) {
        add(groups,4,'objects',key,{at,id:e.id,subject,score,request:hash(subject,age.age),
          value:age.age,limit:age.limit,reportAge:true},true,age.age<2*age.limit);
      }
      // The recognized report age belongs to anomaly only. Other axes
      // retain their own ordinary assessments.
      continue;
    }
    const typed=measurement(e.message);
    const op=typed?undefined:operationFact(e);
    for(let axis=1;axis<=5;axis++) {
      const score=Math.fround(e.scores[axis]??0);
      const allowed=!e.blocked&&eligible(score);
      const fact={at,id:e.id,score};
      if(typed) {
        if(typed.axis!==axis)continue;
        if(allowed||!typed.bad)add(groups,axis,'objects',hash(axis,'typed',source,typed.action),
          {...fact,subject:typed.subject,request:typed.request,...('metric' in typed?typed.metric:{})},true,!typed.bad);
        continue;
      }
      if(op) {
        // Successes, including those without a stored score, prevent
        // inferring a widespread condition from a selection of failures.
        if(op.outcome==='success'||(allowed&&op.subject))add(groups,axis,'objects',hash(axis,'operation',source,op.family,op.action),
          {...fact,subject:op.subject??'',request:op.request},false,op.outcome==='success');
        continue;
      }
      if(!allowed||!usable(program)||!usable(e.host)||!usable(e.source_ip)||!e.template_id)continue;
      const subject=hash(e.source_ip);
      // Count one witness per address. Hostname diversity is checked separately.
      add(groups,axis,'emitters',hash(axis,'fleet',scope,e.template_id),
        {...fact,subject,request:subject,sender:hash(e.host!.trim().toLowerCase())},false);
    }
  }
  for(const [key,g] of groups) {
    const proof=summarize(key,g);
    if(!proof)continue;
    const prior=best.get(g.axis);
    if(!prior||proof.floor>prior.floor||proof.floor===prior.floor&&
       (proof.subjects>prior.subjects||proof.subjects===prior.subjects&&proof.fingerprint<prior.fingerprint))best.set(g.axis,proof);
  }
  return best;
}

// One bounded read for all five axes. The nested limit is before filtering:
// a partial window, an oversized entry or pending analysis cannot look complete.
export async function loadCriterionImpacts(db:Knex,ids:string[]) {
  const out=new Map<string,CriterionImpacts>();
  for(let offset=0;offset<ids.length;offset+=8) {
    const {rows}=await db.raw(`
      WITH rules AS MATERIALIZED (
        SELECT system_id,pattern_regex,program_pattern,host_pattern,
          coalesce(to_jsonb(n)->>'attention_mode','ignore') AS mode
        FROM normal_behavior_templates n WHERE n.enabled
      )
      SELECT w.id AS window_id,w.to_ts AS until,e.id,e.system_id,e.log_source_id,e.template_id,
        e.host,e.source_ip,e.service,e.connector_id,e.program,e.timestamp,
        CASE WHEN octet_length(e.message)<=4096 THEN e.message END AS message,
        coalesce(peak.scores,'{}'::jsonb) AS scores,
        (e.acknowledged_at IS NULL AND e.scored_at IS NULL AND NOT coalesce(policy.muted,false)) AS pending,
        (e.acknowledged_at IS NOT NULL OR NOT ${VERIFIED_ASSESSMENT_SQL} OR coalesce(policy.blocked,false)) AS blocked
      FROM windows w JOIN monitored_systems ms ON ms.id=w.system_id
      CROSS JOIN LATERAL (
        SELECT z.*,count(*) OVER () AS volume FROM (
          SELECT x.id,x.system_id,x.log_source_id,x.template_id,x.host,x.source_ip,x.service,x.connector_id,
                 x.program,x.timestamp,x.message,x.scored_at,x.acknowledged_at
          FROM events x WHERE x.system_id=w.system_id AND x.timestamp>=w.from_ts AND x.timestamp<w.to_ts
          LIMIT ${maxRows+1}
        ) z
      ) e
      LEFT JOIN LATERAL (
        SELECT jsonb_object_agg(p.criterion_id,p.score) AS scores FROM (
          SELECT s.criterion_id,max(s.score) AS score FROM event_scores s WHERE s.event_id=e.id::text
            AND s.score_type='event' AND s.criterion_id BETWEEN 1 AND 5
            AND s.score>=CASE WHEN s.criterion_id=4 THEN ${criterionCandidateMin(4)}::real ELSE .50::real END
          GROUP BY s.criterion_id
        ) p
      ) peak ON true
      LEFT JOIN LATERAL (
        SELECT bool_or(n.mode='ignore') AS muted,bool_or(n.mode<>'important') AS blocked
        FROM rules n WHERE (n.system_id IS NULL OR n.system_id=w.system_id) AND ${NORMAL_MATCH_SQL}
      ) policy ON true
      WHERE w.id=ANY(?::uuid[]) AND w.trigger='time' AND ms.event_source='postgresql'
        AND w.to_ts>w.from_ts AND w.to_ts<=w.from_ts+interval '30 minutes' AND e.volume<=${maxRows}
      ORDER BY w.id,e.timestamp,e.id
    `,[ids.slice(offset,offset+8)]);
    const grouped=new Map<string,(CriterionEvent&{until:Date})[]>();
    for(const row of rows) {
      let list=grouped.get(row.window_id);
      if(!list){list=[];grouped.set(row.window_id,list);}
      list.push(row);
    }
    for(const [id,list] of grouped) {
      const result=assessCriteria(list,+new Date(list[0].until));
      if(result.size)out.set(id,result);
    }
  }
  return out;
}

export function criterionHint(proofs:CriterionImpacts|undefined,examples:{id:string;acknowledged?:boolean}[]) {
  if(!proofs?.size)return;
  const hints:string[]=[];
  for(const {id,slug} of CRITERIA) {
    const p=proofs.get(id);
    if(!p||p.axis!==id)continue;
    const ref=examples.findIndex(e=>!e.acknowledged&&p.refs.includes(e.id));
    if(ref<0)continue;
    const scope=p.basis==='emitters'?'senders':p.basis==='objects'?'items':'resource';
    const label=p.measurement==='report_age'?'status reports >=2x their allowed age (service health unknown)':scope;
    hints.push(slug+' #'+(ref+1)+' '+p.failures+' observations, '+p.subjects+' '+label+', span '+p.span_seconds+'s');
  }
  if(hints.length)return 'Measured scope per axis: '+hints.join('. ')+'. Observations may overlap. Check independent facts and fallback. Repetition alone cannot prove a breach, cause, forecast or recovery.';
}
