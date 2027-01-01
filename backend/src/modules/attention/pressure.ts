import {createHash} from 'node:crypto';
import {isIP} from 'node:net';

export const conditions = {
  upstream: {
    title:'Repeated upstream connection failures',
    detail:'A proxy could not connect to one target. Check reachability and fallback. Client impact unconfirmed.',
    floor:0, span:6000,
  },
  admission: {
    title:'Connections rejected at capacity',
    detail:'Repeated admission failures at the connection limit. Verify pool use and available slots.',
    floor:.85, span:10000,
  },
  storage: {
    title:'File writes rejected by storage',
    detail:'Repeated file writes failed for lack of space or quota. Check capacity and inodes. Data loss unconfirmed.',
    floor:.85, span:10000,
  },
  memory: {
    title:'Repeated memory exhaustion kills',
    detail:'Distinct processes were killed for lack of memory. Verify limits and actual service impact.',
    floor:.85, span:6000,
  },
} as const;
export type Condition=keyof typeof conditions;
type Failure={kind:Condition; target:string; attempt?:string};
export type Sample={id:string; system:string; host:string; time:number; received:number;
  scope:string; kind:Condition; attempt?:string; program:string};
type Source={id:string; system_id:string; host?:string|null; log_source_id?:string|null;
  connector_id?:string|null; service?:string|null; program?:string|null; source_ip?:string|null;
  message:string; timestamp:Date|string; received_at:Date|string; restricted?:boolean};

const emitter=/^[a-z][\w@.-]{0,94}$/i;
const placeholder=/^(?:unknown|none|localhost|0\.0\.0\.0|::|null|redacted|-)$/i;
const synthetic=/(?:^|[_.:@/-])(?:test|replay|example|demo|simulation|simulated|mock|dry-run)(?:[_.:@/-]|$)/i;
const pg=/^(?:\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})? [A-Z]{2,6} \[[1-9]\d{0,9}\] (?:[\w.-]+@[\w.-]+ )?)?(LOG|ERROR|FATAL|PANIC): +(.+)$/;
const proxy=/^\[error\] (\d+)#\d+: \*(\d+) connect\(\) failed \((?:111: Connection refused|113: Host is unreachable|101: Network is unreachable|110: Connection timed out)\) while connecting to upstream, client: ([\da-fA-F:.]+), server: ([\w.-]{1,128}), request: "[A-Z]{3,10} [^"\s]{1,1024} HTTP\/[\d.]+", upstream: "(https?):\/\/(\[[\da-fA-F:]+\]|[\d.]+):([1-9]\d{0,4})(?:\/[^"\s]*)?"(?:, (?:host|referrer): "[^"]*")*$/;
const kernel=/^(?:\[ *\d+\.\d+\] )?Out of memory: Killed process ([1-9]\d{0,9}) \(([\w.-]{1,32})\) total-vm:\d+kB, anon-rss:\d+kB, file-rss:\d+kB, shmem-rss:\d+kB(?:, UID:\d+ pgtables:\d+kB oom_score_adj:-?\d+)?$/;
const hash=(...keys:unknown[])=>createHash('sha256').update(JSON.stringify(keys)).digest('hex');

// Fail closed on embedded examples, client input, duplicate keys and extra
// status flags. Do not retain a path, URL, UID or user-supplied request text.
export function failure(message:string,program?:string|null):Failure|undefined {
  if(!message||message.length>4096||!program||
      !/^(?:- - |\[|\{|[0-9]|Out of memory: |FATAL:|ERROR:|LOG:|PANIC:)/.test(message))return;
  const name=program.replace(/\[\d{1,10}\]$/,'');
  if(!emitter.test(name)||synthetic.test(name)||placeholder.test(name)||/[\r\n\x00-\x1f]/.test(message))return;
  const line=message.replace(/^- - /,'');
  if(line.startsWith('[error] ')){
    const m=proxy.exec(line);
    if(!m||!isIP(m[3])||!isIP(m[6].replace(/^\[|\]$/g,''))||Number(m[7])>65535||synthetic.test(m[4]))return;
    return {kind:'upstream',target:m.slice(4,8).join('|'),attempt:m[1]+'/'+m[2]};
  }
  if(name==='kernel'){
    const m=kernel.exec(line);
    if(m)return {kind:'memory',target:'system',attempt:m[1]};
  }
  if(/^postgres(?:ql)?$/.test(name)){
    const m=pg.exec(line);
    if(!m)return;
    if(m[1]==='FATAL'&&/^(?:sorry, too many clients already|remaining connection slots are reserved for (?:roles with (?:the )?SUPERUSER attribute|roles with privileges of the "pg_use_reserved_connections" role|non-replication superuser connections))$/.test(m[2]))
      return {kind:'admission',target:'sessions'};
    // Relation/WAL failures already use the direct write-blocked proof.
    // An auxiliary file is evidence of blocked work, not of lost commits.
    const blocked=/^could not write file "(pg_stat_tmp\/[\w.-]{1,96})": (?:No space left on device|Disk quota exceeded)$/.exec(m[2]);
    if(blocked)return {kind:'storage',target:blocked[1]};
  }
  if(/^ERROR: +(?:cannot|could not) accept connection: (?:connection limit reached|no free connection slots)$/.test(line))
    return {kind:'admission',target:'sessions'};
  if(!line.startsWith('{')||!line.includes('"capability_failure"')||line.length>512||
     line.includes('\\')||line.split(',').length!==4)return;
  try{
    const o=JSON.parse(line);
    if(o?.event!=='capability_failure'||Object.keys(o).length!==4||
      typeof o.resource!=='string'||!/^[A-Za-z0-9][\w.:/-]{0,95}$/.test(o.resource)||
      placeholder.test(o.resource)||synthetic.test(o.resource)||
      typeof o.attempt!=='string'||!/^[A-Za-z0-9][\w.-]{0,63}$/.test(o.attempt)||placeholder.test(o.attempt))return;
    const kind:Condition|undefined=o.reason==='connection_limit'?'admission':o.reason==='write_no_space'?'storage':
      o.reason==='process_oom_killed'?'memory':o.reason==='upstream_unreachable'?'upstream':undefined;
    if(kind)return {kind,target:o.resource,attempt:o.attempt};
  }catch{ /* ordinary AI path */ }
}

export function pressureSample(e:Source):Sample|undefined {
  if(e.restricted||!e.log_source_id||!e.source_ip||!e.host||!e.program)return;
  const f=failure(e.message,e.program);
  if(!f)return;
  const time=+new Date(e.timestamp),received=+new Date(e.received_at);
  const host=e.host.trim().toLowerCase(),sender=e.source_ip.trim().toLowerCase().replace(/^::ffff:/,'');
  if(!Number.isFinite(time+received)||received-time>90000||time-received>5000||
    !host||host.length>128||placeholder.test(host)||!sender||placeholder.test(sender))return;
  const program=e.program.replace(/\[\d{1,10}\]$/,'');
  const scope=hash(e.system_id,e.log_source_id,e.connector_id??null,e.service??null,host,sender,program,f.kind,f.target);
  return {id:e.id,system:e.system_id,host,time,received,scope,program,kind:f.kind,
    attempt:f.attempt?hash(f.attempt):undefined};
}

// Separate event time, ingress time and observation identity. Three distinct
// attempts within 60 s must also span real time. A storm in one second is one vote.
export function sustained(samples:Sample[]){
  const sorted=[...samples].sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id));
  const start=sorted[0];
  if(!start||sorted.some(p=>p.scope!==start.scope||p.kind!==start.kind))return;
  const seen=new Set<string>();
  const unique=sorted.filter(p=>{
    const key=p.attempt??p.id;
    if(seen.has(key))return false;
    seen.add(key);return true;
  });
  for(let i=0;i<unique.length-2;i++){
    const a=unique[i],b=unique.find((p,j)=>j>i&&p.time-a.time>=2000);
    if(!b)break;
    const c=unique.find(p=>p.time-b.time>=2000&&p.time-a.time>=conditions[a.kind].span);
    if(c&&c.time-a.time<=60000){
      const refs=[a.id,b.id,c.id];
      return {a,b,c,refs,proof:hash(a.scope,...refs)};
    }
  }
}
