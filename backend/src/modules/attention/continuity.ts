import {pressureSample,type Sample} from './pressure.js';
import {createHash} from 'node:crypto';

export type Wire = {
  id:string; system_id:string; log_source_id?:string|null; source_ip?:string|null; host?:string|null;
  message:string; program?:string|null; severity?:string|null; timestamp:string|Date; received_at:string|Date;
  service?:string|null; connector_id?:string|null; raw?:unknown; seq?:unknown; restricted?:boolean;
};
export type Point = {
  id:string; system:string; sender:string; host:string; stream:string; time:number; received:number;
  pressure?:Sample; seq?:number; boot?:boolean; group?:string; member?:string; signal?:'down'|'up'|'dns'; restricted?:boolean;
};
export const digest=(...values:string[])=>createHash('sha256').update(JSON.stringify(values)).digest('hex');
const key=/^[a-zA-Z0-9][\w./:-]{0,63}$/;
export function memberState(message:string,program?:string|null) {
  if(!message||message.length>512) return;
  if(program==='kernel') {
    const m=/^([\w.-]{1,32}): \(slave ([\w.-]{1,32})\): link status definitely (down, disabling slave|up(?:, [1-9]\d* Mbps (?:full|half) duplex)?)$/.exec(message);
    if(m) return {group:m[1],member:m[2],signal:m[3].startsWith('down')?'down' as const:'up' as const};
  }
  // Deliberately small cross-platform contract. Do not recognize quoted
  // incident reports, examples or structured tests as transitions.
  if(message.startsWith('{') && message.includes('"link_state"')) {
    try {
      const o=JSON.parse(message);
      if(o?.event==='link_state' && Object.keys(o).length===4 &&
        typeof o.group==='string' && key.test(o.group) && typeof o.interface==='string' && key.test(o.interface)
        && (o.state==='down'||o.state==='up'))
        return {group:o.group as string,member:o.interface as string,signal:o.state as 'down'|'up'};
    } catch { /* not structured evidence */ }
  }
}
function dnsFailure(s:string) {
  if(!s || s.length>2048 || /\b(?:test|simulation|dry.run|example|resolved|recovered|succeeded|previously|historical)\b/i.test(s)) return false;
  return /^(?:time="[^"]+" )?level=error msg="\[resolver\] failed to query external DNS server" .*\berror="[^"]*i\/o timeout"/.test(s) ||
    /^(?:DNS|Resolver) (?:query|lookup) (?:failed: )?(?:timed out|timeout|network unreachable)(?: for [\w.-]+)?$/i.test(s);
}
function sequence(row:Wire) {
  let raw=row.raw;
  if(typeof raw==='string'){
    if(raw.length>32768||!raw.includes('"syslog_identity"'))return;
    try{raw=JSON.parse(raw);}catch{return;}
  }
  const n=row.seq??(raw as {syslog_identity?:{seq?:unknown}})?.syslog_identity?.seq;
  if((typeof n==='string'||typeof n==='number')&&/^\d{1,10}$/.test(String(n))&&Number(n)<=4294967295)return Number(n);
}
export function point(row:Wire):Point|undefined {
  const seq=sequence(row);
  const link=memberState(row.message,row.program);
  const dns=!link && dnsFailure(row.message);
  const pressure=pressureSample(row);
  if(seq===undefined&&!link&&!dns&&!pressure)return;
  const sender=row.source_ip?.trim().toLowerCase().replace(/^::ffff:/,'');
  const host=row.host?.trim().toLowerCase();
  if(!row.log_source_id||!sender||!host||host==='-'||sender==='-'||host.length>253)return;
  const time=+new Date(row.timestamp), received=+new Date(row.received_at);
  if(!Number.isFinite(time+received)||received-time>90000||time-received>5000)return;
  return {id:row.id,system:row.system_id,sender,host,stream:digest(row.system_id,row.log_source_id,sender,host),
    time,received,seq,pressure,restricted:row.restricted,
    boot:seq!==undefined && /^(?:%SYS-\d-RESTART:|System (?:booted|restarted)\b)/i.test(row.message),
    ...(dns?{signal:'dns' as const}:link)};
}

export type Episode={anchor:Point; downs:Point[]; witnesses:Point[]; returns:Point[]; proof:string};
const byTime=(a:Point,b:Point)=>a.time-b.time||a.id.localeCompare(b.id);
const sameGroup=(a:Point,b:Point)=>a.stream===b.stream&&a.group===b.group;
// One independent witness stream, not votes per packet. Restrict formation
// to a short onset and don't choose a cause between competing link groups.
export function correlate(points:Point[]):Episode[] {
  const sorted=points.filter(p=>p.signal).sort(byTime);
  const groups=new Map<string,Point[]>();
  for(const p of sorted)if(p.signal!=='dns'){
    const k=p.stream+'/'+p.group;
    const g=groups.get(k)??[];
    g.push(p);groups.set(k,g);
  }
  const anchors:Point[][]=[];
  for(const g of groups.values()){
    const members=new Map<string,Point>();
    for(const p of g){
      if(p.signal==='up'){members.delete(p.member!);continue;}
      if(p.restricted||members.has(p.member!))continue;
      members.set(p.member!,p);
      const cohort=[...members.values()].filter(d=>p.time-d.time<=10000);
      if(cohort.length>=3){anchors.push(cohort);break;}
    }
  }
  if(anchors.length>32)return [];
  const out:Episode[]=[];
  for(const cohort of anchors){
    const anchor=cohort[0];
    if(anchors.some(g=>g!==cohort&&Math.abs(g[0].time-anchor.time)<=45000))continue;
    const streams=new Map<string,Point[]>();
    for(const p of sorted){
      if(p.signal!=='dns'||p.restricted||p.time<cohort[2].time||p.time-anchor.time>45000||
        p.system===anchor.system||p.sender===anchor.sender||p.host===anchor.host)continue;
      const distinct=streams.get(p.stream)??[];
      if(!distinct.length||p.time-distinct.at(-1)!.time>=2000)distinct.push(p);
      streams.set(p.stream,distinct);
    }
    const candidates=[...streams.values()].filter(v=>v.length>=3&&v.at(-1)!.time-v[0].time>=6000)
      .sort((a,b)=>a[0].time-b[0].time||a[0].id.localeCompare(b[0].id));
    if(!candidates.length)continue;
    const v=candidates[0], witnesses=[v[0],v[1],v.find((p,i)=>i>=2&&p.time-v[0].time>=6000)!];
    const group=groups.get(anchor.stream+'/'+anchor.group)!;
    const end=witnesses[2].time;
    if(group.some(p=>p.time>=anchor.time&&p.time<=end&&(p.signal==='up'||p.restricted)))continue;
    const downs=group.filter(p=>p.signal==='down'&&!p.restricted&&p.time>=anchor.time&&p.time<=Math.min(end,anchor.time+10000))
      .filter((p,i,a)=>a.findIndex(x=>x.member===p.member)===i).slice(0,32);
    const returns=verifiedReturns(downs,group);
    const proof=digest(...[...downs,...witnesses].map(p=>p.id));
    out.push({anchor,downs,witnesses,returns,proof});
  }
  return out;
}
export function verifiedReturns(downs:Point[],group:Point[]) {
  const ups:Point[]=[];
  for(const d of downs){
    const last=group.filter(p=>sameGroup(d,p)&&p.member===d.member&&p.time>d.time).sort(byTime).at(-1);
    if(last?.signal==='up'&&!last.restricted&&!group.some(p=>sameGroup(d,p)&&p.member===d.member&&p.time===last.time&&p.signal==='down'))ups.push(last);
  }
  return ups;
}

export type Gap={first:number;last:number;left:Point;right:Point;due:number;missing:number[];shown?:number};
export type Cursor={last:Point; trusted:boolean; generation:number; back?:Point; pending:Gap[]; skipped:number};
export type GapUpdate={gap:Gap;remaining:number;filled:boolean};
export function track(cursor:Cursor|undefined,p:Point):Cursor {
  if(p.seq===undefined)throw Error('Missing sequence');
  const start=(trusted=false):Cursor=>({last:p,trusted,generation:p.time,pending:[],skipped:cursor?.skipped??0});
  if(!cursor)return start();
  const c=cursor, n=p.seq, before=c.last.seq!;
  if(p.boot&&p.time>=c.last.time&&p.id!==c.last.id)return start();
  if(n===before||p.time<c.generation-1000)return c;
  for(const g of c.pending)if(n>=g.first&&n<=g.last&&p.time>=g.left.time-2000&&p.time<=g.right.time+2000){
    g.missing=g.missing.filter(x=>x!==n);return c;
  }
  if(p.time<c.last.time-2000)return c;
  if(n<before){
    // Rollover, reboot without a boot message, or a delayed old packet.
    // A single backward observation never opens a new epoch.
    if(n<=1&&p.time>=c.last.time)return start();
    if(c.back && n===c.back.seq!+1 && p.time>=c.back.time && c.back.time>c.last.time)return start(true);
    c.back=p;return c;
  }
  c.back=undefined;
  const lost=n-before-1;
  if(lost>256||p.time-c.last.time>1800000){
    const next=start();next.skipped++;return next;
  }
  if(lost&&c.trusted){
    if(c.pending.length<16)c.pending.push({first:before+1,last:n-1,left:c.last,right:p,
      due:p.received+45000,missing:Array.from({length:lost},(_,i)=>before+i+1)});
    else c.skipped++;
  }
  c.trusted=lost===0||c.trusted;c.last=p;
  return c;
}
export function settle(c:Cursor,now:number):GapUpdate[]{
  const changes:GapUpdate[]=[];
  c.pending=c.pending.filter(g=>{
    if(!g.missing.length){if(g.shown)changes.push({gap:g,remaining:0,filled:true});return false;}
    if(now>=g.due&&g.shown!==g.missing.length){g.shown=g.missing.length;changes.push({gap:g,remaining:g.missing.length,filled:false});}
    return now-g.due<600000;
  });
  return changes;
}
