import type { Fact, Incident } from './incidents.js';
import type { ModuleId } from './modules.js';
import { customIdentity, matchCustom, type Rule } from './customMatch.js';
import { owner } from './customStore.js';
import { specialist, specialists } from './specialists.js';
import { randomUUID } from 'node:crypto';

type Signal={
  f:Fact; time:number; kind:'custom'|'specialist'; key:string; module:string; resource:string; axis:number;
  title:string; detail:string; state:'direct'|'return'|'symptom'; member?:string;
};

// Supplemental reviews are never opening/quiet witnesses. Raw messages,
// instruction strings and capture values are not saved in these checkpoints.
export function trackModules(previous:Incident[],facts:Fact[],modules:ModuleId[],rules:Rule[],window:string,until:number) {
  const builtins=specialists.filter(s=>modules.includes(s.id));
  const assigned=rules.filter(r=>r.enabled).map(r=>({r,module:owner(r)}));
  const enabled=new Set([...builtins.map(b=>b.id),...assigned.map(a=>a.module)]);
  const active=new Map<string,Incident>(),changed=new Map<string,Incident>();
  const end=(item:Incident,time:number,reason:string)=>{
    item.resolved_at=new Date(time);
    item.state='resolved';
    item.data.ended=reason;
    item.detail=reason;
    item.data.lastWindow=window;
    active.delete(item.incident_key);
    changed.set(item.id,item);
  };
  for(const p of previous) if(p.data.module&&p.state!=='resolved') {
    if(!enabled.has(p.data.module)) end(p,until,'Analysis module changed. Archived without recovery evidence.');
    else active.set(p.incident_key,p);
  }
  if(!enabled.size) return [...changed.values()];
  const signals:Signal[]=[];
  const seen=new Set<string>();
  for(const f of facts) {
    const time=+new Date(f.timestamp);
    if(!Number.isFinite(time)||time>=until||seen.has(f.id)||!f.log_source_id) continue;
    seen.add(f.id);
    for(const {r,module} of assigned) {
      if(f.log_source_id!==r.source_id||(f.program||'-')!==r.program) continue;
      const hit=matchCustom(r,f.message);
      if(!hit||hit.kind==='conflict') continue;
      const key=customIdentity(module,f,hit.key);
      if(key) signals.push({f,time,kind:'custom',key,module,resource:'Rule '+r.id.slice(0,8)+' · '+key.slice(0,8),
        title:r.name,detail:'Opening matched. No later paired return for this resource.',axis:r.axis,
        state:hit.kind==='opening'?'direct':'return'});
    }
    for(const {id} of builtins) {
      const hit=specialist(id,f);
      if(!hit||hit.state==='routine') continue;
      const key=customIdentity('specialist:'+id,{...f,program:f.program?.replace(/\[\d+\]$/,'')},hit.identity);
      if(key) signals.push({...hit,f,time,kind:'specialist',module:id,key,state:hit.state});
    }
  }
  signals.sort((a,b)=>a.time-b.time||Number(a.state==='return')-Number(b.state==='return'));
  for(const s of signals) {
    let item=active.get(s.key);
    if(item&&(s.time<+new Date(item.last_seen)||item.evidence.includes(s.f.id))) continue;
    if(s.state==='return') {
      if(item&&s.time>+new Date(item.last_seen)) {
        item.evidence=[...item.evidence.slice(-7),s.f.id];
        end(item,s.time,s.kind==='custom'?
          'Matched a later return from the same sender and resource. Wider service health is unverified.':
          'A later check for this container was healthy. Wider service health is unverified.');
      }
      continue;
    }
    if(item&&s.kind==='specialist'&&s.time-+new Date(item.last_seen)>=(item.level==='history'?600001:86400000)){
      end(item,s.time,'Observation period ended. Recovery is unverified.');
      item=undefined;
    }
    if(!item) {
      item={id:randomUUID(),system_id:s.f.system_id,incident_key:s.key,resource:s.resource,kind:s.kind,
        title:s.title,detail:s.detail,level:s.state==='direct'?'review':'history',state:'open',count:0,
        first_seen:new Date(s.time),last_seen:new Date(s.time),acknowledged_at:null,resolved_at:null,parent_id:null,
        evidence:[],data:{module:s.module,axis:s.axis,peak:0,at:[],lastWindow:window,strong:false}};
      active.set(s.key,item);
    }
    const d=item.data;
    d.lastWindow=window;
    d.peak=Math.max(d.peak,s.f.score);
    d.at=d.at.filter(t=>s.time-t<=600000);
    if(!d.at.includes(s.time)) d.at=[...d.at.slice(-7),s.time];
    if(s.member) {
      d.members=[...(d.members??[]).filter(([v,t])=>v!==s.member&&s.time-t<=600000).slice(-31),
        [s.member,s.time]];
    }
    if(d.at.length>=3&&item.level==='history') item.level='review';
    const n=d.members?.length??0;
    item.detail=s.detail+(n?' Distinct '+(s.module==='auth'?'accounts':'items')+' in the 10 min ending here: '+n+(n===32?'+':'')+'.':'');
    item.last_seen=new Date(s.time);
    item.count++;
    item.evidence=[...item.evidence.slice(-7),s.f.id];
    changed.set(item.id,item);
  }
  for(const i of active.values()) if(i.kind==='specialist'&&until-+new Date(i.last_seen)>=(i.level==='history'?600001:86400000)) {
    end(i,until,'Observation period ended. Recovery is unverified.');
  }
  return [...changed.values()];
}
