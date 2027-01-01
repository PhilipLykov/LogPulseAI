import {applyPressure} from './pressureStore.js';
import type {Sample} from './pressure.js';
import type {Knex} from 'knex';
import {NORMAL_MATCH_SQL} from '../pipeline/normalBehavior.js';
import {VERIFIED_ASSESSMENT_SQL} from '../pipeline/normalSkip.js';
import {correlate,digest,point,settle,track,verifiedReturns,type Cursor,type Point,type Episode,type GapUpdate} from './continuity.js';
import type {ServiceImpact} from './serviceImpact.js';

const permitted=`NOT EXISTS (SELECT FROM normal_behavior_templates n WHERE n.enabled
  AND (n.system_id IS NULL OR n.system_id=e.system_id)
  AND coalesce(n.attention_mode,'ignore')<>'important' AND `+NORMAL_MATCH_SQL+')';
const namespace='continuity:1:';
const fields=['e.id','e.timestamp','e.received_at','e.system_id','e.log_source_id','e.source_ip','e.host','e.message','e.program'];

// Re-evaluate source identity, user exclusions and ACKs using original rows.
// A DB reset, pruning or incomplete evidence cannot authorize an alert.
async function eligible(t:Knex,ids:string[],start:number,end:number,scored:boolean) {
  if(!ids.length||ids.length>64)return [];
  const rows=await t('events as e').select(...fields).whereIn('e.id',ids)
    .whereBetween('e.timestamp',[new Date(start-1),new Date(end+1)])
    .whereNull('e.acknowledged_at').whereRaw(permitted).whereRaw(scored?VERIFIED_ASSESSMENT_SQL:'true');
  if(rows.length!==ids.length||new Set(rows.map(r=>r.id)).size!==ids.length)return [];
  return rows.map(point).filter((p):p is Point=>!!p);
}

// During a process handoff another version can commit valid records without
// updating the cursor. Check only candidate gaps and their exact source stream.
// Bound the lookup. Ambiguous checks cannot assert missing records.
async function reconcileGap(t:Knex,c:Cursor,change:GapUpdate){
  const g=change.gap;
  if(change.filled)return true;
  const rows=await t('events as e').select(...fields,t.raw("e.raw->'syslog_identity'->>'seq' AS seq"))
    .where('e.system_id',g.left.system)
    .whereBetween('e.timestamp',[new Date(g.left.time-2000),new Date(g.right.time+2000)])
    .whereRaw("e.raw->'syslog_identity'->>'seq' IS NOT NULL").limit(1025);
  if(rows.length>1024){c.skipped++;return false;}
  let left=false,right=false;
  for(const row of rows){
    const p=point(row);
    if(!p||p.stream!==g.left.stream||p.seq===undefined)continue;
    if(p.id===g.left.id){left=true;continue;}
    if(p.id===g.right.id){right=true;continue;}
    if(p.boot&&p.time>=g.left.time&&p.time<=g.right.time){c.skipped++;return false;}
    if(p.seq>=g.first&&p.seq<=g.last)g.missing=g.missing.filter(n=>n!==p.seq);
  }
  if(!left||!right){c.skipped++;return false;}
  g.shown=change.remaining=g.missing.length;
  change.filled=change.remaining===0;
  return true;
}

async function saveGap(t:Knex,{gap:g,remaining,filled}:GapUpdate){
  const incident_key=namespace+digest(g.left.id,g.right.id),system_id=g.left.system;
  const old=await t('attention_incidents').where({system_id,incident_key}).forUpdate().first();
  const detail='Sequence '+g.first+'–'+g.last+'. '+(filled?'All missing numbers arrived late.':
    remaining+' numbers unobserved. Check sender filters, forwarding and transport. This does not prove packet loss.');
  if(old) {
    if(old.state!=='resolved')await t('attention_incidents').where({id:old.id}).update({detail,
      ...(filled?{state:'resolved',level:'history',resolved_at:t.fn.now()}:{}),count:Math.max(1,remaining)});
    return;
  }
  if(filled)return;
  await t('attention_incidents').insert({incident_key,system_id,level:'review',kind:'sequence_gap',
    title:'Check delivery continuity',resource:'Syslog sequence',detail,count:remaining,
    first_seen:new Date(g.left.time),last_seen:new Date(g.right.time),evidence:JSON.stringify([g.left.id,g.right.id]),
    data:JSON.stringify({axis:4,peak:0,at:[g.right.time],observedHost:g.left.host})});
}

async function open(t:Knex,ep:Episode){
  const {anchor,downs,witnesses,proof}=ep,system_id=anchor.system;
  const incident_key=namespace+digest(anchor.id);
  const prior=await t('attention_incidents').where({incident_key,system_id}).first('id');
  if(prior)return;
  // Repetitions of the same physical failure cannot create a new case.
  if(await t('attention_incidents').where({system_id,kind:'connectivity',resource:anchor.group,level:'action'})
    .whereNot('state','resolved').whereRaw("data->>'stream'=?",[anchor.stream]).first('id'))return;
  const ids=[...downs,...witnesses].map(p=>p.id),end=witnesses[2].time;
  const verified=correlate(await eligible(t,ids,anchor.time,end,false))[0];
  if(verified?.proof!==proof)return;
  const peer=await t('monitored_systems').where({id:witnesses[0].system}).first('name');
  if(!peer)return;
  const label=String(peer.name).replace(/[\u0000-\u001f]/g,' ').slice(0,80);
  await t('attention_incidents').insert({incident_key,system_id,kind:'connectivity',resource:anchor.group,
    level:'action',title:'Probable shared connectivity interruption',
    detail:downs.length+' link members down. Repeated DNS timeouts on '+label+'. Check the common network path. Cause unconfirmed.',
    first_seen:new Date(anchor.time),last_seen:new Date(end),count:ids.length,evidence:JSON.stringify(ids),
    data:JSON.stringify({axis:6,peak:.85,strong:true,at:[anchor.time,end],observedHost:anchor.host,proof,
      stream:anchor.stream,links:downs.map(p=>({member:p.member,time:p.time})),returned:[]})});
}

async function updateLinks(t:Knex,signals:Point[]){
  const keys=[...new Set(signals.filter(p=>p.group).map(p=>p.stream))];
  if(!keys.length)return;
  const rows=await t('attention_incidents').where({kind:'connectivity'}).whereNot('state','resolved')
    .whereRaw("data->>'stream' = ANY(?::text[])",[keys]).forUpdate();
  for(const r of rows){
    const data=r.data;
    if(data.uncertain)continue;
    const downs=data.links.map((link:Point)=>({...link,group:r.resource,stream:data.stream}));
    const fresh=signals.filter(p=>p.stream===data.stream&&p.group===r.resource&&p.time>data.at[1]);
    if(!fresh.length)continue;
    // A delayed up cannot override a more recent down.
    for(const link of data.links){
      for(const p of fresh)if(p.member===link.member&&p.signal==='down')link.time=Math.max(link.time,p.time);
    }
    for(const d of downs)d.time=data.links.find((link:Point)=>link.member===d.member).time;
    const latest=[...data.returned,...fresh];
    const ups=verifiedReturns(downs,latest);
    if(!ups.length&&!data.returned.length){
      await t('attention_incidents').where({id:r.id}).update({data:JSON.stringify(data)});
      continue;
    }
    const accepted=await eligible(t,ups.map(u=>u.id),data.at[1],Math.max(...ups.map(u=>u.time)),false);
    const returned=verifiedReturns(downs,accepted);
    const all=returned.length===downs.length;
    const detail=r.detail.split(' Link check:')[0]+' Link check: '+returned.length+'/'+downs.length+
      ' links reported up. End-to-end recovery unconfirmed.';
    await t('attention_incidents').where({id:r.id}).update({detail,level:all?'review':'action',
      data:JSON.stringify({...data,returned}),last_seen:new Date(Math.max(+new Date(r.last_seen),...fresh.map(p=>p.time)))});
  }
}

export type State={pressure?:Sample[];cursors:Record<string,Cursor>;signals:Point[];limitedUntil:number};
export const emptyState=():State=>({cursors:{},signals:[],limitedUntil:0});
export async function applyBatch(t:Knex,state:State,batch:Point[],now:number,limited=false){
  let checks=0;
  const signals:Point[]=[];
  if(limited){state.pressure=[];state.limitedUntil=now+240000;state.signals=[];state.cursors={};}
  for(const p of batch.sort((a,b)=>a.received-b.received||a.time-b.time||(a.seq??0)-(b.seq??0))){
    if(p.received<now-90000)continue;
    if(p.seq!=null){
      if(state.cursors[p.stream]||Object.keys(state.cursors).length<128)
        state.cursors[p.stream]=track(state.cursors[p.stream],p);
    }
    if(p.signal)signals.push(p);
  }
  for(const [key,cursor] of Object.entries(state.cursors)){
    for(const change of settle(cursor,now)){
      if(!change.filled&&++checks>8){
        change.gap.shown=undefined;
        change.gap.due=now+2000;
        continue;
      }
      if(await reconcileGap(t,cursor,change))await saveGap(t,change);
    }
    if(now-cursor.last.received>1800000)delete state.cursors[key];
  }
  if(now>=state.limitedUntil){
    await applyPressure(t,state,batch.flatMap(p=>p.pressure?[p.pressure]:[]),now);
  }
  if(signals.length){
    const instants=new Set<string>();
    state.signals=state.signals.filter(p=>p.received>now-150000).concat(signals).filter(p=>{
      if(p.signal!=='dns')return true;
      const instant=p.stream+'/'+Math.floor(p.time/1000);
      if(instants.has(instant))return false;
      instants.add(instant);return true;
    });
    if(state.signals.length>1024){state.signals=[];state.limitedUntil=now+180000;}
    if(now>=state.limitedUntil){
      const episodes=correlate(state.signals);
      for(const ep of episodes)if(now-ep.witnesses[2].time<=90000)await open(t,ep);
      // Late evidence can invalidate attribution, including a second
      // simultaneous failure domain or a return during the proof interval.
      if(signals.some(p=>p.group)){
        const recent=await t('attention_incidents').where({kind:'connectivity',level:'action',state:'open'})
          .where('first_seen','>=',new Date(now-90000)).forUpdate();
        for(const item of recent)if(!episodes.some(ep=>ep.proof===item.data.proof)){
          await t('attention_incidents').where({id:item.id}).update({level:'review',
            detail:'Additional evidence changed the attribution. Verify the network path.',data:JSON.stringify({...item.data,uncertain:true})});
        }
      }
      await updateLinks(t,signals);
    }
  }
}

// Attribute once to the time window containing corroboration, not each
// subsequent quiet window. Re-read the proof even at outbox delivery.
export async function connectivityProof(db:Knex,id:string):Promise<ServiceImpact|undefined>{
  const items=await db('windows as w').join('attention_incidents as i','w.system_id','i.system_id')
    .where({'w.id':id,'w.trigger':'time','i.kind':'connectivity','i.state':'open','i.level':'action'})
    .whereRaw(`i.first_seen<w.to_ts AND i.last_seen>=w.from_ts AND i.first_seen>=w.from_ts-interval '45 seconds'`)
    .select('i.data','i.evidence','i.system_id','w.from_ts','w.to_ts').limit(2);
  if(items.length!==1)return;
  const {data,evidence,system_id,from_ts,to_ts}=items[0];
  if(!data?.proof||!Array.isArray(evidence)||!Array.isArray(data.at))return;
  const [start,end]=data.at;
  if(end<+new Date(from_ts)||end>=+new Date(to_ts))return;
  const ep=correlate(await eligible(db,evidence,start,end,true))[0];
  if(!ep||ep.proof!==data.proof||ep.anchor.system!==system_id||ep.witnesses[2].time!==end)return;
  return {version:1,base:0,floor:.85,kind:'connectivity',failures:ep.downs.length,successes:0,
    subjects:2,instants:3,span_seconds:Math.floor((end-start)/1000),rate:null,
    reason:'Multiple link members down with independently observed DNS timeouts. Shared cause uncertain.',
    refs:ep.downs.map(p=>p.id),fingerprint:ep.proof};
}
