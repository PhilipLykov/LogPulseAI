import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { PgEventSource } from '../../services/PgEventSource.js';
import { registerEventRoutes } from './routes.js';

test('search pages opt out of the archive count without changing selection or the default API', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { await closeDb(); await pg.close(); });
  const sql: string[] = [];
  db.client.acquireConnection = async () => ({
    query({text, values}: any, cb: any) {
      sql.push(text);
      pg.query(text, values).then((res: any) => cb(null, {
        ...res, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE monitored_systems(id text PRIMARY KEY, name text, event_source text);
    INSERT INTO monitored_systems VALUES ('a','First','postgres'),('b','Second','postgres');
    CREATE TABLE events(id int,system_id text,log_source_id text,timestamp timestamptz,received_at timestamptz NOT NULL DEFAULT now(),
      message text, severity text, host text, source_ip text, service text, program text, facility text,
      trace_id text, span_id text, external_id text, raw jsonb, acknowledged_at timestamptz)
      PARTITION BY RANGE(timestamp);
    CREATE TABLE before_recent PARTITION OF events FOR VALUES FROM (MINVALUE) TO ('2025-01-01');
    CREATE TABLE recent PARTITION OF events FOR VALUES FROM ('2025-01-01') TO (MAXVALUE);
    CREATE INDEX ON events(timestamp DESC);
    INSERT INTO events(id,system_id,message,severity,timestamp)
    SELECT i, 'a', 'unit_100% failure', 'error', now() FROM generate_series(1,201) i;
    INSERT INTO events(id,system_id,message,severity,timestamp) VALUES
    (202,'a','unitX100x failure','info',now()),(203,'b','unit_100% failure','error',now()),
    (204,'a','unit_100% failure','error','2024-01-01');
  `);
  let search: any;
  await registerEventRoutes({
    get(url: string, _: unknown, handler: any) { if (url === '/api/v1/events/search') search = handler; },
    post() {}, put() {}, log: { error() {} },
  } as any);
  const call = async (query: Record<string,string>, expected = 200) => {
    let status = 200;
    sql.length = 0;
    const body = await search({query}, {
      code(value: number) { status = value; return this; }, send(data: unknown) { return data; },
    });
    assert.equal(status, expected, JSON.stringify(body?.error));
    return body;
  };
  const filters = {q: 'unit_100%', q_mode: 'contains', system_id: 'a', limit: '100'};
  const count = () => sql.some(q => /count\s*\(/i.test(q));
  const old = await call(filters);
  assert.equal(old.total, 201);
  assert.ok(count());
  const recent = await call({...filters,include_total:'false'});
  assert.equal(count(), false);
  assert.equal(recent.total, null);
  assert.ok(Date.parse(recent.applied_from) >= Date.now() - 30*86400000 - 60000);
  assert.deepEqual(recent.events, old.events);
  assert.equal(recent.has_more, true);
  assert.equal(recent.events[99].id, 100);
  for (const page of ['2','3','4']) {
    const f = {...filters, page};
    const full = await call({...f,include_total:'true'});
    const quick = await call({...f,include_total:'false'});
    assert.equal(count(), false);
    assert.deepEqual(quick.events, full.events);
    assert.equal(quick.has_more, page === '2');
    assert.equal(quick.events.length, page === '2' ? 100 : page === '3' ? 1 : 0);
  }
  const last = await call({...filters, limit:'201',include_total:'false'});
  assert.equal(last.events.length,200);
  assert.equal(last.has_more,true);
  const historical = await call({...filters, to:'2024-12-31',include_total:'false'});
  assert.equal(historical.applied_from, undefined);
  assert.equal(historical.events[0].id,204);
  assert.equal(historical.has_more,false);
  const exact = await call({include_total:'false', limit:'2', q:'failure', q_mode:'fulltext',
    from:'2024-01-01', to:'2024-01-01'});
  assert.equal(exact.events.length,1);
  assert.equal(exact.has_more,false);
  assert.equal(sql.length,1);
  // Every system can fill an entire page. Include equal timestamps on
  // different systems, a partition boundary and an unmatched system.
  await pg.exec(`
    INSERT INTO events(id,system_id,message,host,source_ip,program,timestamp)
    SELECT i,CASE WHEN i % 2 = 1 THEN 'b' ELSE 'a' END,'OK','host-' || (i % 3),'',i::text,
      timestamptz '2025-01-01' + (i % 9 - 4) * interval '1 microsecond' FROM generate_series(205,605) i;
    INSERT INTO events(id,system_id,message,host,source_ip,program,timestamp)
    SELECT i,'b','OK','', '192.0.2.1',i::text,now() FROM generate_series(606,827) i;
    INSERT INTO events(id,system_id,message,timestamp) VALUES (828,'missing','none',now()+interval '1 hour');
  `);
  for (const dir of ['asc','desc']) {
    const ids = (await pg.query<{id:number}>(`
      SELECT e.id FROM events e JOIN monitored_systems s ON s.id=e.system_id
      ORDER BY e.timestamp ${dir},e.id ASC
    `)).rows.map(x => x.id);
    for (const page of [1,2,6,9,10,11]) {
      const fast = await call({include_total:'false', sort_dir:dir, page:String(page)});
      assert.equal(sql.length,1);
      assert.equal(/lateral/i.test(sql[0]),page <= 10);
      assert.deepEqual(fast.events.map((x: any)=>x.id),ids.slice((page-1)*100,page*100));
      assert.equal(fast.has_more,page*100 < ids.length);
    }
  }
  const source = new PgEventSource(db);
  sql.length=0;
  const facets = await source.getFacets(undefined,7);
  assert.equal(sql.length,1);
  assert.deepEqual(facets.severities,['error','info']);
  assert.deepEqual(facets.hosts,[]);
  assert.deepEqual(facets.source_ips,['192.0.2.1']);
  assert.deepEqual(facets.programs,Array.from({length:200},(_,i)=>String(i+606)));
  assert.deepEqual(await source.getFacets('a',7),{
    severities:['error','info'],hosts:[],source_ips:[],programs:[],
  });
  const bounded = await call({include_total:'false', from:'2024-01-01',to:'2024-01-01'});
  assert.deepEqual(bounded.events.map((e: any)=>e.id),[204]);
  const filtered = await call({include_total:'false',severity:'info'});
  assert.deepEqual(filtered.events.map((e: any)=>e.id),[202]);
  assert.doesNotMatch(sql[0],/lateral/i);
  // Reproduce OFFSET drift after a new batch arrives before a page turn.
  // An event with an earlier log timestamp may also arrive later.
  const first = await call({include_total:'false'});
  const previousSecond = await call({include_total:'false',page:'2'});
  await pg.exec(`
    INSERT INTO events(id,system_id,message,timestamp) VALUES
      (829,'a','new',now()+interval '1 minute'),
      (830,'a','late',(SELECT max(timestamp) FROM events WHERE system_id='b'));
  `);
  const second = await call({include_total:'false', page:'2',received_through:first.received_through});
  assert.deepEqual(second.events.map((e: any)=>e.id),previousSecond.events.map((e: any)=>e.id));
  assert.ok(first.received_through);
  assert.equal((await call({include_total:'true',received_through:first.received_through})).total,827);
  assert.equal((await call({})).total,829);
  for (const bad of [{received_through:'bogus'}, {include_total:'maybe'}, {from:'bogus'}, {from:'2024-02-02',to:'2024-02-01'}]) {
    await call({...filters,...bad}, 400);
    assert.equal(sql.length,0);
  }
});
