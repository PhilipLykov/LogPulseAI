import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { closeDb, getDb } from '../../db/index.js';
import { up } from '../../db/migrations/042_attention.js';
import { invalidateRoleCache } from '../../middleware/permissions.js';
import { attentionRoutes } from './routes.js';
import { attentionNotice, collectAttention } from './windows.js';

test('custom rules from authenticated samples to scheduled incident transitions', async t => {
  const pg = new PGlite(), db = getDb(), app = Fastify();
  db.client.pool.min = 0;
  db.client.pool.max = 1;
  db.client.acquireRawConnection = async () => ({
    query({text, values}: {text:string; values:unknown[]}, cb:(err:unknown, result?:unknown)=>void) {
      pg.query(text, values).then(r => cb(null, {
        ...r, rowCount:r.affectedRows, command:text.trim().split(/\s/)[0].toUpperCase(),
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
  await pg.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY,username text,role text,is_active boolean DEFAULT true);
    CREATE TABLE sessions(id uuid DEFAULT gen_random_uuid(),user_id uuid,token_hash text,expires_at timestamptz);
    CREATE TABLE role_permissions(role_name text,permission text);
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text DEFAULT 'postgresql',name text);
    CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid,label text);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid,from_ts timestamptz,to_ts timestamptz,trigger text);
    CREATE TABLE normal_behavior_templates(id uuid PRIMARY KEY,system_id uuid,program_pattern text,
      host_pattern text,pattern_regex text,enabled boolean);
    CREATE TABLE events(id uuid PRIMARY KEY,system_id uuid,log_source_id uuid,host text,source_ip text,connector_id uuid,
      service text,template_id uuid,message text,program text,timestamp timestamptz,received_at timestamptz,
      acknowledged_at timestamptz,scored_at timestamptz);
    CREATE TABLE event_scores(event_id text,criterion_id int,score_type text,score real,reason_codes jsonb,created_at timestamptz);
    CREATE TABLE audit_log(id uuid PRIMARY KEY,actor text,action text,resource_type text,resource_id text,
      details jsonb,ip text,user_id uuid,session_id uuid);
  `);
  await db.transaction(up);
  const read = ['systems:view','events:view'];
  const roles = {
    owner:[...read,'systems:manage','events:acknowledge','rag:use'], second:[...read,'systems:manage','events:acknowledge'], reader:read,
    manager:[...read,'systems:manage'], operator:[...read,'events:acknowledge'],
    systems:['systems:view'], events:['events:view'],
  };
  for (const [role, permissions] of Object.entries(roles)) {
    const id = randomUUID();
    await db('users').insert({id, username:role, role});
    await db('sessions').insert({user_id:id, token_hash:createHash('sha256').update(role).digest('hex'),
      expires_at:new Date(Date.now()+3600_000)});
    await db('role_permissions').insert(permissions.map(permission=>({role_name:role, permission})));
  }
  const a = randomUUID(), b = randomUUID(), source = randomUUID(), foreign = randomUUID();
  await db('monitored_systems').insert([{id:a,name:'Alpha'}, {id:b,name:'Beta'}]);
  await db('log_sources').insert([{id:source,system_id:a,label:'Audit'}, {id:foreign,system_id:b,label:'Other'}]);
  const draft = {name:'Worker stalls',source_id:source,program:'worker',axis:6,
    opening:'Task {key} stalled',closing:'Task {key} resumed'};
  const start = Date.now()-600_000;
  const at = (sec:number) => new Date(start+sec*1000).toISOString();
  const event = async (sec:number, message:string, patch:Record<string,unknown>={}) => {
    const id = randomUUID();
    await db('events').insert({id, system_id:a, log_source_id:source, program:draft.program,
      host:'node-1', message, timestamp:at(sec), received_at:at(sec+1), scored_at:at(sec+2), ...patch});
    // Isolate the review-only path. The general high-score alarm is independent.
    await db('event_scores').insert({event_id:id,criterion_id:6,score_type:'event',
      score:message.endsWith('stalled') ? .32 : .04});
    return id;
  };
  const failure = 'Task private-job stalled', restored = 'Task private-job resumed';
  const openingId = await event(21,failure);
  const returnId = await event(51,restored);
  await event(22,'Task hidden stalled',{acknowledged_at:at(23)});
  await event(23,'Task waiting stalled',{scored_at:null});
  await event(24,'Task normal stalled');
  await event(25,'Task alien stalled',{system_id:b,log_source_id:foreign});
  await event(26,'Task other stalled',{program:'worker-peer'});
  await event(31,restored,{host:'node-2'});
  await event(32,restored,{acknowledged_at:at(33)});
  await event(33,restored,{scored_at:null});
  await db('normal_behavior_templates').insert({id:randomUUID(),system_id:a,enabled:true,
    pattern_regex:'^Task normal stalled$'});
  await app.register(attentionRoutes,{prefix:'/api/attention'});
  const api = (method:'GET'|'POST', suffix:string, payload?:object, who='owner') =>
    app.inject({method,url:'/api/attention/custom'+suffix,payload,headers:{authorization:'Bearer '+who}});
  const get = async (system=a) => {
    const r = await api('GET','?system_id='+system,undefined,'reader');
    assert.equal(r.statusCode,200,r.payload);
    return r.json();
  };
  const preview = {system_id:a,draft};
  const examples = '/examples?system_id='+a+'&query=Task&source_id='+source+'&program=worker';
  const save = {system_id:a,version:0,action:'save',draft};
  const rejected = (r:{statusCode:number;payload:string},status=409) =>
    assert.equal(r.statusCode,status,r.payload);

  await t.test('separate view and management permissions, owner-scoped examples and evidence filters',async () => {
    for (const path of ['?system_id='+a,examples]) {
      assert.equal((await api('GET',path,undefined,'missing')).statusCode,401);
      for (const role of ['systems','events']) assert.equal((await api('GET',path,undefined,role)).statusCode,403);
    }
    for (const role of ['reader','manager','operator']) {
      assert.equal((await api('POST','/preview',preview,role)).statusCode,403);
      assert.equal((await api('POST','',save,role)).statusCode,403);
    }
    const initial = await get();
    assert.equal(initial.system_id,a);
    assert.equal(initial.version,0);
    assert.deepEqual(initial.rules,[]);
    assert.deepEqual(initial.sources,[{id:source,name:'Audit'}]);
    const res = await api('GET',examples,undefined,'reader');
    assert.equal(res.statusCode,200,res.payload);
    assert.equal(res.json().system_id,a);
    const events = res.json().events;
    assert.equal(events.length,3);
    assert.deepEqual(events.map((e:{message:string})=>e.message),[restored,restored,failure]);
    assert.doesNotMatch(res.payload,/node-1|node-2|other|hidden|waiting|normal|alien/);
    const exact = await api('GET','/examples?system_id='+a+'&query=stalled');
    assert.equal(exact.statusCode,200,exact.payload);
    assert.equal(exact.json().events.length,2);
    assert.doesNotMatch(exact.payload,/resumed|hidden|waiting|normal|alien/);
    rejected(await api('POST','/preview',{system_id:b,draft}),404);
    rejected(await api('POST','/preview',{system_id:a,draft:{...draft,source_id:foreign}}),404);
    const empty = await api('POST','/preview',{system_id:a,draft:{...draft,program:'absent'}});
    assert.equal(empty.statusCode,200,empty.payload);
    assert.equal(empty.json().token,'');
  });

  await t.test('draft permission, redacted two-row request, scope, usage accounting and local rejection',async sub=>{
    const pair={system_id:a,opening_id:openingId,closing_id:returnId,instructions:'Contact alice@private.example on 192.0.2.1'};
    rejected(await api('POST','/draft',pair,'second'),403);
    rejected(await api('POST','/draft',{...pair,opening_id:returnId,closing_id:openingId}),422);
    await pg.exec('CREATE TABLE llm_usage(id uuid,system_id uuid,run_type text,model text,token_input int,token_output int,request_count int,cost_estimate numeric)');
    for(const [key,value] of Object.entries({openai_api_key:'test-only',openai_base_url:'https://example.invalid/v1',
      openai_model:'gpt-6-luna',task_model_config:{rag_model:'gpt-6.2-sol'}})) {
      await db('app_config').insert({key,value:JSON.stringify(value)});
    }
    const {name,axis,opening,closing}=draft;
    let sent='';
    sub.mock.method(globalThis,'fetch',async(_url:string,init:RequestInit)=>{
      sent=String(init.body);
      return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({name,axis,opening,closing})},finish_reason:'stop'}],
        usage:{prompt_tokens:120,completion_tokens:35}}),{status:200});
    });
    const r=await api('POST','/draft',pair);
    assert.equal(r.statusCode,200,r.payload);
    assert.deepEqual(r.json().draft,draft);
    assert.match(sent,/private-job/);
    assert.doesNotMatch(sent,/alice@|192\.0\.2|node-1|node-2/);
    assert.ok(!sent.includes(source)&&!sent.includes(a));
    const usage=await db('llm_usage').first();
    assert.equal(usage.model,'gpt-6.2-sol');
    assert.equal(usage.token_input,120);
    assert.ok(Number(usage.cost_estimate)>0);
    assert.equal((await get()).version,0);
    rejected(await api('POST','/draft',pair),429);
  });
  const res = await api('POST','/preview',preview);
  assert.equal(res.statusCode,200,res.payload);
  const {token,openings,returns,matched,unresolved,unmatched_returns} = res.json();
  assert.deepEqual([openings,returns,matched,unresolved,unmatched_returns],[1,2,1,0,1]);
  assert.equal(res.json().excluded_openings,1);
  assert.equal(typeof token,'string');
  assert.ok(token.length>0);
  const request = {...save,token};
  await t.test('require a preview bound to the exact draft and system, and reject stale writes',async () => {
    rejected(await api('POST','',save));
    rejected(await api('POST','',request,'second'));
    rejected(await api('POST','',{...request,token:(token[0]==='x'?'y':'x')+token.slice(1)}));
    rejected(await api('POST','',{...request,draft:{...draft,axis:3}}));
    rejected(await api('POST','',{...request,system_id:b,draft:{...draft,source_id:foreign}}));
    assert.deepEqual((await get()).rules,[]);
    assert.deepEqual((await get(b)).rules,[]);
    const saved = await api('POST','',request);
    assert.equal(saved.statusCode,200,saved.payload);
    assert.equal(saved.json().version,1);
    const stale = await api('POST','',request);
    assert.equal(stale.statusCode,409,stale.payload);
    rejected(await api('POST','',{...request,version:1}));
    const duplicate = await api('POST','/preview',preview);
    assert.ok(duplicate.json().token);
    const overlap = await api('POST','',{...request,version:1,token:duplicate.json().token});
    rejected(overlap);
    assert.match(overlap.payload,/overlap/);
    assert.equal((await db('audit_log').where({action:'custom_module_update'})).length,1);
    assert.doesNotMatch(JSON.stringify(await db('audit_log')),/private-job/);
  });
  const config = await get();
  assert.equal(config.rules.length,1);
  const {id} = config.rules[0];
  assert.deepEqual(config.rules[0],{...draft,id,enabled:true});
  const collect = async (lo:number,hi:number) => {
    const window = randomUUID();
    await db('windows').insert({id:window,system_id:a,trigger:'time',from_ts:at(lo),to_ts:at(hi)});
    const run = () => db.transaction(trx=>collectAttention(trx,window,a));
    const result = await run();
    assert.equal(result.openings.size,0);
    assert.equal(result.quiet.size,0);
    assert.equal(await attentionNotice(db,window,a,6),undefined);
    assert.equal((await run()).openings.size,0);
  };
  const incidents = () => db('attention_incidents').where({system_id:a,kind:'custom'});
  await t.test('a moved source stops supplying matches until it belongs to the configured system again', async () => {
    await db('log_sources').where({id:source}).update({system_id:b});
    await event(11,failure);
    rejected(await api('POST','/preview',preview),404);
    await collect(10,20);
    assert.equal((await incidents()).length,0);
    await db('log_sources').where({id:source}).update({system_id:a});
  });
  await t.test('scheduled windows keep a single review open until an eligible low-score same-sender return',async () => {
    await collect(20,30);
    const rows = await incidents();
    assert.equal(rows.length,1);
    assert.equal(rows[0].state,'open');
    assert.equal(rows[0].level,'review');
    assert.deepEqual(rows[0].evidence,[openingId]);
    await collect(30,40);
    assert.equal((await incidents().first()).state,'open');
    await collect(50,60);
    const after = await incidents();
    assert.equal(after.length,1);
    assert.equal(after[0].id,rows[0].id);
    assert.equal(after[0].state,'resolved');
    assert.deepEqual(after[0].evidence,[openingId,returnId]);
  });
  await t.test('disable and delete check the owner and version and stop subsequent matching',async () => {
    await event(61,failure);
    await collect(60,70);
    assert.equal((await incidents().where('state','open')).length,1);
    const disable = {system_id:a,version:1,action:'disable',id};
    rejected(await api('POST','',{...disable,system_id:b,version:0}),404);
    assert.equal((await api('POST','',{...disable,version:0})).statusCode,409);
    assert.deepEqual((await api('POST','',disable)).json(),{ok:true,version:2});
    assert.equal((await get()).rules[0].enabled,false);
    assert.equal((await incidents().where('state','open')).length,0);
    assert.match((await incidents().orderBy('last_seen','desc').first()).detail,/without recovery/);
    await event(72,failure);
    await collect(70,80);
    assert.equal((await incidents()).length,2);
    const remove = {...disable,action:'delete'};
    assert.equal((await api('POST','',remove)).statusCode,409);
    assert.deepEqual((await api('POST','',{...remove,version:2})).json(),{ok:true,version:3});
    assert.deepEqual((await get()).rules,[]);
  });
});
