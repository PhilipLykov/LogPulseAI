import type {Knex} from 'knex';
import {createHash,randomUUID} from 'node:crypto';

export type Link={system_id:string;depends_on:string};
export type Assignment={role:'unspecified'|'required'|'optional'|'standby';pool:string|null};
export type Provider=Assignment & {depends_on:string};
export type TopologyEdge=Link & Assignment;
export type RoleEdit={expected_version:string;system_id:string;providers:Provider[]};

export const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const roleKey=(e:Link)=>'topology:role:'+e.system_id+':'+e.depends_on;
const revision='topology:revision';
const uuid=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
const token=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const shape=(o:unknown,keys:string):o is Record<string,unknown>=>
  !!o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).sort().join(',')===keys;
function valid(role:unknown,pool:unknown){
  if(pool===null)return role==='unspecified'||role==='optional'||role==='required';
  return (role==='required'||role==='standby')&&typeof pool==='string'&&/^[a-z0-9][a-z0-9_-]{0,31}$/.test(pool);
}

export function validPools(providers:Provider[]){
  const pools=new Map<string,{primary:number;backup:number}>();
  for(const {pool,role} of providers){
    if(!valid(role,pool))return false;
    if(pool===null)continue;
    const n=pools.get(pool)??{primary:0,backup:0};
    if(role==='required')n.primary++;else n.backup++;
    pools.set(pool,n);
  }
  return [...pools.values()].every(n=>n.primary===1&&n.backup>0);
}
export function parseRoleEdit(body:unknown):RoleEdit|undefined{
  if(!shape(body,'expected_version,providers,system_id')||!uuid(body.system_id)||!token(body.expected_version)||
      !Array.isArray(body.providers)||!body.providers.length||body.providers.length>5000)return;
  const ids=new Set<string>(),providers:Provider[]=[];
  for(const p of body.providers){
    if(!shape(p,'depends_on,pool,role')||!uuid(p.depends_on)||p.depends_on===body.system_id||
       ids.has(p.depends_on)||!valid(p.role,p.pool))return;
    ids.add(p.depends_on);
    providers.push({depends_on:p.depends_on,role:p.role as Assignment['role'],pool:p.pool as string|null});
  }
  if(validPools(providers))return {system_id:body.system_id,expected_version:body.expected_version,providers};
}
export function parseConfirmation(body:unknown){
  if(shape(body,'confirmed,id,token')&&uuid(body.id)&&token(body.token)&&typeof body.confirmed==='boolean')
    return {id:body.id,token:body.token,confirmed:body.confirmed};
}

export async function epoch(t:Knex):Promise<string>{
  const entry=await t('app_config').where({key:revision}).first('value');
  return entry?.value?.id??'';
}
// Every graph mutation, including delete + re-add, invalidates a stale
// editor. Periodic evidence checks never change this generation.
export async function bumpEpoch(t:Knex){
  await t('app_config').insert({key:revision,value:JSON.stringify({id:randomUUID()})}).onConflict('key').merge();
}

export async function configuredEdges(t:Knex){
  const links:Link[]=await t('system_dependencies').select('system_id','depends_on')
    .orderBy(['system_id','depends_on']).limit(5001);
  if(links.length>5000)throw new Error('Dependency count exceeds the map limit');
  const values=new Map<string,unknown>();
  if(links.length){
    for(const row of await t('app_config').select('key','value').whereIn('key',links.map(roleKey)))values.set(row.key,row.value);
  }
  const invalid=new Set<string>();
  const groups=new Map<string,Provider[]>();
  const edges:TopologyEdge[]=links.map(link=>{
    const key=roleKey(link),value=values.get(key);
    let assignment:Assignment={role:'unspecified',pool:null};
    if(values.has(key)){
      if(shape(value,'pool,role')&&valid(value.role,value.pool))assignment={role:value.role as Assignment['role'],pool:value.pool as string|null};
      else invalid.add(link.system_id);
    }
    const edge={...link,...assignment};
    const list=groups.get(link.system_id)??[];
    list.push(edge);
    groups.set(link.system_id,list);
    return edge;
  });
  for(const [id,providers] of groups)if(!validPools(providers))invalid.add(id);
  // Cascading a system deletion changes the graph outside the edge
  // editor. Bind verdicts to the actual graph as well as its edit epoch.
  const revision=digest([await epoch(t),edges,[...invalid]]);
  return {edges,invalid,revision};
}

// A decision belongs to one episode and its exact evidence, not to the
// device. A new measurement or a changed graph requires fresh review.
type EvidenceGroup={id:string;cause_system_id:string|null;first_seen:string;last_seen:string;
  systems:{system_id:string;incident_ids:string[];evidence:string[]}[]};
export function decisionFor(g:EvidenceGroup,generation:string,data:unknown){
  const proof=digest([generation,g.id,g.cause_system_id,g.first_seen,g.last_seen,
    g.systems.map(s=>[s.system_id,s.incident_ids,s.evidence])]);
  const record=(data as {operator_cause?:{proof?:string;confirmed?:boolean;revision?:string}}|null)?.operator_cause;
  const confirmed=record?.proof===proof&&record.confirmed===true;
  return {confirmed,proof,token:digest([proof,record?.revision??null,confirmed])};
}
