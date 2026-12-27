import {delivery, restart, type ModuleId} from './modules.js';
import { createHash, randomUUID } from 'node:crypto';
import { isStorageFailure } from '../ingest/storageFailure.js';
import { measuredReturn, operationalImpact } from '../ingest/operationalImpact.js';

export type Policy = { rule_id: string; mode: 'expected'|'repeat'|'transient'|'important';
  grace_seconds: number; repeat_count: number; repeat_seconds: number };
export type Fact = {
  id: string; system_id: string; timestamp: Date | string; message: string;
  host?: string; source_ip?: string; log_source_id?: string; service?: string; connector_id?: string;
  modules?:ModuleId[]; supplemental?:boolean;
  program?: string; template_id?: string; policy?: Policy; score: number; axis: number; high_axes?: number[];
};
type Level = 'action'|'review'|'history';
type Data = {
  observedHost?:string;
  module?:string; members?:Array<[string,number]>;
  axis: number; peak: number; at: number[]; mode?: Policy['mode']; rule?: string;
  due?: number; lastWindow: string; strong: boolean; opened?: string;
  attempts?:Array<[number,number]>; ageSeconds?:number; terminal?:boolean;
  reason?: string; ended?: string; family?: string; layers?: string[]; lastLayer?: string; sender?: string; started?:number; firstFinish?:number; impact?: 'storage'|'data_loss';
};
export type Incident = {
  id:string; system_id:string; incident_key:string; resource:string; kind:string;
  level:Level; state:'open'|'acknowledged'|'resolved'; title:string; detail:string; count:number;
  first_seen: Date; last_seen: Date; acknowledged_at: Date|null; resolved_at:Date|null;
  evidence:string[]; parent_id:string|null; data:Data;
};
export type Observation = {
  key:string; kind:string; resource:string; title:string; detail:string; recovery:boolean;
  attempt?:number; delivery?:ReturnType<typeof delivery>;
  lossClass?:string; finished?:boolean;
  strong:boolean; axis:number; score:number; at:number; fact:Fact; layer?:string; family?:string; impact?:'storage'|'data_loss';
};

const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const labels: Record<string,string> = {
  write_blocked:'Write operation blocked', service_unavailable:'Service unavailable',
  quorum_lost:'Insufficient replicas', capacity_deadline:'Capacity deadline',
  link:'Link down', unit:'Service failed', security:'Access control violation',
  availability:'Resource unavailable', check:'Monitored condition',
};
const axisNames = ['','Security','Performance','Failure risk','Anomaly','Audit','Operations'];
const resource = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const link = /^%(LINK-[0-7]-UPDOWN|LINEPROTO-[0-7]-UPDOWN): (?:Line protocol on )?Interface ([\w.:/-]{1,80}), changed state to (up|down)\.?$/;
const security = /^%PORT_SECURITY-\d-PSECURE_VIOLATION: Security violation occurred, caused by MAC address [\da-f.:-]+ on port ([\w:/-]{1,80})\.?$/i;
const unit = /^(Failed to start|Started|Finished) ([\w@.:-]+\.service)(?: - [^\r\n]+)?[.]?$/;
const exited = /^([\w@.:-]+\.service): Main process exited, code=(?:exited|killed|dumped), status=[1-9]\d{0,3}\/[A-Z0-9_-]+[.]?$/;
const failed = /^((?:[\w@.:-]|\\x[\da-fA-F]{2})+\.service): Failed with result '(?:exit-code|timeout|signal|oom-kill|core-dump)'\.?$/;
const availability = /^(?:Service|Endpoint|Interface|Resource) ([\w.:/-]{1,90}) (?:is |changed state to )?(unavailable|down|available|up|restored)\.?$/i;
const placeholder = /^(?:-|unknown|localhost|0\.0\.0\.0|::)$/i;
function identified(v?:string) { return !!v && !placeholder.test(v); }

// The host is a label reported with the event, never independent evidence
// of a dependency. Do not extract it from message text or substitute a relay.
export function observedHost(value:unknown) {
  return typeof value==='string' && identified(value) && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value)
    ? value : undefined;
}

/** Identity never depends on free-form descriptions, raw similarity or arrival order. */
export function observe(f:Fact): Observation | undefined {
  const at = new Date(f.timestamp).getTime();
  if (!Number.isFinite(at) || !Number.isFinite(f.score) || f.score < 0 || f.score > 1) return;
  const message = f.message.trim().replace(/^- - /,'');
  const program = f.program?.replace(/\[\d+\]$/, '');
  const sender = [f.system_id, f.log_source_id, f.connector_id, f.service, f.host, f.source_ip, program];
  const identity = identified(f.host) || identified(f.source_ip) || identified(f.service);
  const impact = operationalImpact(f.message, f.program ?? null);
  const storage = isStorageFailure(f.message);
  const port = link.exec(message);
  const denial = security.exec(message);
  const lifecycle = /^(?:systemd)(?:\[\d+\])?$/.test(f.program ?? '') ? unit.exec(message) : null;
  // systemd reports a successful oneshot with Finished, even when
  // there is no long-running process to emit Started.
  const finished=lifecycle?.[1]==='Finished';
  // Keep forwarded failure identities consistent with the guarded SQL.
  // Only a known manager or an authenticated forwarding shape may name a
  // failing unit. Do not broaden the separate return recognizers.
  const pidPrefix=/^systemd\[[1-9]\d{0,9}\]: /;
  const manager=program==='systemd' || ((!f.program || f.program==='-') && pidPrefix.test(message)) ||
    (f.host==='systemd' && f.program==='1' && f.message.startsWith('- - ') &&
      f.log_source_id && identified(f.source_ip));
  const failure = manager ? failed.exec(message.replace(pidPrefix,'')) ??
    (program==='systemd' ? exited.exec(message) : null) : null;
  const status = availability.exec(message);
  let name = '', kind = '', detail = '', recovery = false;
  let axis = f.axis || 6;
  let score = f.score;
  if (f.modules?.length && f.log_source_id && identity && !impact && !storage &&
      ![1,5].some(a=>f.high_axes?.includes(a) || (f.axis===a && f.score>=Math.fround(.65)))) {
    const d=delivery(f,f.modules);
    if (d && (d.state!=='completed'||score<Math.fround(.65))) {
      const mail=d.module==='postfix';
      const key=hash([f.system_id,f.log_source_id,f.connector_id,f.service,f.host,f.source_ip,d.module,d.key]);
      const age=d.ageSeconds!=null?' Producer wait '+Math.floor(d.ageSeconds)+' s.':'';
      const label=mail?'Mail delivery':'Job delivery';
      return {key,kind:'delivery',at,fact:f,delivery:d,axis:score>=Math.fround(.65)?axis:2,
        score,resource:(mail?'Mail item ':'Job ')+key.slice(0,10),
        recovery:d.state==='completed',strong:d.state==='failed'||score>=Math.fround(.90),
        title:label+(d.state==='failed'?' failed':' pending'),
        detail:(d.state==='failed'?'One delivery failed. Check the target and final disposition.':
          'A single operation was deferred. Check its target and retry policy.')+age};
    }
    const cycle=f.modules.includes('systemd') && restart(f);
    if (cycle) return {key:hash([...sender,'restart',cycle.unit]),kind:'restart',resource:cycle.unit,
      at,fact:f,axis:6,score,strong:score>=Math.fround(.90),title:'Scheduled service restart',
      detail:'Check subsequent starts and failures for the same unit.',recovery:false,attempt:cycle.attempt};
  }
  if (impact) {
    kind = impact.kind;
    name = impact.resource ?? f.service ?? program ?? 'service';
    axis = impact.criterion === 'failure_prediction' ? 3 : 6;
    score = Math.max(score, impact.score);
    detail = impact.kind === 'capacity_deadline'
      ? 'Estimated time remaining ' + Math.floor(impact.secondsRemaining) + ' s. Response budget ' + impact.responseSeconds + ' s.'
      : 'Direct failure evidence. Verify availability and the affected resource.';
  } else if (denial) {
    kind = 'security'; name = denial[1]; axis = 1;
    detail = 'A control blocked access. Investigate the endpoint and policy.';
  } else if (port) {
    kind = 'link';
    name = port[2]; recovery = port[3]==='up';
    detail = 'Check the interface role and current state. One transition cannot establish service impact.';
  } else if (failure || lifecycle && (!finished || (
    !!f.log_source_id && resource.test(lifecycle[2]) && !storage && !f.policy && score<Math.fround(.65)
    && !f.high_axes?.length && (identified(f.host)||identified(f.source_ip))))) {
    kind = 'unit'; name = lifecycle?.[2] ?? failure![1]; recovery = finished || lifecycle?.[1]==='Started';
    detail = 'Check the named unit and its dependents.';
  } else if (status) {
    kind = 'availability'; name = status[1]; recovery = /^(up|available|restored)$/i.test(status[2]);
    detail = 'Check the affected resource and service path.';
  } else {
    if (!f.policy && score < Math.fround(0.65)) return;
    kind = 'check';
    name = f.service || program || 'event';
    detail = 'Review the supporting event and its impact.';
  }
  if (!resource.test(name)) name = 'resource';
  if (recovery && !identity) return;
  let transition:string|undefined;
  let lossClass:string|undefined;
  // Group only attributed symptoms sharing a sender, class and
  // resource scope. No text similarity or inferred infrastructure identity.
  let family: string|undefined;
  let dropped=false;
  if (kind==='check' && f.log_source_id && identified(f.host) && identified(f.source_ip) &&
      message.startsWith('{') && message.length<=16384) {
    try {
      const obj=JSON.parse(message);
      // A positive counter alone can be cumulative. Only a report about
      // loss in this batch is actionable. Never sum counters as event totals.
      dropped=Number.isSafeInteger(obj.dropped) && obj.dropped>0 &&
        typeof obj.event==='string' && /(?:^|_)(?:queue_full|overflow|dropped|data_loss)$/.test(obj.event) &&
        typeof obj.summary==='string' && /\b(?:batch|records?|packets?|messages?|data) (?:was|were) (?:lost|dropped)\b/i.test(obj.summary) &&
        !/\b(?:not|never|no|simulated|previously|example|recovered|test|yesterday|historical)\b/i.test(obj.summary) &&
        Object.keys(obj).every(k=>['event','summary','dropped','suppressed'].includes(k)) &&
        !/\b(?:replay|test|demo|simulation)\b/i.test(program??'');
      if (dropped && /^[A-Za-z][A-Za-z0-9_.-]{1,95}$/.test(obj.event)) lossClass='data_loss/'+obj.event;
      // Identify the reported condition, not a changing age or retry counter.
      const symptom=typeof obj.summary==='string' &&
        (/\b(?:heartbeat|health check|status report|measurement|sample|telemetry|report) (?:is |has become )?(?:stale|overdue|missing)\b/i.test(obj.summary)
          ? 'stale' : /\b(?:daemon failure|failed to start|process exited|crash loop)\b/i.test(obj.summary) ? 'failure' : undefined);
      if (axis===6 && !storage && !dropped && typeof obj.service==='string' && resource.test(obj.service) &&
          typeof obj.event==='string' && /^[a-zA-Z0-9_.-]{1,64}_health_transition$/.test(obj.event) &&
          symptom && !/\b(?:resolved|test|historical|previous|previously|no(?! update\b)|not|simulated|restored|recovered)\b/i.test(obj.summary) &&
          Object.keys(obj).every(k=>['event','service','message','summary'].includes(k))) {
        name=obj.service;
        transition=obj.event+'/'+symptom;
        family=hash([...sender,axis,transition,'health symptoms']);
        detail=symptom==='stale'?'Health data is stale. Check the reporting path and verify service health independently.'
          :'Service health changed. Check the service and its shared dependencies.';
      }
      const code=obj.error_errno ?? obj.errno ?? obj.error_code;
      const subject=obj.volume ?? obj.mount ?? obj.device ?? obj.resource ?? obj.partition ?? null;
      if ((storage || (obj.success===false && obj.error_class && !obj.recovered && !obj.resolved && !obj.simulated)) &&
          code!=null && /^[A-Za-z0-9_-]{1,32}$/.test(String(code)) &&
          (subject===null || typeof subject==='string')) {
        family=hash([f.system_id,f.log_source_id,f.host,f.source_ip,f.connector_id,
          storage?'storage':obj.error_class,String(code),subject]);
      }
    } catch { /* Free text and incomplete payloads are independent observations. */ }
  }
  const dimension=kind==='check' ? [axis,lossClass ?? transition ?? f.template_id ?? hash([f.message])] : [];
  const key=hash([...sender,kind,name,...dimension]);
  if (storage) detail='Storage operation failed. Check available capacity, inodes and quotas on the reporting host.';
  if (dropped) detail='Sender reported actual data loss. Verify the consumer, queue capacity and missing interval.';
  const strong = storage || dropped || !!impact || !!denial || axis===1 && score>=0.75 || score>=Math.fround(0.9);
  return { key, kind, resource:name, family, lossClass,...(finished && kind==='unit'?{finished:true}:{}), impact:storage?'storage':dropped?'data_loss':undefined, layer:port?.[1].split('-')[0], title:transition?.endsWith('/stale')?'Health data stale':transition?'Service health changed':dropped?'Data loss reported':storage?'Storage operation failed':(kind==='check' ? axisNames[axis]+' signal' :
    labels[kind] ?? 'Protocol down'), detail, recovery, strong, axis, score, at, fact:f };
}

const rank = {history:0,review:1,action:2};
const resolved = (item:Incident, at:number, why:string) => {
  item.state='resolved'; item.resolved_at=new Date(at); item.data.ended=why;
  item.detail=why; delete item.data.due;
};
function escalate(item:Incident, level:Level, window:string) {
  if (rank[level] <= rank[item.level]) return;
  item.level=level;
  item.state='open'; item.acknowledged_at=null;
  if (level==='action') item.data.opened=window;
}
export function advance(item:Incident,until:number,window:string) {
  if (item.state==='resolved' || until < +new Date(item.last_seen)) return false;
  if (item.data.started && item.data.started+120000<=until && window!=='timer') {
    resolved(item,until,'Start observed. No repeat failure in the next 120 s of processed logs. End-to-end health unverified.');
    return true;
  }
  if (item.data.due && item.data.due<=until) {
    delete item.data.due;
    if (item.kind==='instability') {
      resolved(item,until,'Review period ended. Absence of repeats does not verify service health.');
      return true;
    }
    if (item.data.mode==='transient') {
      escalate(item,'review',window);
      item.detail='No matching return was observed during the grace period. Verify the current state.';
    } else if (item.data.mode==='repeat' && item.level==='history') {
      resolved(item,until,'Observation period ended below the recurrence threshold.');
    }
    return true;
  }
  // Inactivity is not proof of service recovery. Archive only one-shot
  // observations, with an explicit reason, never a confirmed ongoing fault.
  if (['check','security','restart','delivery'].includes(item.kind) && until-+new Date(item.last_seen)>=86400000) {
    resolved(item,until,'Archived after 24 h without a new observation. Recovery is unverified.');
    return true;
  }
  return false;
}

/** Run on a chronological, eligible sample of one system. Use event time
 * rather than wall time. The caller serializes and deduplicates windows. */
export function reduceWindow(previous:Incident[], facts:Fact[], window:string, until:number,
    witnesses?:Map<string,Incident>) {
  const active = new Map<string,Incident>();
  const dirty = new Map<string,Incident>();
  const mark = (item:Incident) => {dirty.set(item.id,item);};
  for (const item of previous) {
    if (item.state!=='resolved') active.set(item.incident_key,item);
  }
  // A quick return ends one interruption. Multiple *separate* interruptions
  // on one resource are a different condition, also across adjacent windows.
  const returns=new Map<string,{at:number,id:string}[]>();
  function remember(i:Incident) {
    if (i.data.mode!=='transient' || !i.data.ended?.startsWith('Matching return') || !i.evidence[0]) return;
    const list=returns.get(i.incident_key)??[];
    list.push({at:+new Date(i.first_seen),id:i.evidence[0]});
    returns.set(i.incident_key,list);
  }
  for(const i of previous) if(i.state==='resolved') remember(i);
  const seen = new Set<string>();
  const observations = facts.flatMap((f):Observation[]=>{
    const healthy=measuredReturn(f.message,f.program ?? null);
    if (!healthy) {
      const o=observe(f);
      return o?[o]:[];
    }
    if (!identified(f.host) && !identified(f.source_ip) && !identified(f.service)) return [];
    return healthy.kinds.map(kind=>({
      fact:f, at:new Date(f.timestamp).getTime(), resource:healthy.resource,kind,
      title:'Measured return',detail:'',recovery:true,strong:false,axis:6,score:0,
      key:hash([f.system_id,f.log_source_id,f.connector_id,f.service,f.host,f.source_ip,
        f.program?.replace(/\[\d+\]$/,''),kind,healthy.resource]),
    }));
  })
    .sort((a,b)=>a.at-b.at || Number(a.recovery)-Number(b.recovery));
  for (const o of observations) {
    const f=o.fact;
    const dedup=o.key+':'+f.id;
    if (seen.has(dedup) || !Number.isFinite(o.at) || o.at>until) continue;
    seen.add(dedup);
    let item=active.get(o.key);
    if (item && o.at < +new Date(item.last_seen)) continue;
    // Low assessment exit records are read only to invalidate a run of
    // successful jobs. They cannot create an incident by themselves.
    if(!item && o.kind==='unit' && !o.recovery && !f.policy && o.score<Math.fround(.65)
      && !f.message.replace(/^- - /,'').startsWith('Failed to start ')) continue;
    if (item && advance(item,o.at,window)) {
      mark(item);
      if (item.state==='resolved') {active.delete(o.key); item=undefined;}
    }
    if (o.recovery) {
      if (!item || o.at<=+new Date(item.last_seen)) continue;
      if(o.finished) {
        // Scope is the exact unit and sender. A later successful job
        // does not restore an earlier failed job, a host or a channel.
        if(item.level!=='review'||item.state!=='open'||item.data.axis!==6||
           item.data.mode||item.data.strong||item.data.started||item.data.opened||
           item.evidence.includes(f.id)) continue;
        const first=item.data.firstFinish;
        if(first!=null && o.at-first<120000)continue;
        item.evidence=[...item.evidence.slice(-7),f.id];
        item.data.lastWindow=window;
        item.last_seen=new Date(o.at);
        if(first==null) {
          item.data.firstFinish=o.at;
          item.detail='One later job finished. Waiting for another completion at least 120 seconds later.';
        } else {
          resolved(item,o.at,'Two later jobs finished at least 120 seconds apart. The failed run and end-to-end health remain unverified.');
          active.delete(o.key);
        }
        mark(item);continue;
      }
      if (o.delivery) {
        // A terminal failure cannot be reversed by a new operation using
        // the same identifier. A decreasing queue age signals possible reuse.
        if (item.data.terminal || o.delivery.ageSeconds!=null && item.data.ageSeconds!=null &&
            o.delivery.ageSeconds<item.data.ageSeconds) continue;
        item.detail=o.delivery.module==='postfix'
          ? 'The same item was accepted at this delivery stage. End-to-end service health remains unverified.'
          : 'The same job completed for this target. Other jobs and service health remain unverified.';
        item.title=o.delivery.module==='postfix'?'Delivery stage accepted':'Job completed';
      }
      // Each layer must report its own return. Protocol up alone cannot
      // resolve a physical link failure, even on the same interface.
      if (o.layer && item.data.layers?.length) {
        if (!item.data.layers.includes(o.layer)) continue;
        item.data.layers=item.data.layers.filter(l=>l!==o.layer);
        if (item.data.layers.length) {
          item.evidence=[...item.evidence.slice(-7),f.id];mark(item);continue;
        }
      }
      item.evidence=[...item.evidence.slice(-7),f.id];
      item.last_seen=new Date(o.at);
      item.data.lastWindow=window;
      if (item.kind==='unit') {
        // Starting a process does not prove that it stays up. A restart
        // loop is one continuing incident until a processed quiet interval.
        delete item.data.firstFinish;
        item.data.started??=o.at;
        delete item.data.due;
        item.detail='Start observed. Checking for a repeat failure over 120 seconds.';
        mark(item);continue;
      }
      const seconds=Math.ceil((o.at-+new Date(item.first_seen))/1000);
      resolved(item,o.at,'Matching return observed after '+seconds+' s. '+(o.delivery ? item.detail : 'Verify end-to-end service health.'));
      remember(item);
      active.delete(o.key); mark(item); continue;
    }
    const p=f.policy;
    let desired:Level = o.score>=0.8 || p?.mode==='important' ? 'action' : 'review';
    if(o.delivery?.state==='deferred' && !o.strong && p?.mode!=='important') desired='review';
    if(o.delivery?.state==='failed') desired='action';
    if (!o.strong && p && p.mode!=='important') desired='history';
    if(o.attempt!==undefined && !p && !o.strong && o.score<.8) desired='history';
    if (!item) {
      item={id:randomUUID(),system_id:f.system_id,incident_key:o.key,resource:o.resource,
        kind:o.kind,title:o.title,detail:o.detail,level:desired,state:'open',count:0,
        first_seen:new Date(o.at),last_seen:new Date(o.at),resolved_at:null,acknowledged_at:null,
        parent_id:null,evidence:[],data:{axis:o.axis,peak:o.score,at:[],mode:p?.mode,rule:p?.rule_id,
          lastWindow:window,strong:o.strong,opened:desired==='action'?window:undefined}};
      active.set(o.key,item);
      if (p?.mode==='transient' && (identified(f.host)||identified(f.source_ip)||identified(f.service))) {
        const recent=(returns.get(o.key)??[]).filter(r=>r.at>o.at-600000 && r.at<o.at).sort((a,b)=>a.at-b.at);
        if (recent.length>=2) {
          const issueKey=hash([o.key,'instability']);
          let issue=active.get(issueKey);
          if (issue && advance(issue,o.at,window)) {
            mark(issue);
            if (issue.state==='resolved') {active.delete(issueKey);issue=undefined;}
          }
          if (!issue) {
            issue={...item,id:randomUUID(),incident_key:issueKey,kind:'instability',
              title:'Recurring interruptions',level:'review',first_seen:new Date(recent[0].at),
              data:{axis:6,at:[],peak:o.score,strong:false,lastWindow:window}};
            active.set(issueKey,issue);
          }
          issue.last_seen=new Date(o.at);
          issue.data.lastWindow=window;
          issue.data.due=o.at+600000;
          issue.detail='At least three distinct interruptions in 10 minutes. Check the role and shared path.';
          issue.evidence=[...recent.slice(-7).map(r=>r.id),f.id];
          issue.count=recent.length+1;
          mark(issue);
        }
      }
    }
    const companion=o.layer && item.data.lastLayer && item.data.lastLayer!==o.layer &&
      o.at-+new Date(item.last_seen)<=3000 && !item.data.layers?.includes(o.layer);
    if (o.layer) {
      item.data.layers=Array.from(new Set([...(item.data.layers??[]),o.layer]));
      item.data.lastLayer=o.layer;
    }
    if(item.data.firstFinish!=null) {
      delete item.data.firstFinish;
      item.detail='Another failure followed a completed job. Check the run history.';
    }
    if (item.data.started) {
      delete item.data.started;
      item.detail='Failure returned after process restart. Check the restart loop and shared resources.';
    }
    if (o.delivery) {
      if(o.delivery.state==='failed') item.data.terminal=true;
      if(!item.data.terminal || o.delivery.state==='failed') item.detail=o.detail;
      item.data.ageSeconds=Math.max(item.data.ageSeconds??0,o.delivery.ageSeconds??0);
    }
    if(o.attempt!==undefined) {
      const attempts=(item.data.attempts??[]).filter(([ms])=>ms>o.at-600000);
      const last=attempts.at(-1);
      if(!last || (last[0]<o.at && last[1]!==o.attempt)) {
        if(last && last[1]>o.attempt) attempts.length=0;
        attempts.push([o.at,o.attempt]);
      }
      item.data.attempts=attempts.slice(-3);
      if(attempts.length>=3) {
        item.detail='Three distinct restart attempts in ten minutes. Inspect this unit for a restart loop.';
        if(!p && item.level!=='action') desired='review';
      } else if(!p && !o.strong && o.score<.8) desired='history';
    }
    // One unit exit can have several different diagnostics in the
    // same instant. Keep every witness and the strongest assessment.
    const sameExit=item.kind==='unit' && item.count>0 && o.at===+new Date(item.last_seen);
    if (!companion && !sameExit) item.count++;
    witnesses?.set(f.id,item);
    item.data.observedHost=observedHost(f.host);
    item.data.family=o.family;
    item.data.impact=o.impact;
    if (o.impact==='data_loss') item.detail=o.detail;
    if (['link','availability','unit'].includes(item.kind) && f.log_source_id &&
        (identified(f.host)||identified(f.source_ip))) {
      item.data.sender=hash([f.system_id,f.log_source_id,f.connector_id,f.host,f.source_ip,f.program?.replace(/\[\d+\]$/,''),item.kind]);
    }
    if(!o.delivery || !item.data.terminal || o.delivery.state==='failed') item.title=o.title;
    if(o.attempt!==undefined && item.data.attempts?.length===3) item.title='Possible restart loop';
    if (o.family || o.kind==='capacity_deadline') item.detail=o.detail;
    item.last_seen=new Date(o.at);
    item.evidence=[...item.evidence.slice(-7),f.id];
    item.data.lastWindow=window;
    item.data.peak=Math.max(item.data.peak,o.score);
    item.data.strong ||= o.strong;
    if (p?.mode==='repeat') {
      if (item.data.rule!==p.rule_id) item.data.at=[];
      item.data.at=item.data.at.filter(t=>t>o.at-p.repeat_seconds*1000);
      if (!companion && item.data.at.at(-1)!==o.at) item.data.at.push(o.at);
      item.data.at=item.data.at.slice(-p.repeat_count);
      if (item.data.at.length>=p.repeat_count) {
        desired=o.score>=0.8?'action':'review';
        item.detail='Repeated at '+p.repeat_count+' distinct times within '+p.repeat_seconds+' s.';
      }
      item.data.due=o.at+p.repeat_seconds*1000;
    } else if (p?.mode==='transient' && desired==='history') {
      item.data.due ??= o.at+p.grace_seconds*1000;
    } else delete item.data.due;
    item.data.mode=p?.mode; item.data.rule=p?.rule_id;
    escalate(item,desired,window);
    mark(item);
  }
  for (const item of active.values()) {
    if (item.data.mode==='expected' && item.level==='history' && !item.data.started) {
      resolved(item,until,'Expected observation retained for evidence.'); mark(item);
    } else if (advance(item,until,window)) mark(item);
  }
  // Concurrent interrupted resources on a single sender warrant review
  // even during a grace period. Group only unresolved, non-critical peers.
  const peers=new Map<string,Incident[]>();
  for (const item of active.values()) {
    if (item.data.firstFinish!=null || !item.data.sender || item.state!=='open' || item.data.strong || item.level==='action'
        || until-+new Date(item.last_seen)>900000) continue;
    const cluster=peers.get(item.data.sender)??[];
    cluster.push(item);peers.set(item.data.sender,cluster);
  }
  for (const [key,cluster] of peers) {
    if (new Set(cluster.map(i=>i.resource)).size<3) continue;
    cluster.sort((a,b)=>+new Date(a.last_seen)-+new Date(b.last_seen));
    const changed=cluster.filter(i=>i.data.lastWindow===window);
    if (!changed.length) continue;
    const newest=+new Date(cluster.at(-1)!.last_seen);
    const overlapping=cluster.filter(i=>newest-+new Date(i.last_seen)<=120000);
    if (new Set(overlapping.map(i=>i.resource)).size<3) continue;
    for (const i of overlapping) {
      i.data.family=hash([key,'multiple']);
      i.detail='Concurrent interruptions on '+overlapping.length+' resources. Check shared infrastructure and affected services.';
      escalate(i,'review',window);
      mark(i);
    }
  }
  // One expandable group, separate ownership, evidence and ACK for every
  // service. Do not claim a single disk was responsible without telemetry.
  const groups=new Map<string,Incident[]>();
  for (const item of active.values()) {
    if (!item.data.family || item.state==='resolved') continue;
    const k=item.data.family+':'+item.level+':'+item.state;
    const group=groups.get(k)??[];
    group.push(item);groups.set(k,group);
  }
  for (const group of groups.values()) {
    const anchor=group.filter(i=>until-+new Date(i.last_seen)<=900000)
      .sort((a,b)=>+new Date(a.first_seen)-+new Date(b.first_seen)||a.id.localeCompare(b.id))[0];
    for (const item of group) {
      const parent=anchor && item!==anchor && until-+new Date(item.last_seen)<=900000 ? anchor.id : null;
      if (item.parent_id!==parent) {item.parent_id=parent;mark(item);}
    }
  }
  return [...dirty.values()];
}
