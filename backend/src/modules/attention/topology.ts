import {randomUUID} from 'node:crypto';
import type {Knex} from 'knex';
import {writeAuditLog} from '../../middleware/audit.js';
import {loadProjection, type Projection} from './correlation.js';
import type {CauseIncident} from './causeProof.js';
import {bumpEpoch,configuredEdges,decisionFor,digest,roleKey,type RoleEdit} from './topologyRoles.js';
import {historyKey,readHistory} from './topologyHistory.js';

type Board=(t:Knex)=>Promise<CauseIncident[]>;
type Actor=Pick<Parameters<typeof writeAuditLog>[1],'actor_name'|'ip'|'user_id'|'session_id'>;
async function graph(t:Knex){
  const systems:{id:string;name:string}[]=await t('monitored_systems').select('id','name').orderBy('id').limit(5001);
  if(systems.length>5000)throw new Error('Service map limit exceeded');
  const settings=await configuredEdges(t);
  return {systems,settings,version:digest([systems,settings.revision,settings.edges])};
}

async function currentCauses(t:Knex,board:Board,at:Date,settings:Awaited<ReturnType<typeof configuredEdges>>){
  const rows=await board(t);
  const projection:Projection=await loadProjection(t,rows,at,settings);
  const byId=new Map(rows.map(row=>[row.id,row]));
  const incidents=[];
  for(const g of projection.groups){
    if(g.basis!=='dependency'||!g.cause_system_id)continue;
    const owner=g.systems.find(m=>m.role==='cause');
    const root=owner?.incident_ids.length===1&&byId.get(owner.incident_ids[0]);
    if(!root||root.system_id!==g.cause_system_id)throw new Error('Missing cause evidence');
    const {confirmed,token,proof}=decisionFor(g,settings.revision,root.data);
    const info={id:g.id,cause_system_id:root.system_id,
      affected:g.systems.filter(m=>m.role==='affected').map(m=>m.system_id),
      observations:g.observations,first_seen:g.first_seen,last_seen:g.last_seen,confirmed,token};
    incidents.push({info,proof,root:root.id,ids:g.systems.flatMap(s=>s.incident_ids).sort()});
  }
  return {incidents,ready:projection.correlation_status==='ready'};
}

export async function topologyView(db:Knex,board:Board){
  return db.transaction(async t=>{
    await t.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await t.raw("SET LOCAL statement_timeout='1800ms'");
    await t.raw("SET LOCAL lock_timeout='250ms'");
    const at:Date=(await t.raw('SELECT now() AS stamp')).rows[0].stamp;
    const {systems,version,settings}=await graph(t);
    const values=new Map<string,unknown>();
    if(settings.edges.length){
      const keys=settings.edges.map(e=>historyKey(e.system_id,e.depends_on));
      for(const row of await t('app_config').select('key','value').whereIn('key',keys))values.set(row.key,row.value);
    }
    const edges=settings.edges.map(e=>({...e,...(settings.invalid.has(e.system_id)?{review_roles:true as const}:{}),history:readHistory(values.get(historyKey(e.system_id,e.depends_on)),at)}));
    const base={version,as_of:at.toISOString(),systems,edges};
    try {
      const current=await t.transaction(sub=>currentCauses(sub,board,at,settings));
      if(current.ready)
        return {...base,status:'ready' as const,incidents:current.incidents.map(x=>x.info)};
    } catch {
      // A transient evidence query failure must not turn into a healthy path.
    }
    return {...base,status:'partial' as const,incidents:[]};
  });
}

// Serialize with the existing complete-list editor. Locks do not cover
// history reads or any external calls. A stale draft cannot drop a new edge.
export async function updateRoles(db:Knex,draft:RoleEdit,actor:Actor){
  return db.transaction(async t=>{
    await t.raw("SET LOCAL lock_timeout='1500ms'");
    await t.raw("LOCK TABLE system_dependencies IN SHARE ROW EXCLUSIVE MODE");
    const {version,settings}=await graph(t);
    if(version!==draft.expected_version)return false;
    const selected=settings.edges.filter(e=>e.system_id===draft.system_id);
    const desired=new Map(draft.providers.map(p=>[p.depends_on,p]));
    if(selected.length!==desired.size||selected.some(e=>!desired.has(e.depends_on)))return false;
    const changes=selected.filter(e=>{
      const p=desired.get(e.depends_on)!;
      return settings.invalid.has(e.system_id)||p.role!==e.role||p.pool!==e.pool;
    });
    if(!changes.length)return true;
    const revised=changes.map(e=>{
      const {role,pool}=desired.get(e.depends_on)!;
      return {key:roleKey(e),value:JSON.stringify({role,pool})};
    });
    await t('app_config').insert(revised).onConflict('key').merge();
    await bumpEpoch(t);
    await writeAuditLog(t,{...actor,action:'topology_roles_update',resource_type:'monitored_system',resource_id:draft.system_id,
      details:{previous_version:version,count:changes.length,changes:changes.slice(0,50).map(e=>({
        depends_on:e.depends_on,before:{role:e.role,pool:e.pool},after:desired.get(e.depends_on)}))}});
    return true;
  });
}

// Confirmation records a human decision for the exact current proof. Never
// update an ACK, event score, downstream state, alert or delivery here.
export async function decideCause(db:Knex,board:Board,input:{id:string;token:string;confirmed:boolean},actor:Actor){
  return db.transaction(async t=>{
    await t.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await t.raw("SET LOCAL lock_timeout='500ms'");
    await t.raw("SET LOCAL statement_timeout='1800ms'");
    await t.raw('LOCK TABLE system_dependencies IN SHARE MODE');
    const settings=await configuredEdges(t);
    const at:Date=(await t.raw('SELECT now() AS stamp')).rows[0].stamp;
    const {incidents,ready}=await currentCauses(t,board,at,settings);
    const candidate=incidents.find(c=>c.info.id===input.id);
    if(!ready||!candidate||candidate.info.token!==input.token||candidate.info.confirmed===input.confirmed)return false;
    const owners=await t('attention_incidents').select('id').whereIn('id',candidate.ids)
      .where({state:'open'}).orderBy('id').forUpdate();
    if(owners.length!==candidate.ids.length)return false;
    const value={proof:candidate.proof,confirmed:input.confirmed,revision:randomUUID()};
    await t('attention_incidents').where({id:candidate.root}).update({
      data:t.raw("jsonb_set(data,'{operator_cause}',?::jsonb,true)",[JSON.stringify(value)])});
    await writeAuditLog(t,{...actor,action:input.confirmed?'topology_cause_confirm':'topology_cause_retract',
      resource_type:'attention_incident',resource_id:candidate.root,
      details:{group:input.id,proof:candidate.proof,affected:candidate.info.affected.slice(0,50),observations:candidate.info.observations}});
    return true;
  });
}
