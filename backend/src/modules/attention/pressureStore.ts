import type {Knex} from 'knex';
import {NORMAL_MATCH_SQL} from '../pipeline/normalBehavior.js';
import {VERIFIED_ASSESSMENT_SQL} from '../pipeline/normalSkip.js';
import {conditions,pressureSample,sustained,type Sample} from './pressure.js';
import type {ServiceImpact} from './serviceImpact.js';

type State={pressure?:Sample[]};
const key=(s:Sample)=>'pressure:1:'+s.scope;
const windowJoin="i.first_seen<w.to_ts AND i.last_seen>=w.from_ts AND i.first_seen>=w.from_ts-interval '60 seconds'";

// Rebuild all three facts, including attribution, inside the current transaction.
// A previously acknowledged, removed, masked or reassigned witness cannot vote.
async function check(db:Knex,ids:string[],start:number,end:number,scored:boolean){
  if(!Array.isArray(ids)||ids.length!==3||new Set(ids).size!==3||!Number.isFinite(start+end)||end-start>60000)return;
  const rows=await db('events as e').whereIn('e.id',ids)
    .whereBetween('e.timestamp',[new Date(start-1),new Date(end+1)])
    .whereNull('e.acknowledged_at').whereRaw(scored?VERIFIED_ASSESSMENT_SQL:'true')
    .whereRaw('NOT EXISTS (SELECT FROM normal_behavior_templates n WHERE n.enabled '+
      "AND (n.system_id IS NULL OR n.system_id=e.system_id) AND coalesce(n.attention_mode,'ignore')<>'important' AND "+NORMAL_MATCH_SQL+')')
    .select('e.id','e.host','e.program','e.source_ip','e.system_id','e.log_source_id',
      'e.connector_id','e.service','e.timestamp','e.received_at','e.message');
  if(rows.length!==3)return;
  return sustained(rows.map(pressureSample).filter((p):p is Sample=>!!p));
}

export async function applyPressure(db:Knex,state:State,batch:Sample[],now:number){
  const current=(state.pressure??[]).filter(p=>p.time>=now-65000);
  if(!batch.length){if(state.pressure)state.pressure=current;return;}
  const seen=new Set<string>();
  const samples=current.concat(batch).filter(p=>{
    if(p.time<now-65000||p.time>now+5000)return false;
    const instant=p.scope+'/'+Math.floor(p.time/1000);
    if(seen.has(instant))return false;
    seen.add(instant);return true;
  });
  // Do not let an upstream retry storm evict sequence and link evidence.
  if(samples.length>512){state.pressure=[];return;}
  state.pressure=samples;
  const changed=new Set(batch.map(p=>p.scope));
  const grouped=new Map<string,Sample[]>();
  for(const p of samples)if(changed.has(p.scope)){
    const group=grouped.get(p.scope)??[];
    group.push(p);grouped.set(p.scope,group);
  }
  const groups=[...grouped.values()].filter(g=>g.length>=3);
  if(!groups.length||groups.length>32)return;
  const existing=await db('attention_incidents').whereIn('incident_key',groups.map(g=>key(g[0])))
    .where(q=>q.whereNot('state','resolved').orWhere('resolved_at','>=',new Date(now-90000)))
    .orderBy('resolved_at','desc').forUpdate();
  for(const g of groups){
    const incident_key=key(g[0]);
    const old=existing.find(r=>r.incident_key===incident_key&&r.system_id===g[0].system);
    const since=old?+new Date(old.resolved_at??old.last_seen):0;
    const ep=sustained(g.filter(p=>p.time>since));
    if(!ep||ep.c.time<now-60000)continue;
    const {a,c,refs,proof}=ep;
    const verified=await check(db,refs,a.time,c.time,false);
    if(verified?.proof!==proof)continue;
    if(old&&old.state!=='resolved'){
      // Count only disjoint, verified observations. Never clear an ACK,
      // re-page the first window, or infer recovery from a quiet period.
      await db('attention_incidents').where({id:old.id}).update({last_seen:new Date(c.time),count:old.count+refs.length});
      continue;
    }
    const policy=conditions[a.kind];
    await db('attention_incidents').insert({system_id:a.system,incident_key,kind:'pressure',
      resource:a.program+' / '+a.scope.slice(0,8),level:policy.floor?'action':'review',
      title:policy.title,detail:policy.detail,first_seen:new Date(a.time),last_seen:new Date(c.time),
      count:refs.length,evidence:JSON.stringify(refs),data:JSON.stringify({axis:6,peak:policy.floor,
        at:[a.time,c.time],observedHost:a.host,strong:!!policy.floor,condition:a.kind,proof})});
  }
}

// An attributed burst may lift only the time window containing its third
// confirmation. Proxy attempts alone do not establish sustained client loss.
export async function pressureProofs(db:Knex,ids:string[],out:Map<string,ServiceImpact>){
  const rows=await db('windows as w').join('attention_incidents as i','i.system_id','w.system_id')
    .whereIn('w.id',ids).where({'w.trigger':'time','i.kind':'pressure','i.state':'open','i.level':'action'})
    .whereRaw(windowJoin).orderBy('i.first_seen').orderBy('i.id')
    .select('i.data','i.system_id','i.incident_key','i.evidence','w.from_ts','w.to_ts','w.id').limit(33);
  if(rows.length>32)return;
  for(const r of rows){
    if(!Array.isArray(r.data?.at)||r.data.at.length!==2)continue;
    const [start,end]=r.data.at;
    if(end<+new Date(r.from_ts)||end>=+new Date(r.to_ts))continue;
    const ep=await check(db,r.evidence,start,end,true);
    if(!ep||ep.a.system!==r.system_id||key(ep.a)!==r.incident_key||ep.c.time!==end||ep.a.time!==start||
      ep.proof!==r.data.proof||ep.a.kind!==r.data.condition)continue;
    const condition=ep.a.kind;
    const {detail:reason,floor}=conditions[condition];
    if(floor<=(out.get(r.id)?.floor??0))continue;
    out.set(r.id,{version:1,kind:'pressure',condition,base:0,floor,failures:3,successes:0,
      instants:3,subjects:1,span_seconds:Math.floor((end-start)/1000),rate:null,
      reason,refs:ep.refs,fingerprint:ep.proof});
  }
}
