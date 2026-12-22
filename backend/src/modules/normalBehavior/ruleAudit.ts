import type {Knex} from 'knex';
import {createHash} from 'node:crypto';
import {logger} from '../../config/logger.js';
import {ruleSignal} from '../attention/ruleSignals.js';
import {NORMAL_MATCH_SQL} from '../pipeline/normalBehavior.js';

// One day's rolling coverage, bounded independently of retention. New bins
// outrank backfill. Revisit recent data once to pick up late deliveries.
const width=600_000, slots=144, grace=120_000, retry=45*60_000;
const prefix='rule-audit:v1:';
const cap=16000, transitions=256;
const slot=(end:number)=>prefix+(Math.floor(end/width)%slots);
const iso=(time:number)=>new Date(time).toISOString();

export function ruleVersion(row: Record<string, unknown>) {
  return createHash('sha256').update(JSON.stringify([
    row.id, row.system_id, row.enabled, row.pattern, row.pattern_regex,
    row.host_pattern, row.program_pattern, row.notes, row.original_event_id, row.original_message,
    ...(row.attention_mode && row.attention_mode !== 'ignore' ? [row.attention_mode] : []),
  ])).digest('hex');
}

type Rule={id:string;version:string;status:'disabled'|'checked'|'retained'|'unsupported'};
const counts=()=>({matches:0,overlap:0,critical:0,failures:0,recoveries:0,starts:0,warnings:0,paired:0,high_level:0,
  last_signal:null as string|null,category:null as string|null});
type Counts=ReturnType<typeof counts>;
type Edge={at:number;pair:string;kind:'failure'|'recovery'|'critical';ids:string[]};
type Bin={end:number;checked:number;generation:string;scanned:number;partial:boolean;
  counts:Record<string,Counts>;edges:Edge[]};
type Event=Parameters<typeof ruleSignal>[0] & {ack:boolean;ids:string[];oversize:boolean};

async function snapshot(t:Knex,at:number) {
  const owners=await t('monitored_systems').select('id','event_source').orderBy('id');
  const pg=new Set(owners.filter(s=>s.event_source==='postgresql').map(s=>s.id));
  const rows=await t('normal_behavior_templates').orderBy('id');
  const rules:Rule[]=rows.map(row=>({
    id:row.id,version:ruleVersion(row),
    status:!row.enabled?'disabled':row.attention_mode && row.attention_mode!=='ignore'?'retained':
      (row.system_id ? !pg.has(row.system_id) : !pg.size)?'unsupported':'checked',
  }));
  const generation=createHash('sha256').update(JSON.stringify([owners,rules])).digest('hex');
  const to=Math.floor((at-grace)/width)*width;
  return {rules,generation,to,from:to-slots*width,unsupported:owners.length-pg.size};
}

function inspectRows(rows:Event[],bin:Bin) {
  for(const row of rows) {
    bin.scanned++;
    const at=+new Date(row.timestamp);
    if(row.oversize)bin.partial=true;
    // Acknowledged records still show mask overlap and historical matches.
    // They cannot establish an actionable transition or a visible precursor.
    let signal:ReturnType<typeof ruleSignal>;
    try{if(!row.oversize)signal=ruleSignal(row);}
    catch{bin.partial=true;}
    for(const id of row.ids) {
      const c=bin.counts[id]??=counts();
      c.matches++;
      if(row.ids.length>1)c.overlap++;
      if(/^(?:emerg(?:ency)?|alert|crit(?:ical)?|err(?:or)?)$/i.test(row.severity??''))c.high_level++;
      if(!signal)continue;
      const key=({failure:'failures',critical:'critical',recovery:'recoveries',warning:'warnings',start:'starts'} as const)[signal.kind];
      c[key]++;
      c.category=signal.category;
      c.last_signal=iso(at);
    }
    if(!signal?.pair || !['critical','failure','recovery'].includes(signal.kind))continue;
    // Only transitions with a stable sender/resource identity are pairable.
    // Never store messages, IPs, host names, template examples or event IDs.
    const pair=signal.pair;
    if(!/^[a-f0-9]{64}$/.test(pair))continue;
    // An intervening masked/acknowledged failure invalidates older evidence.
    const ids=row.ack?[]:row.ids;
    bin.edges.push({at,pair,kind:row.ack?'recovery':signal.kind as Edge['kind'],ids});
  }
}

function compact(bin:Bin) {
  const targets=new Set(bin.edges.filter(e=>e.kind==='recovery' && e.ids.length).map(e=>e.pair));
  // Equal timestamps cannot establish order. Drop the entire ambiguous
  // step, including any pending precursor for that key.
  const simultaneous=new Set<string>();
  const last=new Map<string,number>();
  for(const e of bin.edges) {
    if(last.get(e.pair)===e.at)simultaneous.add(e.pair+e.at);
    last.set(e.pair,e.at);
  }
  for(const e of bin.edges)if(simultaneous.has(e.pair+e.at)){e.kind='recovery';e.ids=[];}
  // High frequency failures without a hidden return need only the last
  // observation for the next bin. Preserve all transitions for other pairs.
  if(bin.edges.length>transitions) {
    const seen=new Set<string>();
    bin.edges=bin.edges.reverse().filter(e=>{
      if(targets.has(e.pair))return true;
      if(seen.has(e.pair))return false;
      seen.add(e.pair);return true;
    }).reverse();
    if(bin.edges.length>transitions){bin.edges=[];bin.partial=true;}
  }
}

async function scan(t:Knex,bin:Bin) {
  // PostgreSQL evaluates the same three filters used by the incident and
  // aggregation queries. Include unscored arrivals, even during quota pauses.
  const {rows}=await t.raw<{rows:Event[]}>(`
    WITH masks AS MATERIALIZED (
      SELECT id,system_id,program_pattern,host_pattern,pattern_regex
      FROM normal_behavior_templates WHERE enabled AND coalesce(attention_mode,'ignore')='ignore'
    ), recent AS MATERIALIZED (
      SELECT e.id,e.system_id,e.log_source_id,e.connector_id,e.host,e.service,e.program,e.source_ip,
        e.timestamp,e.message,e.severity,e.acknowledged_at IS NOT NULL AS ack
      FROM events e JOIN monitored_systems m ON m.id=e.system_id AND m.event_source='postgresql'
      WHERE e.timestamp>=? AND e.timestamp<? AND (EXISTS(SELECT FROM masks WHERE system_id IS NULL)
        OR e.system_id IN (SELECT system_id FROM masks)) LIMIT ${cap+1}
    )
    SELECT e.id,e.system_id,e.log_source_id,e.connector_id,e.host,e.service,e.program,e.source_ip,
      e.timestamp,CASE WHEN octet_length(e.message)<=8192 THEN e.message ELSE '' END AS message,
      octet_length(e.message)>8192 AS oversize,e.severity,e.ack,
      ARRAY(SELECT n.id FROM masks n WHERE (n.system_id IS NULL OR n.system_id=e.system_id)
        AND ${NORMAL_MATCH_SQL} LIMIT 65) AS ids
    FROM recent e ORDER BY e.timestamp,e.id
  `,[iso(bin.end-width),iso(bin.end)]);
  if(rows.length>cap||rows.some(r=>r.ids.length>64))bin.partial=true;
  // Yield to intake and scoring while the local parser examines a busy bin.
  for(let offset=0;offset<Math.min(rows.length,cap);offset+=512) {
    inspectRows(rows.slice(offset,offset+512),bin);
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  compact(bin);
  if(bin.partial)bin.edges=[];
}

export async function auditStep(db:Knex,at=Date.now()) {
  return db.transaction(async t=>{
    await t.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await t.raw("SET LOCAL statement_timeout='2400ms'");
    await t.raw("SET LOCAL lock_timeout='150ms'");
    await t.raw("SET LOCAL max_parallel_workers_per_gather=0");
    if(!(await t.raw('SELECT pg_try_advisory_xact_lock(54017,73) AS ok')).rows[0].ok)return false;
    const {rules,generation,to,from}=await snapshot(t,at);
    if(!rules.some(r=>r.status==='checked'))return false;
    const done=await t('app_config').whereLike('key',prefix+'%')
      .whereRaw("value->>'generation'=?",[generation])
      .select(t.raw("value->>'end' AS stop,value->>'checked' AS stamp"));
    const seen=new Map<number,number>(done.map(x=>[Number(x.stop),Number(x.stamp)]));
    let end=to;
    while(end>from && seen.has(end))end-=width;
    if(end===from){
      end=to;
      while(end>from && (at-end<retry || seen.get(end)!>=end+retry))end-=width;
      if(end===from)return false;
    }
    const bin:Bin={end,checked:at,generation,scanned:0,partial:false,counts:{},edges:[]};
    try{
      await t.transaction(sub=>scan(sub,bin));
    }catch(err){
      const code=(err as {code?:string}).code;
      if(code!=='57014' && code!=='2201B')throw err;
      bin.partial=true;
      bin.edges=[];
      logger.warn('Partial Mark as OK audit interval',{code});
    }
    if(JSON.stringify(bin).length>128*1024){bin.edges=[];bin.partial=true;}
    await t('app_config').insert({key:slot(end),value:JSON.stringify(bin)}).onConflict('key').merge(['value']);
    return true;
  });
}

export async function ruleAudit(db:Knex,at=Date.now()) {
  return db.transaction(async t=>{
    await t.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await t.raw("SET LOCAL statement_timeout='1800ms'");
    const {generation,rules,from,to,unsupported}=await snapshot(t,at);
    const data=await t('app_config').whereLike('key',prefix+'%')
      .whereRaw("value->>'generation'=?",[generation]).select('key','value');
    const bins=new Map<number,Bin>();
    for(const {key,value} of data)if(value.end>from && value.end<=to && slot(value.end)===key)bins.set(value.end,value);
    let checked=0,scanned=0,partial=0;
    const results=rules.map(r=>({...r,...counts()}));
    const active=new Map(results.filter(r=>r.status==='checked').map(r=>[r.id,r]));
    const down=new Map<string,number>();
    for(let end=from+width;end<=to;end+=width){
      const bin=bins.get(end);
      if(!bin){down.clear();continue;}
      checked=Math.max(checked,bin.checked);
      scanned+=bin.scanned;
      for(const [id,c] of Object.entries(bin.counts)){
        const total=active.get(id);
        if(!total)continue;
        for(const key of ['matches','overlap','critical','failures','recoveries','starts','warnings','high_level'] as const)total[key]+=c[key];
        if(c.last_signal){total.last_signal=c.last_signal;total.category=c.category;}
      }
      if(bin.partial){down.clear();partial++;continue;}
      for(const [pair,time] of down)if(time<end-width-1800000)down.delete(pair);
      for(const e of bin.edges) {
        const prev=down.get(e.pair);
        if(e.kind==='recovery'){
          if(prev!=null && e.at>prev && e.at-prev<=1800000){
            for(const id of e.ids){
              const rule=active.get(id);
              if(rule)rule.paired++;
            }
          }
          down.delete(e.pair);
        }else if(e.ids.length)down.delete(e.pair);
        else down.set(e.pair,e.at);
      }
    }
    return {from:iso(from),to:iso(to),checked_at:checked?iso(checked):null,
      completed:bins.size,total:slots,scanned,partial,unsupported,rules:results};
  });
}

export function startRuleAudit(db:Knex) {
  let stopped=false;
  let timer:ReturnType<typeof setTimeout>;
  const inspectNextInterval=async()=>{
    let delay=60_000;
    try{if(await auditStep(db))delay=1000;}
    catch(err){logger.warn('Rule audit deferred',{code:(err as {code?:string}).code??'internal'});}
    if(!stopped){timer=setTimeout(inspectNextInterval,delay);timer.unref();}
  };
  timer=setTimeout(inspectNextInterval,7_000);
  timer.unref();
  return ()=>{stopped=true;clearTimeout(timer);};
}
