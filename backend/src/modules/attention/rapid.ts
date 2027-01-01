import type {Knex} from 'knex';
import {point,type Point,type Wire} from './continuity.js';
import {applyBatch,emptyState,type State} from './continuityStore.js';
import {reviewPriority} from '../pipeline/reviewPriority.js';

const key='continuity_state_v1';
const stats={examined:0,priority:0,urgent:0,late:0,overflow:0,failures:0,checks:0,fast_passes:0,busy_passes:0,busy_scored:0,focused_passes:0,focused_scored:0,
  last_input:0,last_check:0,limited_until:0,streams:0,ambiguities:0,latest_commits:0};
const delays:number[]=[];
const candidates=new Map<string,{rank:number;received:number;ready:number;until:number}>();
const maxBatch=1024;
let pending:Point[]=[],limited=false;
let enabled=false;

// Keep only identifiers and scheduling metadata. Scoring and provider
// accounting remain the responsibility of the elected pipeline leader.
export function observeCommitted(rows:Wire[],stored:Set<string>){
  if(!enabled||!stored.size)return;
  try{
    stats.latest_commits=Date.now();
    for(const row of rows){
      if(!stored.has(row.id))continue;
      stats.examined++;
      const received=+new Date(row.received_at),t=+new Date(row.timestamp);
      if(!Number.isFinite(t+received)||received-t>90000||t-received>5000){stats.late++;continue;}
      const p=point(row);
      if(p){
        if(pending.length<maxBatch)pending.push(p);
        else{stats.overflow++;limited=true;}
      }
      const priority=p?.signal==='down'||(p?.pressure&&p.pressure.kind!=='upstream')?2:reviewPriority(row);
      // A high source severity still needs a timely verdict even when
      // the message describes a recovery or a negative test.
      const high=/^(error|critical|alert|emergency)$/i.test(row.severity??'');
      if(!priority&&!high)continue;
      const now=Date.now();stats.priority++;stats.last_input=now;
      if(priority===2)stats.urgent++;
      if(candidates.size<2048)candidates.set(row.id,{rank:priority,received,ready:t,until:now+120000});
      else stats.overflow++;
      delays.push(Math.max(0,now-received));
      if(delays.length>4096)delays.splice(0,512);
    }
  }catch{stats.failures++;limited=true;}
}
export function rapidStatus(){
  const times=delays.slice().sort((a,b)=>a-b);
  return {...stats,buffered:pending.length,priority_buffer:candidates.size,latency_samples:times.length,
    provisional_p95_ms:times.length?times[Math.ceil(times.length*.95)-1]:null};
}

// Do not discard a miss at its latency objective. Age by receipt rather
// than device time and prevent a stream of new alarms overtaking old work.
export function prioritySelection(now:number){
  for(const [id,value] of candidates)if(value.until<now)candidates.delete(id);
  const weight=(item:{rank:number;received:number})=>now-item.received>=10000?3:item.rank;
  return [...candidates].filter(([,v])=>v.ready<=now).sort((a,b)=>weight(b[1])-weight(a[1])||a[1].received-b[1].received)
    .slice(0,512).map(([id])=>id);
}
export function forgetPriority(ids:Iterable<string>){
  for(const id of ids)candidates.delete(id);
}
export function completedPriority(ids:string[],scored:number,focused=false){
  forgetPriority(ids);
  if(focused){stats.focused_passes++;stats.focused_scored+=scored;}
  stats.busy_passes++;stats.busy_scored+=scored;
}

export function startRapid(db:Knex,wake:(ids:string[])=>Promise<boolean>){
  enabled=true;
  let stopped=false,busy=false,waking=false,next=0,deadline=0;
  const flush=async()=>{
    if(busy||stopped||(!pending.length&&!limited&&Date.now()<deadline))return;
    busy=true;
    const batch=pending,partial=limited;
    pending=[];limited=false;
    try{
      const state:State=await db.transaction(async t=>{
        await t.raw("SET LOCAL statement_timeout='2s'");
        await t.raw("SET LOCAL lock_timeout='400ms'");
        await t.raw('SELECT pg_advisory_xact_lock(54017,157)');
        const row=await t('app_config').where({key}).first('value');
        const value:State=row?.value??emptyState();
        const now=Date.now();
        await applyBatch(t,value,batch,now,partial);
        if(batch.length||partial||row)await t('app_config').insert({key,value:JSON.stringify(value)})
          .onConflict('key').merge(['value']);
        return value;
      });
      const streams=Object.values(state.cursors);
      stats.streams=streams.length;stats.checks++;stats.last_check=Date.now();
      stats.limited_until=state.limitedUntil;
      stats.ambiguities=streams.reduce((n,s)=>n+s.skipped,0);
      deadline=Infinity;
      for(const cursor of streams)for(const gap of cursor.pending)if(!gap.shown)deadline=Math.min(deadline,gap.due);
    }catch{
      stats.failures++;
      if(pending.length+batch.length>maxBatch){limited=true;stats.overflow++;}
      else pending=batch.concat(pending);
      limited ||= partial;
    }finally{busy=false;}
  };
  const timer=setInterval(()=>{
    void flush();
    if(stopped||waking||!candidates.size||Date.now()<next)return;
    const ids=prioritySelection(Date.now());
    if(!ids.length)return;
    waking=true;next=Date.now()+3000;
    void wake(ids).then(ran=>{
      if(!ran)return;
      // Only committed scores and verified non-pending rows clear a hint.
      stats.fast_passes++;
    }).catch(()=>{stats.failures++;}).finally(()=>{waking=false;});
  },2000);
  timer.unref();
  return async()=>{
    clearInterval(timer);enabled=false;
    for(let i=0;busy&&i<40;i++)await new Promise(resolve=>setTimeout(resolve,50));
    if(!busy)await flush();
    stopped=true;
  };
}
