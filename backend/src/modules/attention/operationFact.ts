import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { deliveryFact } from './delivery.js';
import { specialist } from './specialists.js';

type Line = {message: string; program?: string | null};
export type OperationFact = {
  family: 'http' | 'operation' | 'job_delivery' | 'postfix';
  action: string;
  subject?: string;
  outcome: 'failure' | 'success';
  request?: string;
  /** A final delivery result only. A failed HTTP attempt may still be retried. */
  terminal?: boolean;
};

const hash=(...parts:string[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const unknown=/^(?:unknown|none|null|undefined|redacted|filtered|masked|hidden|n\/a|-)$/i;
const simulation=/(?:^|[\s_.@/+:-])(?:example|demo|test|replay|mock|simulated?|simulation|simulator|dry[-_]run)(?:[\s_.@/+:-]|$)/i;
const controls=/[\x00-\x1f\x7f\u2028\u2029]/;
const identifier=/^[A-Za-z0-9][\w.@:/+-]{0,255}$/;

function id(value: unknown) {
  if (typeof value==='number' && Number.isSafeInteger(value) && value>=0 && !Object.is(value,-0)) return String(value);
  if (typeof value!=='string'||!identifier.test(value)||unknown.test(value)) return;
  return uuid.test(value)?value.toLowerCase():value;
}

// Only flat records with explicit keys and scalar tokens are supported. No
// accepted value contains comma or escape, so duplicated keys cannot disappear
// via JSON.parse. Never interpret text nested in a diagnostic message.
type Row=Record<string,unknown>;
function flat(text:string):Row|undefined {
  if (!text.startsWith('{')||!text.endsWith('}')||text.includes('\\')||/:\s*-?\d+[.eE]/.test(text)) return;
  try {
    const obj=JSON.parse(text);
    if(Object.keys(obj).length===text.split(',').length) return obj;
  } catch {return;}
}

const gateway='Gateway request failed ';
const access=/^(\S+) - \S+ \[(\d\d)\/([A-Za-z]{3})\/(\d{4}):(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d [+-](?:(?:0\d|1[0-3])[0-5]\d|1400)\] "([A-Z]+) (\S+) HTTP\/(?:1\.[01]|[23](?:\.0)?)" ([25]\d\d) /;
const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function validAccess(host:string,day:string,month:string,year:string) {
  if(simulation.test(host)||unknown.test(host)) return false;
  if(!isIP(host)&&(/^[0-9.]+$/.test(host)||
      !host.split('.').every(label=>/^[A-Za-z0-9](?:[\w-]{0,61}[A-Za-z0-9])?$/.test(label)))) return false;
  const m=months.indexOf(month),y=Number(year);
  return m>=0&&y>=1000&&Number(day)>0&&Number(day)<=new Date(Date.UTC(y,m+1,0)).getUTCDate();
}
function http(text:string,line:Line):OperationFact|undefined {
  // Delegate envelope and field checks (including rejection of a success
  // inside a failure envelope) to the same recognizer as module suggestions.
  // The specialist's incident key includes the status, which would silently
  // separate successes from failures when calculating a fraction.
  if(!specialist('http',line)) return;
  let method:string,path:string,status:string,request:string|undefined;
  if(text.startsWith(gateway)) {
    const body=text.slice(gateway.length);
    if(body.startsWith('{')) {
      const row=flat(body);
      if(!row||('requestId' in row&&'request_id' in row)||('durationMs' in row&&'duration_ms' in row)) return;
      method=String(row.method);
      path=String(row.path);
      status=String(row.status??row.statusCode??row.http_status);
      if('requestId' in row||'request_id' in row) {
        request=id(row.requestId??row.request_id);
        if(!request) return;
      }
    } else {
      const match=/^http_status=(5\d\d) method=([A-Z]+) path=(\S+)/.exec(body);
      if(!match) return;
      [,status,method,path]=match;
    }
    if(!/^5\d\d$/.test(status)) return;
  } else {
    // Read only the status after the request line, never the size, path,
    // user agent or referer. Ignore 4xx (including 499) on both sides.
    const match=access.exec(text);
    if(!match||!validAccess(match[1],match[2],match[3],match[4])) return;
    [,,,,,method,path,status]=match;
  }
  if(simulation.test(path)) return;
  const leaf=path.slice(path.lastIndexOf('/')+1);
  const param=uuid.test(leaf)?'#uuid':/^\d{1,20}$/.test(leaf)?'#decimal':'';
  const route=param?path.slice(0,-leaf.length)+param:path;
  const action=hash('http',method,route);
  return {family:'http',action,outcome:status[0]==='5'?'failure':'success',
    ...(param?{subject:hash('subject',action,leaf.toLowerCase())}:{}),
    ...(request?{request:hash('request',action,request)}:{})};
}

const names=['operation','action'];
const outcomes=['outcome','result','status'];
const subjects=['object_id','resource_id','item_id'];
const requests=['request_id','requestId'];
const fields=new Set([...names,...outcomes,...subjects,...requests,'target']);

// e.g. {"operation":"publish","target":"warehouse","object_id":"p1","request_id":"r1","outcome":"failed"}
// One explicit result per operation. target alone identifies an affected
// resource. When an object ID is supplied too, target scopes the operation.
// A request is a correlation key, never a substitute for a resource ID.
function structured(row:Row):OperationFact|undefined {
  if(Object.keys(row).some(k=>!fields.has(k))) return;
  const present=(keys:string[])=>keys.filter(k=>Object.hasOwn(row,k));
  const ns=present(names),os=present(outcomes),ss=present(subjects),rs=present(requests);
  if(ns.length!==1||os.length!==1||ss.length>1||rs.length>1) return;
  const name=row[ns[0]],status=row[os[0]];
  if(typeof name!=='string'||!id(name)||simulation.test(name)||typeof status!=='string') return;
  const outcome=/^(?:failure|failed)$/.test(status)?'failure':
    /^(?:success|succeeded|completed)$/.test(status)?'success':undefined;
  if(!outcome) return;
  const target=id(row.target),object=id(row[ss[0]]),request=id(row[rs[0]]);
  if(('target' in row&&(!target||simulation.test(target)))||(ss.length&&!object)||(rs.length&&!request)) return;
  if(!target&&!object&&!request) return;
  const subject=object??target;
  const action=hash('operation',name,object&&target?target:'');
  return {family:'operation',action,outcome,
    ...(subject?{subject:hash('subject',action,subject)}:{}),
    ...(request?{request:hash('request',action,request)}:{})};
}

// Delivery parsers establish whether a delivery actually completed or
// failed. Collapse aliases and same-domain fanout of one queue item into
// one item for impact measurement. A relay acceptance covers one hop only.
function delivery(text:string,program:string|undefined,row?:Row):OperationFact|undefined {
  const family=row?'job_delivery':'postfix';
  const d=deliveryFact(family,text,program);
  if(!d||d.state==='deferred') return;
  let action:string,work:string;
  if(row) {
    if(simulation.test(String(row.target))) return;
    action=hash(family,program??'',String(row.queue),String(row.target));
    work=String(row.job_id);
  } else {
    const match=/^(\w+): to=<[^<>@]+@([^<>@]+)>/.exec(text);
    if(!match||!program) return;
    action=hash(family,program.split('/')[0],match[2].toLowerCase());
    work=match[1];
  }
  return {family,action,subject:hash('subject',action,work),request:hash('request',action,work),
    outcome:d.state==='failed'?'failure':'success',terminal:true};
}

/** Only observed outcomes. Scope every fact to the actual sender, source
 * and monitored system before grouping. An absent fact conveys no result.
 * Even an explicit success cannot establish general service recovery. */
export function operationFact(line:Line):OperationFact|undefined {
  if(!line||typeof line.message!=='string'||!line.message||line.message.length>4096||controls.test(line.message)) return;
  if(line.program!=null&&(typeof line.program!=='string'||line.program.length>140||controls.test(line.program))) return;
  const program=line.program?.replace(/\[[1-9]\d{0,9}\]$/,'');
  if(program&&simulation.test(program)) return;
  const text=line.message.replace(/^- - /,'');
  if(text.startsWith('{')) {
    const row=flat(text);
    if(!row) return;
    return 'job_id' in row?delivery(text,program,row):structured(row);
  }
  if(program?.startsWith('postfix')&&text.includes(': to=<')) return delivery(text,program);
  if(text.startsWith(gateway)||text.includes(' HTTP/')) return http(text,line);
}
