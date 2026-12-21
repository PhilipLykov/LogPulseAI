import { NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';
import {specialists,specialist} from './specialists.js';
import type {Knex} from 'knex';
import {deliveryFact, type DeliveryModule} from './delivery.js';

export const definitions = [
  {id:'postfix',name:'Postfix delivery',description:'Follow a queued message to one destination. Separate retries, rejection and next-hop acceptance.',
    inputs:'Postfix SMTP status with queue ID, destination and delivery status.',
    hint:'Match a mail attempt only to the same queue item and destination. SMTP acceptance is one handoff.'},
  {id:'job_delivery',name:'Custom job delivery',description:'Follow an individual background job and verify completion for its own target.',
    inputs:'Flat JSON with queue, job_id, target and status (retrying, completed or failed).',
    hint:'Match a job result only to the same queue, job and target. A retry is local until there is wider evidence.'},
  {id:'capacity',name:'Custom resource forecast',description:'Forecast remaining headroom for any measured supply, from a quota to an application pool.',
    inputs:'Flat JSON with resource, remaining_units, total_units, response_seconds. Four consistent measurements required.',
    hint:'Compare remaining units only for the same named resource and total. No forecast from a single balance.'},
  {id:'systemd',name:'systemd restart cycles',description:'Track scheduled restarts per unit and flag a possible loop after three distinct attempts in ten minutes.',
    inputs:'systemd service lifecycle and numbered restart records. A process start alone cannot prove service health.',
    hint:'Group unit restart attempts by unit and host. A scheduled restart is not completed recovery.'},
  ...specialists,
] as const;
export type ModuleId=typeof definitions[number]['id'];
export type Selection={version:number;enabled:ModuleId[];dismissed:ModuleId[]};
export const moduleKey=(id:string)=>'analysis_modules:'+id;
export const isModule=(id:unknown):id is ModuleId=>definitions.some(m=>m.id===id);

export function selection(value:unknown):Selection {
  const v=value as Partial<Selection>|null;
  if (!v || !Number.isSafeInteger(v.version) || v.version!<0 || !Array.isArray(v.enabled) ||
      !Array.isArray(v.dismissed)) return {version:0,enabled:[],dismissed:[]};
  const enabled=definitions.filter(m=>v.enabled!.includes(m.id)).map(m=>m.id);
  return {version:v.version!,enabled,
    dismissed:definitions.filter(m=>!enabled.includes(m.id)&&v.dismissed!.includes(m.id)).map(m=>m.id)};
}

export async function enabledModules(db:Knex,ids:string[]) {
  const result=new Map<string,ModuleId[]>();
  if (!ids.length) return result;
  const rows=await db('app_config').select('key','value').whereIn('key',ids.map(moduleKey));
  for(const row of rows) result.set(row.key.slice(moduleKey('').length),selection(row.value).enabled);
  return result;
}

export function moduleContext(ids:ModuleId[]) {
  const hints=definitions.filter(d=>ids.includes(d.id)).map(d=>d.hint);
  return hints.length?'\nAssigned analysis modules. Apply only to matching formats. '+hints.join(' '):'';
}

type Line={message:string;program?:string|null};
export function delivery(line:Line,ids:ModuleId[]) {
  for (const id of ids) if(id==='postfix'||id==='job_delivery') {
    const d=deliveryFact(id,line.message,line.program);
    if(d) return {...d,module:id as DeliveryModule};
  }
}

export function restart(line:Line) {
  if (!/^systemd(?:\[\d+\])?$/.test(line.program??'')) return;
  const m=/^(?:- - )?([\w@.:-]{1,115}\.service): Scheduled restart job, restart counter is at ([1-9]\d{0,8})\.$/.exec(line.message);
  return m && {unit:m[1],attempt:Number(m[2])};
}

// Strict, flat, positive telemetry. Duplicate keys, JSON escapes, prose,
// simulated samples and incompatible units must not become measurements.
export function balance(raw:string) {
  if (raw.length>1024 || !raw.startsWith('{') || !raw.includes('"remaining_units"') ||
      raw.includes('\\') || raw.split(',').length!==4 || /":\s*-?\d+[.eE]/.test(raw)) return;
  try {
    const x=JSON.parse(raw);
    if(typeof x.resource!=='string'||!/^[a-zA-Z0-9/][a-zA-Z0-9_.:/-]{0,78}$/.test(x.resource)||
      /^(?:unknown|null|none|localhost|0\.0\.0\.0)$/i.test(x.resource)||
      ![x.remaining_units,x.total_units,x.response_seconds].every(Number.isSafeInteger)||
      x.remaining_units<0 || x.total_units<1 || x.remaining_units>x.total_units ||
      x.response_seconds<1 || x.response_seconds>=1e15) return;
    return {resource:String(x.resource),available_units:Number(x.remaining_units),total_units:Number(x.total_units),
      response_seconds:Number(x.response_seconds)};
  } catch {return;}
}

function recognizes(id:ModuleId,row:Line) {
  switch(id) {
    case 'systemd':return !!restart(row) || (/^systemd(?:\[\d+\])?$/.test(row.program??'') &&
      /^(?:- - )?(?:(?:Failed to start|Started) [\w@.:-]+\.service(?: - .+)?\.?|[\w@.:-]+\.service: Failed with result '[\w-]+'\.)$/.test(row.message));
    case 'capacity':return !!balance(row.message);
    case 'postfix': case 'job_delivery':return !!deliveryFact(id,row.message,row.program);
    default:return !!specialist(id,row);
  }
}

// On demand, no raw messages or derived identifiers leave this query.
// The index on (system_id,timestamp) bounds work even on very noisy systems.
export async function recommendations(db:Knex,id:string,config:Selection,at=new Date()) {
  const rows=await db('events').where('system_id',id)
    .where('timestamp','>=',new Date(+at-7*86400000)).where('timestamp','<',at).where('received_at','<=',at)
    .orderBy('timestamp','desc').limit(4096).select('id','timestamp','program',
      db.raw("CASE WHEN octet_length(message)<=4096 THEN message ELSE '' END AS message"));
  const modules=definitions.map(({hint:_,...m})=>{
    const matches=rows.filter(r=>recognizes(m.id,r));
    const state=config.enabled.includes(m.id)?'enabled':config.dismissed.includes(m.id)?'dismissed':
      matches.length?'suggested':'available';
    return {...m,state,matches:matches.length,examined:rows.length,last_seen:matches[0]?.timestamp??null,
      reason:matches.length?'Recognized structured records in the recent sample.':'No recognized records in the recent sample.'};
  });
  const network=modules.find(m=>m.id==='network');
  if(network?.matches) {
    // Count only records hidden by the current Mark as OK policy, never
    // promote them to incident evidence. Do this only on the settings page.
    const links=rows.filter(r=>recognizes('network',r));
    const excluded=new Set(await db('events as e').where('e.system_id',id)
      .where('e.timestamp','>=',new Date(+at-7*86400000)).where('e.timestamp','<',at)
      .whereIn('e.id',links.map(r=>r.id)).whereRaw('NOT ('+NOT_NORMAL_SQL+')').pluck('e.id'));
    if(excluded.size) {
      const down=links.filter(r=>excluded.has(r.id)&&specialist('network',r)?.state==='symptom').length;
      network.reason='Mark as OK excludes '+down+' down and '+(excluded.size-down)+' up records in this sample. Check both directions before interpreting transitions.';
    }
  }
  return {system_id:id,version:config.version,modules,sampled_at:at.toISOString()};
}
