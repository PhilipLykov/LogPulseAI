import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { closeDb, getDb } from '../../db/index.js';
import { up, down } from '../../db/migrations/042_attention.js';
import { invalidateRoleCache } from '../../middleware/permissions.js';
import {historyKey} from './topologyHistory.js';
import {persist} from './windows.js';
import {reduceWindow,type Fact} from './incidents.js';
import { attentionRoutes } from './routes.js';
import { registerNormalBehaviorRoutes } from '../normalBehavior/routes.js';

test('incident ownership, policies and dependency graph through the authenticated API', async t => {
  const pg = new PGlite();
  const db = getDb();
  const app = Fastify();
  db.client.pool.min = 0;
  db.client.pool.max = 1;
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (error: unknown, result?: unknown) => void) {
      pg.query(text, values).then(r => cb(null, {
        ...r, rowCount: r.affectedRows, command: text.trim().split(/\s/)[0].toUpperCase(),
      }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => {
    invalidateRoleCache();
    await app.close();
    await closeDb();
    await pg.close();
  });
  const a = randomUUID(), b = randomUUID(), c = randomUUID();
  const first = randomUUID(), second = randomUUID();
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  await pg.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), username text, role text, is_active boolean DEFAULT true);
    CREATE TABLE sessions(id uuid DEFAULT gen_random_uuid(), user_id uuid, token_hash text, expires_at timestamptz);
    CREATE TABLE role_permissions(role_name text, permission text);
    INSERT INTO users(username,role) VALUES ('owner','owner'),('reader','reader'),('operator','operator'),('dashboard','dashboard');
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, event_source text DEFAULT 'postgresql');
    INSERT INTO monitored_systems(id) VALUES ('${a}'), ('${b}'), ('${c}');
    CREATE TABLE events(id uuid PRIMARY KEY, system_id uuid, message text, host text, program text,
      acknowledged_at timestamptz DEFAULT now());
    CREATE TABLE normal_behavior_templates(
      id uuid PRIMARY KEY, system_id uuid REFERENCES monitored_systems ON DELETE CASCADE,
      enabled boolean NOT NULL DEFAULT false, pattern_regex text, pattern text, host_pattern text, program_pattern text,
      original_message text, original_event_id uuid, created_by text, notes text, created_at timestamptz DEFAULT now());
    INSERT INTO normal_behavior_templates(id,system_id,pattern_regex)
      VALUES ('${first}','${a}','private sample'),('${second}',NULL,'hidden');
    CREATE TABLE windows(id uuid PRIMARY KEY);
    CREATE TABLE audit_log(id uuid PRIMARY KEY,actor text,action text,resource_type text,resource_id text,
      details jsonb,ip text,user_id uuid,session_id uuid);
  `);
  const read = ['dashboard:view','systems:view','events:view'];
  const operate = [...read, 'events:acknowledge'];
  const roles: Record<string,string[]> = {
    owner: [...operate,'systems:manage'], reader: read, operator: operate, dashboard: ['dashboard:view'],
  };
  for (const {username, id} of await db('users')) {
    await db('sessions').insert({ user_id: id, token_hash: sha(username), expires_at: new Date(Date.now() + 3600_000) });
    await db('role_permissions').insert(roles[username].map(permission => ({role_name:username, permission})));
  }
  await db.transaction(up);
  await app.register(attentionRoutes, {prefix:'/api/attention'});
  await registerNormalBehaviorRoutes(app);
  const api = (method: 'GET'|'PUT'|'POST', path: string, payload?: object, who = 'owner') =>
    app.inject({ method, url: '/api/attention' + path, payload, headers: { authorization: 'Bearer ' + who } });
  await t.test('module suggestions, ownership, optimistic edits, audit and dismissal',async()=>{
    await pg.exec(`CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
      ALTER TABLE events ADD COLUMN timestamp timestamptz DEFAULT now();
      ALTER TABLE events ADD COLUMN received_at timestamptz DEFAULT now();`);
    const message=JSON.stringify({queue:'rebuild',target:'PRIVATE',job_id:'secret-job-42',status:'retrying'});
    const row={id:randomUUID(),system_id:a,program:'a-worker',message};
    await db('events').insert(row);
    const getModules=(id:string,who='owner')=>api('GET','/modules?system_id='+id,undefined,who);
    const update=(action:string,version:number,who='owner')=>
      api('POST','/modules',{system_id:a,module_id:'job_delivery',action,version},who);
    const state=async(id:string)=>{
      const r=await getModules(id,'reader');
      assert.equal(r.statusCode,200,r.payload);
      assert.doesNotMatch(r.payload,/PRIVATE|secret-job-42/);
      return r.json().modules.find((m:{id:string})=>m.id==='job_delivery').state;
    };
    assert.equal((await getModules(a,'dashboard')).statusCode,403);
    assert.equal((await getModules(randomUUID())).statusCode,404);
    assert.equal((await update('enable',0,'operator')).statusCode,403);
    assert.equal((await api('POST','/modules',{system_id:a,module_id:'other',action:'enable',version:0})).statusCode,400);
    assert.equal(await state(a),'suggested');
    assert.equal(await state(b),'available');
    assert.equal((await update('dismiss',0)).json().version,1);
    assert.equal(await state(a),'dismissed');
    assert.equal((await update('enable',0)).statusCode,409);
    assert.equal((await update('reset',1)).statusCode,200);
    assert.equal(await state(a),'suggested');
    assert.equal((await update('enable',2)).statusCode,200);
    assert.equal(await state(a),'enabled');
    assert.equal((await update('dismiss',3)).statusCode,409);
    assert.equal(await state(b),'available');
    assert.equal((await update('reset',3)).statusCode,200);
    assert.equal(await state(a),'suggested');
    assert.equal((await db('audit_log').where('action','analysis_module_update')).length,4);
    await db('events').where({id:row.id}).del();
    await db('audit_log').where('action','analysis_module_update').del();
  });

  const get = async () => {
    const result = await api('GET','/config');
    assert.equal(result.statusCode, 200, result.payload);
    return result.json();
  };
  const put = (config: Record<string,unknown>, actor?: string) => api('PUT','/config',config,actor);
  const edge = (system_id:string,depends_on:string) => ({system_id, depends_on});
  const edges = [edge(a,b),edge(b,c),edge(a,c)];
  const policies = [{rule_id:first,mode:'transient'}, {rule_id:second,mode:'important'}];

  await t.test('unauthorized actions, invalid fields, dangling owners, duplicate rows and cycles cannot modify the graph', async () => {
    const initial = await get();
    assert.deepEqual(initial.policies, []);
    assert.deepEqual(initial.dependencies, []);
    assert.equal((await db('normal_behavior_templates').first()).attention_mode, null);
    const valid = { expected_version: initial.version, policies, dependencies:edges };
    assert.equal((await api('GET','/config',undefined,'missing')).statusCode,401);
    assert.equal((await api('GET','/config',undefined,'dashboard')).statusCode,403);
    assert.equal((await api('GET','/incidents',undefined,'dashboard')).statusCode,403);
    assert.equal((await put(valid,'reader')).statusCode,403);
    assert.equal((await put(valid,'operator')).statusCode,403);
    for (const patch of [
      {expected_version:''}, {policies:null}, {dependencies:null}, {policies:[null]}, {dependencies:['x']},
      {policies:[...policies,{...policies[0],rule_id:first.toUpperCase()}]},
      ...[{mode:'typo'},{repeat_count:0},{grace_seconds:0},{repeat_seconds:1000000},
        {grace_seconds:'10'},{repeat_seconds:0.1}].map(o=>({policies:[{...policies[0],...o}]})),
      ...[[edge(a,a)], [...edges,edge(a,b)], [...edges,edge(c,a)], [edge(b,c),edge(c,b)]]
        .map(dependencies=>({dependencies})),
    ]) assert.equal((await put({...valid,...patch})).statusCode,400);
    assert.equal((await put({...valid,dependencies:[edge(a,randomUUID())]})).statusCode,409);
    assert.equal((await put({...valid,policies:[{rule_id:randomUUID(),mode:'repeat'}]})).statusCode,409);
    assert.deepEqual(await get(),initial);
    assert.equal((await db('audit_log')).length,0);
  });

  await t.test('atomic policy projection, stale clients, same-label branches and explicit return to ignore', async () => {
    const prior = await get();
    const req = { expected_version:prior.version, policies, dependencies:edges };
    const concurrent = await Promise.all([put(req), put(req)]);
    assert.deepEqual(concurrent.map(r=>r.statusCode).sort(),[200,409],concurrent.map(r=>r.payload).join(' '));
    const config = await get();
    assert.notEqual(config.version,prior.version);
    assert.equal(config.dependencies.length,3);
    assert.deepEqual(config.policies.find((p: any)=>p.rule_id===first),{
      rule_id:first, mode:'transient', grace_seconds:120, repeat_count:3, repeat_seconds:600,
    });
    assert.equal((await db('normal_behavior_templates').where({id:first}).first()).attention_mode,'transient');
    assert.equal((await db('normal_behavior_templates').where({id:second}).first()).attention_mode,'important');
    assert.equal((await put({...req, expected_version:config.version, policies:[policies[0]]})).statusCode,409);
    assert.deepEqual(await get(),config);
    const noop = await put({...req, expected_version:config.version, policies:[...policies].reverse()});
    assert.deepEqual(noop.json(),config);
    const logs = await db('audit_log');
    assert.equal(logs.length,1);
    assert.equal(logs[0].actor,'owner');
    assert.doesNotMatch(JSON.stringify([logs,config]),/private sample|hidden/);
    const ignored = await put({ expected_version:config.version, policies:[policies[0],{rule_id:second,mode:'ignore'}], dependencies:[edge(c,b)] });
    assert.equal(ignored.statusCode,200,ignored.payload);
    assert.deepEqual((await get()).dependencies,[edge(c,b)]);
    assert.equal((await db('normal_behavior_templates').where({id:second}).first()).attention_mode,null);
    assert.equal((await put({ expected_version:ignored.json().version, policies:[policies[0]], dependencies:[] })).statusCode,200);
    assert.equal((await db('attention_policies')).length,1);
  });

  await t.test('an edit, toggle or deletion of a rule invalidates any open configuration form', async () => {
    const stale = async (write: () => Promise<unknown>) => {
      const {version} = await get();
      await write();
      const result = await put({expected_version:version,policies,dependencies:edges});
      assert.equal(result.statusCode,409);
      assert.equal(result.json().code,'stale_config');
    };
    await stale(async()=>db('normal_behavior_templates').where({id:first}).update({ pattern_regex:'changed' }));
    await stale(async()=>db('normal_behavior_templates').where({id:first}).update({ enabled:true }));
    await stale(async()=>db('normal_behavior_templates').where({id:first}).update({ enabled:false }));
    await stale(async()=>db('normal_behavior_templates').where({id:first}).delete());
    assert.deepEqual((await get()).policies,[]);
  });

  await t.test('Mark as OK accepts a policy atomically without clearing an event ACK or modifying duplicate masks', async () => {
    const event_id = randomUUID();
    await db('events').insert({id:event_id,system_id:a,message:'worker offline',host:'lab',program:'worker'});
    const original = await db('events').where({id:event_id}).first();
    const create = (attention_policy:unknown, who='owner') => app.inject({
      method:'POST', url:'/api/v1/normal-behavior-templates',
      headers:{ authorization:'Bearer '+who },
      payload:{ event_id, event_system_id:a, system_id:a, attention_policy },
    });
    const before = await get();
    const settings = { mode:'transient', grace_seconds:20 };
    assert.equal((await create(settings,'operator')).statusCode,403);
    assert.equal((await create(settings,'reader')).statusCode,403);
    for (const bad of [null, [], false, {mode:'typo'}, {mode:'repeat',repeat_count:1},
      {mode:'ignore',grace_seconds:0}, {mode:'repeat',repeat_seconds:604801},
      {mode:'expected',rule_id:second}, {mode:'transient',grace_second:20}]) {
      assert.equal((await create(bad)).statusCode,400);
    }
    // PostgreSQL BEFORE triggers may suppress an insert without throwing.
    // Both the rule and its audit receipt must still stay absent.
    await pg.exec(`
      CREATE FUNCTION refuse_policy() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER skip_policy BEFORE INSERT ON attention_policies FOR EACH ROW EXECUTE FUNCTION refuse_policy();
    `);
    const failed = await create(settings);
    assert.equal(failed.statusCode,503,failed.payload);
    assert.equal(failed.json().code,'policy_write_failed');
    await pg.exec('DROP TRIGGER skip_policy ON attention_policies; DROP FUNCTION refuse_policy();');
    assert.deepEqual(await get(),before);
    const audit = () => db('audit_log').where({action:'normal_behavior_template_create'});
    assert.equal((await audit()).length,0);
    const result = await create(settings);
    assert.equal(result.statusCode,201,result.payload);
    const rule = result.json();
    assert.equal(rule.attention_mode,'transient');
    const config = await get();
    assert.deepEqual(config.policies,[{rule_id:rule.id,...settings,repeat_count:3,repeat_seconds:600}]);
    const listed = await app.inject({method:'GET',url:'/api/v1/normal-behavior-templates',
      headers:{authorization:'Bearer owner'}});
    assert.equal(listed.json().find((r: any)=>r.id===rule.id).version,rule.version);
    const conflict = await create({mode:'important'});
    assert.equal(conflict.statusCode,409,conflict.payload);
    assert.equal(conflict.json().code,'duplicate_rule');
    assert.match(conflict.json().error,/Edit its mode/);
    assert.deepEqual(await get(),config);
    assert.deepEqual(await db('events').where({id:event_id}).first(),original);
    const entries = await audit();
    assert.equal(entries.length,1);
    assert.equal(entries[0].details.attention_policy.mode,'transient');
    assert.doesNotMatch(JSON.stringify(entries),/worker offline/);
  });

  const open = { system_id:a, incident_key:'service:queue', kind:'availability', resource:'queue', title:'Service interruption',
    level:'action', evidence:JSON.stringify(['event-a',{text:'private sample'}]), data:JSON.stringify({internal:'private sample'}) };
  const id = randomUUID(), related = randomUUID();
  const ack = (expected_version:string, who='operator') => api('POST','/incidents/'+id+'/ack',{expected_version},who);
  const list = async () => {
    const res = await api('GET','/incidents',undefined,'reader');
    assert.equal(res.statusCode,200,res.payload);
    return res.json().incidents;
  };

  await t.test('one active incident per owner and key, all active above a bounded history, no internal data', async () => {
    await db('attention_incidents').insert({ ...open, id });
    await db('attention_incidents').insert({ ...open, system_id:b, id:related, parent_id:id, level:'review' });
    await assert.rejects(db('attention_incidents').insert(open),/duplicate key/);
    await db('attention_incidents').insert(Array.from({length:104},(_,i)=>({
      ...open, id:randomUUID(), state:'resolved', level:'history', last_seen:new Date(10000+i),
    })));
    const rows = await list();
    assert.equal(rows.length,102);
    assert.equal(rows[0].id,id);
    assert.equal(rows[1].parent_id,null); // old cross-system timing hint
    const board=(await api('GET','/incidents',undefined,'reader')).json();
    assert.equal(board.correlation_status,'unavailable'); // fixture has no effective_scores
    assert.deepEqual(board.groups,[]);
    assert.deepEqual(rows[0].evidence,['event-a']);
    assert.equal(rows[0].data,undefined);
    assert.doesNotMatch(JSON.stringify(rows),/private sample/);
    assert.equal(rows.at(-1).last_seen,new Date(10004).toISOString());
  });

  await t.test('ACK checks version, never changes another incident and cannot acknowledge a resolved episode', async () => {
    const first = (await list())[0].updated_at;
    assert.equal((await ack(first,'reader')).statusCode,403);
    assert.equal((await ack('unknown')).statusCode,400);
    await db('attention_incidents').where({id}).update({count:2, updated_at:first});
    assert.equal((await ack(first)).statusCode,409);
    const version = (await list())[0].updated_at;
    const saved = await ack(version);
    assert.equal(saved.statusCode,200,saved.payload);
    assert.ok(saved.json().updated_at>version);
    assert.equal(saved.json().state,'acknowledged');
    assert.ok(saved.json().acknowledged_at);
    assert.equal(saved.json().data,undefined);
    assert.equal((await ack(saved.json().updated_at)).statusCode,200);
    assert.equal((await db('attention_incidents').where({id:related}).first()).state,'open');
    const logs = await db('audit_log').where({action:'attention_incident_ack'});
    assert.equal(logs.length,1);
    assert.equal(logs[0].actor,'operator');
    assert.doesNotMatch(JSON.stringify(logs),/private sample|event-a|service:queue/);
    const close=(expected_version:string,who='operator')=>api('POST','/incidents/'+id+'/resolve',{expected_version},who);
    assert.equal((await close(version)).statusCode,409);
    assert.equal((await close(saved.json().updated_at,'reader')).statusCode,403);
    const closed=await close(saved.json().updated_at);
    assert.equal(closed.statusCode,200);
    const resolved=closed.json();
    assert.equal(resolved.state,'resolved');
    assert.equal((await db('attention_incidents').where({id:related}).first()).state,'open');
    assert.equal((await close(saved.json().updated_at)).statusCode,409);
    assert.equal((await ack(new Date(resolved.updated_at).toISOString())).statusCode,409);
    await db('attention_incidents').insert(open);
    assert.equal((await ack(version)).statusCode,409);
  });

  await t.test('dependency discovery requires both read permissions, returns verified references and never changes the graph',async()=>{
    const review=(system:string,who='reader')=>api('GET','/dependency-suggestions?system_id='+system,undefined,who);
    assert.equal((await review(a,'dashboard')).statusCode,403);
    assert.equal((await review('none')).statusCode,400);
    assert.equal((await review(a+'&days=100')).statusCode,400);
    assert.equal((await review(randomUUID())).statusCode,404);
    assert.equal((await review(a)).json().status,'unavailable');
    await pg.exec(`
      CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid,selector jsonb,updated_at timestamptz,
        created_at timestamptz default '2026-01-01');
      CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text,reason_codes jsonb,created_at timestamptz);
      ALTER TABLE events ADD COLUMN source_ip text, ADD COLUMN trace_id text, ADD COLUMN span_id text,
        ADD COLUMN service text, ADD COLUMN log_source_id uuid, ADD COLUMN connector_id uuid, ADD COLUMN scored_at timestamptz;
      ALTER TABLE windows ADD COLUMN system_id uuid, ADD COLUMN trigger text, ADD COLUMN from_ts timestamptz, ADD COLUMN to_ts timestamptz;
      CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,effective_value real,impact jsonb);
    `);
    const before=await get();
    const one=randomUUID(),two=randomUUID(),third=randomUUID(),local=randomUUID();
    await db('log_sources').insert([one,two,third].map((id,index)=>({
      id,system_id:[a,b,c][index],selector:JSON.stringify({host:'^worker-'+index+'$'}),
    })));
    const target='dispatch.private.internal';
    const callers:string[]=[],services:string[]=[];
    const event=async(system_id:string,log_source_id:string,program:string,host:string,source_ip:string,
      message:string,i:number,service:string|null=null)=>{
      const timestamp=new Date(Date.now()-1200000+i*180000);
      const id=randomUUID();
      await db('events').insert({id,system_id,log_source_id,program,host,source_ip,service,
        message,timestamp,scored_at:timestamp,received_at:timestamp,acknowledged_at:null});
      return id;
    };
    for(let i=0;i<3;i++){
      callers.push(await event(a,one,'sender','worker-0','192.0.2.12',JSON.stringify({
        operation:'store',target,request_id:randomUUID(),outcome:'success',
      }),i));
      services.push(await event(b,two,'dispatcher','worker-1','192.0.2.13','secret sample',i,target));
    }
    const answer=await review(a);
    assert.equal(answer.headers['cache-control'],'private, no-store');
    assert.equal(answer.json().status,'ready');
    assert.equal(answer.json().suggestions.length,1);
    const hint=answer.json().suggestions[0];
    assert.equal(hint.depends_on,b);
    assert.equal(hint.basis,'target');
    assert.deepEqual(hint.client_refs,callers);
    assert.deepEqual(hint.provider_refs,services);
    assert.doesNotMatch(answer.payload,/192\.0|worker-|private\.internal|secret sample|dispatcher/);
    const empty=async()=>{
      const body=(await review(a)).json();
      assert.equal(body.status,'ready');
      assert.deepEqual(body.suggestions,[]);
    };
    const alt=await event(c,third,'other',target,'192.0.2.14','ordinary unrelated message',2);
    await empty();await db('events').where({id:alt}).del();
    await db('system_dependencies').insert(edge(b,a));await empty();
    await db('system_dependencies').del();
    await db('events').where({id:callers[1]}).update({acknowledged_at:new Date()});await empty();
    await db('events').where({id:callers[1]}).update({acknowledged_at:null});
    await db('log_sources').where({id:two}).update({updated_at:new Date()});await empty();
    await db('log_sources').where({id:two}).update({updated_at:null});
    await db('events').where({id:services[0]}).update({message:'x'.repeat(4097)});
    const limited=(await review(a)).json();
    assert.equal(limited.status,'partial');
    assert.deepEqual(limited.suggestions,[]);
    await db('events').whereIn('id',[...callers,...services]).del();
    await db('log_sources').where({id:one}).update({selector:JSON.stringify({host:'^server-9$',program:'^collection.*$'})});
    await db('log_sources').where({id:two}).update({selector:JSON.stringify({source_ip:'192.0.2.93'})});
    await db('log_sources').insert({id:local,system_id:b,selector:JSON.stringify({source_ip:'127.0.0.1'})});
    const localLogs:string[]=[],appLogs:string[]=[];
    for(let i=0;i<3;i++){
      appLogs.push(await event(a,one,'collection','server-9','127.0.0.1','client '+i,i));
      localLogs.push(await event(b,local,'agent','server-9','127.0.0.1','private local '+i,i));
      for(const program of ['kernel','containerd'])await event(b,two,program,'server-9','192.0.2.93','runtime '+i,i);
    }
    const host=(await review(a)).json();
    assert.equal(host.status,'ready');assert.equal(host.suggestions.length,1);
    const record=host.suggestions[0];
    assert.equal(record.basis,'host');
    assert.equal(record.depends_on,b);
    assert.deepEqual(record.client_refs,appLogs);
    assert.equal(record.provider_refs.length,2);
    for(const id of record.provider_refs)assert.ok(!localLogs.includes(id));
    const mask=randomUUID();
    await db('normal_behavior_templates').insert({id:mask,system_id:a,enabled:true,pattern_regex:'client 1'});
    await empty();
    await db('normal_behavior_templates').where({id:mask}).del();
    await db('events').whereIn('id',appLogs).update({scored_at:null});
    await empty();
    assert.deepEqual(await get(),before);
  });

  await t.test('service map, explicit roles and a human verdict on current evidence only',async()=>{
    const client=randomUUID(),provider=randomUUID(),reserve=randomUUID();
    await db.raw("ALTER TABLE monitored_systems ADD COLUMN name text DEFAULT 'Existing'");
    await db('monitored_systems').insert([{id:client,name:'Orders'},{id:provider,name:'Store'},{id:reserve,name:'Mirror'}]);
    const map=async(who='reader')=>api('GET','/topology',undefined,who);
    const read=async()=>{
      const r=await map();
      assert.equal(r.statusCode,200,r.payload);
      assert.equal(r.headers['cache-control'],'private, no-store');
      assert.doesNotMatch(r.payload,/private sample|internal_q|stock_lookup|operator_cause|private-worker/);
      return r.json();
    };
    const setRoles=(expected_version:string,providers:unknown[],who='owner')=>
      api('PUT','/topology/roles',{expected_version,system_id:client,providers},who);
    const confirm=(v:{id:string;token:string},confirmed:boolean,who='owner')=>
      api('POST','/topology/confirmation',{id:v.id,token:v.token,confirmed},who);
    const edgeA=edge(client,provider),edgeB=edge(client,reserve);
    const setEdges=async(dependencies:typeof edges)=>{
      const cfg=await get();
      return put({expected_version:cfg.version,policies:cfg.policies,dependencies});
    };
    const requestA=(role:string,pool:string|null=null)=>({depends_on:provider,role,pool});
    const requestB=(role:string,pool:string|null=null)=>({depends_on:reserve,role,pool});
    const pair=[requestA('required','cache'),requestB('standby','cache')];
    assert.equal((await map('dashboard')).statusCode,403);
    assert.equal((await setEdges([edgeA])).statusCode,200);
    const recorded=await read();
    assert.equal(recorded.status,'ready');
    assert.equal(recorded.edges[0].role,'unspecified');
    assert.equal(recorded.edges[0].history.checks30,0);
    const version=recorded.version;
    assert.equal((await setRoles(version,[requestA('optional')],'operator')).statusCode,403);
    for(const invalid of [[],[requestA('other')],[requestA('required','invalid title')],
      [requestA('standby')],[requestA('required','solo')],[requestA('optional','pool')],
      [requestA('standby','aa')],[requestA('required'),requestA('required')],
      [requestA('required','p'),requestB('required','p')],[{...requestA('required'),enabled:true}]]){
      assert.equal((await setRoles(version,invalid)).statusCode,400);
    }
    assert.equal((await setRoles(version,pair)).statusCode,409);
    const upstream=randomUUID(),source=randomUUID();
    const root:Fact[]=[],impact:Fact[]=[];
    const base=Date.now()-210_000;
    for(const i of [0,1]){
      const trace_id=randomUUID().replaceAll('-','');
      for(const server of [true,false]){
        const timestamp=new Date(base+5000*i+(server?0:350));
        const row={id:randomUUID(),timestamp,system_id:server?provider:client,log_source_id:server?upstream:source,
          host:server?'store':'order',program:server?'private-worker':'order-api',
          message:server?'ERROR: backend internal_q unavailable: no healthy endpoints':
            '{"operation":"stock_lookup","target":"internal_q","outcome":"failed"}'};
        await db('events').insert({...row,scored_at:timestamp,received_at:timestamp,acknowledged_at:null,
          trace_id,span_id:randomUUID().replaceAll('-','').slice(0,16)});
        const score=server?.93:.70;
        await db('event_scores').insert({event_id:row.id,score_type:'event',criterion_id:6,score});
        (server?root:impact).push({...row,axis:6,score});
      }
    }
    const cards=[root,impact].flatMap(rows=>reduceWindow([],rows,randomUUID(),Date.now()));
    await persist(db,cards);
    const current=await read();
    assert.equal(current.incidents.length,1);
    const cause=current.incidents[0];
    assert.equal(cause.confirmed,false);
    assert.equal(cause.cause_system_id,provider);
    assert.deepEqual(cause.affected,[client]);
    assert.equal((await confirm(cause,true,'operator')).statusCode,403);
    assert.equal((await confirm(cause,true)).statusCode,200);
    assert.equal((await confirm(cause,true)).statusCode,409);
    const approved=(await read()).incidents[0];
    assert.equal(approved.confirmed,true);
    const board=await api('GET','/incidents',undefined,'reader');
    assert.equal(board.json().groups[0].confirmed,true);
    assert.doesNotMatch(JSON.stringify(board.json().groups),/operator_cause|proof|token/);
    assert.equal((await confirm(approved,false)).statusCode,200);
    assert.equal((await read()).incidents[0].confirmed,false);
    assert.equal((await confirm(cause,true)).statusCode,409);
    assert.equal((await confirm((await read()).incidents[0],true)).statusCode,200);
    // The same incident and timestamps with a replaced event ID needs a new verdict.
    const prev=impact[1].id,next=randomUUID();
    await db('events').where({id:prev}).update({id:next});
    await db('event_scores').where({event_id:prev}).update({event_id:next});
    await db('attention_incidents').where({id:cards[1].id}).update({evidence:JSON.stringify([impact[0].id,next])});
    const fresh=(await read()).incidents[0];
    assert.equal(fresh.id,approved.id);
    assert.equal(fresh.confirmed,false);
    assert.equal((await confirm(approved,false)).statusCode,409);
    const old=await get();
    assert.equal((await setRoles(version,[requestA('optional')])).statusCode,200);
    assert.equal((await put({expected_version:old.version,policies:old.policies,dependencies:[]})).statusCode,409);
    assert.equal((await confirm(fresh,true)).statusCode,409);
    assert.deepEqual((await read()).incidents,[]);
    assert.equal((await setRoles(version,[requestA('required')])).statusCode,409);
    assert.equal((await setRoles((await read()).version,[requestA('required')])).statusCode,200);
    assert.equal((await read()).incidents.length,1);
    assert.equal((await setEdges([edgeA,edgeB])).statusCode,200);
    assert.equal((await setRoles((await read()).version,pair)).statusCode,200);
    const fallback=await read();
    assert.deepEqual(fallback.incidents,[]);
    assert.ok(fallback.edges.every((e:{pool:string})=>e.pool==='cache'));
    assert.equal((await db('attention_incidents').whereIn('id',cards.map(c=>c.id)).where({state:'open'})).length,2);
    assert.equal((await db('events').whereIn('system_id',[client,provider]).whereNotNull('acknowledged_at')).length,0);
    assert.equal((await db('audit_log').where({action:'topology_roles_update'})).length,3);
    assert.equal((await db('audit_log').where({action:'topology_cause_confirm'})).length,2);
    assert.equal((await db('audit_log').where({action:'topology_cause_retract'})).length,1);
    // Loss of the standby is not a declaration that the primary is
    // essential. A different client's broken route cannot veto this one.
    assert.equal((await setEdges([edgeA])).statusCode,200);
    const broken=await read();
    assert.equal(broken.edges[0].review_roles,true);
    assert.deepEqual(broken.incidents,[]);
    assert.equal((await setRoles(broken.version,[requestA('required')])).statusCode,200);
    const other=randomUUID(),nextHop=randomUUID();
    await db('monitored_systems').insert([{id:other},{id:nextHop}]);
    assert.equal((await setEdges([edgeA,edge(other,nextHop)])).statusCode,200);
    await db('app_config').insert({key:'topology:role:'+other+':'+nextHop,value:JSON.stringify({pool:'gone',role:'standby'})});
    const isolated=await read();
    assert.equal(isolated.status,'ready');
    assert.equal(isolated.incidents.length,1);
    assert.deepEqual(isolated.edges.filter((e:{review_roles?:boolean})=>e.review_roles)
      .map((e:{system_id:string})=>e.system_id),[other]);
    // A cascade bypasses the dependency editor. A decision on the old
    // graph must still fail, while the independent incident stays visible.
    await db('monitored_systems').where({id:nextHop}).delete();
    const cascaded=await read();
    assert.equal(cascaded.edges.length,1);
    assert.notEqual(cascaded.incidents[0].token,isolated.incidents[0].token);
    assert.equal((await confirm(isolated.incidents[0],true)).statusCode,409);
    const key=historyKey(client,provider);
    await db('app_config').insert({key,value:JSON.stringify({example:1})});
    assert.equal((await setEdges([])).statusCode,200);
    assert.equal(await db('app_config').where({key}).first(),undefined);
    assert.equal((await setEdges([edgeA])).statusCode,200);
    assert.equal((await read()).edges[0].role,'unspecified');
    assert.equal((await setRoles(version,[requestA('optional')])).statusCode,409);
    assert.equal((await setEdges([])).statusCode,200);
    await db('monitored_systems').whereIn('id',[client,provider,reserve,other,nextHop]).del();
  });

  await t.test('window idempotence, system deletion, rollback and legacy updated_at compatibility', async () => {
    const window_id = randomUUID();
    await db('windows').insert({id:window_id});
    await db('attention_windows').insert({window_id});
    await assert.rejects(db('attention_windows').insert({window_id}),/duplicate key/);
    await db('windows').where({id:window_id}).delete();
    assert.equal((await db('attention_windows')).length,0);
    await db('system_dependencies').insert(edges);
    await db('monitored_systems').where({id:a}).delete();
    assert.equal((await ack(new Date().toISOString())).statusCode,404);
    assert.equal((await db('attention_incidents').where({id:related}).first()).parent_id,null);
    assert.deepEqual((await get()).dependencies,[edge(b,c)]);
    await db.transaction(down);
    assert.equal(await db.schema.hasColumn('normal_behavior_templates','attention_mode'),false);
    await db.raw("ALTER TABLE normal_behavior_templates ADD COLUMN updated_at timestamptz DEFAULT '2000-01-01'");
    await db.transaction(up);
    await db('attention_policies').insert({rule_id:second, mode:'repeat'});
    const after = await db('normal_behavior_templates').where({id:second}).first();
    assert.equal(after.attention_mode,'repeat');
    assert.ok(new Date(after.updated_at).getTime() > Date.parse('2000-01-01'));
    await db('attention_policies').where({rule_id:second}).delete();
    assert.equal((await db('normal_behavior_templates').where({id:second}).first()).attention_mode,null);
  });
});
