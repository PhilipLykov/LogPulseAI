import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

export const specialists = [
  {id:'http',name:'HTTP route failures',description:'Group server errors by method, route and status. Distinguish retries on one item from failures across items.',
    inputs:'Gateway request failed (JSON or key-value), or common and combined access logs with a simple path.',
    hint:'Use the response status. Separate affected items from retries. One response cannot prove route availability or an outage.'},
  {id:'network',name:'Interface instability',description:'Review recurring down signals on one interface, keeping the physical and protocol layers separate.',
    inputs:'LINK or LINEPROTO UPDOWN transitions with an interface name.',
    hint:'Count down observations per interface and layer. Confirm the port role and dependent services before inferring impact.'},
  {id:'database',name:'PostgreSQL health',description:'Distinguish connection pressure, deadlocks and timeouts from normal startup and maintenance.',
    inputs:'postgres or postgresql server messages with level, optionally timestamp, PID and session.',
    hint:'A failed statement or rejected connection affects that attempt. A readiness message does not prove that contention has cleared.'},
  {id:'container',name:'Docker lifecycle',description:'Track health checks, memory exhaustion and restarts separately for each container.',
    inputs:'docker events --format "{{.Type}} {{.Action}} {{.Actor.ID}}" with program docker, docker-events or dockerd.',
    hint:'A restart does not confirm recovery. A healthy check covers only the same container and its check, never memory exhaustion or a wider service.'},
  {id:'auth',name:'SSH authentication',description:'Detect recurring login failures from one peer and distinguish the accounts attempted.',
    inputs:'OpenSSH sshd or sshd-session authentication results with method, peer address and port.',
    hint:'Distinguish failed logins from compromise. A successful login does not establish intent or clear earlier security evidence.'},
] as const;

export type SpecialistId=typeof specialists[number]['id'];
type Observation={
  identity:string; resource:string; title:string; detail:string; axis:number;
  state:'symptom'|'direct'|'return'|'routine'; member?:string;
};

// Identity is further scoped to the emitter by the caller. Keep item, account,
// peer, session and URL values out of display fields and the observed member set.
const hash=(...parts:string[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const placeholder=/^(?:unknown|none|null|redacted|masked|hidden|undefined|filtered|-)$/i;
const nonLive=/(?:^|[_.@/-])(?:example|demo|test|replay|mock|simulated?|simulation|simulator|dry-run|dry_run)(?:[_.@/-]|$)/i;
const item=/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const gateway='Gateway request failed ';
const fields=new Set(['method','path','status','http_status','statusCode','reason','durationMs','duration_ms','requestId','request_id']);

function gatewayJson(body:string) {
  // Strict flat schema. Reject duplicate keys, escapes, conflicting status
  // columns, unsupported diagnostics and numeric coercion before grouping.
  if (!body.startsWith('{') || body.includes('\\') || /:\s*-?\d+[.eE]/.test(body)) return;
  try {
    const row=JSON.parse(body);
    const keys=Object.keys(row);
    if(body.split(',').length!==keys.length || !keys.every(k=>fields.has(k)) ||
        keys.filter(k=>['status','statusCode','http_status'].includes(k)).length!==1 ||
        ('reason' in row && row.reason!=='Internal failure detail suppressed.')) return;
    for(const k of ['durationMs','duration_ms']) if(k in row && (!Number.isSafeInteger(row[k]) || row[k]<0)) return;
    for(const k of ['requestId','request_id']) if(k in row && (typeof row[k]!=='string' || !/^[\w-]{1,128}$/.test(row[k]))) return;
    const code=row.status??row.http_status??row.statusCode;
    if(!['string','number'].includes(typeof code) || typeof row.method!=='string' || typeof row.path!=='string') return;
    return [row.method,row.path,String(code)] as string[];
  } catch {return;}
}

const kv=/^http_status=([45]\d\d) method=([A-Z]{3,7}) path=(\/[\w/-]{0,511})(?: reason=Internal failure detail suppressed\.)?$/;
const access=/^\S{1,255} - \S{1,255} \[\d\d\/[A-Za-z]{3}\/\d{4}:\d\d:\d\d:\d\d [+-]\d{4}\] "([A-Z]{3,7}) (\/[\w/-]{0,511}) HTTP\/\d(?:\.\d)?" ([1-5]\d\d) (?:\d+|-)(?: "[^"]*" "[^"]*")?$/;
function http(text:string): Observation|undefined {
  let request:string[]|undefined;
  if(text.startsWith(gateway)) {
    const body=text.slice(gateway.length);
    const m=kv.exec(body);
    request=m?[m[2],m[3],m[1]]:gatewayJson(body);
    if(!request || !/^[45]\d\d$/.test(request[2])) return;
  } else {
    if(!text.includes(' HTTP/')) return;
    request=access.exec(text)?.slice(1);
  }
  if(!request) return;
  const [method,path,status]=request;
  if(!/^(?:GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS)$/.test(method) || !/^\/[\w/-]{0,511}$/.test(path) || path.includes('//')) return;
  // Keep tenant IDs and API versions in the route. Only group terminal IDs.
  const leaf=path.slice(path.lastIndexOf('/')+1);
  const uuid=item.test(leaf);
  const param=uuid?'#uuid':/^\d{1,20}$/.test(leaf)?'#number':'';
  const route=param?path.slice(0,-leaf.length)+param:path;
  const identity=hash('http',method,route,status);
  const failed=status.startsWith('5');
  return {identity,resource:method+' route '+hash(route).slice(0,10),title:'HTTP '+status+' response',
    detail:'Check request history on this route and compare affected items with total traffic.',
    axis:status==='504'?2:6,state:failed?'symptom':'routine',
    ...(param?{member:hash(identity,uuid?leaf.toLowerCase():leaf)}:{})};
}

const port=/^%(LINK|LINEPROTO)-[0-7]-UPDOWN: (Line protocol on )?Interface ([a-zA-Z][\w.:/-]{0,79}), changed state to (down|up)\.?$/;
function network(text:string): Observation|undefined {
  const m=port.exec(text);
  if(!m || (m[1]==='LINK' && m[2]) || placeholder.test(m[3])) return;
  const identity=hash('network',m[1],m[3]);
  const name=/^(?:(?:Fast|Gigabit|TenGigabit|TwentyFiveGig|FortyGigabit|HundredGig)?Ethernet|Port-channel|Vlan|Gi|Fa|Te|Eth)\d+(?:[./:]\d+)*$/i.test(m[3])
    ?m[3]:'Interface '+hash(m[3]).slice(0,10);
  // UP goes to the existing layer-aware link tracker. A count of DOWN
  // observations is not a count of completed flaps.
  return {identity,resource:name,title:(m[1]==='LINK'?'Link ':'Line protocol ')+m[4],
    detail:'Verify the interface role and check paired transitions on the same layer.',
    state:m[4]==='down'?'symptom':'routine',axis:6};
}

// Same optional session prefix as ingest/operationalImpact. Do not parse SQL,
// error fragments in statements or appendices with unverified session IDs.
const pg=/^(?:\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})? [A-Z]{2,6} \[[1-9]\d{0,9}\] (?:([\w.-]{1,63}@[\w.-]{1,63}) )?)?(ERROR|FATAL|LOG): +(.+)$/;
function database(text:string,program:string): Observation|undefined {
  if(!/^postgres(?:ql)?$/.test(program)) return;
  const m=pg.exec(text);
  if(!m) return;
  const failure=(kind:string,title:string,detail:string,axis:number):Observation=>({
    identity:hash('postgres',kind,m[1]?.split('@')[1]??''),resource:'PostgreSQL',
    title,detail,axis,state:'symptom',
  });
  if(m[2]==='FATAL' && m[3]==='sorry, too many clients already')
    return failure('connections','Database connection refused','Check open sessions and connection pool limits.',6);
  if(m[2]==='ERROR') {
    if(m[3]==='deadlock detected')
      return failure('deadlock','Database deadlock','Inspect concurrent transactions and lock ordering.',2);
    if(m[3]==='canceling statement due to lock timeout')
      return failure('lock','Database lock timeout','Check blockers and transaction duration.',2);
    if(m[3]==='canceling statement due to statement timeout')
      return failure('statement','Database statement timeout','Compare statement latency with the configured limit.',2);
  }
  if(m[2]==='LOG' && /^(?:database system is ready to accept (?:read only )?connections|checkpoint starting: (?:time|wal))$/.test(m[3]))
    return {identity:hash('postgres','routine'),resource:'PostgreSQL',title:'Database activity',
      detail:'Server lifecycle or maintenance record.',axis:6,state:'routine'};
}

// Docker's CLI projection avoids labels and arbitrary health-check output.
// https://github.com/moby/moby/blob/master/api/types/events/events.go
const docker=/^container (health_status: (?:healthy|unhealthy|running)|oom|restart|start|stop|die|destroy) ([a-f0-9]{64})$/;
function container(text:string,program:string): Observation|undefined {
  if(!/^(?:docker|docker-events|dockerd)$/.test(program)) return;
  const m=docker.exec(text);
  if(!m || /^0+$/.test(m[2])) return;
  const action=m[1], health=action.startsWith('health_status: ');
  const identity=hash('container',m[2],health?'health':action);
  const resource='Container '+m[2].slice(0,12);
  if(health) return {identity,resource,title:'Container '+action.slice('health_status: '.length),axis:6,
    detail:'Check the latest probe result for this container.',
    state:action==='health_status: healthy'?'return':action==='health_status: unhealthy'?'direct':'routine'};
  if(action==='oom') return {identity,resource,axis:6,state:'direct',title:'Container out of memory',
    detail:'Check memory limits and affected processes. Confirm service impact separately.'};
  return {identity,resource,title:'Container '+action,detail:'Check exit history and planned maintenance.',
    axis:6,state:action==='restart'?'symptom':'routine'};
}

// https://github.com/openssh/openssh-portable/blob/master/auth.c (auth_log)
const ssh=/^(Failed|Accepted) (password|publickey|keyboard-interactive(?:\/pam)?) for (invalid user )?([\w.-]{1,64}) from ([a-fA-F0-9:.]{2,45}) port ([1-9]\d{0,4}) ssh2(?:: (?:ED25519|RSA|ECDSA|DSA) SHA256:[a-zA-Z0-9+/]{43})?$/;
function auth(text:string,program:string): Observation|undefined {
  if(!/^sshd(?:-session)?$/.test(program)) return;
  const m=ssh.exec(text);
  if(!m || (m[1]==='Accepted' && m[3]) || placeholder.test(m[4]) || Number(m[6])>65535 ||
      (text.includes('ssh2:') && m[2]!=='publickey')) return;
  const version=isIP(m[5]);
  if(!version) return;
  const ip=version===6?new URL('http://['+m[5]+']/').hostname:m[5];
  if(ip==='0.0.0.0' || ip==='[::]') return;
  const identity=hash('auth',m[2],ip);
  return {identity,resource:'SSH peer '+hash(ip).slice(0,10),title:'SSH '+m[2]+' '+m[1].toLowerCase(),
    detail:'Verify expected accounts and client activity. Multiple users may share an address.',
    state:m[1]==='Failed'?'symptom':'routine',member:hash(identity,m[4]),axis:1};
}

export function specialist(id:SpecialistId,line:{message:string;program?:string|null}): Observation|undefined {
  if(typeof line.message!=='string'||line.message.length>4096||/[\x00-\x1f\x7f\u2028\u2029]/.test(line.message)) return;
  const text=line.message.replace(/^- - /,'');
  if(line.program!=null && (typeof line.program!=='string' || line.program.length>140)) return;
  const program=(line.program??'').replace(/\[[1-9]\d{0,9}\]$/,'');
  if(nonLive.test(program)) return;
  switch(id) {
    case 'http': return http(text);
    case 'network': return network(text);
    case 'database': return database(text,program);
    case 'container': return container(text,program);
    case 'auth': return auth(text,program);
  }
}
