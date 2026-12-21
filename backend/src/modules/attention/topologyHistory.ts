import type {Knex} from 'knex';
import {randomUUID} from 'node:crypto';
import {logger} from '../../config/logger.js';
import {savedEvidence} from './dependencyReview.js';

const interval=7_200_000, skew=300_000, perDay=12, week=7*perDay, month=30*perDay;
const completed=(at:Date)=>Math.floor((at.getTime()-skew)/interval);
const prefix='topology:history:';
export const historyKey=(client:string,provider:string)=>prefix+client+':'+provider;

const kinds={h:'host',s:'target',t:'trace'} as const;
const symbols={host:'h',target:'s',trace:'t'} as const;
// Oldest to newest. Each character covers exactly two UTC hours.
// - missing/incomplete, a some activity on both sides, 0 continuous
// coverage without a match. Only 0 can contribute to the review flag.
type Series={through:number;bins:string;last:number|null};
type Evidence=Awaited<ReturnType<typeof savedEvidence>>;
function series(value:unknown,slot:number):Series|undefined{
  if(!value||typeof value!=='object')return;
  const {through,bins,last}=value as Series;
  if(!Number.isSafeInteger(through)||through<1||through>slot||typeof bins!=='string'||
     bins.length>month||!/^[-a0hst]+$/.test(bins)||bins.length>through)return;
  const latest=bins.search(/[hst][^hst]*$/);
  if(latest<0 ? last!==null : last===null||!Number.isSafeInteger(last)||
     Math.floor(last/interval)!==through-bins.length+latest)return;
  return {through,bins,last};
}

function recent(data:Series|undefined,slot:number) {
  if(!data||slot-data.through>=month)return '';
  return (data.bins+'-'.repeat(slot-data.through)).slice(-month);
}
function record(prior:unknown,slot:number,client:string,provider:string,evidence:Evidence):Series {
  const data=series(prior,slot-1);
  const hint=evidence?.positive.get(provider);
  const both=(owners:Set<string>)=>owners.has(client)&&owners.has(provider);
  const code=hint?symbols[hint.basis]:!evidence?'-':both(evidence.continuous)?'0':both(evidence.active)?'a':'-';
  const bins=(recent(data,slot-1)+code).slice(-month);
  const last=hint?Date.parse(hint.last_seen):/[hst]/.test(bins)?data!.last:null;
  return {through:slot,bins,last};
}

function counts(bins:string) {
  let checks=0,observed=0;
  const days=new Set<number>();
  for(let i=0;i<bins.length;i++){
    if(bins[i]!=='-')checks++;
    if(/[hst]/.test(bins[i])){
      observed++;
      days.add(Math.floor((bins.length-1-i)/perDay));
    }
  }
  return {checks,observed,days:days.size};
}

// Read-only, even after downtime. Advance across elapsed time with unknown
// bins, never by stretching the last successful check over a gap.
export function readHistory(value:unknown,at:Date){
  const slot=completed(at);
  const data=Number.isFinite(slot)?series(value,slot):undefined;
  const bins=recent(data,slot);
  const short=counts(bins.slice(-week)),long=counts(bins);
  const i=bins.search(/[hst][^hst]*$/);
  const basis=i<0?null:kinds[bins[i] as keyof typeof kinds];
  const last_seen=basis&&data?.last!=null?new Date(data.last).toISOString():null;
  // One historical outlier is insufficient. Only suggest manual review,
  // never change the graph, risk, active incidents or operator permissions.
  const review=long.observed>=3&&i-bins.search(/[hst]/)>=perDay&&bins.endsWith('0'.repeat(week));
  return {days7:short.days,days30:long.days,checks7:short.checks,checks30:long.checks,
    observed7:short.observed,observed30:long.observed,last_seen,basis,review};
}

type Pair={system_id:string;depends_on:string;generation:string;value:unknown};
const owners=`FROM system_dependencies d
  JOIN monitored_systems c ON c.id=d.system_id AND c.event_source='postgresql'
  JOIN monitored_systems p ON p.id=d.depends_on AND p.event_source='postgresql'`;
const link=`h.key='${prefix}'||d.system_id::text||':'||d.depends_on::text`;

async function limits(t:Knex){
  await t.raw("SET LOCAL lock_timeout='150ms'");
  await t.raw("SET LOCAL statement_timeout='1800ms'");
}

// Hold row locks only to reserve the work or publish a completed scan.
// A crashed worker loses its lease. Prior bins remain readable throughout.
async function claim(db:Knex){
  return db.transaction(async t=>{
    await limits(t);
    const {stamp,ok}=(await t.raw('SELECT now() stamp,pg_try_advisory_xact_lock(54017,58) ok')).rows[0];
    if(!ok)return;
    const slot=completed(stamp);
    const rows:Pair[]=(await t.raw(`SELECT d.system_id,d.depends_on,d.xmin::text generation,h.value
      ${owners} LEFT JOIN app_config h ON ${link}
      WHERE CASE WHEN h.value->>'through' ~ '^[0-9]{1,10}$'
        THEN (h.value->>'through')::bigint<? ELSE TRUE END
      AND CASE WHEN h.value->>'expires' ~ '^[0-9]{1,15}$'
        THEN (h.value->>'expires')::bigint<=? ELSE TRUE END
      ORDER BY h.value->>'through' NULLS FIRST,d.system_id,d.depends_on
      LIMIT 32 FOR SHARE OF d`,[slot,+stamp])).rows;
    if(!rows.length)return;
    const client=rows[0].system_id,token=randomUUID(),expires=+stamp+120000;
    const pairs=rows.filter(e=>e.system_id===client);
    await t('app_config').insert(pairs.map(p=>({
      key:historyKey(client,p.depends_on),
      value:JSON.stringify({...series(p.value,slot),token,expires})
    }))).onConflict('key').merge(['value']);
    return {slot,client,token,pairs,expires};
  });
}

// At most one client and 32 of its providers per tick. A missed interval
// remains a gap. Never walk back through raw retention on startup.
export async function checkTopologyHistory(db:Knex){
  const job=await claim(db);
  if(!job)return false;
  const {slot,client,token,pairs}=job;
  const providers=pairs.map(e=>e.depends_on);
  const evidence=await db.transaction(async t=>{
    await t.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await limits(t);
    return savedEvidence(t,client,providers,slot*interval);
  });
  await db.transaction(async t=>{
    await limits(t);
    // Refuse a delayed result even before a replacement has claimed the lease.
    const current:Pair[]=(await t.raw(`SELECT d.system_id,d.depends_on,d.xmin::text generation,h.value
      ${owners} JOIN app_config h ON ${link}
      WHERE d.system_id=? AND d.depends_on=ANY(?::uuid[]) AND h.value->>'token'=?
        AND extract(epoch FROM clock_timestamp())*1000<?
      ORDER BY d.depends_on FOR SHARE OF d FOR UPDATE OF h`,[client,providers,token,job.expires])).rows;
    for(const p of current){
      // Dropping and re-adding the same pair during the scan starts over.
      if(!pairs.some(e=>e.depends_on===p.depends_on&&e.generation===p.generation))continue;
      const next=record(p.value,slot,client,p.depends_on,evidence);
      await t('app_config').where({key:historyKey(client,p.depends_on)}).update({value:JSON.stringify(next)});
    }
  });
  return true;
}

export function startTopologyHistory(db:Knex){
  let stopped=false,timer:ReturnType<typeof setTimeout>;
  async function pollTopologyHistory(){
    if(stopped)return;
    let delay=60_000;
    try{
      if(await checkTopologyHistory(db))delay=5_000;
    }catch{
      // No SQL text, application data or connection attributes in diagnostics.
      if(!stopped)logger.warn('Topology history check deferred');
    }
    if(!stopped)timer=setTimeout(pollTopologyHistory,delay).unref();
  }
  timer=setTimeout(pollTopologyHistory,15_000+Math.floor(Math.random()*5_000)).unref();
  return ()=>{stopped=true;clearTimeout(timer)};
}
