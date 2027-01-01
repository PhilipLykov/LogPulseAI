import {rapidStatus} from './rapid.js';
import {bumpEpoch,epoch,parseConfirmation,parseRoleEdit,roleKey} from './topologyRoles.js';
import {observedHost} from './incidents.js';
import { maskedReturns } from './maskedReturns.js';
import { repeatedActions } from './repeatedActions.js';
import {historyKey} from './topologyHistory.js';
import {decideCause,topologyView,updateRoles} from './topology.js';
import {dependencyReview} from './dependencyReview.js';
import { loadProjection, type Projection } from './correlation.js';
import type { CauseIncident } from './causeProof.js';
import { retire } from './customStore.js';
import { customRoutes } from './customRoutes.js';
import { isModule, moduleKey, recommendations, selection } from './modules.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { getDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/auth.js';
import { getActorName, writeAuditLog } from '../../middleware/audit.js';
import { PERMISSIONS as P, type Permission } from '../../middleware/permissions.js';
import { queueEffectiveScoreRecalc } from '../events/recalcQueue.js';

const MODES = ['ignore', 'expected', 'transient', 'repeat', 'important'] as const;
type Mode = typeof MODES[number];
type Policy = {
  rule_id: string; mode: Mode; grace_seconds: number; repeat_count: number; repeat_seconds: number;
};
type Edge = { system_id: string; depends_on: string };
type Config = { version: string; policies: Policy[]; dependencies: Edge[] };
type Rule = { id: string; system_id: string | null; enabled: boolean; digest: string };
const edgeKey = (edge: Edge) => edge.system_id + '/' + edge.depends_on;
const isId = (id: unknown): id is string => typeof id === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id);
const object = (body: unknown): body is Record<string, unknown> =>
  typeof body === 'object' && body !== null && !Array.isArray(body);

// requireAuth([...]) means ANY permission. An action spanning two resources
// must also pass the other permission checks on both API keys and sessions.
function requireAll(first: Permission, ...others: Permission[]) {
  return [requireAuth(first), async (req: FastifyRequest, reply: FastifyReply) => {
    if (!others.every(p => req.grantedPermissions?.has(p))) {
      return reply.code(403).send({ error: 'Insufficient permissions' });
    }
  }];
}

function actor(req: FastifyRequest) {
  return { actor_name: getActorName(req), user_id: req.currentUser?.id,
    session_id: req.currentSession?.id, ip: req.ip };
}

// Kahn's algorithm covers disconnected graphs and shared upstream services,
// with no recursive stack growth on a long chain of dependencies.
function acyclic(edges: Edge[]): boolean {
  const parents = new Map<string, string[]>(), inbound = new Map<string, number>();
  for (const {system_id, depends_on} of edges) {
    if (!parents.has(system_id)) parents.set(system_id, []);
    parents.get(system_id)!.push(depends_on);
    inbound.set(depends_on, (inbound.get(depends_on) ?? 0) + 1);
  }
  const ready = [...parents.keys()].filter(id => !inbound.has(id));
  let remaining = edges.length;
  while (ready.length) {
    for (const id of parents.get(ready.pop()!) ?? []) {
      const count = inbound.get(id)! - 1;
      inbound.set(id, count);
      if (count === 0) ready.push(id);
      remaining--;
    }
  }
  return remaining === 0;
}

function bounded(n: unknown, min: number, max: number): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
}

// The Mark as OK creation form and the bulk editor use the same limits.
// Only the server supplies a rule ID during creation.
export function parseAttentionPolicy(row: unknown): Omit<Policy, 'rule_id'> | { error: string } {
  if (!object(row) || !MODES.includes(row.mode as Mode)
      || Object.keys(row).some(k => !['mode','grace_seconds','repeat_count','repeat_seconds'].includes(k))) {
    return { error: 'Specify a supported mode and its policy parameters.' };
  }
  const { grace_seconds = 120, repeat_count = 3, repeat_seconds = 600 } = row;
  if (!bounded(grace_seconds, 1, 86400) || !bounded(repeat_count, 2, 1000) ||
      !bounded(repeat_seconds, 1, 604800)) {
    return { error: 'Use whole numbers. Grace 1–86400 s, count 2–1000, repeat interval 1–604800 s.' };
  }
  return { mode: row.mode as Mode, grace_seconds, repeat_count, repeat_seconds };
}

function parseConfig(input: unknown): Config | { error: string } {
  if (!object(input) || typeof input.expected_version !== 'string' || !/^[a-f0-9]{64}$/.test(input.expected_version)
      || !Array.isArray(input.policies) || !Array.isArray(input.dependencies)
      || input.policies.length > 5000 || input.dependencies.length > 5000) {
    return { error: 'Supply expected_version and both complete lists (up to 5000 entries each).' };
  }
  const policies: Policy[] = [], dependencies: Edge[] = [];
  const rules = new Set<string>(), edges = new Set<string>();
  for (const row of input.policies) {
    if (!object(row) || !isId(row.rule_id)) return { error: 'Each policy needs a rule ID.' };
    const { rule_id: id, ...settings } = row;
    const rule_id = id.toLowerCase();
    if (rules.has(rule_id)) return { error: 'Duplicate policy for one rule.' };
    rules.add(rule_id);
    const policy = parseAttentionPolicy(settings);
    if ('error' in policy) return policy;
    policies.push({ rule_id, ...policy });
  }
  for (const row of input.dependencies) {
    if (!object(row) || !isId(row.system_id) || !isId(row.depends_on)) {
      return { error: 'Each dependency needs two valid system IDs.' };
    }
    const edge = { system_id: row.system_id.toLowerCase(), depends_on: row.depends_on.toLowerCase() };
    if (edge.system_id === edge.depends_on) return { error: 'A system cannot depend on itself.' };
    if (edges.has(edgeKey(edge))) return { error: 'Duplicate dependency.' };
    edges.add(edgeKey(edge));
    dependencies.push(edge);
  }
  if (!acyclic(dependencies)) return { error: 'The dependencies form a cycle.' };
  return { version: input.expected_version, policies, dependencies };
}

/** A rule edit, disable or deletion invalidates a pending form, even for
 * rules without an explicit policy. Keep samples and regexes in PostgreSQL. */
async function snapshot(db: Knex) {
  const rules: Rule[] = await db('normal_behavior_templates as n')
    .select('id', 'system_id', 'enabled', db.raw(
      "encode(sha256(convert_to(to_jsonb(n)::text,'UTF8')),'hex') AS digest"))
    .orderBy('id');
  const systems: string[] = await db('monitored_systems').orderBy('id').pluck('id');
  const policies: Policy[] = await db('attention_policies')
    .select('rule_id','mode','grace_seconds','repeat_count','repeat_seconds').orderBy('rule_id');
  const dependencies: Edge[] = await db('system_dependencies')
    .select('system_id','depends_on').orderBy(['system_id','depends_on']);
  const version = createHash('sha256').update(JSON.stringify([rules, systems, policies, dependencies, await epoch(db)])).digest('hex');
  return { config: { version, policies, dependencies }, systems: new Set(systems), rules: new Map(rules.map(r => [r.id, r])) };
}

type Conflict = { error: string; code: string };
async function replace(db: Knex, request: FastifyRequest, input: Config): Promise<Config | Conflict> {
  const refresh = new Set<string | null>();
  const result = await db.transaction(async trx => {
    await trx.raw('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await trx.raw("SET LOCAL lock_timeout = '2s'");
    await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended('logpulse.normal_behavior_templates',0))");
    // Include empty scopes and cascades. No external IO while holding locks.
    await trx.raw('LOCK TABLE normal_behavior_templates, attention_policies, system_dependencies IN SHARE ROW EXCLUSIVE MODE');
    const { config, systems, rules } = await snapshot(trx);
    if (config.version !== input.version) {
      return { code: 'stale_config', error: 'The configuration or its rules changed. Reload before saving.' };
    }
    if (input.policies.some(p => !rules.has(p.rule_id)) ||
        input.dependencies.some(e => !systems.has(e.system_id) || !systems.has(e.depends_on))) {
      return { code: 'unknown_owner', error: 'A referenced system or rule was not found.' };
    }
    const current = new Map(config.policies.map(p => [p.rule_id, p]));
    const retained = new Set(input.policies.map(p => p.rule_id));
    const removed = config.policies.filter(p => !retained.has(p.rule_id));
    if (removed.some(p => p.mode !== 'ignore')) {
      return { code: 'missing_policy', error: 'A policy was omitted. Choose Ignore explicitly to suppress its events.' };
    }
    const changed = input.policies.filter(p => {
      const prior = current.get(p.rule_id);
      const rule = rules.get(p.rule_id)!;
      if (rule.enabled && ((prior?.mode ?? 'ignore') === 'ignore') !== (p.mode === 'ignore')) refresh.add(rule.system_id);
      return !prior || prior.mode !== p.mode || prior.grace_seconds !== p.grace_seconds ||
        prior.repeat_count !== p.repeat_count || prior.repeat_seconds !== p.repeat_seconds;
    });
    const existing = new Set(config.dependencies.map(edgeKey));
    const wanted = new Set(input.dependencies.map(edgeKey));
    const added = input.dependencies.filter(e => !existing.has(edgeKey(e)));
    const deleted = config.dependencies.filter(e => !wanted.has(edgeKey(e)));
    if (!changed.length && !removed.length && !added.length && !deleted.length) return config;
    if (removed.length) await trx('attention_policies').whereIn('rule_id', removed.map(p => p.rule_id)).del();
    if (changed.length) await trx('attention_policies').insert(changed).onConflict('rule_id').merge();
    if (deleted.length) await trx('system_dependencies').whereIn(['system_id','depends_on'],
      deleted.map(e => [e.system_id, e.depends_on])).del();
    if (added.length) await trx('system_dependencies').insert(added);
    if (deleted.length || added.length) {
      // Never reuse metadata from a previous incarnation of a link.
      const keys=[...deleted,...added].flatMap(e=>[roleKey(e),historyKey(e.system_id,e.depends_on)]);
      await trx('app_config').whereIn('key',keys).del();
      await bumpEpoch(trx);
    }
    await writeAuditLog(trx, {
      ...actor(request), action: 'attention_config_update', resource_type: 'attention_config',
      details: { changed: changed.length, removed: removed.length, added_edges: added.length, removed_edges: deleted.length,
        previous_version: config.version, changes: changed.slice(0, 50).map(p => ({
          rule_id: p.rule_id, before: current.get(p.rule_id)?.mode ?? 'ignore', after: p.mode,
        })) },
    });
    return (await snapshot(trx)).config;
  });
  if (!('error' in result)) {
    for (const scope of refresh.has(null) ? [null] : refresh) void queueEffectiveScoreRecalc(db, scope);
  }
  return result;
}

// The internal data column can hold state-machine checkpoints. Never copy
// it, or arbitrary nested evidence objects, into an HTTP or audit response.
const columns = ['id', 'system_id', 'incident_key', 'resource', 'kind', 'level', 'state',
  'title', 'detail', 'count', 'first_seen', 'last_seen', 'updated_at',
  'acknowledged_at', 'resolved_at', 'evidence', 'parent_id'];
function incident(row: Record<string, unknown>) {
  return { ...row, evidence: Array.isArray(row.evidence)
    ? row.evidence.filter(value => typeof value === 'string') : [] };
}

export async function boardRows(t:Knex) {
  const query=t('attention_incidents').select(...columns,'data');
  const combined=t.unionAll([
    query.clone().whereNot('state','resolved'),
    query.clone().where('state','resolved').orderBy('last_seen','desc').orderBy('id').limit(100),
  ],true);
  const rows=await t.from(combined.as('incidents')).orderByRaw(
    "state='resolved', CASE level WHEN 'action' THEN 1 WHEN 'review' THEN 2 ELSE 3 END, state='acknowledged', last_seen DESC, id");
  const owners=new Map(rows.map(r=>[r.id,r.system_id]));
  // Legacy links crossed systems on timing alone. Expose only local
  // families via parent_id. Rebuild cross-system proofs from live evidence.
  for(const r of rows)if(r.parent_id && owners.get(r.parent_id)!==r.system_id)r.parent_id=null;
  return rows;
}

export async function suggestionsForSystem(db:Knex,id:string,showShared:boolean) {
  const result=await dependencyReview(db,id,async(t,at)=>loadProjection(t,await boardRows(t) as CauseIncident[],at));
  if(result&&!showShared)result.shared=[];
  return result;
}

// One MVCC snapshot for visible cards, dependencies, masks, scores and
// attribution. A timeout on optional evidence must leave all cards usable.
export async function incidentBoard(db:Knex,allowLinks=true) {
  return db.transaction(async t=>{
    await t.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const rows=await boardRows(t);
    const repeated=await repeatedActions(t,rows);
    const hidden=allowLinks?await maskedReturns(t,rows):new Set<string>();
    const incidents=rows.map(({data,...r})=>{
      const count=repeated.get(r.id);
      if(count) {
        r.level='action';
        r.detail='Repeated at '+count+' distinct times on this resource. '+r.detail;
      }
      if(hidden.has(r.id)){
        r.title=r.kind==='link'?'Link status unconfirmed':'Availability unconfirmed';
        r.detail='Current Mark as OK rules exclude matching return signals. Check the resource and review the rules. Recovery is unconfirmed.';
      }
      const host=allowLinks && observedHost(data?.observedHost);
      return incident(host?{...r,observed_host:host}:r);
    });
    if(!allowLinks)return {incidents,groups:[] as Projection['groups'],correlation_status:'ready' as const};
    let projection:Projection;
    try {
      projection=await t.transaction(async sub=>{
        await sub.raw("SET LOCAL statement_timeout='1200ms'");
        await sub.raw("SET LOCAL lock_timeout='150ms'");
        const at=(await sub.raw('SELECT now() AS stamp')).rows[0].stamp;
        return loadProjection(sub,rows as CauseIncident[],at);
      });
    }catch{
      projection={groups:[],correlation_status:'unavailable'};
    }
    return {incidents,...projection};
  });
}

function busy(err: unknown, reply: FastifyReply) {
  const code = (err as { code?: string }).code;
  if (code === '55P03' || code === '40P01' || code === '40001') {
    return reply.code(503).send({ error: 'The records are busy. Retry shortly.' });
  }
  if (code === '23503' || code === '23505') {
    return reply.code(409).send({ error: 'The configuration changed. Reload before saving.' });
  }
  throw err;
}

export async function attentionRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb();
  const edit=[P.SYSTEMS_VIEW,P.EVENTS_VIEW,P.EVENTS_ACKNOWLEDGE];
  customRoutes(app,db,requireAll(P.SYSTEMS_VIEW,P.EVENTS_VIEW),requireAll(P.SYSTEMS_MANAGE,...edit),
    requireAll(P.SYSTEMS_MANAGE,...edit,P.RAG_USE),actor,busy);
  const viewMap=[P.DASHBOARD_VIEW,P.SYSTEMS_VIEW,P.EVENTS_VIEW] as const;
  const changeMap=[P.SYSTEMS_MANAGE,...viewMap,P.EVENTS_ACKNOWLEDGE] as const;
  app.get('/continuity',{preHandler:requireAll(...viewMap)},async()=>rapidStatus());
  app.get('/topology',{preHandler:requireAll(...viewMap)},async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    try {return await topologyView(db,boardRows);}
    catch(err){return busy(err,reply);}
  });
  app.put('/topology/roles',{preHandler:requireAll(...changeMap)},async(req,reply)=>{
    const input=parseRoleEdit(req.body);
    if(!input)return reply.code(400).send({error:'Choose roles for all providers. A pool needs one required provider and one or more standbys.'});
    try {
      return await updateRoles(db,input,actor(req))?{ok:true}:
        reply.code(409).send({error:'The dependency list changed. Reload the map before saving.'});
    }catch(err){return busy(err,reply);}
  });
  app.post('/topology/confirmation',{preHandler:requireAll(...changeMap)},async(req,reply)=>{
    const input=parseConfirmation(req.body);
    if(!input)return reply.code(400).send({error:'Choose a current cause and specify your decision.'});
    try {
      if(await decideCause(db,boardRows,input,actor(req)))return {ok:true};
    } catch(err) {
      if((err as {code?:string}).code!=='40001')return busy(err,reply);
    }
    return reply.code(409).send({error:'The evidence or decision changed. Review the updated map.'});
  });

  app.get('/dependency-suggestions',{preHandler:requireAll(P.SYSTEMS_VIEW,P.EVENTS_VIEW)},async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    const q=req.query;
    if(!object(q)||!isId(q.system_id)||Object.keys(q).length!==1)return reply.code(400).send({error:'Choose one system.'});
    const view=await suggestionsForSystem(db,q.system_id.toLowerCase(),!!req.grantedPermissions?.has(P.DASHBOARD_VIEW));
    return view??reply.code(404).send({error:'Choose an existing system.'});
  });
  app.get('/modules',{preHandler:requireAll(P.SYSTEMS_VIEW,P.EVENTS_VIEW)},async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    const q=req.query;
    if(!object(q)||!isId(q.system_id)) return reply.code(400).send({error:'Choose a system.'});
    const id=q.system_id.toLowerCase();
    try {
      const view=await db.transaction(async t=>{
        await t.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        await t.raw("SET LOCAL statement_timeout='4s'");
        if(!await t('monitored_systems').where({id,event_source:'postgresql'}).first('id')) return;
        const stored=await t('app_config').where({key:moduleKey(id)}).first('value');
        return recommendations(t,id,selection(stored?.value));
      });
      return view??reply.code(404).send({error:'Choose a PostgreSQL system.'});
    } catch(e) {return busy(e,reply);}
  });

  app.post('/modules',{
    preHandler:requireAll(P.SYSTEMS_MANAGE,P.SYSTEMS_VIEW,P.EVENTS_VIEW,P.EVENTS_ACKNOWLEDGE),
  },async(req,reply)=>{
    const b=req.body;
    if(!object(b)||!isId(b.system_id)||!isModule(b.module_id)||
       !bounded(b.version,0,Number.MAX_SAFE_INTEGER-1)||
       !['enable','dismiss','reset'].includes(String(b.action))||typeof b.action!=='string'||
       Object.keys(b).some(k=>!['system_id','module_id','version','action'].includes(k))) {
      return reply.code(400).send({error:'Invalid module assignment.'});
    }
    const id=b.system_id.toLowerCase(), mod=b.module_id, key=moduleKey(id);
    try {
      const answer=await db.transaction(async t=>{
        await t.raw("SET LOCAL lock_timeout='1s'");
        // Serialise first writes as well as concurrent edits and deletions.
        if(!await t('monitored_systems').where({id,event_source:'postgresql'}).forUpdate().first('id')) return;
        const stored=await t('app_config').where({key}).forUpdate().first('value');
        const v=selection(stored?.value);
        if(v.version!==b.version || (stored && !v.version) ||
          (b.action==='dismiss' && v.enabled.includes(mod))) return {conflict:true};
        const next={version:v.version+1,enabled:v.enabled.filter(k=>k!==mod),dismissed:v.dismissed.filter(k=>k!==mod)};
        if(b.action==='enable') next.enabled.push(mod);
        if(b.action==='dismiss') next.dismissed.push(mod);
        await t('app_config').insert({key,value:JSON.stringify(next)}).onConflict('key').merge(['value']);
        if(v.enabled.includes(mod)&&b.action==='reset') await retire(t,id,mod);
        await writeAuditLog(t,{...actor(req),action:'analysis_module_update',resource_type:'system',
          resource_id:id,details:{module:mod,action:b.action,previous:v,version:next.version}});
        return {ok:true,version:next.version};
      });
      if(!answer) return reply.code(404).send({error:'Choose a PostgreSQL system.'});
      if(answer.conflict) return reply.code(409).send({error:'Module settings changed. Reload before editing.'});
      return answer;
    } catch(e) {return busy(e,reply);}
  });

  app.get('/config', { preHandler: requireAll(P.SYSTEMS_VIEW, P.EVENTS_VIEW) }, async () =>
    db.transaction(async trx => {
      await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      return (await snapshot(trx)).config;
    }));

  app.put('/config', {
    preHandler: requireAll(P.SYSTEMS_MANAGE, P.SYSTEMS_VIEW, P.EVENTS_VIEW, P.EVENTS_ACKNOWLEDGE),
  }, async (req, reply) => {
    const input = parseConfig(req.body);
    if ('error' in input) return reply.code(400).send(input);
    try {
      const result = await replace(db, req, input);
      if ('error' in result) return reply.code(409).send(result);
      return result;
    } catch (err) { return busy(err, reply); }
  });

  app.get('/incidents', { preHandler: requireAll(P.DASHBOARD_VIEW, P.EVENTS_VIEW) }, async req => {
    return incidentBoard(db,req.grantedPermissions?.has(P.SYSTEMS_VIEW)===true);
  });

  for (const action of ['ack','resolve']) app.post<{ Params: { id: string } }>('/incidents/:id/'+action, {
    preHandler: requireAll(P.EVENTS_ACKNOWLEDGE, P.EVENTS_VIEW, P.DASHBOARD_VIEW),
  }, async (req, reply) => {
    const { id } = req.params;
    const version = object(req.body) ? req.body.expected_version : undefined;
    if (!isId(id) || typeof version !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(version)
        || !Number.isFinite(Date.parse(version)) || new Date(version).toISOString() !== version) {
      return reply.code(400).send({ error: 'Specify the incident ID and its exact updated_at as expected_version.' });
    }
    try {
      const result = await db.transaction(async trx => {
        await trx.raw("SET LOCAL lock_timeout = '2s'");
        const row = await trx('attention_incidents').select(columns).where({ id }).forUpdate().first();
        if (!row) return { status: 404, body: { error: 'Incident not found.' } };
        if (row.state === 'resolved' || new Date(row.updated_at).toISOString() !== version) {
          return { status: 409, body: { error: 'The incident changed or resolved. Reload before acknowledging.' } };
        }
        if (action==='resolve') {
          if (row.state!=='acknowledged') return {status:409,body:{error:'Acknowledge the incident before closing it.'}};
          await writeAuditLog(trx, {
            ...actor(req),action:'attention_incident_close',resource_type:'attention_incident',resource_id:id,
            details:{system_id:row.system_id,level:row.level},
          });
          const [closed]=await trx('attention_incidents').where({id}).update({
            state:'resolved', resolved_at:trx.raw('clock_timestamp()'),
            detail:'Operator closed this incident. New evidence can open another episode.',
          }).returning(columns);
          await trx('attention_incidents').where({parent_id:id}).whereNot('state','resolved').update({parent_id:null});
          return {status:200,body:incident(closed)};
        }
        if (row.state === 'acknowledged') return { status: 200, body: incident(row) };
        // An incident ACK is independent of event ACKs and customer masks.
        await writeAuditLog(trx, {
          ...actor(req), action: 'attention_incident_ack', resource_type: 'attention_incident', resource_id: id,
          details: { system_id: row.system_id, level: row.level },
        });
        const [saved] = await trx('attention_incidents').where({ id }).update({
          state: 'acknowledged', acknowledged_at: trx.raw('clock_timestamp()'),
        }).returning(columns);
        return { status: 200, body: incident(saved) };
      });
      return reply.code(result.status).send(result.body);
    } catch (err) { return busy(err, reply); }
  });
}
