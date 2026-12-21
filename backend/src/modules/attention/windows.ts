import { activeRules } from './customStore.js';
import type { Rule } from './customMatch.js';
import { trackModules } from './moduleTracker.js';
import {enabledModules, moduleContext, type ModuleId} from './modules.js';
import type { Knex } from 'knex';
import { logger } from '../../config/logger.js';
import { NORMAL_MATCH_SQL, NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';
import { VERIFIED_ASSESSMENT_SQL } from '../pipeline/normalSkip.js';
import { trendFacts } from './trend.js';
import { advance, reduceWindow, type Fact, type Incident } from './incidents.js';

const sample = `e.log_source_id IS NOT NULL AND e.program IS NOT NULL AND left(e.message,1)='{'
          AND octet_length(e.message)<=1024 AND (strpos(e.message,'"available_bytes"')>0
          OR strpos(e.message,'"available_inodes"')>0)`;
const customSample = `e.log_source_id IS NOT NULL AND e.program IS NOT NULL AND left(e.message,1)='{'
          AND octet_length(e.message)<=1024 AND strpos(e.message,'"remaining_units"')>0 AND strpos(e.message,'"total_units"')>0`;
const empty = () => ({ openings:new Map<number,Incident[]>(), quiet:new Set<number>() });

export async function loadFacts(t:Knex,system:string,from:string,to:string,modules:ModuleId[]=[],rules:Rule[]=[]):Promise<Fact[]> {
  // Low-score confirmations must still reach the reducer. Scope to a
  // configured format without treating a string match as evidence.
  const include=[
    "e.program LIKE 'systemd%' AND (e.message LIKE 'Finished %' OR e.message LIKE '- - Finished %' OR e.message LIKE '%.service: Main process exited,%' OR e.message LIKE '%.service: Failed with result %')",
    modules.includes('postfix') && "e.program LIKE 'postfix%' AND e.message LIKE '%status=%'",
    modules.includes('job_delivery') && `e.message LIKE '%"job_id"%'`,
    modules.includes('systemd') && "e.program LIKE 'systemd%' AND e.message LIKE '%Scheduled restart job,%'",
  ].filter(Boolean).map(test=>' OR ('+test+')').join('');
  const primary=`(s.score>=0.65::real OR match.policy IS NOT NULL OR (${sample})${include} OR
          (left(e.message,1)='{' AND e.message LIKE '%"resource"%' AND
            (e.message LIKE '%"available_replicas"%' OR e.message LIKE '%"remaining_units"%')) OR
          e.message ~* '^(- - ){0,1}(%(LINK-|LINEPROTO-|PORT_SECURITY-)|Started |Failed to start |(Service|Interface|Endpoint|Resource) )')`;
  const sources=Array.from(new Set(rules.map(r=>r.source_id)));
  const candidates=[
    modules.includes('http') && `(e.message LIKE '%Gateway request failed %' OR e.message LIKE '% HTTP/%" 5__ %')`,
    modules.includes('database') && "e.program LIKE 'postgres%' AND (e.message LIKE '%ERROR:%' OR e.message LIKE '%FATAL:%')",
    modules.includes('container') && "e.program LIKE 'docker%' AND e.message LIKE '%container %'",
    modules.includes('auth') && "e.program LIKE 'sshd%' AND e.message LIKE '%Failed %'",
    sources.length && 'e.log_source_id=ANY(?::uuid[])',
  ].filter(Boolean).map(x=>'('+x+')');
  const supplemental=candidates.length?' OR (octet_length(e.message)<=4096 AND ('+candidates.join(' OR ')+'))':'';
  // Include low-scoring returns and positive evidence even when the model
  // example budget is exhausted. Do not send raw rows to the incident API.
  const {rows}=await t.raw(`
    WITH policies AS MATERIALIZED (
      SELECT n.pattern_regex,n.host_pattern,n.program_pattern,p.*
      FROM normal_behavior_templates n JOIN attention_policies p ON p.rule_id=n.id
      WHERE n.enabled AND n.attention_mode=p.mode AND (n.system_id IS NULL OR n.system_id=?)
    ), eligible AS MATERIALIZED (
      SELECT e.id,e.system_id,e.log_source_id,e.source_ip,e.host,e.service,e.connector_id,
             e.program,e.template_id,e.timestamp,e.message, coalesce(s.score,0) AS score,
             coalesce(s.criterion_id,6) AS axis, s.high_axes, match.policy,
             ${supplemental?'NOT COALESCE('+primary+',false)':'false'} AS supplemental
      FROM events e
      LEFT JOIN LATERAL (
        SELECT (array_agg(criterion_id ORDER BY score DESC,criterion_id))[1] AS criterion_id,
               max(score) AS score,
               array_agg(criterion_id::int) FILTER (WHERE score>=0.65::real) AS high_axes
        FROM event_scores s
        WHERE s.event_id=e.id::text AND s.score_type='event' AND s.score>=0 AND s.score<=1
      ) s ON true
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object('rule_id',n.rule_id,'mode',n.mode,'grace_seconds',n.grace_seconds,
                   'repeat_count',n.repeat_count,'repeat_seconds',n.repeat_seconds) AS policy
        FROM policies n WHERE ${NORMAL_MATCH_SQL}
        ORDER BY CASE n.mode WHEN 'important' THEN 0 WHEN 'transient' THEN 1 WHEN 'repeat' THEN 2 ELSE 3 END,n.rule_id
        LIMIT 1
      ) match ON true
      WHERE e.system_id=? AND e.timestamp>=? AND e.timestamp<? AND e.acknowledged_at IS NULL
        AND ${VERIFIED_ASSESSMENT_SQL}
        AND (${primary}${supplemental})
        AND ${NOT_NORMAL_SQL}
    )
    SELECT * FROM eligible ORDER BY timestamp,id
  `,[system,system,from,to,...(sources.length?[sources]:[])]);
  if (modules.length) for (const row of rows) row.modules=modules;
  return rows;
}

export async function persist(t:Knex,items:Incident[]) {
  if (!items.length) return;
  const values=items.map(i=>({...i,evidence:JSON.stringify(i.evidence),data:JSON.stringify(i.data),
    updated_at:t.raw("clock_timestamp()")}));
  // Close old generations before inserting a new one under the partial index.
  const ordered=[values.filter(i=>i.state==='resolved'),values.filter(i=>i.state!=='resolved')];
  for (const list of ordered) for (let i=0;i<list.length;i+=100) {
    // The parent may be another new row in a later batch.
    await t('attention_incidents').insert(list.slice(i,i+100).map(x=>({...x,parent_id:null}))).onConflict('id').merge();
  }
  const links=items.filter(x=>x.parent_id).map(x=>({id:x.id,parent_id:x.parent_id}));
  if (links.length) {
    await t.raw(`UPDATE attention_incidents i SET parent_id=x.parent_id
      FROM jsonb_to_recordset(?::jsonb) AS x(id uuid,parent_id uuid) WHERE i.id=x.id`,[JSON.stringify(links)]);
  }
}

export function correlate(incidents:Incident[],parents:Incident[]) {
  for (const item of incidents) {
    if (item.state==='resolved'||item.level==='history'||item.data.axis!==6||item.data.strong||item.data.family||
        !['availability','unit','check'].includes(item.kind)) continue;
    // A dependency is a possible shared explanation, never proof or a
    // reason to dismiss a second failure. Require an unambiguous overlap.
    const matches=parents.filter(p=>p.system_id!==item.system_id && p.level==='action' &&
      p.state!=='resolved' && p.data.strong && p.data.axis===6 &&
      +new Date(p.first_seen)<=+new Date(item.last_seen) &&
      Math.abs(+new Date(p.last_seen)-+new Date(item.last_seen))<=900_000);
    item.parent_id=matches.length===1 ? matches[0].id : null;
  }
}

export async function collectAttention(t:Knex.Transaction,windowId:string,system:string) {
  const result=empty();
  const w=await t('windows as w').join('monitored_systems as m','w.system_id','m.id')
    .where({'w.id':windowId,'w.system_id':system,'w.trigger':'time','m.event_source':'postgresql'})
    .first(t.raw('w.from_ts::text AS lo,w.to_ts::text AS hi'));
  if (!w) return result;
  if (!(await t('attention_windows').insert({window_id:windowId}).onConflict('window_id').ignore().returning('window_id')).length) return result;
  const last=await t.raw(`SELECT 1 FROM attention_windows a JOIN windows w ON a.window_id=w.id
    WHERE w.system_id=? AND w.to_ts>? LIMIT 1`,[system,w.hi]);
  if (last.rows.length) return result;
  const modules=(await enabledModules(t,[system])).get(system)??[];
  const rules=await activeRules(t,system);
  const candidates=await loadFacts(t,system,w.lo,w.hi,modules,rules);
  const facts=candidates.filter(f=>!f.supplemental);
  const unitForecast=modules.includes('capacity');
  const previous:Incident[]=await t('attention_incidents').where({system_id:system}).whereNot('state','resolved').forUpdate();
  if (facts.some(f=>f.policy?.mode==='transient')) {
    const recent=await t('attention_incidents').where({system_id:system,state:'resolved'})
      .whereRaw("last_seen>=?::timestamptz-interval '10 minutes' AND data->>'mode'='transient'",[w.lo])
      .orderBy('last_seen','desc').limit(1000);
    previous.push(...recent);
  }
  const readings=facts.filter(f=>f.log_source_id && f.program && f.message.startsWith('{') &&
    (f.message.includes('"available_bytes"') || f.message.includes('"available_inodes"') ||
      unitForecast && f.message.includes('"total_units"')));
  if (readings.length) {
    const sourceIds=Array.from(new Set(readings.map(r=>r.log_source_id!)));
    // Avoid a second partition scan for ordinary log windows. Read only
    // matching sources. A partial prefix must not supply a misleading rate.
    const history=await t('events as e').select('e.id','e.system_id','e.log_source_id','e.source_ip','e.host',
        'e.service','e.connector_id','e.program','e.timestamp','e.message')
      .where('e.system_id',system).whereIn('e.log_source_id',sourceIds)
      .whereNull('e.acknowledged_at')
      .whereRaw("e.timestamp >= ?::timestamptz - interval '1 hour' AND e.timestamp < ?",[w.lo,w.lo])
      .whereRaw(unitForecast?'(('+sample+') OR ('+customSample+'))':sample).whereRaw(VERIFIED_ASSESSMENT_SQL).whereRaw(NOT_NORMAL_SQL)
      .orderBy('e.timestamp','desc').limit(4097);
    const here=new Set(readings.map(r=>r.id));
    const series=history.length>4096?readings:[...history,...readings];
    facts.push(...trendFacts(series,previous,unitForecast).filter(f=>here.has(f.id)));
  }
  // The display sample is intentionally bounded. Eligibility must cover the
  // full window, including secondary scores and every repeat before the last 8.
  const witnesses=new Map<string,Incident>();
  const items=reduceWindow(previous.filter(i=>!i.data.module),facts,windowId,Date.parse(w.hi),witnesses);
  items.push(...trackModules(previous,candidates,modules,rules,windowId,Date.parse(w.hi)));
  const parents:Incident[]=await t('system_dependencies as d').join('attention_incidents as i','i.system_id','d.depends_on')
    .where('d.system_id',system).whereNot('i.state','resolved').where('i.level','action').select('i.*');
  correlate(items,parents);
  await persist(t,items);
  for (const item of items) {
    if (item.data.opened!==windowId || item.state!=='open' || item.level!=='action') continue;
    if (item.data.family && item.parent_id) continue;
    const axis=item.data.axis;
    const group=result.openings.get(axis)??[];
    group.push(item);
    result.openings.set(axis,group);
  }
  // A policy may hold an opening only when *all* its high event witnesses
  // are covered. Other axes and a high independent summary remain eligible.
  for (const axis of [2,4,6]) {
    const candidates=facts.filter(f=>f.high_axes?.includes(axis));
    if (candidates.length && candidates.every(f=>f.policy && f.policy.mode!=='important' &&
        witnesses.get(f.id)?.level==='history')) result.quiet.add(axis);
  }
  return result;
}

/** A failure of optional grouping may never roll back the legacy alarm. */
export async function attentionForAlert(t:Knex.Transaction,windowId:string,system:string) {
  try {
    if (!(await t.raw("SELECT to_regclass('public.attention_windows') AS name")).rows[0]?.name) return empty();
    return await t.transaction(async sub=>{
      const old=(await sub.raw('SHOW statement_timeout')).rows[0].statement_timeout;
      await sub.raw("SET LOCAL statement_timeout='5s'");
      const out=await collectAttention(sub,windowId,system);
      await sub.raw("SELECT set_config('statement_timeout',?,true)",[old]);
      return out;
    });
  } catch (err) {
    logger.warn('Incident processing deferred for '+windowId+' code='+String((err as any)?.code??'internal'));
    return empty();
  }
}

/** Names describe topology, not current outages. Use direct edges only. */
export async function topologyContext(db:Knex,ids:string[]):Promise<Map<string,string>> {
  const result=new Map<string,string>();
  if (!ids.length || !(await db.raw("SELECT to_regclass('public.system_dependencies') name")).rows[0]?.name) return result;
  const assigned=await enabledModules(db,ids);
  const rows=await db('system_dependencies as d')
    .join('monitored_systems as a','a.id','d.system_id')
    .join('monitored_systems as b','b.id','d.depends_on')
    .where(q=>q.whereIn('a.id',ids).orWhereIn('b.id',ids))
    .orderBy(['d.system_id','d.depends_on']).select('a.id as child','b.id as parent','a.name as service','b.name as dependency');
  for (const id of ids) {
    const uses=rows.filter(x=>x.child===id).map(x=>x.dependency);
    const clients=rows.filter(x=>x.parent===id).map(x=>x.service);
    const names=(values:string[])=>values.slice(0,12).map(v=>v.slice(0,100));
    if (uses.length||clients.length) result.set(id,'\nConfigured relationships (topology only, not failure evidence): '+
      JSON.stringify({requires:names(uses),used_by:names(clients),number_of_clients:clients.length,number_of_dependencies:uses.length}));
    const hint=moduleContext(assigned.get(id)??[]);
    if(hint) result.set(id,(result.get(id)??'')+hint);
  }
  return result;
}

/** Only fixed titles leave the system. Never forward raw input or resource names. */
export async function attentionNotice(db:Knex,window:string,system:string,axis:number) {
  if (!(await db.raw("SELECT to_regclass('public.attention_incidents') name")).rows[0]?.name) return;
  const rows=await db('attention_incidents').where({system_id:system,level:'action',state:'open'})
    .whereRaw("data->>'opened'=? AND data->>'axis'=?",[window,String(axis)])
    .select('kind',db.raw(`data->>'impact' AS impact`)).limit(8);
  const labels:Record<string,string>={storage:'Storage operation failed. Check capacity and quotas.',
    data_loss:'Data dropped. Check consumer health and queue capacity.',write_blocked:'Write blocked. Check storage and access.',service_unavailable:'Unavailable. Check serving instances.',
    quorum_lost:'Quorum lost. Check replicas.',capacity_deadline:'Capacity deadline. Restore headroom.'};
  return [...new Set(rows.map(r=>labels[r.impact ?? r.kind]).filter(Boolean))].join(' · ') || undefined;
}

// A missing follow-up window must not leave a deferred observation hidden.
// A timeout only requests verification. Never report inferred restoration.
export async function sweepAttention(db:Knex) {
  if (!(await db.raw("SELECT to_regclass('public.attention_incidents') name")).rows[0]?.name) return;
  await db.transaction(async trx=>{
    await trx.raw("SET LOCAL lock_timeout='500ms'");
    await trx.raw("SET LOCAL statement_timeout='3s'");
    const items:Incident[] = await trx('attention_incidents')
      .whereNot('state','resolved')
      .whereRaw(`(((data->>'due')::float8 <= extract(epoch from now())*1000 AND
          (coalesce(data->>'mode','')<>'repeat' OR NOT EXISTS (
             SELECT FROM events e WHERE e.system_id=attention_incidents.system_id
               AND e.timestamp>attention_incidents.last_seen
               AND e.timestamp<=to_timestamp((attention_incidents.data->>'due')::float8/1000)
               AND e.acknowledged_at IS NULL)))
        OR (kind IN ('check','security') AND last_seen<now()-interval '24 hours'))`)
      .orderBy('last_seen').limit(100).forUpdate().skipLocked();
    if (items.length) {
      const until=Number((await trx.raw('select extract(epoch from now())*1000 as ms')).rows[0].ms);
      const changes=items.filter(i=>advance(i,until,'timer'));
      for (const item of changes) {
        await trx('attention_incidents').where({id:item.id}).update({
          state:item.state,level:item.level,detail:item.detail,acknowledged_at:item.acknowledged_at,
          resolved_at:item.resolved_at,data:JSON.stringify(item.data),
        });
      }
    }
  });
}
