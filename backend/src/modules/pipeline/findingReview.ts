import { confirmedHistory, type Recovery } from './historyRecovery.js';
import type { Knex } from 'knex';
import { media } from './gatewayMedia.js';
import { logger } from '../../config/logger.js';
import { ACTIVE_MS, ARCHIVE_MS, decoded, ids, lifecycle, type Observation } from './findingLifecycle.js';
import { VERIFIED_ASSESSMENT_SQL } from './normalSkip.js';

type Candidate={
  id:string; system_id:string; status:string; meta_result_id:string; from_ts:string; to_ts:string;
  criterion_slug:string; text:string; trigger:string; source:string; fingerprint?:string; key_event_ids:unknown; observation:Observation|null; revision:string; severity:string;
};
export type Witness={
  id:string; owner:string; system_id?:string; facility?:string|null; at:string; message:string; program:string|null; service:string|null;
  source_ip:string|null; host:string|null; log_source_id:string|null; connector_id:string|null;
  severity:string|null; eligible:boolean;
};
const iso=(ms:number)=>new Date(ms).toISOString();
const failed=/\b(?:failure|failed|fatal|panic|crashed|denied|dropped|refused|timeout|timed out|lost|unavailable|violation|outage|degraded|exhausted|unreachable|suspended|blocked|deferr(?:ed|al)|cannot|could not|can not)\b/i;
const neutral=/\b(?:recovered|resolved|restored|resumed|successful(?:ly)?|healthy|simulation|simulated|dry.run|no errors?|no failures?|zero failures?|failed[=: ]+0)\b/i;

export function adverse(e:Witness) {
  return !!e.eligible && !!e.message && !neutral.test(e.message) &&
    (/^(?:emerg(?:ency)?|alert|crit(?:ical)?|err(?:or)?|warn(?:ing)?)$/i.test(e.severity??'') || failed.test(e.message));
}
function identity(e:Witness) {
  return [e.host,e.source_ip,e.log_source_id,e.connector_id,e.facility,e.program,e.service];
}
function signature(e:Witness) {
  return JSON.stringify([...identity(e),e.severity,e.message]);
}
function stable(e:Witness) {
  return e.host && e.host!=='-' && e.source_ip && e.source_ip!=='-' && e.log_source_id &&
    e.message.length<=2048 && !/^\d+$/.test(e.program??'');
}
const fields=`e.id,e.timestamp::text AS at,e.host,e.source_ip,e.log_source_id,e.connector_id,
  e.program,e.service,e.facility,e.severity,e.message`;

// The range is the original system's own window. Never retrieve evidence by
// UUID alone: a partitioned store can contain the same id at other times.
async function originals(db:Knex, rows:Candidate[], now:number) {
  const refs=rows.flatMap(f=>f.from_ts && f.to_ts && f.source==='postgresql'
    ? ids(f.key_event_ids).map(id=>({owner:f.id,system:f.system_id,id,start:f.from_ts,finish:f.to_ts})):[]);
  const groups=new Map<string,Witness[]>();
  if (!refs.length) return groups;
  const result=await db.raw(`SELECT r.owner, hit.* FROM jsonb_to_recordset(?::jsonb)
    AS r(owner text,system uuid,id uuid,start timestamptz,finish timestamptz)
    CROSS JOIN LATERAL (SELECT ${fields},(e.acknowledged_at IS NULL AND ${VERIFIED_ASSESSMENT_SQL}) eligible
      FROM events e WHERE e.system_id=r.system AND e.id=r.id AND e.timestamp>=r.start
      AND e.timestamp<r.finish AND e.timestamp<=? LIMIT 2) hit`,[JSON.stringify(refs),iso(now)]);
  for (const event of result.rows as Witness[]) {
    const list=groups.get(event.owner)??[];
    list.push(event);
    groups.set(event.owner,list);
  }
  return groups;
}

export function assess(f:Candidate, rows:Witness[], now:number) {
  const o:Observation={version:1,checked_at:iso(now),window_end:f.to_ts??null,observed_at:null,basis:'missing',event_ids:[]};
  const expected=ids(f.key_event_ids);
  if (f.source!=='postgresql') o.basis='external';
  else if (rows.length && rows.length===expected.length && expected.every(id=>rows.some(e=>e.id===id))) {
    const signals=rows.filter(adverse).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
    if (!rows.every(r=>r.eligible)) o.basis='excluded';
    else if (!signals.length || !signals.every(r=>r.host && r.host!=='-' && r.log_source_id &&
      r.source_ip && r.source_ip!=='-' && Date.parse(r.at)<=now)) o.basis='ambiguous';
    else {
      o.basis='original';
      o.observed_at=iso(Date.parse(signals[0].at));
      o.event_ids=signals.map(s=>s.id);
      // A companion error must not refresh a multi-cause report by itself.
      if (stable(signals[0]) && new Set(signals.map(signature)).size===1)
        return {o,anchor:signals[0]};
    }
  }
  return {o,anchor:undefined};
}

type Anchor={f:Candidate;o:Observation;anchor:Witness};

// Hash join against a compact set of exact lines. Preserve all resource names,
// error numbers, PIDs, services and client identifiers. No fuzzy text match.
async function replay(db:Knex, anchors:Anchor[], from:number, until:number) {
  if (!anchors.length) return;
  const input=anchors.map(({f,anchor:e})=>({owner:f.id,system:f.system_id,after_ts:f.to_ts,
    host:e.host,ip:e.source_ip,src:e.log_source_id,connector:e.connector_id,program:e.program,
    service:e.service,facility:e.facility,level:e.severity,line:e.message}));
  const {rows}=await db.raw(`WITH candidates AS MATERIALIZED (
    SELECT DISTINCT ON (a.owner) a.owner,e.id,e.timestamp
    FROM jsonb_to_recordset(?::jsonb) AS a(owner text,system uuid,after_ts timestamptz,host text,
      ip text,src uuid,connector uuid,program text,service text,facility text,level text,line text)
    JOIN events e ON e.system_id=a.system AND e.message=a.line AND e.severity=a.level
      AND e.host=a.host AND e.source_ip=a.ip AND e.log_source_id=a.src
      AND e.connector_id IS NOT DISTINCT FROM a.connector AND e.service IS NOT DISTINCT FROM a.service
      AND e.program IS NOT DISTINCT FROM a.program AND e.facility IS NOT DISTINCT FROM a.facility
    WHERE e.timestamp>=? AND e.timestamp<? AND e.timestamp>=a.after_ts
      AND e.acknowledged_at IS NULL AND e.scored_at IS NOT NULL
    ORDER BY a.owner,e.timestamp DESC,e.id
  ) SELECT c.owner,c.id,c.timestamp AS at FROM candidates c
    JOIN events e ON e.id=c.id AND e.timestamp=c.timestamp WHERE e.timestamp>=? AND e.timestamp<?
    AND ${VERIFIED_ASSESSMENT_SQL}`,[JSON.stringify(input),iso(from),iso(until),iso(from),iso(until)]);
  const byId=new Map(anchors.map(a=>[a.f.id,a.o]));
  for (const hit of rows) {
    const obs=byId.get(hit.owner);
    if (obs && Date.parse(obs.observed_at!)<new Date(hit.at).getTime()) {
      obs.observed_at=new Date(hit.at).toISOString();
      obs.event_ids=[hit.id]; obs.basis='repeat';
    }
  }
}

// Recheck a previously saved repeat against the retained physical row. This
// lets a later ACK, exclusion or retention change withdraw its evidence.
async function retained(db:Knex, bundles:Bundle[],now:number) {
  const prev=bundles.flatMap(({f})=>{
    const o=f.observation;
    if (o?.basis!=='repeat'||!o.observed_at || !(Date.parse(o.observed_at)>=now-ARCHIVE_MS &&
      Date.parse(o.observed_at)<=now)) return [];
    return ids(o.event_ids).map(id=>({owner:f.id,system:f.system_id,id,at:o.observed_at}));
  });
  if (!prev.length) return;
  const {rows}=await db.raw(`SELECT a.owner,a.system AS system_id,hit.* FROM jsonb_to_recordset(?::jsonb)
    AS a(owner text,system uuid,id uuid,at timestamptz)
    CROSS JOIN LATERAL (SELECT ${fields}, true AS eligible FROM events e WHERE e.id=a.id AND e.system_id=a.system
      AND e.timestamp>=a.at-interval '5 minutes' AND e.timestamp<a.at+interval '1 millisecond'
      AND e.acknowledged_at IS NULL AND ${VERIFIED_ASSESSMENT_SQL} LIMIT 2) hit`,[JSON.stringify(prev)]);
  const groups=new Map<string,Witness[]>();
  for (const r of rows) {
    const list=groups.get(r.owner)??[];
    list.push(r);groups.set(r.owner,list);
  }
  for (const b of bundles) {
    const saved=groups.get(b.f.id);
    if (!saved || saved.length!==ids(b.f.observation?.event_ids).length ||
        new Set(saved.map(r=>r.id)).size!==saved.length) continue;
    confirmBundles([b],saved,now);
  }
}

// Transport decorations may change. Keep user names, resources, counters,
// outcomes and identifiers intact. Never reduce an arbitrary UUID to a wildcard.
export function recurrenceKey(e:Witness,route=false) {
  const stamp=e.message
    .replace(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d\d:\d\d| [A-Z]{2,5})? (?:\[\d+\] )?/,'')
    .replace(/^time="\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)" /,'');
  const operation=route && media(e.message);
  return JSON.stringify([...identity(e),e.facility,e.severity,operation?['route',operation.format]:stamp]);
}

type Bundle={f:Candidate;o:Observation;rows:Witness[]};
function pattern(b:Bundle) {
  const signals=b.rows.filter(adverse);
  if (!signals.length || !signals.every(stable)) return;
  const route=b.f.fingerprint?.startsWith('media503:v1:')===true;
  if (route && (signals.some(e=>!media(e.message)) || new Set(signals.map(e=>media(e.message)?.item)).size<2)) return;
  const keys=[...new Set(signals.map(e=>recurrenceKey(e,route)))].sort();
  return {route,keys,min:route?2:keys.length};
}

export function confirmBundles(bundles:Bundle[],pool:Witness[],now:number) {
  const found=new Map<string,Witness[]>();
  for (const r of pool) {
    if (!adverse(r) || Date.parse(r.at)>now) continue;
    for (const route of media(r.message)?[false,true]:[false]) {
      const k=recurrenceKey(r,route);
      const list=found.get(k)??[];
      if (list.length<64) list.push(r);
      found.set(k,list);
    }
  }
  // The same evidence cannot revive every old description of a recurring
  // failure. Prefer the latest source window. Abstain on a tie.
  const owners=new Map<string,{end:number; bundle:Bundle|null}>();
  for (const b of bundles) {
    const p=pattern(b);
    if (!p) continue;
    const k=JSON.stringify([b.f.system_id,p.keys]);
    const end=Date.parse(b.f.to_ts), prev=owners.get(k);
    if (!prev || prev.end<end) owners.set(k,{end,bundle:b});
    else if (prev.end===end) prev.bundle=null;
  }
  for (const {end,bundle:b} of owners.values()) {
    if (!b) continue;
    const p=pattern(b)!;
    const hits:Witness[]=[];
    for (const k of p.keys) {
      const list=found.get(k)?.filter(r=>r.system_id===b.f.system_id && Date.parse(r.at)>=end)??[];
      if (list.length) hits.push(list[0]);
      if (p.route && list.length) {
        const second=list.find(r=>media(r.message)?.item!==media(list[0].message)?.item);
        if (second) hits.push(second);
      }
    }
    if (hits.length!==p.min || new Set(hits.map(r=>r.id)).size!==hits.length) continue;
    const times=hits.map(r=>Date.parse(r.at));
    const latest=Math.max(...times);
    if (latest-Math.min(...times)>300_000 || latest<=Date.parse(b.o.observed_at!)) continue;
    b.o.observed_at=iso(latest); b.o.event_ids=hits.map(r=>r.id); b.o.basis='repeat';
  }
}

async function recentBundles(db:Knex,all:Bundle[],now:number) {
  if (!all.length) return;
  // Cap the diagnostic read even during an ingestion storm. An unobserved
  // group cannot become evidence of recovery.
  const {rows}=await db.raw(`SELECT ${fields},e.system_id,(${VERIFIED_ASSESSMENT_SQL}) AS eligible
    FROM events e WHERE e.timestamp>=? AND e.timestamp<=? AND e.acknowledged_at IS NULL
      AND e.scored_at IS NOT NULL AND length(e.message)<=2048
      AND e.system_id IN (SELECT DISTINCT system_id FROM findings WHERE status IN ('open','acknowledged'))
      AND (e.severity IN ('warning','error','critical','alert','emergency') OR
        e.program IN (SELECT unnest(?::text[])))
    ORDER BY e.timestamp DESC,e.id LIMIT 4000`,
    [iso(now-ACTIVE_MS),iso(now),[...new Set(all.flatMap(b=>b.rows.filter(adverse)
      .filter(r=>r.severity==='info' || r.severity==='notice').map(r=>r.program).filter(Boolean)))]]);
  confirmBundles(all,rows,now);
  return rows.length;
}

type ObservedClaim = { f:Pick<Candidate,'system_id'|'criterion_slug'|'to_ts'|'status'>; o:Observation };

/** A shorter old description may cite a subset of a newer report's
 * witnesses. Keep both original records. Require independent events to
 * reactivate the older one. Partial overlaps and separate axes stay distinct. */
export function rejectSharedRepeats(rows:ObservedClaim[],now:number) {
  const byEvent=new Map<string,ObservedClaim[]>();
  const fresh=rows.filter(r=>r.o.event_ids.length>0 && r.o.observed_at && Date.parse(r.o.observed_at)>=now-ACTIVE_MS);
  for (const row of fresh) for (const id of row.o.event_ids) {
    const group=byEvent.get(id)??[];
    group.push(row);
    byEvent.set(id,group);
  }
  const shared=fresh.filter(({o,f})=>o.basis==='repeat' &&
    byEvent.get(o.event_ids[0])?.some(b=>f.system_id===b.f.system_id && f.status===b.f.status &&
      f.criterion_slug===b.f.criterion_slug && Date.parse(f.to_ts)<Date.parse(b.f.to_ts) &&
      o.event_ids.every(id=>b.o.event_ids.includes(id))));
  for (const {o} of shared) {
    o.basis='shared';
    o.observed_at=null;
    o.event_ids=[];
  }
}

export async function reviewFindings(db:Knex, options:{apply:boolean; full?:boolean}) {
  return db.transaction(async t=>{
    await t.raw(options.apply?'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ':'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await t.raw("SET LOCAL lock_timeout='500ms'");
    await t.raw("SET LOCAL statement_timeout='12s'");
    await t.raw("SET LOCAL max_parallel_workers_per_gather=0");
    if (!(await t.raw('SELECT pg_try_advisory_xact_lock(54017,49) AS leader')).rows[0].leader) return null;
    const now=new Date((await t.raw('SELECT now() AS at')).rows[0].at).getTime();
    const rows:Candidate[]=await t('findings as f').join('monitored_systems as s','s.id','f.system_id')
      .leftJoin('meta_results as m','m.id','f.meta_result_id')
      .leftJoin('windows as w',function(){this.on('w.id','=','m.window_id').andOn('w.system_id','=','f.system_id');})
      .whereIn('f.status',['open','acknowledged'])
      .select('f.id','f.system_id','f.status','f.severity','f.meta_result_id','f.text','f.criterion_slug','w.trigger','f.fingerprint','f.key_event_ids','s.event_source as source',
        t.raw("f.xmin::text AS revision, w.from_ts::text AS from_ts,w.to_ts::text AS to_ts,to_jsonb(f)->'observation' AS observation"));
    const witnesses=await originals(t,rows,now);
    const evaluated=rows.map(f=>({f,...assess(f,witnesses.get(f.id)??[],now)}));
    // Multiple open claims about one line cannot all own its next occurrence.
    const distinct=new Map<string,Anchor|null>();
    for (const {f,o,anchor} of evaluated) {
      if (!anchor) continue;
      const key=JSON.stringify([f.system_id,signature(anchor)]);
      distinct.set(key,distinct.has(key)?null:{f,o,anchor});
    }
    const anchors=[...distinct.values()].filter((x):x is Anchor=>!!x);
    const bundles=evaluated.filter(a=>a.o.observed_at).map(a=>({...a,rows:witnesses.get(a.f.id)!}));
    await retained(t,bundles,now);
    const since=now-(options.full?ARCHIVE_MS:ACTIVE_MS);
    for (let end=now;end>since;end-=12*3600_000) {
      const start=Math.max(since,end-12*3600_000);
      await replay(t,anchors.filter(a=>Date.parse(a.o.observed_at!)<end && Date.parse(a.f.to_ts)<end),start,end);
    }
    const sampled=await recentBundles(t,bundles,now);
    rejectSharedRepeats(evaluated,now);
    const states={active:0,unconfirmed:0,archived:0,recovered:0};
    const basis:Record<string,number>={};
    const changes=[];
    const recoveries:Recovery[]=[];
    for (const {f,o} of evaluated) {
      const recovery=options.full && o.basis==='original' ?
        await confirmedHistory(t,f,witnesses.get(f.id)??[],now) : undefined;
      if (recovery) recoveries.push(recovery);
      const view=recovery?{state:'recovered' as const}:lifecycle({...f,observation:o},now);
      states[view.state]++;
      basis[o.basis]=(basis[o.basis]??0)+1;
      const old=decoded(f.observation);
      if (!old || old.version!==1 || old.basis!==o.basis || old.observed_at!==o.observed_at ||
          old.window_end!==o.window_end || JSON.stringify(old.event_ids)!==JSON.stringify(o.event_ids) ||
          now-Date.parse(old.checked_at)>=86400_000) changes.push({id:f.id,revision:f.revision,o});
    }
    if (options.apply && changes.length) {
      const result=await t.raw(`UPDATE findings f SET observation=r.o FROM
        jsonb_to_recordset(?::jsonb) AS r(id uuid,revision text,o jsonb)
        WHERE f.id=r.id AND f.xmin::text=r.revision AND f.status IN ('open','acknowledged')`,[JSON.stringify(changes)]);
      if (result.rowCount!==changes.length) throw Error('Concurrent finding edit. Retry review.');
    }
    if (options.apply) for (const r of recoveries) {
      const affected=await t('findings').where({id:r.id,status:'open'}).update({
        status:'resolved',resolved_by_meta_id:r.meta,resolved_at:iso(now),
        resolution_evidence:JSON.stringify({text:'systemd reported two completed runs of the same task.',
          verifier:'sender-operation-v1',event_ids:r.event_ids,corroborating_event_ids:r.corroborating_event_ids,
          observed_recovery_at:r.at,review:'retrospective'}),
      });
      if (affected!==1) throw Error('Concurrent recovery. Retry review.');
    }
    return {at:iso(now),sampled,confirmed:recoveries.length,total:rows.length,changes:changes.length,applied:options.apply,states,basis,anchors:anchors.length};
  });
}

export function startFindingReview(db:Knex) {
  let running=false;
  const run=async()=>{
    if (running) return;
    running=true;
    try { await reviewFindings(db,{apply:true}); }
    catch (e) { logger.warn('Could not refresh finding evidence',e instanceof Error ? e.message.slice(-160) : 'retry later'); }
    finally {running=false;}
  };
  const timer=setInterval(run,90_000);
  timer.unref();
  return ()=>clearInterval(timer);
}
