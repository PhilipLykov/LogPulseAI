import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { closeDb, getDb } from '../../db/index.js';
import { registerScoresRoutes } from './routes.js';
import { registerDashboardRoutes } from '../dashboard/routes.js';
import { EsEventSource } from '../../services/EsEventSource.js';

test('system scores use the latest automatic interval and match dashboard state', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { await closeDb(); await pg.close(); });
  let queries = 0;
  db.client.acquireConnection = async () => ({
    query({text, values}: any, cb: any) {
      queries++;
      pg.query(text, values).then(result => cb(null, {
        ...result, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: result.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE app_config(key text, value jsonb);
    CREATE TABLE monitored_systems(id text PRIMARY KEY, name text, event_source text);
    INSERT INTO monitored_systems VALUES ('a','A','postgresql'),('b','B','postgresql');
    CREATE TABLE log_sources(id text, system_id text);
    CREATE TABLE findings(system_id text, status text, severity text,meta_result_id text);
    CREATE TABLE windows(id text PRIMARY KEY, system_id text, from_ts timestamptz, to_ts timestamptz,
      trigger text, created_at timestamptz DEFAULT now());
    INSERT INTO windows(id,system_id,from_ts,to_ts,trigger)
      SELECT n::text,'a',now()-(6-n)*interval '1 hour',now()-(5-n)*interval '1 hour',
        CASE WHEN n=4 THEN 'manual' ELSE 'time' END FROM generate_series(1,4) n;
    INSERT INTO windows(id,system_id,from_ts,to_ts,trigger)
      VALUES ('manual','b',now()-interval '1 day',now(),'manual'),('future','a',now(),now()+interval '1 hour','time');
    CREATE TABLE events(id text, system_id text, timestamp timestamptz, scored_at timestamptz, acknowledged_at timestamptz);
    INSERT INTO events SELECT 'current','a',from_ts,NULL::timestamptz,NULL::timestamptz FROM windows WHERE id='3';
    INSERT INTO events SELECT 'edge','a',to_ts,NULL::timestamptz,NULL::timestamptz FROM windows WHERE id='3';
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text,reason_codes jsonb,created_at timestamptz DEFAULT now());
    INSERT INTO event_scores VALUES ('edge',1,1,'event'),('current',1,0.25,'event'),('current',1,1,'other');
    CREATE TABLE effective_scores(window_id text,system_id text,criterion_id int,
      meta_score real,max_event_score real,effective_value real);
    INSERT INTO effective_scores VALUES ('1','a',1,0.5,1,0.75),('2','a',2,1,1,1),
      ('4','a',1,1,1,1),('manual','b',1,1,1,1),('future','a',1,1,1,1),('2','b',1,1,1,1);
    ALTER TABLE events ADD COLUMN message text, ADD COLUMN host text, ADD COLUMN program text;
    CREATE TABLE normal_behavior_templates(system_id text,enabled boolean,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE meta_results(window_id text,meta_scores jsonb DEFAULT '{"it_security":0}');
    ALTER TABLE meta_results ADD COLUMN id text;
    INSERT INTO meta_results VALUES ('1'),('2'),('4');
    UPDATE meta_results SET id='m'||window_id;
    INSERT INTO findings VALUES ('a','open','high','m1'),('a','open','medium','m4'),
      ('a','acknowledged','critical','m3'),('a','resolved','low','m3'),('b','open','critical','m3');
  `);
  const routes = new Map<string, (q?:object) => Promise<any[]>>();
  const fake = {
    get(path: string, _: unknown, handler:any) {
      routes.set(path,(query={})=>handler({query},{send:(r:any)=>r}));
    }, post() {}, put() {},
  };
  await registerScoresRoutes(fake as any);
  await registerDashboardRoutes(fake as any);
  const api = routes.get('/api/v1/scores/systems')!;
  await db('app_config').insert({key:'dashboard_config', value:{
    score_display_window_days:30, reeval_window_days:2, reeval_max_events:350, unrelated:true,
  }});
  const [operatorCard] = await routes.get('/api/v1/dashboard/systems')!();
  assert.deepEqual(operatorCard.active_findings,
    {total:2,high:1,medium:1,low:0,info:0,critical:0,opened_in_window:0});
  assert.equal(operatorCard.score_display_window_days,30);
  assert.equal(operatorCard.reeval_window_days,2);
  assert.ok(!('unrelated' in operatorCard) && !('reeval_max_events' in operatorCard));
  await db('app_config').where({key:'dashboard_config'}).del();
  async function check(status:string) {
    queries = 0;
    const scores = await api();
    assert.equal(queries,1);
    assert.equal(scores.length,1);
    const result = scores[0];
    const [card] = await routes.get('/api/v1/dashboard/systems')!();
    assert.equal(result.system_id,card.id);
    assert.equal(result.window_id,'3');
    assert.equal(result.window_id,card.latest_window.id);
    assert.equal(result.score_status,status);
    assert.equal(result.score_status,card.score_status);
    assert.equal(result.event_only,card.event_only);
    assert.deepEqual(result.scores,card.scores);
    assert.deepEqual(result.peak_scores,card.peak_scores);
    assert.equal(result.peak_scores.it_security.window_id,'1');
    assert.equal(result.peak_scores.performance_degradation.window_id,'2');
    return result.scores;
  }
  assert.deepEqual(await check('pending'),{});
  await pg.exec("UPDATE events SET scored_at=now() WHERE id='current'");
  const provisional = await check('provisional');
  assert.deepEqual(provisional.it_security,{effective:0.25,meta:null,max_event:0.25});
  assert.equal(provisional.anomaly.effective,0);
  await pg.exec("INSERT INTO meta_results VALUES ('3','{}','m3')");
  await db('findings').insert({system_id:'a',status:'open',severity:'low',meta_result_id:'m3'});
  const [latestCard,otherCard] = await routes.get('/api/v1/dashboard/systems')!();
  assert.equal(latestCard.active_findings.opened_in_window,1);
  assert.equal(latestCard.active_findings.total,3);
  assert.equal(otherCard.active_findings.opened_in_window,0);
  assert.deepEqual(await check('provisional'),provisional);
  assert.equal((await api())[0].event_only,true);
  await pg.exec("UPDATE events SET message='quiet' WHERE id='current'; INSERT INTO normal_behavior_templates VALUES (NULL,true,'^quiet$',NULL,NULL)");
  assert.deepEqual(await check('no_data'),{});
  await pg.exec(`UPDATE normal_behavior_templates SET enabled=false;
    UPDATE meta_results SET meta_scores='{"it_security":0}' WHERE window_id='3';
    INSERT INTO effective_scores VALUES ('3','a',1,0,0,0)`);
  assert.equal((await check('ready')).it_security.effective,0);
  await t.test('numerical reports apply Mark OK to active and pending coverage, even after Undo', async () => {
    await pg.exec(`
      UPDATE normal_behavior_templates SET enabled=true,host_pattern='^$',program_pattern='^$';
      INSERT INTO events(id,system_id,timestamp,message,host,program)
        SELECT 'suppressed','a',from_ts,'QUIET',NULL,NULL FROM windows WHERE id='3';
      UPDATE events SET program='worker' WHERE id='current';
    `);
    assert.equal((await check('ready')).it_security.effective,0);
    await pg.exec("UPDATE events SET acknowledged_at=now() WHERE id IN ('suppressed','current')");
    assert.deepEqual(await check('no_data'),{});
    await pg.exec("UPDATE events SET acknowledged_at=NULL WHERE id='suppressed'");
    assert.deepEqual(await check('no_data'),{});
    await pg.exec("UPDATE events SET scored_at=now() WHERE id='suppressed'");
    assert.deepEqual(await check('no_data'),{});
    await pg.exec("UPDATE normal_behavior_templates SET system_id='b'");
    assert.equal((await check('ready')).it_security.effective,0);
    await pg.exec(`DELETE FROM events WHERE id='suppressed';
      UPDATE events SET acknowledged_at=NULL,program=NULL WHERE id='current';
      UPDATE normal_behavior_templates SET enabled=false`);
  });
  await pg.exec("UPDATE events SET scored_at=NULL WHERE id='current'");
  assert.deepEqual(await check('pending'),{});
  await pg.exec("UPDATE events SET acknowledged_at=now() WHERE id='current'");
  assert.deepEqual(await check('no_data'),{});
  const [past] = await api({to:new Date(Date.now()-2.5*3600000).toISOString()});
  assert.equal(past.window_id,'2');
  const [recent] = await api({from:new Date(Date.now()-2.5*3600000).toISOString(),to:new Date(Date.now()+86400000).toISOString()});
  assert.equal(recent.window_id,'3');
  assert.equal(recent.peak_scores.it_security.window_id,'3');
  await pg.exec("UPDATE monitored_systems SET event_source='elasticsearch' WHERE id='a'");
  assert.equal((await api())[0].score_status,'ready');

  await t.test('counts follow the display window, late arrivals and the selected backend', async c => {
    const end = Date.now();
    const start = new Date(end-7*86400000).toISOString();
    const stop = new Date(end).toISOString();
    c.mock.method(Date,'now',()=>end);
    await pg.exec(`
      ALTER TABLE monitored_systems ADD COLUMN es_config jsonb, ADD COLUMN es_connection_id text;
      UPDATE monitored_systems SET es_config='{"index_pattern":"demo-*"}', es_connection_id='demo' WHERE id='a';
      INSERT INTO events(id,system_id,timestamp,acknowledged_at) VALUES
        ('outside','b','${start}'::timestamptz-interval '1 microsecond',NULL),
        ('left','b','${start}',now()),
        ('right','b','${stop}'::timestamptz-interval '1 microsecond',NULL),
        ('excluded','b','${stop}',NULL),
        ('future','b','${stop}'::timestamptz+interval '1 minute',NULL);
    `);
    // Retained PostgreSQL rows for a previously local system must not shadow ES.
    const remote = c.mock.method(EsEventSource.prototype, 'countEventsInTimeRange',
      async (id:string, from:string, to:string) => {
        assert.deepEqual([id,from,to],['a',start,stop]);
        return 19;
      });
    c.mock.method(EsEventSource.prototype, 'countSystemEvents', async () => assert.fail('unbounded ES call'));
    const cards = async () => (await routes.get('/api/v1/dashboard/systems')!()).map(s=>[s.id,s.event_count]);
    assert.deepEqual(await cards(),[['a',19],['b',2]]);
    await pg.exec("INSERT INTO events(id,system_id,timestamp) VALUES ('late','b',now()-interval '1 hour')");
    assert.deepEqual(await cards(),[['a',19],['b',3]]);
    assert.equal(remote.mock.callCount(),2);
  });
});
