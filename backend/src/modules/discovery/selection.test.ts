import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { runGroupingEngine } from './groupingEngine.js';
import { identify, coverage, commitSuggestion, canAutoAccept } from './selection.js';
import { registerSourceRoutes } from '../sources/routes.js';
import { registerSystemRoutes } from '../systems/routes.js';
import { registerDiscoveryRoutes } from './routes.js';
import { matchSource, invalidateSourceCache } from '../ingest/sourceMatch.js';

test('discovery only binds stable dimensions and respects all conditions of each branch', () => {
  const row = { host_pattern:'db.1', ip_pattern:'192.0.2.21', program_patterns:['321'] };
  assert.equal(identify(row, true), null);
  assert.equal(identify({ ...row, host_pattern:null, ip_pattern:null, program_patterns:['agent'] }, true), null);
  const a = identify(row, false)!;
  assert.deepEqual(a.selector, { host:'^db\\.1$', source_ip:'^192\\.0\\.2\\.21$' });
  assert.equal(canAutoAccept(a), true);
  assert.equal(canAutoAccept(identify({ ...row,ip_pattern:'127.0.0.1' },false)!), false);
  const b = identify({ ...row,program_patterns:['agent.v2'] },true)!;
  assert.equal(b.selector.program,'^agent\\.v2$');
  const rules = [{ selector:[{host:'^db\\.1$',program:'^other$'}, { source_ip:'^other$' }], priority:1 }];
  assert.equal(coverage(b,rules).covered,false);
  assert.equal(coverage(a,rules).overlap,true);
  assert.equal(coverage(a,[{selector:a.selector,priority:1}]).covered,true);
  const exact = (ip:string,pattern:string) => coverage(identify({ip_pattern:ip,program_patterns:[]},false)!,
    [{selector:{source_ip:pattern},priority:1}]).covered;
  assert.equal(exact('2001:db8::1','::1'),false);
  assert.equal(exact('2001:db8::1','^2001:0db8:0:0:0:0:0:1$'),true);
  assert.equal(exact('192.0.2.113','192.0.2.11'),false);
  assert.equal(exact('192.0.2.113','^192\\.0\\.2\\.'),true);
});

test('only a contradictory bound field rules out a possible route; unknown fields require review', () => {
  const candidate = { host_pattern: 'lab-gw', ip_pattern: '192.0.2.42', program_patterns: ['daemon'] };
  const allPrograms = identify(candidate, false)!;
  const oneProgram = identify(candidate, true)!;
  const check = (selector: unknown, identity = allPrograms) => coverage(identity, [{ selector, priority: 70 }]);
  const conflict = { covered: false, overlap: true, fallback: Infinity };
  const disjoint = { covered: false, overlap: false, fallback: Infinity };
  for (const field of ['severity', 'service', 'facility', 'program', 'message', 'custom_raw_field']) {
    assert.deepEqual(check({ [field]: '^alarm$' }), conflict, field);
    assert.deepEqual(check({ [field]: '^alarm$', host: '^other$' }), disjoint, field);
    assert.deepEqual(check({ [field]: '^alarm$', source_ip: '192.0.2.4' }), disjoint, field);
  }
  const rules = [{ host: '^another$' }, { program: '^other$', severity: '^error$' }];
  assert.deepEqual(check(rules), conflict);
  assert.deepEqual(check(rules, oneProgram), disjoint);
  assert.deepEqual(check(JSON.stringify([...rules, { facility: '^local6$' }]), oneProgram), conflict);
  assert.equal(check([...rules, { host: '^LAB-GW$', program: '^DAEMON$' }], oneProgram).covered, true);
  assert.deepEqual(check({ severity: '^error$', host: '.*' }), conflict);
  assert.deepEqual(check({ host: '', severity: '^error$' }), conflict);
  assert.deepEqual(check({}), disjoint);
  assert.deepEqual(check({ host: '' }), disjoint);
  assert.deepEqual(check('{broken'), disjoint);
  for (const pattern of ['.*', '^.*$', '.+', '^.+$']) {
    assert.deepEqual(check({ severity: pattern }), { ...disjoint, fallback: 70 });
  }
  // A legacy OR rule with a concrete branch is not marked catch-all by ingestion.
  const mixed = check([{ host: '.*' }, { severity: '^error$' }]);
  assert.equal(mixed.overlap, true);
  assert.equal(mixed.fallback, Infinity);
});

test('CRUD, grouping, auto-accept and merge route all use stable source identities', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { invalidateSourceCache(); await closeDb(); await pg.close(); });
  db.client.acquireConnection = async () => ({
    query({text,values}: any, cb: any) {
      pg.query(text,values).then((res: any) => cb(null, {
        ...res, command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:res.affectedRows,
      }),cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, name text, description text, event_source text DEFAULT 'postgresql',
      retention_days int, tz_name text,tz_offset_minutes int,es_config jsonb,es_connection_id uuid,created_at timestamptz,updated_at timestamptz);
    CREATE TABLE elasticsearch_connections(id uuid PRIMARY KEY);
    CREATE TABLE windows(id uuid,system_id uuid);
    CREATE TABLE window_scan_cursors(system_id uuid PRIMARY KEY);
    CREATE TABLE events(id uuid,system_id uuid);
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text);
    INSERT INTO elasticsearch_connections VALUES ('00000000-0000-0000-0000-000000000001');
    CREATE TABLE log_sources(id uuid PRIMARY KEY, system_id uuid,label text,selector jsonb,priority int,
      parse_profile text,created_at timestamptz,updated_at timestamptz);
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE audit_log(id uuid,actor text,action text,resource_type text,resource_id text,details jsonb,ip text,user_id text,session_id text);
    CREATE TABLE discovery_buffer(host text,source_ip text,program text,message_sample text,received_at timestamptz DEFAULT now());
    CREATE TABLE discovery_suggestions(id uuid DEFAULT gen_random_uuid(),group_key text UNIQUE,suggested_name text,host_pattern text,
      ip_pattern text,program_patterns jsonb, sample_messages jsonb,event_count int,first_seen_at timestamptz,last_seen_at timestamptz,
      status text,dismissed_until timestamptz,merge_target_id uuid,created_at timestamptz,updated_at timestamptz);
    INSERT INTO discovery_buffer(host,source_ip,program,message_sample) VALUES
      ('app','192.0.2.3','os','a'),('app','192.0.2.3','225','b'),
      ('app','192.0.2.4','daemon','c'), ('app','192.0.2.4','daemon','d');
  `);
  const handlers = new Map<string,Function>();
  const capture = (method: string) => (url: string, _opts: unknown, handler: Function) => handlers.set(method + url,handler);
  const app = { log:{info(){},debug(){}}, post:capture('POST'),put:capture('PUT'),get:capture('GET'),delete:capture('DELETE') } as any;
  await registerSystemRoutes(app);
  await registerSourceRoutes(app);
  await registerDiscoveryRoutes(app);
  async function call(route: string, body: any, id?: string) {
    let code = 200;
    const data = await handlers.get(route.replace(' ','/api/v1/'))!({ body,params:{id},ip:'127.0.0.1' },
      { code(c:number){code=c;return this;},send(data:unknown){return data;} });
    return { code, data };
  }
  assert.equal((await call('POST systems',{name:'Invalid',event_source:'elasticsearch'})).code,400);
  const system = (await call('POST systems',{name:'Example'})).data;
  assert.ok(system.id);
  assert.equal((await call('PUT systems/:id',{retention_days:0.5},system.id)).code,400);
  assert.equal((await call('PUT systems/:id',{name:'Renamed'},system.id)).data.name,'Renamed');
  const payload = {label:'OS',system_id:system.id,selector:{host:'^mail$'}};
  for (const selector of [{program:'^123$'},{host:''},[{host:'.*'},{host:'^db$'}],{' host':'a',host:'b'}]) {
    assert.equal((await call('POST sources',{ ...payload,selector })).code,400);
  }
  const source = (await call('POST sources',payload)).data;
  const find = (host:string,source_ip?:string,program?:string) => matchSource(db,{host,source_ip,program} as any);
  assert.equal((await find('mail'))?.system_id,system.id);
  for(const ip of ['[2001:db8::13]:514','tcp://[fe80::1%eth0]:5514','192.0.2.51:514','udp://192.0.2.51:514']){
    const selector=[{host:'^db$',source_ip:ip}];
    for (const res of [await call('POST sources',{...payload,selector}),
        await call('PUT sources/:id',{selector},source.id)]) {
      assert.equal(res.code,400);
      assert.match(res.data.error,/without a port/);
    }
  }
  assert.equal((await find('mail'))?.log_source_id,source.id);
  assert.equal((await call('PUT sources/:id',{selector:{source_ip:'[2001:db8::13]'}},source.id)).code,200);
  assert.equal((await find('mail','2001:db8::13'))?.system_id,system.id);
  assert.equal(await find('mail','2001:db8::514'),null);
  await call('PUT sources/:id',{selector:{host:'^web$'}},source.id);
  assert.equal(await find('mail'),null);
  assert.equal((await find('web'))?.system_id,system.id);
  await call('PUT discovery/config',{min_events_threshold:2,min_rate_per_hour:0,auto_accept:true});
  await runGroupingEngine(db);
  const matches = await Promise.all([find('app','192.0.2.3','711'),find('app','192.0.2.4','other')]);
  assert.ok(matches[0] && matches[1]);
  assert.notEqual(matches[0].system_id,matches[1].system_id);
  assert.equal(await find('app','192.0.2.30'),null);
  await runGroupingEngine(db);
  assert.equal((await db('monitored_systems')).length,3);
  assert.equal((await db('discovery_buffer')).length,4);
  assert.equal((await call('PUT discovery/config',{split_by_program:true})).code,400);
  await call('PUT discovery/config',{auto_accept:false,min_events_threshold:1});
  await pg.exec("INSERT INTO discovery_buffer(host,source_ip,program,message_sample) VALUES ('db','192.0.2.8','sql','x'),('db','192.0.2.8','job','y')");
  await runGroupingEngine(db);
  const pending = await db('discovery_suggestions').where({status:'pending'});
  assert.equal(pending.length,1);
  const row=pending[0];
  assert.deepEqual(row.program_patterns,['job','sql']);
  assert.deepEqual(row.sample_messages.sort(),['x','y']);
  const external = {event_source:'elasticsearch',es_connection_id:'00000000-0000-0000-0000-000000000001',
    es_config:{index_pattern:'test-*'}};
  const rejected = await call('PUT systems/:id',external,system.id);
  assert.equal(rejected.code,409);
  assert.match(rejected.data.error,/local log sources/i);
  assert.equal((await db('monitored_systems').where({id:system.id}).first()).event_source,'postgresql');
  assert.equal((await find('web'))?.system_id,system.id);
  const other = (await call('POST systems',{name:'Empty'})).data;
  assert.equal((await call('PUT systems/:id',external,other.id)).code,200);
  assert.equal((await call('POST sources',{...payload,system_id:other.id})).code,400);
  // Simulate a switch after the API pre-check but before the merge transaction.
  assert.equal(await commitSuggestion(db,row,identify(row,false)!,'stale',other.id),null);
  assert.equal((await db('discovery_suggestions').where({id:row.id}).first()).status,'pending');
  assert.equal((await db('log_sources').where({system_id:other.id})).length,0);
  // Legacy local rules on an external system must not steal events or
  // suppress the same suggestion when merging it into a local system.
  const stored = await db('log_sources').where({id:source.id}).first();
  await db('log_sources').insert({...stored,id:other.id,system_id:other.id,selector:identify(row,false)!.selector});
  invalidateSourceCache();
  assert.equal(await find('db','192.0.2.8','sql'),null);
  // A stale split must never convert a per-program match to an entire host.
  const acceptUrl = 'POST discovery/suggestions/:id/accept';
  const mergeUrl = 'POST discovery/suggestions/:id/merge';
  const savedIdentity = identify(row,false)!;
  await call('PUT discovery/config',{group_by_ip:false});
  const stale = {system_id:system.id,expected_split_by_program:true};
  assert.equal((await call(mergeUrl,stale,row.id)).code,409);
  assert.equal((await call(acceptUrl,stale,row.id)).code,409);
  assert.equal(await commitSuggestion(db,row,savedIdentity,'stale-config',system.id),null);
  assert.equal(await commitSuggestion(db,row,identify(row,false)!,'auto-disabled',undefined,true),null);
  assert.equal((await db('discovery_suggestions').where({id:row.id}).first()).status,'pending');
  assert.equal(await find('db','192.0.2.8','job'),null);
  await call('PUT discovery/config',{group_by_ip:true});
  const merged = await call('POST discovery/suggestions/:id/merge',{system_id:system.id},row.id);
  assert.equal(merged.code,200);
  await db('log_sources').where({system_id:other.id}).del();
  assert.equal((await call('PUT systems/:id',{event_source:'postgresql'},other.id)).code,200);
  assert.equal((await find('db','192.0.2.8','sql'))?.system_id,system.id);
  assert.equal((await find('db','192.0.2.8','job'))?.system_id,system.id);
  assert.equal((await find('db','192.0.2.8','new-service'))?.system_id,system.id);
  assert.equal(await commitSuggestion(db,row,identify(row,false)!,'duplicate'),null);
  await runGroupingEngine(db);
  assert.equal((await db('discovery_suggestions').where({status:'pending'})).length,0);
  await pg.exec(`
    CREATE TABLE effective_scores(system_id uuid);
    CREATE TABLE meta_results(window_id uuid);
    CREATE TABLE alert_history(system_id uuid);
    CREATE TABLE event_scores(event_id text);
    CREATE TABLE findings(system_id uuid);
    CREATE TABLE normal_behavior_templates(system_id uuid);
    CREATE TABLE message_templates(system_id uuid);
  `);
  // Warm the cache with both the manually created and merged source.
  assert.equal((await find('web'))?.system_id,system.id);
  assert.equal((await find('db','192.0.2.8','sql'))?.system_id,system.id);
  assert.equal((await call('DELETE systems/:id',undefined,system.id)).code,204);
  assert.equal(await find('web'),null);
  assert.equal(await find('db','192.0.2.8','sql'),null);
  assert.equal((await find('app','192.0.2.3','711'))?.system_id,matches[0].system_id);

  await t.test('twelve ordinary messages cannot move future errors to a new higher-priority source', async () => {
    const watch = await call('POST sources', {
      system_id: other.id, label: 'Error watch', priority: 70, selector: { severity: '^error$' },
    });
    assert.equal(watch.code, 201);
    const fields = { host: 'lab-gw', source_ip: '192.0.2.42', program: 'daemon' };
    const route = (severity: string, host = fields.host) => matchSource(db, { ...fields, severity, host } as any);
    assert.equal((await route('error'))?.log_source_id, watch.data.id);
    assert.equal(await route('info'), null);
    const config = await call('PUT discovery/config', {
      enabled: true, min_events_threshold: 10, min_rate_per_hour: 3, split_by_program: false, auto_accept: true,
    });
    assert.equal(config.code, 200);
    await db('discovery_buffer').insert(Array.from({ length: 12 }, (_, i) =>
      ({ ...fields, message_sample: 'ordinary ' + i })));
    const suggestion = () => db('discovery_suggestions').where({ host_pattern: fields.host }).first();
    const before = (await db('monitored_systems')).length;
    await runGroupingEngine(db);
    assert.equal((await route('error'))?.log_source_id, watch.data.id);
    assert.equal(await route('info'), null);
    const pending = await suggestion();
    assert.equal(pending.status, 'pending');
    assert.equal(pending.event_count, 12);
    // The transaction must re-check current rules even when the grouping pass
    // had already decided the candidate was safe.
    assert.equal(await commitSuggestion(db, pending, identify(pending, false)!, 'stale', undefined, true), null);
    assert.equal((await db('monitored_systems')).length, before);

    // Once the watch explicitly excludes this host, a genuine fallback is
    // the only constraint. Priority zero cannot be safely outranked.
    assert.equal((await call('PUT sources/:id', {
      priority: 1, selector: { severity: '^error$', host: '^other$' },
    }, watch.data.id)).code, 200);
    const fallback = await call('POST sources', {
      system_id: other.id, label: 'Fallback', priority: 0, selector: { host: '.*' },
    });
    assert.equal(fallback.code, 201);
    await runGroupingEngine(db);
    assert.equal((await suggestion()).status, 'pending');
    assert.equal((await route('info'))?.isCatchAll, true);
    assert.equal((await call('PUT sources/:id', { priority: 40 }, fallback.data.id)).code, 200);
    await runGroupingEngine(db);
    const accepted = await suggestion();
    assert.equal(accepted.status, 'accepted');
    assert.equal((await route('info'))?.system_id, accepted.merge_target_id);
    assert.equal((await db('log_sources').where({ system_id: accepted.merge_target_id }).first()).priority, 39);
    assert.equal((await route('error', 'other'))?.log_source_id, watch.data.id);
    assert.equal((await route('info', 'other'))?.log_source_id, fallback.data.id);
  });
  await t.test('misaligned PID headers, obsolete proposals, relays and prior decisions',async()=>{
    await call('PUT discovery/config',{auto_accept:false,min_events_threshold:1,min_rate_per_hour:0});
    await pg.exec(`
      TRUNCATE discovery_buffer,discovery_suggestions;
      INSERT INTO discovery_suggestions(group_key,host_pattern,status,event_count,last_seen_at) VALUES
        ('old','scheduler','pending',700,now()),('ancient','other','pending',20,now()-interval '1 year'),
        ('gone','optout','dismissed',200,now()),('kept','retained','accepted',20,now());
      INSERT INTO discovery_buffer(host,source_ip,program) VALUES
        ('node','192.0.2.51','scheduler'),('NODE','192.0.2.51','printer'),
        ('scheduler','192.0.2.51','123'),('printer','192.0.2.51','-'),
        ('192.0.2.51','192.0.2.51',NULL),('optout','192.0.2.52','scheduler'),
        ('north','192.0.2.53','syslog'),('south','192.0.2.53','syslog');
    `);
    const discover=async()=>{
      await runGroupingEngine(db);
      return (await db('discovery_suggestions').where({status:'pending'}));
    };
    const rows=await discover();
    assert.deepEqual(rows.map(r=>r.host_pattern.toLowerCase()).sort(),['node','north','south']);
    assert.deepEqual(rows.find(r=>r.ip_pattern==='192.0.2.51').program_patterns,['printer','scheduler']);
    assert.equal((await db('discovery_suggestions').where({status:'superseded'})).length,2);
    assert.equal((await db('discovery_suggestions').where({status:'dismissed'})).length,1);
    assert.equal((await db('discovery_suggestions').where({status:'accepted'})).length,1);
    assert.equal((await call('GET discovery/suggestions/count',{})).data.count,3);
    await db('discovery_suggestions').where({status:'pending'}).update({last_seen_at:db.raw("now()-interval '1 year'")});
    assert.equal((await call('GET discovery/suggestions/count',{})).data.count,0);
    await call('PUT discovery/config',{group_by_host:false});
    assert.equal((await discover()).length,0,'shared IP never merges relay hosts');
  });
});
