import type { Knex } from 'knex';
import { observe, type Fact } from '../attention/incidents.js';
import { loadPrivacyFilterConfig } from '../llm/llmPrivacyFilter.js';
import { unitSeriesSQL, unitCompletionSQL } from '../pipeline/repeatedFailures.js';
import { telegramOrigin, currentReceipt, type RepeatProof, type TelegramSignal, type TelegramTransition } from './telegramEvidence.js';

type Run = Fact & { n:number; entity:string; later:boolean; timely:boolean };
type Candidate = {row:Run; key:string; incident:string; since:Date};

// Upgrade bridge for a running episode. Before per-incident bindings, only
// an unambiguous, window-local recurrence with a confirmed receipt is safe
// to carry over. An older generation or a mixed window cannot silence a task.
async function priorEpisode(t:Knex,key:TelegramTransition,candidates:Candidate[]) {
  const {rows}=await t.raw<{rows:Fact[]}>(`
    WITH prior AS MATERIALIZED (
      SELECT w.* FROM alert_history h
      JOIN windows w ON w.id=h.window_id AND w.system_id=h.system_id AND w.trigger='time'
      JOIN effective_scores es ON es.window_id=w.id AND es.system_id=w.system_id AND es.criterion_id=6
      WHERE h.rule_id=? AND h.channel_id=? AND h.system_id=? AND h.criterion_id=6
        AND h.state='firing' AND h.severity='critical' AND ${currentReceipt('h')}
        AND es.effective_value=.8::real AND es.max_event_score<.8::real AND es.meta_score<.8::real
        AND w.to_ts>? AND substring(h.id::text,15,1)<>'5'
      ORDER BY h.created_at DESC,h.id DESC LIMIT 1
    )
    SELECT e.id,e.timestamp,e.message,e.host,e.source_ip,e.program,e.system_id,e.log_source_id,
           e.service,e.connector_id,6 AS axis,.65::real AS score
    FROM prior w
    CROSS JOIN LATERAL (SELECT w.from_ts-interval '1 microsecond' AS closed_at) marker
    CROSS JOIN LATERAL (${unitSeriesSQL}) r
    JOIN events e ON e.id=r.id AND e.system_id=w.system_id AND e.timestamp=r.last_failure
      AND e.timestamp>=w.from_ts AND e.timestamp<w.to_ts
    LIMIT 2
  `,[key.rule_id,key.channel_id,key.system_id,new Date(Math.min(...candidates.map(c=>+new Date(c.since))))]);
  if(rows.length!==1)return;
  const observation=observe(rows[0]);
  return candidates.find(c=>c.key===observation?.key && +new Date(c.since)<=observation.at)?.incident;
}

// Only the recurrence floor is an operations warning. A separate event,
// summary, measured loss or independently important opening keeps its path.
export function recurrenceOnly(score:number,peak:number|undefined,meta:number|undefined,limit:number) {
  return Math.fround(score)===Math.fround(.8) && peak!=null && meta!=null &&
    Math.fround(peak)<Math.fround(limit) && Math.fround(meta)<Math.fround(limit);
}

// An independent later completion contradicts a *continuous* failure.
// The failed job is still in history. Never treat a start, a different
// sender, or absence of a later run as evidence of a return.
export async function unitNotice(t:Knex,windowId:string,key:TelegramTransition,after:string|null,
    proof?:RepeatProof):Promise<TelegramSignal> {
  const absent:TelegramSignal={confirmation:'unconfirmed'};
  const {rows}=await t.raw<{rows:Run[]}>(`
    WITH series AS MATERIALIZED (
      SELECT w.from_ts,w.to_ts,w.system_id,r.*
      FROM windows w CROSS JOIN (SELECT coalesce(?::timestamptz,'-infinity'::timestamptz) AS closed_at) marker
      CROSS JOIN LATERAL (${unitSeriesSQL}) r
      WHERE w.id=? AND w.system_id=? AND w.trigger='time'
    )
    SELECT e.id,e.timestamp,e.message,e.host,e.source_ip,e.program,e.system_id,e.log_source_id,
           e.service,e.connector_id,6 AS axis,.65::real AS score,s.n,s.entity,
           (e.timestamp>=s.to_ts-interval '15 minutes' AND
             e.received_at BETWEEN e.timestamp-interval '1 minute' AND e.timestamp+interval '15 minutes') AS timely,
           EXISTS (
             SELECT FROM events f WHERE f.system_id=e.system_id
               AND f.timestamp>=s.to_ts AND f.timestamp<=least(now(),s.to_ts+interval '1 hour')
               AND f.received_at<=now() AND f.timestamp>e.timestamp
               AND f.log_source_id=e.log_source_id AND f.connector_id IS NOT DISTINCT FROM e.connector_id
               AND f.service IS NOT DISTINCT FROM e.service AND f.host IS NOT DISTINCT FROM e.host
               AND f.source_ip IS NOT DISTINCT FROM e.source_ip
               AND f.message LIKE '%Finished %.service%' AND ${unitCompletionSQL('f')}=s.entity
           ) AS later
    FROM series s JOIN events e ON e.id=s.id AND e.system_id=s.system_id
      AND e.timestamp=s.last_failure AND e.timestamp>=s.from_ts AND e.timestamp<s.to_ts
    ORDER BY e.timestamp DESC,e.id
  `,[after,windowId,key.system_id]);
  if(!rows.length) return absent;
  const current=new Map<string,Run>();
  for(const row of rows) {
    const o=observe(row);
    if (!o || o.kind!=='unit' || o.recovery || o.resource!==row.entity || !row.log_source_id) continue;
    if (row.timely && !row.later) current.set(o.key,row);
  }
  if (!current.size) return absent;
  // The episode ID changes on a real close/reopen. A renewed rule,
  // recipient change or manual close fences receipts even for the same ID.
  const incidents=await t.raw<{rows:{id:string;incident_key:string;sent:boolean;first_seen:Date;last_seen:Date}[]}>(`
    SELECT i.id,i.incident_key,i.first_seen,i.last_seen,EXISTS (
      SELECT FROM alert_history h WHERE h.id=(i.data->'telegram'->>h.rule_id::text)::uuid
        AND h.rule_id=? AND h.channel_id=? AND h.system_id=i.system_id AND h.criterion_id=6
        AND h.state='firing' AND ${currentReceipt('h')}
    ) AS sent
    FROM attention_incidents i
    WHERE i.system_id=? AND i.incident_key=ANY(?::text[]) AND i.kind='unit'
      AND i.state='open' AND i.level<>'history' AND i.data->>'axis'='6'
  `,[key.rule_id,key.channel_id,key.system_id,[...current.keys()]]);
  const pending:Candidate[]=[];
  for(const i of incidents.rows) {
    const row=current.get(i.incident_key)!;
    if (i.sent || (proof && !proof.unitIds?.includes(i.id)) ||
        +new Date(row.timestamp)<+new Date(i.first_seen) || +new Date(row.timestamp)>+new Date(i.last_seen)) continue;
    pending.push({row,key:i.incident_key,incident:i.id,since:i.first_seen});
  }
  if(!pending.length) return absent;
  if(!proof) {
    const prior=await priorEpisode(t,key,pending);
    if(prior) pending.splice(pending.findIndex(c=>c.incident===prior),1);
    if(!pending.length)return absent;
  }
  pending.sort((a,b)=>b.row.n-a.row.n || a.key.localeCompare(b.key));
  // A single concise message can name two independent concurrent tasks.
  // Never mark omitted tasks delivered. They remain eligible next window.
  const shown=pending.slice(0,2);
  const {row}=shown[0];
  const privacy=await loadPrivacyFilterConfig(t);
  const origin=shown.map(c=>telegramOrigin(c.row,privacy)??'Event '+c.row.id.slice(0,8)).join(' · ');
  if(origin.length>96) shown.length=1;
  return {confirmation:'repeat',
    repeat:{scope:shown[0].key,after,unitIds:shown.map(c=>c.incident)},
    incidentKeys:shown.map(c=>c.key),origin:shown.length>1 ? origin : telegramOrigin(row,privacy)??'Event '+row.id.slice(0,8),
    impact:shown.length>1 ? shown.map(c=>c.row.n).join(' / ')+' failed runs respectively. Check task results.'
      :row.n+' failed runs. Check the task and its dependencies. Service impact unconfirmed.',
    eventAt:new Date(row.timestamp).toISOString()};
}
