import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { invalidateRoleCache } from '../../middleware/permissions.js';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { closeDb, getDb } from '../../db/index.js';
import { generateNormalPattern } from '../pipeline/normalBehavior.js';
import { registerNormalBehaviorRoutes } from './routes.js';
import { queueEffectiveScoreRecalc } from '../events/recalcQueue.js';

test('suggestions distinguish status and cause even with identical structure', () => {
  const cases = [
    ['{"event":"archive_write","errno":0,"summary":"healthy"}','{"event":"archive_fault","errno":28,"summary":"No space left on device"}'],
    ['- - {"status":200,"description":"ok"}','- - {"status":503,"description":"error"}'],
    ['Gateway response {"status":204}','Gateway response {"status":500}'],
    ['worker status=200 id=12','worker status=503 id=12'],
    ['worker returned "ok"','worker returned "error"'],
    ['HTTP/1.1 200','HTTP/1.1 500'],
    ['job exit code: 0','job exit code: 17'],
    ['Backup: 0 failed files','Backup: 87 failed files'],
    ['Проверка завершена, ошибок 0','Проверка завершена, ошибок 9'],
    ['SYSTEM-6-NOTICE: Slot 3 ready','SYSTEM-2-NOTICE: Slot 3 ready'],
    ['kernel: err=0x0000','kernel: err=0x0050'],
    ['worker: level=6, failures=0','worker: level=2, failures=0'],
    ['worker: failures=0','worker: failures=1'],
    ['worker: error_0','worker: error_5'],
    ['Switch 1: port Gi1/0/3 up','Switch 1: port Gi1/0/9 up'],
    ['client 10.0.1.2:42319 port 1883','client 10.0.1.2:42319 port 22'],
    ['disk /dev/disk0/fault_0','disk /dev/disk0/fault_3'],
    ['Port-channel3: VLAN2','Port-channel5: VLAN2'],
  ];
  for (const [a,b] of cases) {
    const p = new RegExp(generateNormalPattern(a).pattern,'i');
    assert.match(a,p);
    assert.doesNotMatch(b,p);
  }
});

test('manual rule impact: read-only PG scope, exact bounded sampling and session permissions',async t => {
  const pg = new PGlite();
  const app = Fastify();
  const db = getDb();
  t.after(async () => { invalidateRoleCache(); await app.close(); await closeDb(); await pg.close(); });
  const now = Date.parse('2026-12-20T14:00:00Z');
  t.mock.method(Date,'now',()=>now);
  const from = new Date(now-86_400_000).toISOString(),to = new Date(now).toISOString();
  const a=randomUUID(),b=randomUUID(),ext=randomUUID(),orphan=randomUUID(),empty=randomUUID();
  const queries:string[]=[];
  let timeout = false;
  let holdBegin: ((resume:()=>void) => void) | undefined;
  db.client.acquireConnection = async () => ({
    query({text,values}:any,cb:any) {
      queries.push(text);
      if(timeout && text.includes('WITH recent AS ')) {
        timeout=false;
        return cb(Object.assign(new Error('private details'),{code:'57014'}));
      }
      const execute = () => {
        pg.query(text,values).then(r=>cb(null,{...r,command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:r.affectedRows}),cb);
      };
      if (holdBegin && /^BEGIN\b/i.test(text.trim())) return holdBegin(execute);
      execute();
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE sessions(token_hash text PRIMARY KEY,user_id text,expires_at timestamptz);
    CREATE TABLE api_keys(id uuid PRIMARY KEY,key_hash text UNIQUE,name text,scope text,is_active boolean,last_used_at timestamptz);
    CREATE TABLE users(id text PRIMARY KEY,username text,is_active boolean,role text);
    CREATE TABLE role_permissions(role_name text,permission text);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text NOT NULL);
    CREATE TABLE events(id uuid DEFAULT gen_random_uuid(),system_id uuid,timestamp timestamptz,
      severity varchar(32),host varchar(255),program varchar(255),message text NOT NULL,acknowledged_at timestamptz,scored_at timestamptz,
      PRIMARY KEY(id,timestamp));
    CREATE INDEX idx_events_timestamp ON events (timestamp DESC);
    CREATE INDEX idx_events_system_ts ON events (system_id,timestamp);
    CREATE TABLE normal_behavior_templates(pattern_regex text,system_id uuid,enabled boolean);
    INSERT INTO monitored_systems VALUES ('${a}','postgresql'),('${b}','postgresql'),('${empty}','postgresql'),('${ext}','elasticsearch');
    INSERT INTO normal_behavior_templates VALUES ('^ok 1$','${a}',true);
    INSERT INTO events(system_id,timestamp,severity,host,program,message,acknowledged_at) VALUES
      ('${a}','${from}'::timestamptz-interval '1 us','error','local','agent','outside from',null),
      ('${a}','${from}','ERROR','LOCAL','Agent','ok 1',now()),
      ('${a}','${to}'::timestamptz-interval '1 us','critical',null,'agent','ok 2',null),
      ('${a}','${to}'::timestamptz-interval '20 us','alert','local','other','ok 3',null),
      ('${a}','${to}'::timestamptz-interval '10 us','emergency','local','agent','private details',null),
      ('${a}','${to}'::timestamptz-interval '11 us','info','local','agent','ok 5',null),
      ('${a}','${to}','error','local','agent','outside to',null),
      ('${a}','${to}'::timestamptz+interval '1 us','error','local','agent','future',null),
      ('${b}','${to}'::timestamptz-interval '40 us','alert','remote','agent','ok 7',null),
      ('${ext}','${to}'::timestamptz-interval '5 us','error','local','agent','ok 8',null),
      ('${orphan}','${to}'::timestamptz-interval '3 us','error','local','agent','ok 9',null);
  `);
  const permissions=['dashboard:view','events:view','events:acknowledge'];
  const adminKey=randomUUID();
  await db('api_keys').insert({id:randomUUID(),key_hash:createHash('sha256').update(adminKey).digest('hex'),
    name:'fixture',scope:'admin',is_active:true});
  for(const user of ['operator','check','bounds','limited','errors','multi',...permissions]) {
    const role='test-impact-'+user;
    await db('users').insert({id:user,username:user,is_active:true,role});
    await db('sessions').insert({token_hash:createHash('sha256').update(user).digest('hex'),
      user_id:user,expires_at:'2099-12-31T23:59:59Z'});
    await db('role_permissions').insert(permissions.filter(permission=>permission!==user)
      .map(permission=>({role_name:role,permission})));
  }
  queries.length=0;
  await registerNormalBehaviorRoutes(app);
  await t.test('rule audit requires event and dashboard access',async()=>{
    const url='/api/v1/normal-behavior-templates/audit';
    for (const denied of ['events:view','dashboard:view']){
      const r=await app.inject({method:'GET',url,headers:{authorization:'Bearer '+denied}});
      assert.equal(r.statusCode,403);
    }
    queries.length=0;
  });
  const url='/api/v1/normal-behavior-templates/impact';
  const body={system_id:a,pattern:'.*',host_pattern:null,program_pattern:null,pattern_format:'regex'};
  const check=async (params:Record<string,unknown>={},user='operator')=>app.inject({
    method:'POST',url,headers:{authorization:'Bearer '+user},payload:{...body,...params},
  });
  await t.test('no API-key auth writes and all three session permissions required before accessing the scope',async()=>{
    const anon=await app.inject({method:'POST',url,payload:body,headers:{'x-api-key':adminKey}});
    assert.equal(anon.statusCode,401);
    const keyOnly=await app.inject({method:'POST',url:url+'?key='+adminKey,payload:body});
    assert.equal(keyOnly.statusCode,401);
    assert.equal(queries.length,0);
    const dual=(user:string)=>app.inject({method:'POST',url,payload:body,
      headers:{authorization:'Bearer '+user,'x-api-key':adminKey}});
    assert.equal((await dual('unknown')).statusCode,401);
    for (const denied of permissions) {
      assert.equal((await check({},denied)).statusCode,403);
      assert.equal((await dual(denied)).statusCode,403);
    }
    for(const malformed of [{system_id:undefined},{system_id:''},{system_id:0},{system_id:[a]},
      {host_pattern:undefined},{program_pattern:{}},{pattern_format:undefined},{pattern_format:'wildcard'},
      {limit:999999},{from},{program_pattern:'x'.repeat(4001)}]) {
      assert.equal((await check(malformed)).statusCode,400);
    }
    assert.equal(queries.some(q=>/monitored_systems|FROM events/i.test(q)),false);
    assert.equal((await dual('check')).statusCode,200);
    assert.equal(queries.some(q=>q.includes('api_keys')),false);
    assert.deepEqual((await pg.query('SELECT last_used_at FROM api_keys')).rows,[{last_used_at:null}]);
  });
  await t.test('scope precedes sampling and only aggregate counts leave the handler',async()=>{
    const result=await check({pattern:'^ok [0-9]+$',host_pattern:'^local$',program_pattern:'^agent$'});
    assert.equal(result.statusCode,200,result.body);
    assert.deepEqual(result.json(),{from,to,examined:5,matched:2,error_plus:1,systems:1,truncated:false,external:false});
    assert.deepEqual((await check({host_pattern:'^$'})).json(),
      {from,to,examined:5,matched:1,error_plus:1,systems:1,truncated:false,external:false});
    assert.deepEqual((await check({system_id:null})).json(),
      {from,to,examined:6,matched:6,error_plus:5,systems:2,truncated:false,external:true});
    assert.deepEqual((await check({system_id:null,pattern:'^ok 7$'})).json(),
      {from,to,examined:6,matched:1,error_plus:1,systems:1,truncated:false,external:true});
    assert.deepEqual((await check({system_id:empty})).json(),
      {from,to,examined:0,matched:0,error_plus:0,systems:0,truncated:false,external:false});
    const unknown=await check({system_id:orphan});
    assert.equal(unknown.statusCode,404);
    const es=await check({system_id:ext},'check');
    assert.deepEqual([es.statusCode,es.json().code],[422,'external_source']);
  });
  await t.test('global result reports no external scope after removal, and matches using PostgreSQL dot semantics',async()=>{
    await pg.exec(`
      DELETE FROM monitored_systems WHERE id='${ext}';
      INSERT INTO events(system_id,timestamp,message) VALUES
        ('${a}','${to}'::timestamptz-interval '1 us',E'line\\nbreak');
    `);
    const result=await check({system_id:null,pattern:'^line.break$'},'check');
    assert.deepEqual(result.json(),{from,to,examined:7,matched:1,error_plus:0,systems:1,truncated:false,external:false});
    await pg.exec("INSERT INTO monitored_systems VALUES ('"+ext+"','elasticsearch')");
  });
  await t.test('validate both dialects before sampling even when no events exist, and expose no SQL on timeout',async()=>{
    for(const pattern of ['[','a{256}','\\b',' ']) {
      const invalid=await check({system_id:empty,pattern},'errors');
      assert.deepEqual([invalid.statusCode,invalid.json().code],[400,'invalid_pattern']);
    }
    timeout=true;
    const error=await check({pattern:'private details'},'errors');
    assert.deepEqual([error.statusCode,error.json().code],[503,'impact_timeout']);
    assert.doesNotMatch(error.body,/private|recent|events/);
    assert.equal((await check({},'errors')).statusCode,200);
  });
  await t.test('exact cutoff by timestamp and ID, no regex on the sentinel, fail closed on oversized rows',async()=>{
    await pg.exec(`
      TRUNCATE events;
      INSERT INTO events(id,system_id,timestamp,severity,message)
      SELECT lpad(g::text,32,'0')::uuid,'${a}','${to}'::timestamptz-interval '1 hour',
        CASE WHEN g=2 THEN 'error' ELSE 'info' END,CASE WHEN g=2 THEN 'marker' ELSE 'regular' END
      FROM generate_series(2,2001) g;
    `);
    const exact={from,to,examined:2000,matched:1,error_plus:1,systems:1,truncated:false,external:false};
    assert.deepEqual((await check({pattern:'^marker$'},'bounds')).json(),exact);
    await pg.exec(`
      INSERT INTO events(id,system_id,timestamp,severity,message)
      VALUES(lpad('1',32,'0')::uuid,'${a}','${to}'::timestamptz-interval '1 hour','error',repeat('x',262145)),
      (gen_random_uuid(),'${ext}','${to}'::timestamptz-interval '1 us','error','marker');
    `);
    assert.deepEqual((await check({system_id:null,pattern:'^marker$'},'bounds')).json(),
      {...exact,oldest:new Date(Date.parse(to)-3600000).toISOString(),truncated:true,external:true});
    assert.deepEqual((await check({pattern:'^marker$'},'bounds')).json(),{...exact,oldest:new Date(Date.parse(to)-3600000).toISOString(),truncated:true});
    await pg.exec("UPDATE events SET timestamp=timestamp+interval '1 us' WHERE id=lpad('1',32,'0')::uuid");
    const over=await check({},'bounds');
    assert.deepEqual([over.statusCode,over.json().code],[422,'impact_size_limit']);
    await pg.exec("DELETE FROM events WHERE id=lpad('1',32,'0')::uuid");
  });
  await t.test('global top 2000 merges active PG owners by exact timestamp and ID, even when IDs recur',async()=>{
    // The first and 2000th events share an ID but have different timestamps.
    // For each g>0 the row in b sorts before the one in a. Thus b/1000
    // is included globally, while the equally timed a/1000 is the sentinel.
    // A gap before g=2000 distinguishes the oldest included event in a
    // from its one-second-older sentinel, even at UI millisecond precision.
    await pg.exec(`
      TRUNCATE events;
      INSERT INTO events(id,system_id,timestamp,severity,message)
      SELECT lpad((CASE WHEN g = 0 THEN 11000 WHEN owner=1 THEN g ELSE 10000+g END)::text,32,'0')::uuid,
             (CASE WHEN owner=1 THEN '${a}' ELSE '${b}' END)::uuid,
             '${to}'::timestamptz-interval '1 hour'+(7-g)*interval '1 us'
               - CASE WHEN g>=2000 THEN interval '1 second' ELSE interval '0 seconds' END,
             CASE WHEN g=0 THEN 'info' ELSE 'error' END,
             CASE WHEN g=0 OR g=1000 OR (g=2000 AND owner=2) THEN 'hit' ELSE 'miss' END
        FROM generate_series(0,2500) g CROSS JOIN generate_series(1,2) owner
        WHERE owner=1 OR g>0;
      INSERT INTO events(system_id,timestamp,severity,message) VALUES
        ('${ext}','${to}'::timestamptz-interval '1 us','error','hit'),
        ('${orphan}','${to}'::timestamptz-interval '2 us','error','hit');
    `);
    const expected={from,to,examined:2000,matched:2,error_plus:1,systems:2,truncated:true,external:true,
      oldest:'2026-12-20T12:59:59.999Z'};
    const impact=async(system_id:string|null)=>{
      const response=await check({system_id,pattern:'^hit$'},'multi');
      assert.equal(response.statusCode,200,response.body);
      return response.json();
    };
    assert.deepEqual(await impact(null),expected);
    assert.deepEqual(await impact(a.toUpperCase()),{...expected,systems:1,external:false,oldest:'2026-12-20T12:59:59.998Z'});
    assert.deepEqual(await impact(b),{...expected,systems:1,external:false,error_plus:2,oldest:'2026-12-20T12:59:58.998Z'});
    assert.deepEqual(await impact(null),expected);
  });
  await t.test('only two live impact transactions, an excess attempt cannot enter SQL and slots are released',async()=>{
    // Pause the two BEGINs before the single embedded PG session sees them,
    // then release them one at a time. Auth queries can still proceed.
    const isolated=Fastify();
    await registerNormalBehaviorRoutes(isolated);
    const call=async(user:string)=>isolated.inject({method:'POST',url,headers:{authorization:'Bearer '+user},
      payload:{...body,system_id:empty}});
    const paused: Array<()=>void>=[];
    const both=new Promise<void>(resolve=>{
      holdBegin=resume=>{paused.push(resume); if(paused.length===2) resolve();};
    });
    const first=call('check'),second=call('operator');
    try {
      await Promise.race([both,Promise.race([first,second]).then(()=>assert.fail('Both checks must reach BEGIN'))]);
      holdBegin=undefined;
      const atStart=queries.filter(q=>q.includes('WITH recent AS ')).length;
      const excess=await call('limited');
      assert.deepEqual([excess.statusCode,excess.json().code],[429,'impact_limit']);
      assert.equal(queries.filter(q=>q.includes('WITH recent AS ')).length,atStart);
      paused.shift()!();
      assert.equal((await Promise.race([first,second])).statusCode,200);
      paused.shift()!();
      assert.deepEqual((await Promise.all([first,second])).map(r=>r.statusCode),[200,200]);
      assert.equal((await call('limited')).statusCode,200);
    } finally {
      holdBegin=undefined;
      paused.forEach(resume=>resume());
      await isolated.close();
    }
  });
  await t.test('manual budget blocks repeated checks before querying events, transaction scope is read-only',async()=>{
    for (let i=0;i<6;i++) assert.equal((await check({system_id:empty},'limited')).statusCode,200);
    const count=queries.filter(q=>q.includes('WITH recent AS ')).length;
    const limited=await check({},'limited');
    assert.deepEqual([limited.statusCode,limited.json().code],[429,'impact_limit']);
    assert.equal(queries.filter(q=>q.includes('WITH recent AS ')).length,count);
    assert.ok(queries.filter(q=>q.includes('READ ONLY')).length>=count);
    assert.ok(queries.filter(q=>q.includes('statement_timeout')).length>=count);
    assert.equal(queries.some(q=>/^(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP)\b/i.test(q.trim())),false);
  });
});

test('normal behavior filters scores reversibly and validates both regex engines',async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { await closeDb(); await pg.close(); });
  // Lease the one embedded session for the entire transaction even when
  // several HTTP handlers and the asynchronous recalc overlap.
  let slot = Promise.resolve();
  let simulateLockTimeout = false;
  db.client.acquireConnection = async () => {
    const previous = slot;
    let release!: () => void;
    slot = new Promise<void>(resolve => { release=resolve; });
    await previous;
    return {release, query({text,values}:any,cb:any) {
      if (simulateLockTimeout && text.includes('pg_advisory_xact_lock')) {
        simulateLockTimeout=false;
        return cb(Object.assign(new Error('simulated lock timeout'),{code:'55P03'}));
      }
      pg.query(text,values).then(r=>cb(null,{...r,command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:r.affectedRows}),cb);
    }};
  };
  db.client.releaseConnection = async (connection:any) => { connection.release(); };
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE monitored_systems(id text PRIMARY KEY,event_source text);
    CREATE TABLE normal_behavior_templates(id text PRIMARY KEY,system_id text,enabled boolean,pattern text,
      pattern_regex text,host_pattern text,program_pattern text,original_message text,original_event_id text,created_by text,
      notes text,created_at timestamptz DEFAULT now());
    CREATE TABLE windows(id text PRIMARY KEY,system_id text,from_ts timestamptz,to_ts timestamptz,trigger text DEFAULT 'time');
    CREATE TABLE events(id text,system_id text,timestamp timestamptz,message text,severity text,
      acknowledged_at timestamptz,scored_at timestamptz,host text,program text,source_ip text,log_source_id text,connector_id uuid,
      PRIMARY KEY(id,timestamp));
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text DEFAULT 'event',reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE es_event_metadata(system_id text,es_event_id text,event_timestamp timestamptz,scored_at timestamptz,acknowledged_at timestamptz);
    CREATE TABLE effective_scores(window_id text,system_id text,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz);
    CREATE TABLE audit_log(id text PRIMARY KEY,resource_id text,resource_type text,action text,details jsonb,
      at timestamptz DEFAULT now(),actor text,ip text,user_id text,session_id text);
    INSERT INTO app_config VALUES ('pipeline_config','{"effective_score_mode":"guarded"}');
    INSERT INTO monitored_systems VALUES ('a','postgresql'),('b','postgresql');
    INSERT INTO windows SELECT id,id,now()-interval '6 minutes',now()-interval '1 minute' FROM monitored_systems;
    INSERT INTO events SELECT id,id,now()-interval '3 minutes','worker 21','error',null,now(),'local','agent','lab','one',null FROM monitored_systems;
    INSERT INTO event_scores(event_id,criterion_id,score) SELECT id,6,0.9 FROM monitored_systems;
    INSERT INTO effective_scores SELECT id,id,6,0.1,0.9,0.34,now() FROM monitored_systems;
  `);
  const routes: Record<string, any> = {};
  const register=(name:string)=>(path:string,_opts:any,fn:any)=>{
    routes[path.endsWith('/preview')?'preview':path.endsWith('/impact')?'impact':name]=fn;
  };
  await registerNormalBehaviorRoutes({post:register('post'),put:register('put'),delete:register('delete'),get:register('get')} as any);
  const send=async (method:string,body:unknown,id?:string,view=true,query:Record<string,unknown>={}) => {
    let code=200, value:any;
    const grantedPermissions=new Set(['dashboard:view','events:acknowledge',...(view?['events:view']:[])]);
    await routes[method]({body,query,params:{id},grantedPermissions,currentUser:{id:'user',username:'lab'},ip:'127.0.0.1'},
      {code(n:number){code=n;return this;},send(v:any){value=v;}});
    return {code,value};
  };
  const peak=async(system_id:string)=>Number((await db('effective_scores').where({system_id}).first()).max_event_score);
  async function settle() {
    // Drain the event-loop turn that schedules the worker and the queries it has submitted.
    for (let i=0;i<6;i++) { await tick(); await db.raw('SELECT 1'); }
  }
  await t.test('Mark OK, unrelated ACK refresh, switch scope, disable and remove retain original positives',async()=>{
    const res=await send('post',{system_id:'a',pattern:'^worker [0-9]+$'});
    assert.equal(res.code,201);
    const id=res.value.id;
    await settle();
    assert.ok(Number((await db('event_scores').where({event_id:'a'}).first()).score)>0.89);
    assert.equal(await peak('a'),0);
    assert.ok(await peak('b')>0.89);
    assert.ok((await queueEffectiveScoreRecalc(db,'a')).ok);
    assert.equal(await peak('a'),0);
    await send('put',{system_id:'b'},id);
    await settle();
    assert.ok(await peak('a')>0.89);
    assert.equal(await peak('b'),0);
    await send('put',{enabled:false},id);
    await settle();
    assert.ok(await peak('b')>0.89);
    await send('put',{enabled:true},id);
    await settle();
    assert.equal(await peak('b'),0);
    await send('delete',{},id);
    await settle();
    assert.ok(await peak('b')>0.89);
  });
  await t.test('raw examples and regexes need event access, including responses to edits',async()=>{
    const sample = {system_id:'a',message:'synthetic-private-123',host:'private-host',program:'private-program'};
    const preview=await send('preview',sample);
    const payload={...sample,pattern:preview.value.suggested_pattern};
    const saved=await send('post',payload);
    assert.equal(saved.code,201);
    await settle();
    const id=saved.value.id;
    assert.equal((await send('get',{})).value.find((r:any)=>r.id===id).original_message,sample.message);
    for(const method of ['get','preview','post','put']) {
      const denied=await send(method,payload,id,false);
      assert.deepEqual(denied,{code:403,value:{error:'Insufficient permissions'}});
    }
    await send('put',{notes:'private-note'},id);
    await send('delete',{},id);
    await settle();
    const log=await db('audit_log').where({resource_id:id});
    assert.equal(log.length,3);
    assert.doesNotMatch(JSON.stringify(log),/private/);
  });
  await t.test('suggested literals round trip line endings, regex characters and file paths in both engines',async()=>{
    const message='event 1\r\n[[:digit:]]\nC:\\backup\\x41B\\.bin: 0 failures (OK)?';
    const pattern=generateNormalPattern(message).pattern;
    assert.doesNotMatch(pattern,/[\r\n]/);
    const saved=await send('post',{system_id:'a',message,pattern});
    assert.equal(saved.code,201);
    assert.equal(saved.value.pattern_regex,pattern);
    for(const sample of [message,message.replace('\r',''),message.replace('0 failures','2 failures')]) {
      const result=await db.raw('SELECT ?::text ~* ?::text AS matched',[sample,pattern]);
      assert.equal(result.rows[0].matched,sample===message);
      assert.equal(new RegExp(pattern,'i').test(sample),sample===message);
    }
    await settle();
    await send('delete',{},saved.value.id);
    await settle();
  });
  await t.test('invalid PostgreSQL repetitions return 400 before any change',async()=>{
    const invalid='^worker[0-9]{256}$';
    assert.doesNotThrow(()=>new RegExp(invalid));
    await db('normal_behavior_templates').insert({id:'edit',enabled:false,pattern:'^valid$',pattern_regex:'^valid$'});
    for (const suffix of ['\\b','\\B','\\m','\\M','\\y','\\Y','\\A','\\Z']) {
      assert.equal((await send('put',{pattern:'^worker'+suffix},'edit')).code,400);
    }
    assert.equal((await send('put',{program_pattern:'^path\\\\bin$'},'edit')).code,200);
    for (const pattern of ['^\\x41B$','^\\x4$', '^[[:digit:]]+$', '^[A-Z[:alpha:]]+$',
      '^[[.a.]]+$','^[[=a=]]+$','^\\a$','^\\e$','^\\U00000041$']) {
      for (const field of ['pattern','host_pattern','program_pattern']) {
        const body={pattern:'^valid$',[field]:pattern};
        assert.equal((await send('post',body)).code,400,field+pattern);
        assert.equal((await send('put',body,'edit')).code,400,field+pattern);
      }
    }
    for (const safe of ['^\\x41 $','^C:\\\\x41B$','^\\[\\[:digit:\\]\\]$','^[:alpha:]$','^worker: .* [0-9]+$']) {
      assert.equal((await send('put',{program_pattern:safe},'edit')).code,200,safe);
    }
    for (const field of ['pattern','host_pattern','program_pattern']) {
      const body={system_id:'b',pattern:'^valid$',[field]:invalid};
      assert.equal((await send('put',body,'edit')).code,400);
      assert.equal((await send('post',body)).code,400);
    }
    assert.equal((await db('normal_behavior_templates').where({id:'edit'}).first()).pattern_regex,'^valid$');
    assert.equal((await db('normal_behavior_templates').where({pattern_regex:invalid})).length,0);
  });
  await t.test('group Mark OK respects cleared filters without widening existing rules or crossing systems',async()=>{
    await pg.exec(`
      INSERT INTO events SELECT 'other','a',now()-interval '3 minutes','worker 21','error',null,now(),'remote','worker','lab','two',null;
      INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('other',6,0.95);
    `);
    const group={system_id:'a',message:'worker 21',host:'local',program:'agent'};
    const {value:preview}=await send('preview',group);
    const defaults={...group,pattern:preview.suggested_pattern,host_pattern:preview.suggested_host_pattern,
      program_pattern:preview.suggested_program_pattern};
    const saved=await send('post',defaults);
    assert.equal(saved.code,201);
    await settle();
    assert.ok(await peak('a')>0.94);

    // DrillDown sends the original metadata even after clearing both inputs.
    const cleared=await send('post',{...defaults,host_pattern:null,program_pattern:null});
    assert.equal(cleared.code,201);
    await settle();
    assert.deepEqual([cleared.value.host_pattern,cleared.value.program_pattern],[null,null]);
    assert.equal(await peak('a'),0);
    assert.ok(await peak('b')>0.89);
    const prior=await db('normal_behavior_templates').where({id:saved.value.id}).first();
    assert.deepEqual([prior.host_pattern,prior.program_pattern],['^local$','^agent$']);
    const audit=await db('audit_log').where({resource_id:cleared.value.id}).first();
    assert.deepEqual([audit.details.host_pattern,audit.details.program_pattern],[null,null]);
    await send('delete',{},cleared.value.id);
    await settle();
    assert.ok(await peak('a')>0.94);
  });
  const pgOwner=randomUUID(), otherOwner=randomUUID(), esOwner=randomUUID(), event_id=randomUUID();
  await db('monitored_systems').insert([pgOwner,otherOwner,esOwner].map(id=>({id,event_source:id===esOwner?'elasticsearch':'postgresql'})));
  const sample={id:event_id,system_id:pgOwner,timestamp:'2026-01-01T12:00:00Z',message:'worker 21',host:'local',program:'agent'};
  await db('events').insert(sample);
  await t.test('omitted filters still derive defaults independently of explicit null and custom patterns',async()=>{
    for (const input of [{event_id},{event_id,pattern:'^worker 21$'},
        {system_id:pgOwner,pattern:'^worker 21$',host:'local',program:'agent'}]) {
      for (const [filters,host,program] of [
        [{},'^local$','^agent$'],
        [{host_pattern:null},null,'^agent$'],
        [{program_pattern:null},'^local$',null],
        [{host_pattern:'^loc',program_pattern:null},'^loc',null],
      ] as const) {
        const {code,value}=await send('post',{...input,...filters});
        assert.equal(code,201);
        assert.deepEqual([value.system_id,value.host_pattern,value.program_pattern],[pgOwner,host,program]);
        await send('delete',{},value.id);
      }
    }
    const detail=await send('post',{event_id,system_id:pgOwner,pattern:'^worker 21$',host_pattern:null,program_pattern:null});
    assert.deepEqual([detail.value.host_pattern,detail.value.program_pattern],[null,null]);
    await send('delete',{},detail.value.id);
    await settle();
  });
  await t.test('PG message override retains preview filters and avoids a wider duplicate',async()=>{
    const input={event_id,pattern:'^worker 21$',pattern_format:'regex'};
    const preview=await send('preview',{event_id});
    const created=await send('post',input);
    assert.equal(created.code,201);
    assert.deepEqual([created.value.host_pattern,created.value.program_pattern],
      [preview.value.suggested_host_pattern,preview.value.suggested_program_pattern]);
    const again=await send('post',{...input,host_pattern:'^local$',program_pattern:'^agent$'});
    assert.deepEqual([again.code,again.value.code],[409,'duplicate_rule']);
    const broad=await send('post',{...input,host_pattern:null,program_pattern:null});
    assert.equal(broad.code,201);
    for(const rule of [created,broad]) await send('delete',{},rule.value.id);
    const inline={system_id:esOwner,message:'healthy | check',host:'edge.1\r\nnode',program:'MSSQL$DATA'};
    const {value}=await send('preview',inline);
    const saved=await send('post',{...inline,pattern:value.suggested_pattern,pattern_format:'regex'});
    assert.equal(saved.code,201);
    assert.deepEqual([saved.value.host_pattern,saved.value.program_pattern],
      [value.suggested_host_pattern,value.suggested_program_pattern]);
    await send('delete',{},saved.value.id);
    await settle();
  });
  await t.test('a top-level empty regex branch cannot switch off every message or source',async()=>{
    const {value:rule}=await send('post',{event_id});
    const before=await db('normal_behavior_templates').select('id');
    const audits=await db('audit_log').select('id');
    for(const field of ['pattern','host_pattern','program_pattern']){
      for(const mask of ['^','$','^other$|','|other','^other$||denied','^|x','x|$','^other\\||']){
        const change={pattern_format:'regex',[field]:mask};
        const post=await send('post',{event_id,...change});
        const put=await send('put',{...change,expected_version:rule.version,confirm_sample_mismatch:true},rule.id);
        for(const result of [post,put]){
          assert.equal(result.code,400);
          assert.match(result.value.error,/empty alternative/);
        }
      }
    }
    assert.deepEqual(await db('normal_behavior_templates').select('id'),before);
    assert.deepEqual(await db('audit_log').select('id'),audits);
    await send('delete',{},rule.id);
    for(const pattern of ['^worker\\|21$','^worker[|]21$','^worker(?:[|]|)21$','^$|^worker\\|21$','^no$|^worker\\|21$']){
      const saved=await send('post',{system_id:pgOwner,message:'worker|21',pattern,pattern_format:'regex'});
      assert.equal(saved.code,201,pattern);
      assert.equal(saved.value.pattern_regex,pattern);
      await send('delete',{},saved.value.id);
    }
    const source={id:randomUUID(),system_id:pgOwner,enabled:true,pattern:'ok|',pattern_regex:'ok|',original_message:'ok'};
    await db('normal_behavior_templates').insert(source);
    assert.equal((await send('put',{notes:'legacy'},source.id)).code,200);
    assert.equal((await send('put',{enabled:false},source.id)).code,200);
    assert.equal((await send('put',{enabled:true},source.id)).code,400);
    assert.equal((await db('normal_behavior_templates').where({id:source.id}).first()).pattern,'ok|');
    assert.equal((await send('put',{pattern:'^ok$',enabled:true},source.id)).code,200);
    await send('delete',{},source.id);
    await settle();
  });
  await t.test('PG creation requires all sample fields in both regex engines and honors explicit regex',async()=>{
    const before = await db('normal_behavior_templates').select('id');
    const audits = await db('audit_log').select('id');
    for (const changes of [{pattern:'^other$'},{host_pattern:'^remote$'},{program_pattern:'^other$'}]) {
      const result = await send('post',{event_id,...changes,confirm_sample_mismatch:true});
      assert.deepEqual([result.code,result.value.code],[409,'sample_mismatch']);
    }
    // PostgreSQL dot matches LF, JavaScript dot does not.
    const multi = randomUUID();
    await db('events').insert({...sample,id:multi,message:'worker\n21'});
    const mismatch = await send('post',{event_id:multi,pattern:'^worker.21$'});
    assert.deepEqual([mismatch.code,mismatch.value.code],[409,'sample_mismatch']);
    assert.equal((await send('post',{event_id,pattern:'worker .*'})).code,409);
    assert.equal((await send('post',{event_id,pattern:'worker .*',pattern_format:'bogus'})).code,400);
    assert.deepEqual(await db('normal_behavior_templates').select('id'),before);
    assert.deepEqual(await db('audit_log').select('id'),audits);
    const legacy=await send('post',{event_id,pattern:'worker *'});
    assert.equal(legacy.value.pattern_regex,'^worker .*$');
    const regex=await send('post',{event_id,pattern:'worker .*',pattern_format:'regex'});
    assert.deepEqual([regex.code,regex.value.pattern_regex],[201,'worker .*']);
    const spaced=await send('post',{event_id,pattern:' 21',pattern_format:'regex'});
    assert.deepEqual([spaced.code,spaced.value.pattern_regex],[201,' 21']);
    const updated=await send('put',{pattern:'work.*21',pattern_format:'regex'},regex.value.id);
    assert.deepEqual([updated.code,updated.value.pattern_regex],[200,'work.*21']);
    for(const rule of [legacy,regex,spaced]) await send('delete',{},rule.value.id);
    await settle();
  });
  await t.test('concurrent creations and edits leave one active rule per identical scoped mask',async()=>{
    const body = {event_id,pattern:'^worker 21$',host_pattern:'^local$'};
    const pair = await Promise.all([send('post',body),send('post',{...body,notes:'ignored'})]);
    assert.deepEqual(pair.map(r=>r.code).sort(),[201,409]);
    assert.equal(pair.find(r=>r.code===409)?.value.code,'duplicate_rule');
    const rule=pair.find(r=>r.code===201)!.value;
    assert.equal((await db('audit_log').where({resource_id:rule.id})).length,1);
    const global = await send('post',{...body,system_id:null});
    assert.equal(global.code,201);
    assert.equal((await send('post',{...body,system_id:null})).value.code,'duplicate_rule');
    assert.equal((await send('put',{system_id:pgOwner},global.value.id)).value.code,'duplicate_rule');
    const a = await send('post',{...body,host_pattern:null});
    const b = await send('post',{...body,host_pattern:'^loc'});
    const edits=await Promise.all([a,b].map(r=>send('put',{host_pattern:'^lo'},r.value.id)));
    assert.deepEqual(edits.map(r=>r.code).sort(),[200,409]);
    assert.equal(edits.find(r=>r.code===409)?.value.code,'duplicate_rule');
    assert.equal((await send('put',{enabled:false},rule.id)).code,200);
    const replacement=await send('post',body);
    assert.equal(replacement.code,201);
    assert.equal((await send('put',{enabled:true},rule.id)).value.code,'duplicate_rule');
    assert.equal((await send('put',{notes:'still editable'},rule.id)).code,200);
    for(const id of [rule.id,global.value.id,a.value.id,b.value.id,replacement.value.id]) await send('delete',{},id);
    await settle();
  });
  await t.test('edits check stored sample, allow confirmation, protect concurrent changes and allow disabling',async()=>{
    const {value:rule}=await send('post',{event_id});
    assert.match(rule.version,/^[0-9a-f]{64}$/);
    assert.equal((await send('get',{})).value.find((r:any)=>r.id===rule.id).version,rule.version);
    const body={expected_version:rule.version,host_pattern:'^another$'};
    for (const update of [body,{pattern:'^other$'},{program_pattern:'^unexpected$'}]) {
      const result=await send('put',update,rule.id);
      assert.deepEqual([result.code,result.value.code],[409,'sample_mismatch']);
    }
    assert.equal((await db('audit_log').where({resource_id:rule.id})).length,1);
    const unversioned=await send('put',{host_pattern:body.host_pattern,confirm_sample_mismatch:true},rule.id);
    assert.deepEqual([unversioned.code,unversioned.value.code],[409,'stale_version']);
    const accepted=await send('put',{...body,confirm_sample_mismatch:true},rule.id);
    assert.equal(accepted.code,200);
    assert.notEqual(accepted.value.version,rule.version);
    assert.equal((await send('put',{...body,confirm_sample_mismatch:true},rule.id)).value.code,'stale_version');
    const concurrent=await Promise.all(['one','two'].map(notes=>send('put',{
      notes,expected_version:accepted.value.version,
    },rule.id)));
    assert.deepEqual(concurrent.map(r=>r.code).sort(),[200,409]);
    const disabled=await send('put',{enabled:false},rule.id);
    assert.equal(disabled.code,200);
    assert.equal((await send('put',{enabled:true},rule.id)).value.code,'sample_mismatch');
    assert.equal((await send('put',{enabled:true,confirm_sample_mismatch:true},rule.id)).value.code,'stale_version');
    const reactivated=await send('put',{
      enabled:true,confirm_sample_mismatch:true,expected_version:disabled.value.version,
    },rule.id);
    assert.deepEqual([reactivated.code,reactivated.value.enabled],[200,true]);
    await send('delete',{},rule.id);
    await settle();
  });
  await t.test('retention or ambiguous PG sample cannot silently authorize changed rules',async()=>{
    const id=randomUUID();
    const saved={...sample,id};
    await db('events').insert(saved);
    const {value:rule}=await send('post',{event_id:id});
    await db('events').insert({...saved,timestamp:'2026-01-01T12:01:00Z',host:'other'});
    const edit={pattern:'^worker.*$',pattern_format:'regex'};
    assert.equal((await send('put',edit,rule.id)).value.code,'sample_mismatch');
    await db('events').where({id}).del();
    assert.equal((await send('put',edit,rule.id)).value.code,'sample_mismatch');
    const noted=await send('put',{notes:'retained example'},rule.id);
    assert.equal(noted.code,200);
    const confirmed={...edit,confirm_sample_mismatch:true,expected_version:rule.version};
    assert.equal((await send('put',confirmed,rule.id)).value.code,'stale_version');
    assert.equal((await send('put',{...confirmed,expected_version:noted.value.version},rule.id)).code,200);
    assert.equal((await send('put',{enabled:false},rule.id)).code,200);
    assert.equal((await send('put',{enabled:true},rule.id)).value.code,'sample_mismatch');
    await send('delete',{},rule.id);
    await settle();
  });
  await t.test('versioned DELETE checks the current row, serializes with edits and audits only committed changes',async()=>{
    const remove=(id:string,expected_version:string)=>send('delete',{},id,true,{expected_version});
    const {value:rule}=await send('post',{event_id});
    const {value:updated}=await send('put',{notes:'another operator'},rule.id);
    const stale=await remove(rule.id,rule.version);
    assert.deepEqual([stale.code,stale.value.code],[409,'stale_version']);
    assert.equal((await db('normal_behavior_templates').where({id:rule.id}).first()).notes,'another operator');
    assert.equal((await remove(rule.id,updated.version)).code,204);
    assert.equal((await remove(rule.id,updated.version)).value.code,'stale_version');
    assert.equal((await send('delete',{},rule.id)).code,404);
    assert.equal((await db('audit_log').where({resource_id:rule.id})).length,3);

    const {value:fresh}=await send('post',{event_id});
    const [edit,del]=await Promise.all([
      send('put',{notes:'concurrent',expected_version:fresh.version},fresh.id),
      remove(fresh.id,fresh.version),
    ]);
    assert.equal((await db('audit_log').where({resource_id:fresh.id})).length,2);
    if (edit.code===200) {
      assert.deepEqual([del.code,del.value.code],[409,'stale_version']);
      assert.equal((await remove(fresh.id,edit.value.version)).code,204);
    } else {
      assert.deepEqual([edit.code,edit.value.code,del.code],[409,'stale_version',204]);
    }
    await settle();
  });
  await t.test('lock timeout rolls back without an audit or partial rule and allows retry',async()=>{
    const count=async(table:string)=>(await db(table).select('id')).length;
    const rules=await count('normal_behavior_templates'),audits=await count('audit_log');
    simulateLockTimeout=true;
    const busy=await send('post',{event_id});
    assert.deepEqual([busy.code,busy.value.code],[503,'rule_busy']);
    assert.equal(await count('normal_behavior_templates'),rules);
    assert.equal(await count('audit_log'),audits);
    const saved=await send('post',{event_id});
    assert.equal(saved.code,201);
    await send('delete',{},saved.value.id);
    await settle();
  });
  await t.test('legacy invalid rules can be annotated and disabled without validating or rewriting the masks',async()=>{
    for (const pattern of ['[','']) {
      const id=randomUUID();
      await db('normal_behavior_templates').insert({id,enabled:true,system_id:pgOwner,pattern,
        pattern_regex:pattern,original_message:'worker 21',host_pattern:'^local$'});
      const note=await send('put',{notes:'review',pattern,host_pattern:'^local$'},id);
      assert.deepEqual([note.code,note.value.pattern_regex,note.value.notes],[200,pattern,'review']);
      const off=await send('put',{enabled:false},id);
      assert.deepEqual([off.code,off.value.enabled],[200,false]);
      const enabled=await send('put',{enabled:true,expected_version:off.value.version,confirm_sample_mismatch:true},id);
      assert.equal(enabled.code,400);
      await send('delete',{},id);
      await settle();
    }
  });
  await t.test('existing duplicates stay editable and NULL and empty legacy filters have identical scope',async()=>{
    const first=randomUUID(),second=randomUUID();
    const mask={system_id:pgOwner,pattern:'^routine$'};
    const legacy={...mask,enabled:true,pattern_regex:mask.pattern,original_message:'routine'};
    await db('normal_behavior_templates').insert([
      {...legacy,id:first,host_pattern:'',program_pattern:null},
      {...legacy,id:second,host_pattern:null,program_pattern:''},
    ]);
    assert.equal((await send('post',mask)).value.code,'duplicate_rule');
    const noted=await send('put',{notes:'review'},first);
    assert.equal(noted.code,200);
    assert.equal(noted.value.host_pattern,'');
    const disabled=await send('put',{enabled:false},second);
    assert.equal(disabled.code,200);
    assert.equal((await send('post',mask)).value.code,'duplicate_rule');
    const enable={enabled:true,expected_version:disabled.value.version,confirm_sample_mismatch:true};
    assert.equal((await send('put',enable,second)).value.code,'duplicate_rule');
    assert.equal((await db('normal_behavior_templates').where({id:second}).first()).enabled,false);
    for(const id of [first,second]) await send('delete',{},id);
    await settle();
  });
  await t.test('inline ES checks source fields on creation and requires confirmation of unverifiable source-only edits',async()=>{
    const inline={system_id:esOwner,message:'external event',host:'gateway',program:'sidecar',
      pattern:'^external event$',pattern_format:'regex'};
    for(const invalid of [{host_pattern:'^remote$'},{program_pattern:'^local$'},{pattern:'^other$'}]) {
      const result=await send('post',{...inline,...invalid});
      assert.deepEqual([result.code,result.value.code],[409,'sample_mismatch']);
    }
    const absent={...inline,host:undefined,program:undefined};
    assert.equal((await send('post',{...absent,host_pattern:'^gateway$'})).value.code,'sample_mismatch');
    const missing=await send('post',{...absent,host_pattern:'^$',program_pattern:'^$'});
    assert.equal(missing.code,201);
    await send('delete',{},missing.value.id);
    const {value:rule}=await send('post',inline);
    assert.deepEqual([rule.original_event_id,rule.host_pattern,rule.program_pattern],[null,'^gateway$','^sidecar$']);
    for(const change of [{host_pattern:'^new$'},{program_pattern:'^new$'},{pattern:'^new$'},{system_id:otherOwner}]) {
      const blocked=await send('put',{...change,expected_version:rule.version},rule.id);
      assert.deepEqual([blocked.code,blocked.value.code],[409,'sample_mismatch']);
    }
    const edit=await send('put',{host_pattern:'^new$',expected_version:rule.version,confirm_sample_mismatch:true},rule.id);
    assert.deepEqual([edit.code,edit.value.host_pattern],[200,'^new$']);
    const disabled=await send('put',{enabled:false},rule.id);
    assert.equal((await send('put',{enabled:true},rule.id)).value.code,'sample_mismatch');
    const enabled=await send('put',{enabled:true,confirm_sample_mismatch:true,expected_version:disabled.value.version},rule.id);
    assert.equal(enabled.code,200);
    await send('delete',{},rule.id);
    await settle();
  });
  await t.test('PG NULL host and program are empty strings for both creation and edits',async()=>{
    const id=randomUUID();
    await db('events').insert({...sample,id,host:null,program:null});
    const input={event_id:id,host_pattern:'^$',program_pattern:'^$'};
    const {code,value:rule}=await send('post',input);
    assert.equal(code,201);
    for (const change of [{host_pattern:'^nonempty$'},{program_pattern:'^nonempty$'}]) {
      assert.equal((await send('post',{...input,...change})).value.code,'sample_mismatch');
      assert.equal((await send('put',change,rule.id)).value.code,'sample_mismatch');
    }
    assert.equal((await send('put',{host_pattern:null,program_pattern:null},rule.id)).code,200);
    await send('delete',{},rule.id);
    await settle();
  });
  const rejectBoth=async(body:unknown,status:number)=>{
    const count=async()=> (await db('normal_behavior_templates').select('id')).length;
    const before=await count();
    for (const method of ['preview','post']) {
      const response=await send(method,body);
      assert.equal(response.code,status,method+' '+JSON.stringify(body));
      assert.deepEqual(Object.keys(response.value),['error']);
    }
    assert.equal(await count(),before);
  };
  await t.test('an ES example with a UUID and identical message cannot inherit PG metadata',async()=>{
    await db('es_event_metadata').insert({system_id:esOwner,es_event_id:event_id});
    await rejectBoth({event_id,event_system_id:esOwner},404);
    await rejectBoth({event_id,system_id:esOwner},404);
    await rejectBoth({event_id},409);
    await rejectBoth({event_id,event_system_id:pgOwner,system_id:esOwner},400);
    const local=await send('preview',{event_id,event_system_id:pgOwner});
    assert.deepEqual([local.code,local.value.host,local.value.program],[200,'local','agent']);
    const inline={system_id:esOwner,message:sample.message,program:'remote'};
    const preview=await send('preview',inline);
    assert.equal(preview.code,200);
    assert.deepEqual([preview.value.host,preview.value.program],[null,'remote']);
    const rule=await send('post',{...inline,pattern:preview.value.suggested_pattern});
    assert.equal(rule.code,201);
    assert.deepEqual([rule.value.original_event_id,rule.value.host_pattern,rule.value.program_pattern],[null,null,'^remote$']);
    await settle();
    await db('es_event_metadata').del();
  });
  await t.test('scope is independent of the selected PG event for global and legacy requests',async()=>{
    await rejectBoth({event_id,event_system_id:otherOwner},404);
    await rejectBoth({event_id,system_id:otherOwner},404);
    for(const changed of [{host:'foreign'},{program:'unrelated'},{message:'older example'}])
      await rejectBoth({event_id,event_system_id:pgOwner,...changed},409);
    for(const body of [{event_id:'not-a-uuid'},{event_id,event_system_id:''},{event_id,system_id:42},
      {event_system_id:pgOwner,message:'inline',pattern:'^inline$'}]) await rejectBoth(body,400);
    const global=await send('post',{event_id,event_system_id:pgOwner,pattern:'^worker 21$'});
    assert.equal(global.code,201);
    assert.deepEqual([global.value.system_id,global.value.original_event_id],[null,event_id]);
    // The custom message now keeps exactly the same source defaults.
    assert.equal((await send('post',{event_id,system_id:null})).value.code,'duplicate_rule');
    await send('delete',{},global.value.id);
    const explicit=await send('post',{event_id,system_id:null});
    assert.equal(explicit.code,201);
    assert.equal(explicit.value.system_id,null);
    await settle();
  });
  await t.test('scope resolves distinct owners, duplicate IDs within one system veto even a previously valid preview',async()=>{
    const second={...sample,system_id:otherOwner,timestamp:'2026-01-01T12:00:01Z',host:'other'};
    await db('events').insert(second);
    await rejectBoth({event_id,system_id:null},409);
    assert.equal((await send('preview',{event_id,system_id:otherOwner})).value.host,'other');
    const selected={event_id,event_system_id:otherOwner,system_id:otherOwner};
    const preview=await send('preview',selected);
    assert.equal(preview.value.host,'other');
    const scoped=await send('post',selected);
    assert.deepEqual([scoped.value.system_id,scoped.value.host_pattern],[otherOwner,'^other$']);
    await settle();
    await db('events').insert({...second,timestamp:'2026-01-01T12:00:02Z'});
    await rejectBoth({...selected,pattern:preview.value.suggested_pattern},409);
    await db('monitored_systems').where({id:pgOwner}).update({event_source:'elasticsearch'});
    await rejectBoth({event_id,event_system_id:pgOwner},404);
  });
});
