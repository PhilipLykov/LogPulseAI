import { v5 as uuidv5 } from 'uuid';
import { loadImpacts, type ServiceImpact } from '../attention/serviceImpact.js';
import type { Knex } from 'knex';
import {enabledModules,delivery} from '../attention/modules.js';
import { observe, type Fact } from '../attention/incidents.js';
import { NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';
import { VERIFIED_ASSESSMENT_SQL } from '../pipeline/normalSkip.js';
import { filterText, loadPrivacyFilterConfig, PRIVACY_FILTER_DEFAULTS, type PrivacyFilterConfig } from '../llm/llmPrivacyFilter.js';

type Witness = Fact & {
  received_at: Date | string;
  observed_at: Date | string;
  opening: boolean;
  important: boolean;
  linked: boolean;
};

export type TelegramSignal = {
  confirmation: 'direct'|'repeat'|'unconfirmed'|'incomplete';
  origin?: string;
  impact?: string;
  eventAt?: string;
  delayed?: boolean;
};

// A slow or malformed optional evidence query must not roll back scoring.
// On a nested transaction restore the caller's timeout before releasing its savepoint.
export async function boundedEvidence<T>(db:Knex,read:(sub:Knex)=>Promise<T>) {
  return db.transaction(async sub=>{
    const saved=(await sub.raw('SHOW statement_timeout')).rows[0].statement_timeout;
    await sub.raw("SET LOCAL statement_timeout='1500ms'");
    const result=await read(sub);
    await sub.raw("SELECT set_config('statement_timeout',?,true)",[saved]);
    return result;
  });
}

const maximum=128;
const useful=(v?:string)=>!!v && !/^(?:-|unknown|none|undefined|null|localhost|0\.0\.0\.0|::)$/i.test(v);

// No free-form message, template, finding or description becomes a label.
// Omit a field if filtering changes it, even with a custom replacement.
function identifier(raw:string|undefined,privacy:PrivacyFilterConfig,process=false) {
  const field=process ? raw?.replace(/\[\d+\]$/,'') : raw;
  if (!field || !useful(field) || field.length>48 ||
      !(process ? /^[A-Za-z][A-Za-z0-9_.-]*(?:\/[A-Za-z][A-Za-z0-9_.-]*)?$/ : /^[A-Za-z][A-Za-z0-9_-]*$/).test(field) ||
      /(?:passw|passwd|secret|credential|token|api[-_]?key|bearer|private|sk[-_]|gh[pousr]_|xox[baprs]-|\d{7}|[A-Za-z0-9]{22})/i.test(field)) return;
  const cfg={...PRIVACY_FILTER_DEFAULTS,llm_filter_enabled:true,filter_urls:true,custom_patterns:privacy.custom_patterns};
  if (filterText(field,cfg)!==field || (raw && filterText(raw,cfg)!==raw)) return;
  return field;
}

export function telegramOrigin(f:Fact,privacy:PrivacyFilterConfig) {
  const host=!privacy.strip_host_field ? identifier(f.host,privacy) : undefined;
  const sender=!privacy.strip_program_field ? identifier(f.program,privacy,true) : undefined;
  const service=!privacy.strip_program_field ? identifier(f.service,privacy,true) : undefined;
  const observed=observe(f);
  const resource=observed && ['availability','unit','service_unavailable'].includes(observed.kind) &&
      !privacy.strip_program_field && observed.resource!=='resource'
      ? identifier(observed.resource,privacy,true) : undefined;
  const names=[...new Set([host,service,sender,resource].filter((n):n is string=>!!n))];
  return names.join(' / ') || undefined;
}

const impactLabels: Record<string,string> = {
  data_loss:'Data dropped. Check consumer health and queue capacity.',
  storage:'Storage operation failed. Check capacity and quotas.',
  service_unavailable:'Unavailable. Check serving instances.',
  quorum_lost:'Quorum lost. Check replicas.',
  write_blocked:'Write blocked. Check storage and access.',
  capacity_deadline:'Capacity deadline. Restore headroom.',
  security:'Access control violation. Check the endpoint and policy.',
  unit:'Service failure. Check the unit and its dependencies.',
  link:'Interface down. Check the affected path.',
  availability:'Resource unavailable. Check the service path.',
};

// Bind the whole chain to the owner, criterion and half-open time range.
// An incident link is a ranking hint only. Recheck the underlying events
// on delivery, including after an ACK or a change to an exclusion.
async function witnesses(t:Knex,windowId:string,systemId:string,axis:number,prior:boolean) {
  const scope=prior
    ? "e.timestamp >= w.from_ts-interval '15 minutes' AND e.timestamp<w.from_ts"
    : 'e.timestamp >= w.from_ts AND e.timestamp<w.to_ts';
  const { rows }=await t.raw<{rows:Witness[]}>(`
    WITH active AS (
      SELECT jsonb_array_elements_text(i.evidence) AS event_id,i.data->>'mode' AS mode,i.level,
             i.data->>'opened'=w.id::text AS opening,
             i.data->>'impact' IN ('data_loss','storage') OR i.kind IN
              ('write_blocked','service_unavailable','quorum_lost','capacity_deadline') AS direct
      FROM windows w JOIN attention_incidents i ON i.system_id=w.system_id AND i.kind NOT IN ('custom','specialist')
      WHERE w.id=? AND w.system_id=? AND i.data->>'axis'=?
        AND (i.data->>'opened'=w.id::text OR i.data->>'lastWindow'=w.id::text AND i.state<>'resolved')
    ), links AS (
      SELECT event_id,bool_or(opening) AS opening,
             bool_or(mode='important' OR mode='repeat' AND level<>'history') AS important,
             bool_or(opening AND direct) AS linked
      FROM active GROUP BY event_id
    )
    SELECT e.id,e.system_id,e.log_source_id,e.host,e.source_ip,e.service,e.connector_id,
           e.template_id,e.program,e.timestamp,e.received_at,w.to_ts AS observed_at,
           e.message,s.score,s.criterion_id AS axis,a.opening,a.linked,a.important
    FROM windows w
    JOIN monitored_systems m ON m.id=w.system_id AND m.event_source='postgresql'
    JOIN events e ON e.system_id=w.system_id AND ${scope}
    JOIN event_scores s ON s.event_id=e.id::text AND s.criterion_id=? AND s.score_type='event'
    LEFT JOIN links a ON a.event_id=e.id::text
    WHERE w.id=? AND w.system_id=? AND w.trigger='time'
      AND s.score BETWEEN .65::real AND 1 AND e.acknowledged_at IS NULL
      AND ${VERIFIED_ASSESSMENT_SQL} AND ${NOT_NORMAL_SQL}
    -- A hint for selection under heavy traffic only. observe() validates
    -- sender, event class, payload shape, key and actual reported loss.
    ORDER BY coalesce(a.linked,false) DESC,coalesce(a.important,false) DESC,
             coalesce(a.opening,false) DESC,(e.message LIKE '%"dropped"%') DESC,
             s.score DESC,e.timestamp DESC,e.id
    LIMIT ${maximum+1}
  `,[windowId,systemId,String(axis),axis,windowId,systemId]);
  if(rows.length) {
    const ids=(await enabledModules(t,[systemId])).get(systemId);
    if(ids?.length) for(const witness of rows) witness.modules=ids;
  }
  return rows;
}

const millis=(v:string|Date)=>new Date(v).getTime();
function late(row:Witness,end:number) {
  const time=millis(row.timestamp);
  const received=millis(row.received_at);
  return !Number.isFinite(time) || !Number.isFinite(received) ||
    received-time>900_000 || end-time>900_000 || time-received>60_000;
}

function evidence(row:Witness) {
  const o=observe(row);
  if (!o || o.axis!==row.axis || o.recovery) return;
  const impact=o.delivery
    ? (o.delivery.state==='failed'?'One operation failed. Check the target.':'One operation deferred. Check its retry history.')
    : impactLabels[o.impact ?? o.kind];
  const direct=row.important || o.strong || o.kind==='availability';
  const identified=!!row.log_source_id && [row.host,row.service,row.source_ip].some(useful);
  const endpoint=o.delivery??delivery(row,['postfix','job_delivery']);
  const attempt=endpoint?.state==='deferred'?endpoint.work:undefined;
  const stream=attempt && identified ? JSON.stringify([row.system_id,row.log_source_id,row.connector_id,
    row.host,row.service,row.source_ip,endpoint!.stream]) : undefined;
  return {row,impact,direct,attempt,stream,lossClass:o.lossClass,key:identified ? o.key : undefined};
}

export async function telegramSignal(
  db:Knex,windowId:string,systemId:string,axis:number,includeOrigin=true,
  deferred?:{ids:string[];threshold:number},
):Promise<TelegramSignal> {
  const current=await witnesses(db,windowId,systemId,axis,false);
  const observations=current.map(evidence).filter((v):v is NonNullable<typeof v>=>!!v);
  const first=observations[0];
  if (!first) return {confirmation:'incomplete'};
  const end=millis(first.row.observed_at);
  const signal:TelegramSignal={confirmation:'unconfirmed'};
  let repeated:typeof first|undefined;
  // A summary and its single input are not two observations. Preserve
  // confirmed failures immediately and leave isolated symptoms on the board.
  if (observations.some(o=>o.direct)) signal.confirmation='direct';
  else if (current.length>maximum || current.length!==observations.length) signal.confirmation='incomplete';
  else {
    const latest=new Map<string,typeof first>();
    const attempts=observations.filter(o=>o.stream && !late(o.row,end));
    for (const o of observations) {
      if (o.attempt || !o.key || late(o.row,end)) continue;
      const earlier=latest.get(o.key);
      if (!earlier || millis(o.row.timestamp)>millis(earlier.row.timestamp)) latest.set(o.key,o);
    }
    const previous=(o:ReturnType<typeof evidence>)=>{
      if (!o?.key || late(o.row,end)) return false;
      // A repeated task can stay delayed for hours. Only a different
      // task in the same stream can corroborate wider degradation.
      const match=o.attempt ? attempts.find(a=>a.stream===o.stream && a.attempt!==o.attempt &&
        millis(a.row.timestamp)-millis(o.row.timestamp)>=30_000) : latest.get(o.key);
      if (!match || millis(match.row.timestamp)-millis(o.row.timestamp)<30_000) return false;
      // Attribute the notification to the corroborated event. A higher but
      // unrelated score from a different sender cannot stand in for it.
      repeated=match;
      return true;
    };
    if (observations.some(previous)) signal.confirmation='repeat';
    else if (latest.size||attempts.length) {
      const history=await witnesses(db,windowId,systemId,axis,true);
      if (history.some(r=>previous(evidence(r)))) signal.confirmation='repeat';
      else if (history.length>maximum) signal.confirmation='incomplete';
    }
  }
  if (includeOrigin) {
    // The board retains only the last eight references. Rebuild the
    // incident key from each eligible event in the original owner/window
    // so a delayed send cannot borrow another service's ongoing outage.
    const openings:{incident_key:string}[]=await db('attention_incidents as i')
      .where({'i.system_id':systemId})
      .whereRaw("i.data->>'axis'=? AND i.data->>'opened'=?",[String(axis),windowId])
      .whereRaw(`(i.data->>'impact' IN ('data_loss','storage') OR i.kind IN
                  ('write_blocked','service_unavailable','quorum_lost','capacity_deadline'))`)
      .modify(q=>{
        if(deferred) q.whereIn('i.id',deferred.ids).where({'i.state':'open','i.level':'action'}).whereNull('i.parent_id');
      })
      .select('i.incident_key').limit(maximum+1);
    const keys=new Set(openings.map(i=>i.incident_key));
    const linked=observations.filter(o=>o.impact && o.direct && (deferred
      ? !!o.key && keys.has(o.key) && o.row.score>=deferred.threshold
      : o.row.linked || !!o.key && keys.has(o.key)));
    if ((deferred||keys.size) && !linked.length) return signal;
    const selected=linked.find(o=>o.impact===impactLabels.data_loss) ?? linked[0] ??
      observations.find(o=>o.row.opening && o.direct) ??
      observations.find(o=>o.impact===impactLabels.data_loss) ??
      observations.find(o=>o.direct && o.impact) ??
      observations.find(o=>o.direct) ?? repeated ?? first;
    const fallback=/^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(selected.row.id) ? 'Event '+selected.row.id.slice(0,8) : undefined;
    const privacy=await loadPrivacyFilterConfig(db);
    signal.origin=telegramOrigin(selected.row,privacy) ?? fallback;
    // Only the incident parser may recognize an actual loss. Include a
    // checked event class for operators with multiple queues per sender.
    const label=!privacy.strip_program_field && selected.impact===impactLabels.data_loss &&
      identifier(selected.lossClass?.split('/')[1],privacy);
    signal.impact=label ? 'Data dropped · '+label+'. Check consumer and queue capacity.' : selected.impact;
    signal.eventAt=new Date(selected.row.timestamp).toISOString();
    signal.delayed=late(selected.row,end);
  }
  return signal;
}

export type TelegramTransition={
  rule_id:string;system_id:string;channel_id:string;criterion_id:number;
};


// The outbox id is also the committed receipt and webhook idempotency key.
// Ordinary notifications (including SQL replacement rows) use UUIDv4.
// Reserve UUIDv5 on axis 6 for a named proof. It remains recognizable after
// ACK, rescoring, or pruning a window, without storing event text anywhere.
export const aggregateReceipt = (criterion:number,id?:string)=>
  criterion===6 && id?.[14]==='5';

export function impactDeliveryId(key:TelegramTransition,windowId:string,fingerprint:string) {
  return uuidv5(JSON.stringify(['logpulse/service-impact/v1',key.rule_id,key.channel_id,
    key.system_id,key.criterion_id,windowId,fingerprint]),uuidv5.URL);
}

export function canPage(impact:ServiceImpact|null|undefined,score:number,end:string|Date,now:Date) {
  const age=+now-millis(end);
  return !!impact && impact.version===1 && impact.kind==='operation' &&
    Number.isFinite(impact.floor) && impact.floor>=.8 && impact.floor<=1 &&
    Math.fround(impact.floor)===Math.fround(score) &&
    Number.isFinite(impact.base) && impact.base>=0 && impact.base<impact.floor &&
    Number.isFinite(impact.failures) && impact.failures>0 && Number.isFinite(impact.successes) && impact.successes>0 &&
    impact.rate!==null && Number.isFinite(impact.rate) && impact.rate>0 && impact.rate<1 &&
    typeof impact.fingerprint==='string' && /^[a-f0-9]{64}$/.test(impact.fingerprint) &&
    age>=0 && age<=300000;
}

/** Recompute from the whole eligible window. A changed proof cannot borrow a
 * high score from new evidence or an unrelated incident in the same window. */
export async function impactNotice(db:Knex,item:TelegramTransition & {
  id:string;window_id:string;window_end:Date;checked_score:number;impact?:ServiceImpact|null;
}) {
  const stored=item.impact;
  if(!stored||!canPage(stored,item.checked_score,item.window_end,new Date())||
     item.id!==impactDeliveryId(item,item.window_id,stored.fingerprint)) return;
  const proof=(await loadImpacts(db,[item.window_id])).get(item.window_id);
  if(!proof||proof.fingerprint!==stored.fingerprint||
     !canPage(proof,item.checked_score,item.window_end,new Date())||!proof.refs.length) return;
  // Never take an origin from another high score. Request only vetted
  // reference IDs and omit the raw messages even on a failed lookup.
  const refs=await db('windows as w').join('events as e','e.system_id','w.system_id')
    .where({'w.id':item.window_id,'w.system_id':item.system_id,'w.trigger':'time'})
    .whereIn('e.id',proof.refs).whereNull('e.acknowledged_at')
    .whereRaw('e.timestamp>=w.from_ts AND e.timestamp<w.to_ts')
    .whereRaw("e.received_at>=e.timestamp-interval '60 seconds' AND e.received_at<=now()+interval '60 seconds'")
    .whereRaw("e.timestamp>=now()-interval '15 minutes'")
    .whereRaw(VERIFIED_ASSESSMENT_SQL).whereRaw(NOT_NORMAL_SQL)
    .orderBy('e.timestamp','desc').limit(proof.refs.length+1)
    .select('e.id','e.system_id','e.host','e.program','e.service','e.timestamp');
  if(refs.length!==proof.refs.length||new Set(refs.map(r=>r.id)).size!==refs.length||
     Date.now()-millis(refs[0].timestamp)>300000) return;
  const latest=refs[0];
  const origin=telegramOrigin({...latest,score:0,axis:6,message:''},await loadPrivacyFilterConfig(db))
    ?? 'Event '+latest.id.slice(0,8);
  const impact=proof.failures+' of '+(proof.failures+proof.successes)+' recorded operations failed across '+
    proof.subjects+' items. Check service impact.';
  return {origin,impact};
}

// A manual close may fence receipts for one signal without editing the
// delivery log or resetting other signals sharing this channel. Like a
// recipient change, the marker carries {since: <numeric epoch seconds>}.
// The closing transaction must also retire queued rows and their follow-ups.
export function currentReceipt(alias:'h'|'alert_history') {
  return `NOT EXISTS (SELECT FROM app_config b
    WHERE b.key IN ('alert_recipient:'||${alias}.channel_id,
      'alert-followup:closed:'||${alias}.rule_id||':'||${alias}.system_id||':'||${alias}.criterion_id)
    AND b.value->'since' > to_jsonb(extract(epoch FROM ${alias}.created_at)))`;
}

// A score drop is not proof of recovery. Hold active incidents through
// unrelated windows. Manual closure, expiry or missing evidence may retire
// a score episode silently. Only a matching return can notify a recipient.
export async function telegramReturn(t:Knex,windowId:string,key:TelegramTransition,
    notice?:{origin?:string; delayedAt?:string}) {
  const {rows}=await t.raw<{rows:{active:boolean; matched:boolean; n:number; last_id:string}[]}>(`
    WITH receipt AS (
      SELECT h.id,h.window_id,h.state,h.criterion_id FROM alert_history h
      WHERE h.rule_id=? AND h.channel_id=? AND h.system_id=? AND h.criterion_id=?
        AND ${currentReceipt('h')}
      ORDER BY h.created_at DESC,h.id DESC LIMIT 1
    )
    SELECT count(*)::int AS n,min(i.evidence->>-1) AS last_id,bool_or(i.state<>'resolved') AS active,
      bool_and(coalesce(i.state='resolved' AND i.resolved_at>=w.from_ts AND i.resolved_at<w.to_ts
        AND i.data->>'lastWindow'=w.id::text
        AND i.data->>'ended' LIKE 'Matching return observed after %'
        AND EXISTS (
          SELECT FROM events e
          WHERE e.id=(i.evidence->>-1)::uuid AND e.system_id=i.system_id
            AND e.timestamp>=w.from_ts AND e.timestamp<w.to_ts AND e.acknowledged_at IS NULL
            AND e.timestamp>=i.resolved_at AND e.timestamp<i.resolved_at+interval '1 millisecond'
            AND ${VERIFIED_ASSESSMENT_SQL} AND ${NOT_NORMAL_SQL}
        ),false)) AS matched
    FROM windows w JOIN receipt h ON h.state='firing'
      AND NOT (h.criterion_id=6 AND substring(h.id::text,15,1)='5')
    JOIN windows original ON original.id=h.window_id AND original.system_id=w.system_id
    JOIN attention_incidents i ON i.system_id=w.system_id AND i.kind NOT IN ('custom','specialist')
    WHERE w.id=? AND w.system_id=? AND w.trigger='time'
      AND i.data->>'axis'=? AND (i.data->>'opened'=original.id::text OR EXISTS (
        SELECT FROM jsonb_array_elements_text(i.evidence) ref
        JOIN events e ON e.id=ref.value::uuid
        JOIN event_scores s ON s.event_id=e.id::text AND s.score_type='event' AND s.criterion_id=?
        WHERE e.system_id=i.system_id AND e.timestamp>=original.from_ts AND e.timestamp<original.to_ts
          AND s.score BETWEEN .65::real AND 1 AND e.acknowledged_at IS NULL
          AND ${VERIFIED_ASSESSMENT_SQL} AND ${NOT_NORMAL_SQL}
      ))
      AND (i.state<>'resolved' OR i.resolved_at>=original.from_ts)
  `,[key.rule_id,key.channel_id,key.system_id,key.criterion_id,windowId,key.system_id,String(key.criterion_id),key.criterion_id]);
  if (rows[0]?.active) return 'active';
  if (!rows[0]?.matched) return 'silent';
  if (notice && rows[0].n===1) {
    const proof=await t('windows as w').join('events as e','e.system_id','w.system_id')
      .where({'w.id':windowId,'e.system_id':key.system_id,'e.id':rows[0].last_id})
      .whereRaw('e.timestamp>=w.from_ts AND e.timestamp<w.to_ts')
      .select('e.id','e.system_id','e.log_source_id','e.host','e.source_ip','e.program','e.service',
        'e.timestamp','e.received_at','e.message','w.to_ts as observed_at').limit(2);
    if (proof.length!==1) return 'silent';
    const f={...proof[0],axis:key.criterion_id,score:0};
    notice.origin=telegramOrigin(f,await loadPrivacyFilterConfig(t)) ?? 'Event '+f.id.slice(0,8);
    if (late(f,millis(f.observed_at)) || Date.now()-millis(f.observed_at)>900_000) {
      notice.delayedAt=new Date(f.timestamp).toISOString().slice(0,16).replace('T',' ')+' UTC';
    }
  }
  return 'matched';
}
