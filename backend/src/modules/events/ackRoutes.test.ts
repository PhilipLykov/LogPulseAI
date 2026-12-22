import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { PgEventSource } from '../../services/PgEventSource.js';
import { EsEventSource } from '../../services/EsEventSource.js';
import { closeAllEsClients, getEsClient } from '../../services/esClient.js';
import { registerScoresRoutes } from '../scores/routes.js';
import { registerDashboardRoutes } from '../dashboard/routes.js';
import { metaAnalyzeWindow } from '../pipeline/metaAnalyze.js';
import { registerEventRoutes } from './routes.js';
import { refreshReopenedScores } from './recalcQueue.js';

test('transactional ACK / undo through the event and grouped score handlers', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { await closeAllEsClients(); await closeDb(); await pg.close(); });
  const sql: string[] = [];
  let insertBeforeRefresh = false;
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      sql.push(text);
      const inject = insertBeforeRefresh && text.includes('WITH scoped AS');
      if (inject) insertBeforeRefresh = false;
      const before = inject ? pg.exec(`INSERT INTO events(system_id,id,message,timestamp)
        VALUES ('a','later','racing arrival',now()-interval '6 minutes')`) : Promise.resolve();
      before.then(() => pg.query(text, values)).then((res: any) => cb(null, {
        ...res, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE monitored_systems(id text PRIMARY KEY,event_source text,es_connection_id text,es_config jsonb);
    INSERT INTO monitored_systems VALUES ('a','postgres',NULL,NULL),('b','postgres',NULL,NULL),
      ('es','elasticsearch','local','{"index_pattern":"test-*","timestamp_field":"time","query_filter":{"term":{"tenant":"a"}}}');
    CREATE TABLE app_config(key text primary key,value jsonb);
    CREATE TABLE events(id text,system_id text,template_id text,message text,timestamp timestamptz,acknowledged_at timestamptz,
      scored_at timestamptz,program text,severity text,host text,service text,source_ip text,log_source_id text,facility text,connector_id uuid,received_at timestamptz);
    CREATE TABLE criteria(id int,slug text,name text);
    INSERT INTO criteria VALUES (1,'it_security','IT Security');
    CREATE TABLE normal_behavior_templates(id text,system_id text,enabled boolean,pattern text,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE es_event_metadata(system_id text,es_event_id text,template_id text,event_timestamp timestamptz,
      acknowledged_at timestamptz,scored_at timestamptz, PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text DEFAULT 'event',severity_label text,reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE audit_log(id text,actor text,action text,resource_type text,resource_id text,details jsonb,ip text,user_id text,session_id text);
    CREATE TABLE windows(id text PRIMARY KEY,system_id text,from_ts timestamptz,to_ts timestamptz,trigger text DEFAULT 'time');
    CREATE TABLE effective_scores(window_id text,system_id text,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz);
    INSERT INTO windows VALUES ('w','a',now()-interval '1 hour',now()-interval '1 minute','time');
    INSERT INTO effective_scores VALUES ('w','a',1,0.2,0.9,0.41,now());
    INSERT INTO events(system_id,id,template_id,message,timestamp,scored_at) VALUES
      ('a','first','g','same',now()-interval '5 minutes',now()),
      ('a','second','g','same',now()-interval '4 minutes',now()),
      ('a','g','other','different',now()-interval '3 minutes',now()),
      ('a','single',NULL,'single',now()-interval '2 minutes',now()),
      ('b','first','g','reused ID',now()-interval '4 minutes',now());
    INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('first',1,0.9),('second',1,0.6),('g',1,0.2),('single',1,0.1);
  `);
  const routes = new Map<string, (...args: any[]) => Promise<any>>();
  const app = {
    get(url: string, _: unknown, handler: any) { routes.set(url, handler); },
    post(url: string, _: unknown, handler: any) { routes.set(url, handler); },
    put() {}, log: { error() {} },
  };
  await registerEventRoutes(app as any);
  await registerScoresRoutes(app as any);
  const call = async (url: string, request: object, expected = 200) => {
    let status = 200;
    const response = await routes.get(url)!({ ip: '127.0.0.1', ...request }, {
      code(value: number) { status = value; return this; },
      send(body: unknown) { return body; },
    });
    assert.equal(status, expected, JSON.stringify(response));
    return response;
  };
  const post = (action: string, body: unknown, expected = 200) =>
    call('/api/v1/events/' + action, { body }, expected);
  const grouped = (show = false) => call('/api/v1/systems/:systemId/event-scores/grouped', {
    params: { systemId: 'a' }, query: { criterion_id: '1', show_acknowledged: String(show) },
  });
  const peak = async () => (await db('effective_scores').first()).max_event_score;
  const group = { system_id: 'a', group_key: 'g' };

  await t.test('a Mark OK neighbour cannot keep a ready ACK rescore and its delivery on hold', async () => {
    await pg.exec(`
      INSERT INTO events(system_id,id,message,timestamp,host,program) VALUES
        ('a','late-live','late fault',now()-interval '12 minutes','h','nginx'),
        ('a','late-ok','health 200',now()-interval '10 minutes','h','nginx');
      INSERT INTO normal_behavior_templates(id,system_id,enabled,pattern_regex,host_pattern,program_pattern)
        VALUES ('health','a',true,'^HEALTH 200$','^h$','^nginx$');
    `);
    const marker = () => db('app_config').where({key:'ack-recalc:a'}).first();
    const due = () => pg.exec("UPDATE app_config SET value=value || jsonb_build_object('due',now()) WHERE key='ack-recalc:a'");
    try {
      assert.equal((await post('acknowledge-group',group)).recalc_status,'pending_scoring');
      await pg.exec(`UPDATE events SET scored_at=now() WHERE id='late-live';
        INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('late-live',1,0.55);
        UPDATE normal_behavior_templates SET host_pattern='^other$' WHERE id='health'`);
      await refreshReopenedScores(db);
      assert.ok(await marker());
      assert.ok(Math.abs(await peak()-0.9)<1e-6);
      await pg.exec("UPDATE normal_behavior_templates SET host_pattern='^h$' WHERE id='health'");
      await due();
      await refreshReopenedScores(db);
      assert.ok(Math.abs(await peak()-0.55)<1e-6,JSON.stringify({max:await peak(),waiting:!!await marker()}));
      assert.equal(await marker(),undefined);
      assert.equal((await db('events').where({id:'late-ok'}).first()).scored_at,null);
    } finally {
      await pg.exec(`DELETE FROM events WHERE id IN ('late-live','late-ok');
        DELETE FROM event_scores WHERE event_id='late-live';
        DELETE FROM normal_behavior_templates WHERE id='health';
        DELETE FROM app_config WHERE key='ack-recalc:a'`);
      await post('unacknowledge-group',group);
      await db('audit_log').del();
    }
  });

  await t.test('a failed deferred update leaves a retry without a second ACK',async()=>{
    await pg.exec("INSERT INTO events(system_id,id,message,timestamp) VALUES ('a','new-late','late',now()-interval '4 minutes')");
    const marker=()=>db('app_config').where({key:'ack-recalc:a'}).first();
    try {
      assert.equal((await post('acknowledge-group',group)).recalc_status,'pending_scoring');
      const first=await marker();
      await pg.exec(`UPDATE events SET scored_at=now() WHERE id='new-late';
        ALTER TABLE effective_scores ADD CONSTRAINT fail_once CHECK (max_event_score>0.8) NOT VALID`);
      await assert.rejects(refreshReopenedScores(db),/fail_once/);
      assert.equal((await marker()).value.generation,first.value.generation);
      assert.ok(Math.abs(await peak()-0.9)<1e-6);
      await pg.exec(`ALTER TABLE effective_scores DROP CONSTRAINT fail_once;
        UPDATE app_config SET value=value || jsonb_build_object('due',now()) WHERE key='ack-recalc:a'`);
      await refreshReopenedScores(db);
      assert.equal(await marker(),undefined);
      assert.ok(Math.abs(await peak()-0.2)<1e-6);
      assert.equal((await db('audit_log')).length,1);
    } finally {
      await pg.exec(`ALTER TABLE effective_scores DROP CONSTRAINT IF EXISTS fail_once;
        DELETE FROM events WHERE id='new-late'; DELETE FROM app_config WHERE key='ack-recalc:a'`);
      await post('unacknowledge-group',group);
      await db('audit_log').del();
    }
  });

  for (const undo of [false,true]) await t.test('a late neighbour defers the exact published owner, undo='+undo, async () => {
    if (undo) await post('acknowledge-group',group);
    await pg.exec(`
      INSERT INTO windows SELECT 'other','b',from_ts,to_ts,'time' FROM windows WHERE id='w';
      INSERT INTO windows VALUES ('old','a',now()-interval '5 hours',now()-interval '4 hours','time');
      INSERT INTO effective_scores VALUES ('other','b',1,0.2,0.3,0.2,now()),('old','a',1,0.2,0.5,0.2,now());
      INSERT INTO events(system_id,id,message,timestamp) VALUES
        ('a','late','one late arrival',now()-interval '3 minutes'),
        ('a','unrelated','different group',now()-interval '270 minutes'),
        ('b','other-late','other owner',now()-interval '3 minutes');
    `);
    const records = () => db('app_config').where('key','like','ack-recalc:%');
    const max = async () => (await db('effective_scores').where({window_id:'w'}).first()).max_event_score;
    const n = sql.length;
    try {
      const result = await post(undo?'unacknowledge-group':'acknowledge-group',group);
      const waiting = await records();
      const before = await max();
      await pg.exec("UPDATE events SET scored_at=now() WHERE id='late'");
      await refreshReopenedScores(db);
      assert.ok(Math.abs(await max()-(undo?0.9:0.2))<1e-6,
        JSON.stringify({status:result.recalc_status,before,after:await max(),waiting}));
      assert.ok(Math.abs(before-(undo?0.2:0.9))<1e-6);
      assert.equal(result.recalc_status,'pending_scoring');
      assert.deepEqual(waiting.map(r=>r.key),['ack-recalc:a']);
      assert.equal(waiting[0].value.lo,waiting[0].value.hi);
      assert.equal((await records()).length,0);
      assert.ok(!sql.slice(n).some(q=>/analysis_jobs|alert_state|alert_outbox|meta_results|ack-refresh:/.test(q)));
    } finally {
      await pg.exec(`DELETE FROM events WHERE id IN ('late','unrelated','other-late');
        DELETE FROM effective_scores WHERE window_id IN ('other','old');
        DELETE FROM windows WHERE id IN ('other','old');
        DELETE FROM app_config WHERE key LIKE 'ack-recalc:%';`);
      if (!undo) await post('unacknowledge-group',group);
      await db('audit_log').del();
    }
  });

  await t.test('global PG range and an ES group enqueue only their own pending windows', async () => {
    const stamp = (await db('events').where({system_id:'a',id:'first'}).first()).timestamp.getTime();
    const selection = {from:new Date(stamp-3000).toISOString(),to:new Date(stamp+3000).toISOString()};
    const external = {system_id:'es',group_key:'remote'};
    const jobs = async () => (await db('app_config').where('key','like','ack-recalc:%')).map(r=>r.key).sort();
    await pg.exec(`
      INSERT INTO windows SELECT 'other','b',from_ts,to_ts,'time' FROM windows WHERE id='w';
      INSERT INTO windows SELECT 'external','es',from_ts,to_ts,'time' FROM windows WHERE id='w';
      INSERT INTO effective_scores VALUES ('other','b',1,0.2,0.3,0.2,now()),('external','es',1,0.2,0.9,0.4,now());
      INSERT INTO events(system_id,id,message,timestamp) VALUES
        ('a','late','late arrival',now()-interval '3 minutes'),
        ('b','other-late','other owner',now()-interval '3 minutes');
      INSERT INTO events(system_id,id,message,timestamp,acknowledged_at)
        SELECT 'b','previous','old ACK in range',timestamp,now()-interval '1 minute'
        FROM events WHERE id='first' AND system_id='a';
      INSERT INTO es_event_metadata VALUES ('es','remote','remote',now()-interval '5 minutes',NULL,now()),
        ('es','remote-late',NULL,now()-interval '3 minutes',NULL,NULL);
      INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('remote',1,0.9);
    `);
    try {
      const ack = await post('acknowledge',selection);
      assert.equal(ack.acknowledged,1);
      assert.equal(ack.recalc_status,'pending_scoring');
      assert.deepEqual(await jobs(),['ack-recalc:a']);
      assert.equal((await post('acknowledge-group',external)).recalc_status,'pending_scoring');
      assert.deepEqual(await jobs(),['ack-recalc:a','ack-recalc:es']);
      // A still waits, but the next scan can finish ES independently.
      await pg.exec("UPDATE es_event_metadata SET scored_at=now() WHERE es_event_id='remote-late'");
      await refreshReopenedScores(db);
      await refreshReopenedScores(db);
      assert.deepEqual(await jobs(),['ack-recalc:a']);
      assert.equal((await db('effective_scores').where({window_id:'external'}).first()).max_event_score,0);
      await pg.exec("UPDATE events SET scored_at=now() WHERE id='late'; UPDATE app_config SET value=value || jsonb_build_object('due',now()) WHERE key='ack-recalc:a'");
      await refreshReopenedScores(db);
      assert.deepEqual(await jobs(),[]);
      assert.ok(Math.abs((await db('effective_scores').where({window_id:'w'}).first()).max_event_score-0.6)<1e-6);
    } finally {
      await pg.exec(`DELETE FROM events WHERE id IN ('late','other-late','previous');
        DELETE FROM es_event_metadata WHERE es_event_id IN ('remote','remote-late');
        DELETE FROM event_scores WHERE event_id='remote';
        DELETE FROM effective_scores WHERE window_id IN ('other','external');
        DELETE FROM windows WHERE id IN ('other','external');
        DELETE FROM app_config WHERE key LIKE 'ack-recalc:%';`);
      await post('unacknowledge',selection);
      await db('audit_log').del();
    }
  });

  await t.test('late arrival between the scheduler probe and the refresh cannot consume the retry', async () => {
    await pg.exec(`INSERT INTO app_config VALUES ('ack-recalc:a',jsonb_build_object(
      'lo',now()-interval '5 minutes','hi',now()-interval '5 minutes','generation','before','due',now()))`);
    try {
      insertBeforeRefresh = true;
      await refreshReopenedScores(db);
      assert.equal(insertBeforeRefresh,false);
      const record = () => db('app_config').where({key:'ack-recalc:a'}).first();
      assert.ok(await record());
      await pg.exec(`UPDATE events SET scored_at=now() WHERE id='later';
        INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('later',1,0.98);
        UPDATE app_config SET value=value || jsonb_build_object('due',now()) WHERE key='ack-recalc:a';`);
      await refreshReopenedScores(db);
      assert.equal(await record(),undefined);
      assert.ok(Math.abs(await peak()-0.98)<1e-6);
    } finally {
      insertBeforeRefresh = false;
      await pg.exec(`DELETE FROM events WHERE id='later'; DELETE FROM event_scores WHERE event_id='later';
        UPDATE effective_scores SET max_event_score=0.9,effective_value=0.41 WHERE window_id='w';
        DELETE FROM app_config WHERE key='ack-recalc:a';`);
    }
  });

  await t.test('an internal exclusion record never becomes an API criterion or reason code', async () => {
    const endpoint='/api/v1/events/:eventId/scores';
    await db('event_scores').insert(['skipped','first'].map(event_id=>({
      event_id, criterion_id:1, score_type:'normal_skip_v1', score:0, reason_codes:JSON.stringify(['pg','a',1]),
    })));
    assert.deepEqual(await call(endpoint,{params:{eventId:'skipped'}},404),{error:'No scores found for this event'});
    const available=await call(endpoint,{params:{eventId:'first'}});
    assert.deepEqual(available.map((s:any)=>[s.score_type,s.score,s.reason_codes]),[['event',0.9,null]]);
    // Keep fixture cleanup out of the captured application SQL below.
    await pg.exec("DELETE FROM event_scores WHERE score_type='normal_skip_v1'");
  });

  await t.test('bad input and unknown systems never expand a mutation', async () => {
    for (const body of [null, [], { system_id: '' }, { system_id: null }, { system_id: false },
      { systemId: 'a' }, { group_key: 'g' }, { from: 0 }, { from: '2026-02-01', to: '2026-01-01' }]) {
      await post('acknowledge', body, 400);
    }
    await post('acknowledge-group', { system_id: 'a', group_key: ' ' }, 400);
    await post('acknowledge-group', { ...group, from: '2026-01-01' }, 400);
    await post('acknowledge', { system_id: 'missing' }, 404);
    await post('unacknowledge-group', { ...group, system_id: 'missing' }, 404);
    assert.equal((await db('events').whereNotNull('acknowledged_at')).length, 0);
  });

  await t.test('relative ACK uses the server clock, one owner and audited boundaries', async () => {
    const select = { system_id:'clock', period_hours:1 };
    for (const hours of [null,0,-1,'1',true,2,169]) {
      await post('acknowledge',{...select,period_hours:hours},400);
    }
    await post('acknowledge',{period_hours:1},400);
    await post('acknowledge',{...select,from:'2025-01-01'},400);
    await post('unacknowledge',{...select,to:'2025-01-01'},400);
    await post('acknowledge-group',{...select,group_key:'g'},400);
    await db('monitored_systems').insert({id:'clock',event_source:'postgresql'});
    const now = Date.now();
    await db('events').insert([10,80,1500,12000,-1].map(age=>({
      id:'clock'+age,system_id:'clock',timestamp:new Date(now-age*60_000),scored_at:new Date(now),
    })));
    for (const [period_hours,count] of [[1,1],[24,2],[168,3]]) {
      const input = {...select,period_hours};
      assert.equal((await post('acknowledge',input)).acknowledged,count);
      assert.equal((await db('events').where({system_id:'clock'}).whereNotNull('acknowledged_at')).length,count);
      assert.ok((await db('events').where({id:'clock10'}).first()).acknowledged_at);
      assert.equal((await db('events').where({id:'clock-1'}).first()).acknowledged_at,null);
      const row = await db('audit_log').where({action:'event_acknowledge'}).first('details');
      assert.equal(Date.parse(row.details.to)-Date.parse(row.details.from),period_hours*3600000);
      assert.ok(Date.parse(row.details.to)>=now && Date.parse(row.details.to)<=Date.now());
      assert.equal((await post('unacknowledge',input)).unacknowledged,count);
      await db('audit_log').whereRaw("details->>'system_id'='clock'").del();
    }
    await db('events').where({system_id:'clock'}).del();
    await db('monitored_systems').where({id:'clock'}).del();
  });

  await t.test('GET group key is reversible, including ID/template collisions and singletons', async () => {
    const before = await grouped();
    assert.equal(before.find((g: any) => g.group_key === 'g').occurrence_count, 2);
    assert.equal((await post('acknowledge-group', group)).acknowledged, 2);
    assert.equal((await post('acknowledge-group', group)).acknowledged, 0);
    assert.equal((await grouped()).some((g: any) => g.group_key === 'g'), false);
    const row = (await grouped(true)).find((g: any) => g.group_key === 'g');
    assert.equal(row.acknowledged, true);
    assert.equal(row.occurrence_count, 2);
    assert.equal((await db('events').where({ system_id: 'b' }).first()).acknowledged_at, null);
    assert.equal((await db('events').where({ id: 'g' }).first()).acknowledged_at, null);
    assert.ok(Math.abs(await peak() - 0.2) < 1e-6);
    const result = await post('unacknowledge-group', { ...group, group_key: row.group_key });
    assert.equal(result.unacknowledged, 2);
    assert.equal(result.recalc_status, 'completed');
    assert.equal(result.pending_scoring, 0);
    assert.equal((await post('unacknowledge-group', group)).unacknowledged, 0);
    assert.ok(Math.abs(await peak() - 0.9) < 1e-6);
    assert.deepEqual(await grouped(), before);
    assert.equal((await db('audit_log')).length, 2);
    assert.equal((await post('acknowledge-group', { ...group, group_key: 'single' })).acknowledged, 1);
    assert.equal((await post('unacknowledge-group', { ...group, group_key: 'single' })).unacknowledged, 1);
  });

  await t.test('range predicates apply to the update itself, even for reused IDs', async () => {
    const selector = { system_id: 'a', from: '2026-01-01', to: '2026-01-02' };
    await pg.exec(`INSERT INTO events(system_id,id,timestamp,scored_at) VALUES
      ('a','first','2026-01-01',now()),('a','first','2026-01-03',now()),('b','first','2026-01-02',now())`);
    assert.equal((await post('acknowledge', selector)).acknowledged, 1);
    assert.equal((await db('events').whereNotNull('acknowledged_at')).length, 1);
    assert.equal((await post('unacknowledge', selector)).unacknowledged, 1);
    const pgSource = new PgEventSource(db);
    assert.equal(await pgSource.acknowledgeEvents(selector), 1);
    assert.equal(await pgSource.unacknowledgeEvents(selector), 1);
    assert.equal((await db('event_scores')).length, 4);
  });

  await t.test('undo of a legacy destructive ACK reopens missing scores, explaining the seven-day boundary', async () => {
    await pg.exec(`INSERT INTO events(system_id,id,template_id,timestamp,acknowledged_at,scored_at) VALUES
      ('a','without','past',now()-interval '9 minutes',now(),now()),
      ('a','expired','past',now()-interval '10 days',now(),now()),
      ('a','pending','past',now()-interval '8 minutes',now(),NULL)`);
    const result = await post('unacknowledge-group', { ...group, group_key: 'past' });
    assert.equal(result.recalc_status, 'pending_scoring');
    assert.equal(result.pending_scoring, 3);
    assert.equal(result.outside_scoring_horizon, 1);
    const pending = await new PgEventSource(db).getUnscoredEvents('a', 10);
    assert.deepEqual(pending.map(e => e.id).sort(), ['pending', 'without']);
  });

  await t.test('revisit only published automatic windows after the last score commits', async () => {
    const record = () => db('app_config').where({ key: 'ack-recalc:a' }).first();
    const due = () => pg.exec("UPDATE app_config SET value=value || jsonb_build_object('due',now()) WHERE key='ack-recalc:a'");
    assert.ok(await record());
    const n = sql.length;
    await pg.exec(`
      INSERT INTO windows SELECT 'manual',system_id,from_ts,to_ts,'manual' FROM windows WHERE id='w';
      INSERT INTO effective_scores VALUES ('manual','a',1,0.2,0.1,0.1,now());
      UPDATE events SET scored_at=now() WHERE id='without';
      INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('without',1,0.99);
    `);
    // Partial progress must not publish the first score or consume the job.
    await refreshReopenedScores(db);
    assert.ok(await record());
    assert.ok(!sql.slice(n).some(q => q.includes('UPDATE effective_scores')));
    await pg.exec("UPDATE events SET scored_at=now() WHERE id='pending'");
    await due();
    // Simulate another generation committed before cleanup of this one.
    await pg.exec(`
      CREATE FUNCTION simulate_next_undo() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE app_config SET value=value || '{"generation":"next"}'::jsonb WHERE key='ack-recalc:a';
        RETURN NEW;
      END $$;
      CREATE TRIGGER replace_generation AFTER UPDATE ON effective_scores FOR EACH ROW EXECUTE FUNCTION simulate_next_undo();
    `);
    await refreshReopenedScores(db);
    assert.equal((await record()).value.generation, 'next');
    assert.ok(Math.abs((await db('effective_scores').where({ window_id: 'w' }).first()).max_event_score - 0.99) < 1e-6);
    assert.ok(Math.abs((await db('effective_scores').where({ window_id: 'manual' }).first()).max_event_score - 0.1) < 1e-6);
    await due();
    await refreshReopenedScores(db);
    assert.equal(await record(), undefined);
    assert.ok(!sql.slice(n).some(q => /analysis_jobs|alert_state|alert_outbox|meta_results/.test(q)));
  });

  await t.test('a rejected audit write rolls back all changes and skips recalculation', async () => {
    await pg.exec("ALTER TABLE audit_log ADD CONSTRAINT reject_write CHECK (action IS NULL) NOT VALID");
    const n = sql.length;
    await post('acknowledge-group', group, 500);
    assert.equal((await db('events').whereNotNull('acknowledged_at')).length, 0);
    assert.ok(!sql.slice(n).some(q => q.includes('UPDATE effective_scores')));
    await pg.exec('ALTER TABLE audit_log DROP CONSTRAINT reject_write');
  });

  await t.test('a failed score refresh does not undo an already committed ACK', async () => {
    await pg.exec('ALTER TABLE effective_scores RENAME TO disabled_scores');
    try {
      const res = await post('acknowledge-group', group);
      assert.equal(res.acknowledged, 2);
      assert.equal(res.recalc_status, 'failed');
      assert.equal((await db('events').whereNotNull('acknowledged_at')).length, 2);
    } finally {
      await pg.exec('ALTER TABLE disabled_scores RENAME TO effective_scores');
    }
    assert.equal((await post('unacknowledge-group', group)).unacknowledged, 2);
  });

  await t.test('ES group only changes matching metadata. Failed range page leaves no partial ACK', async t => {
    await pg.exec(`
      CREATE TABLE elasticsearch_connections(id text,name text,url text,auth_type text);
      INSERT INTO elasticsearch_connections VALUES ('local','mock','https://test.invalid','none');
      INSERT INTO es_event_metadata VALUES ('es','first','template',now(),NULL,now()),('other','first','template',now(),NULL,now());
    `);
    const selector = { system_id: 'es', group_key: 'template' };
    assert.equal((await post('acknowledge-group', selector)).acknowledged, 1);
    assert.equal((await db('es_event_metadata').where({ system_id: 'other' }).first()).acknowledged_at, null);
    assert.equal((await post('unacknowledge-group', selector)).pending_scoring, 0);
    const client = await getEsClient('local', db);
    const page = (ids: string[]) => ({ _shards: { failed: 0 }, _scroll_id: 'test', timed_out: false,
      hits: { hits: ids.map(id => ({ _id: id, fields: { time: ['2026-01-01T00:00:00Z'] } })) } });
    let fail = true, cleared = 0;
    t.mock.method(client, 'search', async (params: any) => {
      assert.equal(params.index, 'test-*');
      assert.deepEqual(params.query.bool.filter[0], { term: { tenant: 'a' } });
      assert.equal(params._source, false);
      return page(['doc']);
    });
    t.mock.method(client, 'scroll', async () => {
      if (fail) throw new Error('page error');
      return page([]);
    });
    t.mock.method(client, 'clearScroll', async () => { cleared++; });
    const range = { system_id: 'es', to: '2026-01-02' };
    await post('acknowledge', range, 500);
    assert.equal((await db('es_event_metadata').where({ es_event_id: 'doc' })).length, 0);
    fail = false;
    assert.equal((await post('acknowledge', range)).acknowledged, 1);
    assert.equal((await post('acknowledge', range)).acknowledged, 0);
    assert.equal((await post('unacknowledge', range)).unacknowledged, 1);
    const source = new EsEventSource('es', 'local',
      { index_pattern: 'test-*', timestamp_field: 'time', query_filter: { term: { tenant: 'a' } } }, db);
    await assert.rejects(source.acknowledgeEvents({ ...range, system_id: 'other' }), /mismatch/);
    assert.equal(await source.acknowledgeEvents(range), 1);
    assert.equal(await source.unacknowledgeEvents(range), 1);
    assert.equal(cleared, 6);
    // This previously selected ES mapping may no longer be the active owner.
    const old = await db('monitored_systems').where({id:'es'}).first();
    try {
      await db('monitored_systems').where({id:'es'}).update({event_source:'postgresql'});
      await assert.rejects(source.acknowledgeEvents(range), /source changed/);
      await db('monitored_systems').where({id:'es'}).update({event_source:'elasticsearch',es_config:{index_pattern:'other-*'}});
      await assert.rejects(source.acknowledgeEvents(range), /source changed/);
      assert.equal((await db('es_event_metadata').where({es_event_id:'doc'}).first()).acknowledged_at,null);
    } finally {
      await db('monitored_systems').where({id:'es'}).update({event_source:old.event_source,es_config:old.es_config});
    }
    assert.equal(cleared, 8);
    assert.ok(!sql.some(q => /DELETE FROM "?(?:event_scores|findings)/i.test(q)));
  });

  await t.test('undo after an ACK-only analysis exposes active maxima without creating a scheduled assessment', async () => {
    await registerDashboardRoutes(app as any);
    await pg.exec(`
      ALTER TABLE monitored_systems ADD COLUMN name text;
      ALTER TABLE windows ADD COLUMN created_at timestamptz DEFAULT now();
      DELETE FROM monitored_systems WHERE id='es';
      INSERT INTO monitored_systems(id,name,event_source) VALUES('r','Report','postgresql');
      CREATE TABLE log_sources(id text,system_id text,label text);
      CREATE TABLE findings(id text,system_id text,status text,severity text,meta_result_id text);
      CREATE TABLE meta_results(id text,window_id text,meta_scores jsonb,analysis_confidence real,summary text,
        findings jsonb,recommended_action text,key_event_ids jsonb);
      INSERT INTO windows(id,system_id,from_ts,to_ts) VALUES('scheduled','r',now()-interval '1 hour',now()-interval '5 minutes');
      INSERT INTO events(system_id,id,template_id,message,timestamp,scored_at) VALUES
        ('r','outage','t','Failed to start service',now()-interval '10 minutes',now()),
        ('r','end','x','Next window', (SELECT to_ts FROM windows WHERE id='scheduled'),now()),
        ('r','background','u','routine',now()-interval '11 minutes',now());
      INSERT INTO event_scores(event_id,criterion_id,score) VALUES('outage',6,0.9),('end',6,1),('background',1,1);
      INSERT INTO normal_behavior_templates(id,system_id,enabled,pattern,pattern_regex) VALUES('r','r',true,'routine','^routine$');
    `);
    const card = async () => (await call('/api/v1/dashboard/systems', {})).find((s: any) => s.id === 'r');
    const sel = { system_id:'r',group_key:'t' };
    assert.equal((await post('acknowledge-group', sel)).acknowledged,1);
    assert.deepEqual(await metaAnalyzeWindow(db, {} as any,'scheduled'),{active:0});
    const original = await db('meta_results').where({window_id:'scheduled'}).first();
    assert.deepEqual(original.meta_scores,{});
    assert.equal((await card()).score_status,'no_data');
    assert.equal((await post('unacknowledge-group', sel)).recalc_status,'completed');
    const recalc = await call('/api/v1/systems/:systemId/recalculate-scores',{params:{systemId:'r'}});
    assert.equal(recalc.updated_rows,0);
    const current=await card();
    assert.equal(current.score_status,'provisional');
    assert.equal(current.event_only,true);
    assert.equal(Object.keys(current.scores).length,6);
    assert.equal(current.scores.it_security.effective,0);
    assert.equal(current.scores.operational_risk.meta,null);
    assert.ok(Math.abs(current.scores.operational_risk.effective-0.9)<1e-6);
    assert.deepEqual(current.peak_scores,{});
    await db('events').where({id:'outage'}).update({scored_at:null});
    assert.equal((await card()).score_status,'pending');
    await db('events').where({id:'outage'}).update({scored_at:db.fn.now()});
    await db('event_scores').where({event_id:'outage'}).delete();
    const zero=await card();
    assert.equal(zero.scores.operational_risk.effective,0);
    assert.equal(zero.event_only,true);
    assert.deepEqual(await db('meta_results').where({window_id:'scheduled'}).first(),original);
    assert.equal((await db('effective_scores').where({window_id:'scheduled'})).length,0);
    await db('meta_results').where({window_id:'scheduled'}).delete();
    const scheduled=await card();
    assert.equal(scheduled.score_status,'provisional');
    assert.equal(scheduled.event_only,undefined);
    assert.equal(scheduled.scores.it_security.effective,0);
  });
});
