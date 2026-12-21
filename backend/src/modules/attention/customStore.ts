import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { parseDraft, type Draft, type Rule } from './customMatch.js';
import { VERIFIED_ASSESSMENT_SQL } from '../pipeline/normalSkip.js';
import { NOT_NORMAL_SQL } from '../pipeline/normalBehavior.js';

export const customKey=(id:string)=>'custom_modules:'+id;
export const uuid=(id:unknown):id is string=>typeof id==='string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
export const owner=(r:Rule)=>createHash('sha256').update(JSON.stringify([
  r.id,r.name,r.axis,r.source_id,r.program,r.opening,r.closing
])).digest('hex');

export async function customConfig(db:Knex,id:string):Promise<{version:number;rules:Rule[]}> {
  const stored=await db('app_config').where({key:customKey(id)}).first('value');
  if(!stored) return {version:0,rules:[]};
  const v=stored.value;
  if(!Number.isSafeInteger(v?.version)||v.version<1||!Array.isArray(v.rules)||v.rules.length>12)
    throw new Error('Invalid custom module configuration');
  const rules=v.rules.map((r:Rule)=>{
    const parsed=r && parseDraft(asDraft(r));
    if(!parsed||!uuid(r.id)||typeof r.enabled!=='boolean') throw new Error('Invalid module record');
    return {...parsed,id:r.id,enabled:r.enabled};
  });
  return {version:v.version,rules};
}

export function asDraft({name,axis,source_id,program,opening,closing}:Draft):Draft {
  return {name,axis,source_id,program,opening,closing};
}

export async function activeRules(db:Knex,id:string) {
  const rules=(await customConfig(db,id)).rules.filter(r=>r.enabled);
  if(!rules.length) return [];
  const ids=await db('log_sources').where({system_id:id}).whereIn('id',rules.map(r=>r.source_id)).pluck('id');
  return rules.filter(r=>ids.includes(r.source_id));
}

export type Sample={id:string;system_id:string;log_source_id:string;timestamp:Date;
  program:string;message:string;service:string|null;host:string|null;connector_id:string|null;source_ip:string|null};

// Bound the candidate set before substring search and rule evaluation. Apply
// the same eligibility gates as the window consumer, including Mark as OK.
export async function sample(db:Knex,id:string,scope:{source_id?:string;program?:string;ids?:string[];diagnose?:boolean}) {
  const q=db('events as e').join('log_sources as l','l.id','e.log_source_id')
    .where({'e.system_id':id,'l.system_id':id}).whereNull('e.acknowledged_at').whereNotNull('e.scored_at')
    .whereRaw("e.timestamp>=now()-interval '7 days' AND e.timestamp<now() AND e.received_at<=now()")
    .whereRaw('octet_length(e.message)<=4096')
    .select('e.id','e.system_id','e.log_source_id','e.timestamp','e.message','e.host','e.source_ip','e.service',
      'e.connector_id',db.raw("coalesce(nullif(e.program,''),'-') AS program"));
  if(scope.diagnose) q.select(db.raw('('+VERIFIED_ASSESSMENT_SQL+' AND '+NOT_NORMAL_SQL+') AS eligible'));
  else q.whereRaw(VERIFIED_ASSESSMENT_SQL).whereRaw(NOT_NORMAL_SQL);
  if(scope.ids) q.whereIn('e.id',scope.ids);
  if(scope.source_id) q.where('e.log_source_id',scope.source_id);
  if(scope.program) q.whereRaw("coalesce(nullif(e.program,''),'-')=?",[scope.program]);
  const rows:(Sample&{eligible?:boolean})[]=await q.orderBy('e.timestamp','desc').orderBy('e.id','desc').limit(scope.ids?3:4097);
  const bounded=rows.slice(0,4096);
  return {rows:bounded.filter(r=>r.eligible!==false),excluded:bounded.filter(r=>r.eligible===false),truncated:rows.length>4096};
}

/** Configuration changes end tracking even when the next log never arrives.
 * This closure cannot be consumed as a recovery by notification delivery. */
export async function retire(db:Knex,system:string,module:string) {
  const reason='Analysis module changed. Archived without recovery evidence.';
  await db('attention_incidents').where({system_id:system}).whereIn('kind',['specialist','custom'])
    .whereNot('state','resolved').whereRaw("data->>'module'=?",[module])
    .update({state:'resolved',detail:reason,updated_at:db.raw('clock_timestamp()'),
      resolved_at:db.raw('clock_timestamp()'),data:db.raw("data || jsonb_build_object('ended',?::text)",[reason])});
}
