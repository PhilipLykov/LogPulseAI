// Typed measurements of reporting freshness. No device or program name
// selects a floor. A stale report can reveal a monitoring problem, never
// a service outage or the service's time to failure.
type Age = {subject:string; age:number; limit:number; format:string};
const id=/^[a-z0-9][a-z0-9_.:@/-]{0,119}$/i;
const excluded=/(?:^|[\s_.:/@-])(?:demo|test|simulation|mock|unknown|redacted|none|null|replay)(?:[\s_.:/@-]|$)/i;
const stale=/^FAULT: status report is stale \(no update within ([1-9]\d{0,8}) seconds\); observed report age (\d{1,9}) seconds; allowed age ([1-9]\d{0,8}) seconds$/;

// Decode only flat, unambiguous records. Reject duplicate keys and echoes
// of faults in unrelated fields. A declared numeric limit is mandatory.
export function reportAge(message:string):Age|undefined {
  const text=message.replace(/^- - /,'');
  if(!text.startsWith('{')||text.length>4096||/[\\\x00-\x1f\x7f]/.test(text))return;
  let r:Record<string,unknown>;
  try {r=JSON.parse(text);} catch{return;}
  const keys=Object.keys(r);
  if(keys.length!==text.split(',').length)return;
  if(keys.length===3&&typeof r.resource==='string'&&id.test(r.resource)&&!excluded.test(r.resource)&&
     typeof r.report_age_seconds==='number'&&Number.isSafeInteger(r.report_age_seconds)&&r.report_age_seconds>=0&&
     typeof r.allowed_age_seconds==='number'&&Number.isSafeInteger(r.allowed_age_seconds)&&r.allowed_age_seconds>0) {
    return {subject:r.resource,age:r.report_age_seconds,limit:r.allowed_age_seconds,format:'seconds'};
  }
  if(keys.length!==4||r.event!=='service_health_transition'||typeof r.service!=='string'||!id.test(r.service)||
     excluded.test(r.service)||typeof r.message!=='string'||typeof r.summary!=='string')return;
  const match=stale.exec(r.message);
  if(!match||match[1]!==match[3])return;
  const suffix=': Needs attention: '+r.message.slice(7);
  if(!r.summary.endsWith(suffix))return;
  const label=r.summary.slice(0,-suffix.length);
  if(!/^[\p{L}\p{N}][\p{L}\p{N} ._/-]{0,100}$/u.test(label)||excluded.test(label))return;
  return {subject:r.service,age:Number(match[2]),limit:Number(match[3]),format:'status'};
}
