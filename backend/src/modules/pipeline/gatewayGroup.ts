import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { isHigherSeverity } from './findingDedup.js';
import type { StructuredFinding } from '../llm/adapter.js';
import type { Example } from './metaEvidence.js';
import { media } from './gatewayMedia.js';

const route = 'GET /api/v1/camera-media/{item}';
export const gatewayPrefix = 'media503:v1:';
type Period = {system_id:string; from_ts:string; to_ts:string};
export type GatewayGroup = {fingerprint:string; legacy?:string; revision:string; ids:string[]; prompt:string};
type Sender = {log_source_id:string; host:string; source_ip:string; service:string|null; program:string;
  facility:string|null; connector_id:string|null};
function origin(id:string,r:Sender) {
  return JSON.stringify([id,r.log_source_id,r.host,r.source_ip,r.service,r.program]);
}
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function scoped(identity:string,format:string,sender:Sender) {
  return gatewayPrefix+hash(JSON.stringify([identity,format,sender.facility,sender.connector_id]));
}

/** Never attach a template count to its sampled UUID if the full group
 * couldn't be proven (e.g. large window, mixed senders, masked rows). */
export function gatewayExample(row:Example) {
  return row.count>1 && media(row.message)
    ? route+' returned HTTP 503. Template count only. Distinct item count and cause unknown.'
    : row.message;
}
export type Groups = Map<number,GatewayGroup>;

/** Validate the whole template, never extrapolate from the sampled item.
 * Scope the second read to short windows with candidates. Extra members
 * (including filtered normal events) or a missing witness disable roll-up. */
export async function verifiedGatewayGroups(db:Knex, w:Period, examples:Example[]):Promise<Groups> {
  const groups:Groups=new Map();
  const candidates=examples.flatMap((row,i)=>{
    if (row.acknowledged || row.count<2 || row.severity!=='error') return [];
    const primary=media(row.message);
    return primary ? [{row,ref:i+1,primary}] : [];
  });
  if (!candidates.length || Date.parse(w.to_ts)-Date.parse(w.from_ts)>600_000 ||
      candidates.reduce((n,c)=>n+c.row.count,0)>2000) return groups;
  const within=()=>db('events').where('system_id',w.system_id).where('timestamp','>=',w.from_ts)
    .where('timestamp','<',w.to_ts).whereNull('acknowledged_at');
  // Materialize this system/time slice once. A template index scan can
  // otherwise walk the entire retention period for a frequent route.
  const pool=within().whereNotNull('template_id').limit(2001)
    .select('template_id','id','message','severity','host','program','source_ip','service','log_source_id','scored_at',
      'facility','connector_id');
  // Compute candidate keys once. IN (SELECT ...) caused a nested loop
  // rescanning the materialized window for every event on PostgreSQL.
  const ids=candidates.map(c=>c.row.id);
  const rows=await db.withMaterialized('witnesses',pool).from('witnesses')
    .whereRaw('(SELECT count(*) FROM witnesses) <= 2000')
    .whereRaw('template_id = ANY(ARRAY(SELECT template_id FROM witnesses WHERE id IN ('+
      ids.map(()=>'?').join(',')+')))',ids);
  const byId=new Map(rows.map(r=>[r.id,r]));
  if (byId.size!==rows.length) return groups;
  const byTemplate=new Map<string,typeof rows>();
  for(const r of rows) {
    const members=byTemplate.get(r.template_id);
    if(members) members.push(r);
    else byTemplate.set(r.template_id,[r]);
  }
  for(const {row,ref,primary} of candidates) {
    const first=byId.get(row.id);
    if(!first || first.message!==row.message || first.program!==row.program || first.host!==row.host ||
       !first.log_source_id || !first.source_ip || first.source_ip==='-' || !first.host || first.host==='-' ||
       !first.program || first.program==='-') continue;
    const identity=origin(w.system_id,first);
    const members=byTemplate.get(first.template_id);
    if(!members || members.length!==row.count) continue;
    const items=new Map<string,string>();
    const membersSeen:string[]=[];
    for(const r of members) {
      const parsed=media(r.message);
      if (parsed?.format!==primary.format || !r.scored_at || r.severity!=='error' || origin(w.system_id,r)!==identity ||
          r.facility!==first.facility || r.connector_id!==first.connector_id) { items.clear(); break; }
      membersSeen.push(JSON.stringify([r.id,parsed.item,r.template_id]));
      // SQL row order can change between snapshots.
      if (!items.has(parsed.item) || r.id < items.get(parsed.item)!) items.set(parsed.item,r.id);
    }
    if(items.size<2) continue;
    const other=[...items.keys()].sort().find(item=>item!==primary.item);
    if(!other) continue;
    // A rotation of the template ID should not split the same route.
    // The old origin-only key is a lookup hint, never proof of ownership.
    groups.set(ref,{
      fingerprint:scoped(identity,primary.format,first),
      legacy:primary.format.endsWith('plain') ? gatewayPrefix+hash(identity) : undefined,
      revision:hash(JSON.stringify(membersSeen.sort())),
      ids:[first.id,items.get(other)!],
      prompt:route+' returned HTTP 503 across '+items.size+' distinct media items. Count is route-wide. Cause unknown.',
    });
  }
  return groups;
}

export async function unchangedGatewayEvidence(trx:Knex, w:Period, examples:Example[], groups:Groups) {
  if (!groups.size) return true;
  const current=await verifiedGatewayGroups(trx,w,examples);
  return groups.size===current.size && [...groups].every(([ref,prior])=>{
    const group=current.get(ref);
    return group?.fingerprint===prior.fingerprint && group.revision===prior.revision;
  });
}

export function sameGateway(refs:number[]|undefined,groups:Groups) {
  if(!refs?.length) return;
  const group=groups.get(refs[0]);
  if(group && refs.every(i=>groups.get(i)?.fingerprint===group.fingerprint)) return group;
}

export function gatewayCandidates(findings:StructuredFinding[],groups:Groups,programs:(string|undefined)[]) {
  const candidates=new Map<string,StructuredFinding>();
  const ordinary:StructuredFinding[]=[];
  for(const f of findings) {
    const group=f.criterion==='operational_risk' && sameGateway(f.event_refs,groups);
    if(!group) { ordinary.push(f); continue; }
    const prior=candidates.get(group.fingerprint);
    if(prior && !isHigherSeverity(f.severity,prior.severity)) continue;
    const program=programs[f.event_refs![0]-1];
    const label=program && /^[\w.-]{1,64}$/.test(program) ? program+' — ' : '';
    candidates.set(group.fingerprint,{...f,text:label+route+' returned HTTP 503 for multiple media items.'});
  }
  return {candidates,ordinary};
}

// A legacy key did not include facility, connector or framing. Verify
// both original witnesses against their own window before upgrading a
// single live card. Never infer the sender from the latest example alone.
async function legacyScope(trx:Knex, systemId:string, previous:{
  key_event_ids:unknown; meta_result_id:string; fingerprint:string;
}) {
  const ids=previous.key_event_ids;
  if(!Array.isArray(ids) || ids.length!==2 || ids[0]===ids[1] ||
      !ids.every(id=>typeof id==='string' && id.length>0 && id.length<=128)) return;
  const rows=await trx('meta_results as m').join('windows as w','w.id','m.window_id')
    .join('events as e',function(){
      this.on('e.system_id','=','w.system_id').andOn('e.timestamp','>=','w.from_ts').andOn('e.timestamp','<','w.to_ts');
    }).where({'m.id':previous.meta_result_id,'w.system_id':systemId,'e.severity':'error'})
    .whereRaw('e.id::text in (?,?)',ids).limit(3)
    .select('e.id','e.message','e.log_source_id','e.host','e.source_ip','e.program','e.service',
      'e.facility','e.connector_id','e.template_id');
  if(rows.length!==2 || rows[0].id===rows[1].id || !rows[0].template_id ||
      rows[0].template_id!==rows[1].template_id) return;
  const items=new Set<string>(), keys=new Set<string>();
  for(const row of rows) {
    const parsed=media(row.message);
    const identity=origin(systemId,row);
    if(!parsed?.format.endsWith('plain') || previous.fingerprint!==gatewayPrefix+hash(identity)) return;
    items.add(parsed.item);
    keys.add(scoped(identity,parsed.format,row));
  }
  if(items.size===2 && keys.size===1) return [...keys][0];
}

/** Run in the publication transaction. Do not reuse stale item-specific
 * findings or fuzzy-match a different source. Preserve the first window's
 * witnesses, ACK status and severity floor. */
export async function updateGatewayGroups(trx:Knex,systemId:string,groups:Groups,
    candidates:Map<string,StructuredFinding>,matched:Set<string>,now:string) {
  if(!groups.size) return;
  await trx('monitored_systems').where({id:systemId}).forNoKeyUpdate().first('id');
  const keys=new Set([...groups.values()].map(g=>g.fingerprint));
  const lookup=new Set(keys);
  for(const group of groups.values()) if(group.legacy) lookup.add(group.legacy);
  const existing=await trx('findings').where({system_id:systemId,criterion_slug:'operational_risk'})
    .whereIn('fingerprint',[...lookup]).whereIn('status',['open','acknowledged'])
    .orderBy('created_at','desc').forUpdate().select('id','fingerprint','severity','key_event_ids','meta_result_id');
  // Prefer an exact scoped key. Bound work if old cards were duplicated.
  existing.sort((a,b)=>Number(keys.has(b.fingerprint))-Number(keys.has(a.fingerprint)));
  const legacy=existing.filter(r=>!keys.has(r.fingerprint));
  for(const r of existing) {
    let key=r.fingerprint;
    if(!keys.has(key)) {
      if(!keys.size || legacy.length>8 || legacy.filter(row=>row.fingerprint===key).length!==1) continue;
      key=await legacyScope(trx,systemId,r);
    }
    if(!key || !keys.delete(key)) continue;
    const candidate=candidates.get(key);
    const severity=candidate && isHigherSeverity(candidate.severity,r.severity) ? candidate.severity : r.severity;
    await trx('findings').where({id:r.id,system_id:systemId}).whereIn('status',['open','acknowledged'])
      .update({fingerprint:key,severity,last_seen_at:now,consecutive_misses:0,occurrence_count:trx.raw('occurrence_count + 1')});
    matched.add(r.id);
    candidates.delete(key);
  }
}
