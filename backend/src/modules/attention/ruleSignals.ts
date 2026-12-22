import { measuredReturn, operationalImpact } from '../ingest/operationalImpact.js';
import { isStorageFailure } from '../ingest/storageFailure.js';
import { readOmfwd } from '../pipeline/omfwd.js';
import { observedOutcome } from '../pipeline/outcomePolicy.js';
import { customIdentity } from './customMatch.js';
import { observe, type Fact } from './incidents.js';
import { restart } from './modules.js';
import { operationFact } from './operationFact.js';
import { reportAge } from './reportAge.js';
import { specialist } from './specialists.js';

export type RuleEvent = {
  id:string; system_id:string; timestamp:Date|string; message:string;
  severity?:string|null; host?:string|null; program?:string|null; log_source_id?:string|null;
  source_ip?:string|null; service?:string|null; connector_id?:string|null;
};
export type RuleSignal = {
  kind:'failure'|'recovery'|'critical'|'start'|'warning';
  category:string;
  pair?:string;
  layer?:string;
};

const unknown=/^(?:-|unknown|localhost|0\.0\.0\.0|::|none|null|undefined|redacted|filtered|masked|hidden|n\/a)$/i;
const simulation=/(?:^|[_.@/-])(?:example|demo|replay|mock|simulated?|simulation|simulator|dry[-_]run)(?:[_.@/-]|$)/i;
const known=(value?:string|null)=>!!value?.trim()&&!unknown.test(value.trim());

// Pair keys never contain a printable resource, endpoint, action or host. The
// caller still has to check ordering, exclusions, ACK and the evidence period.
function paired(e:RuleEvent, kind:RuleSignal['kind'], category:string, resource:string, layer?:string):RuleSignal {
  const result:RuleSignal={kind,category};
  if(layer)result.layer=layer;
  if(!known(e.system_id)||!known(e.log_source_id)||!known(resource)||
      !(known(e.host)||known(e.source_ip)))return result;
  const key=customIdentity('audit/'+category+'/'+(layer??''),
    {...e,program:e.program?.replace(/\[[1-9]\d{0,9}\]$/,'')},resource);
  if(key)result.pair=key;
  return result;
}

function fact(e:RuleEvent,score:number):Fact {
  return {id:e.id,system_id:e.system_id,timestamp:e.timestamp,message:e.message,
    host:e.host??undefined,program:e.program??undefined,log_source_id:e.log_source_id??undefined,
    source_ip:e.source_ip??undefined,service:e.service??undefined,connector_id:e.connector_id??undefined,
    axis:6,score};
}

// A duplicate status field must not erase a contradiction during JSON.parse.
// Only inspect simple producer reports. Quotes in strings and nested metadata
// can make the shape ambiguous, in which case the audit makes no assertion.
function flatRecord(text:string):boolean {
  if(text.includes('\\'))return false;
  try {
    const row=JSON.parse(text);
    return Object.keys(row).length===(text.match(/"[^"]*"\s*:/g)?.length??0) &&
      Object.values(row).every(x=>x==null||typeof x!=='object');
  }catch{return false;}
}

/** Read-only evidence for reviewing a rule, independent of stored scores.
 * "recovery" means the producer reported a return at this layer. It does
 * not authorize resolution or prove that the service recovered end to end.
 * Neither the syslog level alone nor a model result produces a signal here.
 */
export function ruleSignal(e:RuleEvent):RuleSignal|undefined {
  const raw=e.message;
  if(!raw||typeof raw!=='string'||raw.length>16384||!Number.isFinite(+new Date(e.timestamp)))return;
  const program=e.program?.replace(/\[[1-9]\d{0,9}\]$/,'');
  if(program && simulation.test(program))return;
  const payload=raw.startsWith('- - {')?raw.substring(4):raw;
  const impact=operationalImpact(payload,e.program);
  if(impact&&!payload.startsWith('{'))return {kind:'critical',category:impact.kind};
  if(/[\x00-\x1f\x7f\u2028\u2029]/.test(raw))return;
  const text=raw.replace(/^- - /,'');

  if(text.startsWith('{')) {
    // A measured return must use the same capability and intervention budget.
    // Extra replicas cannot reverse a blocked write or a missed deadline.
    const ok=measuredReturn(payload,e.program);
    const resource=impact?.resource??ok?.resource;
    if(resource && known(resource)) {
      const measurement=JSON.parse(payload);
      const capacity='response_seconds' in measurement;
      const scope=capacity?[resource,measurement.response_seconds]:
        [resource,measurement.required_replicas,measurement.total_replicas];
      return paired(e,impact?'critical':'recovery',capacity?'capacity_deadline':'replicas',JSON.stringify(scope));
    }
    if(text.includes('"report_age_seconds"')||text.includes('status report is stale')) {
      const age=reportAge(raw);
      if(age && age.age>age.limit)return {kind:'warning',category:'stale_report'};
    }
    if(text.includes('"event"') && flatRecord(text)) {
      if(isStorageFailure(raw))return {kind:'critical',category:'storage'};
      // observe's check parser is gated by the incident admission threshold.
      // Read only its explicit loss fact. Never use the supplied score, generic
      // check classification or a cumulative counter as evidence of loss.
      if(text.includes('"dropped"')&&observe(fact(e,.65))?.impact==='data_loss')
        return {kind:'critical',category:'data_loss'};
      if(text.includes('"service_health_transition"') && text.includes('FAULT: daemon failure (exit-code)') &&
          observedOutcome(raw,e.program)?.operational_risk===.65)
        return {kind:'failure',category:'health_report'};
    }
  }
  if(text.startsWith('%')) {
    if(text.startsWith('%PORT_SECURITY-') && observedOutcome(raw,e.program)?.it_security===.75)
      return {kind:'failure',category:'security'};
    const link=specialist('network',e);
    if(link) return paired(e,link.state==='symptom'?'failure':'recovery','link',link.identity,
      text.startsWith('%LINEPROTO-')?'LINEPROTO':'LINK');
    return;
  }
  const noun=/^(Service|Endpoint|Interface|Resource) /i.exec(text)?.[1];
  if(noun || program==='systemd') {
    if(program==='systemd'&&restart(e))return {kind:'warning',category:'restart_scheduled'};
    const o=observe(fact(e,0));
    if(noun && o?.kind==='availability' && known(o.resource) && o.resource!=='resource')
      return paired(e,o.recovery?'recovery':'failure','availability',noun.toLowerCase()+'/'+o.resource);
    if(o?.kind==='unit' && !o.finished)
      return {kind:o.recovery?'start':'failure',category:'unit'};
  }
  if(program==='rsyslogd') {
    const f=readOmfwd(e,true);
    if(f)return paired(e,f.state==='suspended'?'failure':'recovery','forwarding',f.action);
  }
  if(text.startsWith('container ')) {
    const d=specialist('container',e);
    if(d && text.startsWith('container health_status: ') && d.state!=='routine')
      return paired(e,d.state==='return'?'recovery':'failure','container_health',d.identity);
    if(d && text.startsWith('container oom '))return {kind:'critical',category:'container_oom'};
    if(d && /^container (?:start|restart) /.test(text))return {kind:'start',category:'container'};
  }

  // A successful request, a login or a routine checkpoint never clears a
  // previous failure. A failed operation can be hidden without a wider outage.
  if(program?.startsWith('sshd')&&specialist('auth',e)?.state==='symptom')
    return {kind:'warning',category:'authentication'};
  if(program?.startsWith('postgres')&&specialist('database',e)?.state==='symptom')
    return {kind:'warning',category:'database'};
  if((text.startsWith('{') && /"(?:operation|action|job_id)"/.test(text)) ||
      text.startsWith('Gateway request failed ') || text.includes(' HTTP/') || program?.startsWith('postfix')) {
    const operation=operationFact(e);
    if(operation?.outcome==='failure')return {kind:'failure',category:operation.family};
  }
}
