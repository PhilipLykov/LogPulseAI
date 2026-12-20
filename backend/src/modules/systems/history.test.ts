import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { getDb, closeDb } from '../../db/index.js';
import { registerSystemRoutes } from './routes.js';
import { registerFeaturesRoutes } from '../features/routes.js';

test('history follows its owner through source changes and scoped deletions', async t => {
  const pg = new PGlite();
  const db = getDb();
  const app = Fastify();
  t.after(async () => { await app.close(); await closeDb(); await pg.close(); });
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      pg.query(text, values).then(result => cb(null, {
        ...result, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: result.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, name text, description text,
      event_source text, es_connection_id uuid, es_config jsonb, updated_at timestamptz);
    CREATE TABLE elasticsearch_connections(id uuid PRIMARY KEY);
    CREATE TABLE audit_log(id uuid, actor text, action text, resource_type text, resource_id text,
      details jsonb, ip text, user_id text, session_id text);
    CREATE TABLE log_sources(id uuid, system_id uuid);
    CREATE TABLE effective_scores(system_id uuid);
    CREATE TABLE windows(id uuid DEFAULT gen_random_uuid(), system_id uuid, from_ts timestamptz, to_ts timestamptz);
    CREATE TABLE window_scan_cursors(system_id uuid PRIMARY KEY);
    CREATE TABLE meta_results(window_id uuid);
    CREATE TABLE alert_history(system_id uuid);
    CREATE TABLE events(id uuid, system_id uuid, timestamp timestamptz, PRIMARY KEY(id,timestamp));
    CREATE TABLE event_scores(event_id varchar(255), score float DEFAULT 0.82);
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE findings(system_id uuid);
    CREATE TABLE normal_behavior_templates(system_id uuid);
    CREATE TABLE message_templates(system_id uuid);
    CREATE TABLE discovery_suggestions(merge_target_id uuid);
  `);
  app.addHook('onRoute', route => { route.preHandler = []; });
  await registerSystemRoutes(app);
  await registerFeaturesRoutes(app);
  const conn = randomUUID();
  await db('elasticsearch_connections').insert({id:conn});
  const source = (es:boolean) => es
    ? {event_source:'elasticsearch',es_connection_id:conn,es_config:{index_pattern:'never-contact-*'}}
    : {event_source:'postgresql'};
  const add = async (es=false) => {
    const id = randomUUID();
    await db('monitored_systems').insert({id, name:id, ...source(es)});
    return id;
  };
  const url = (id:string) => '/api/v1/systems/' + id;
  const remove = (id:string) => app.inject({method:'DELETE',url:url(id)});
  const bulk = (filters:object) => app.inject({method:'POST',url:'/api/v1/events/bulk-delete',
    payload:{confirmation:'YES',...filters}});
  const start='2026-12-01T10:00:00Z', end='2026-12-01T10:05:00Z';
  const window = (system_id:string) => ({system_id,from_ts:start,to_ts:end});
  const row = (system_id:string, id:string, es:boolean, us=1) => es
    ? db('es_event_metadata').insert({system_id, es_event_id:id})
    : db('events').insert({id,system_id,timestamp:'2026-12-01T10:01:01.00000'+us+'Z'});
  const n = async (table:string, where:object) => (await db(table).where(where)).length;

  for (const kind of ['pg','es','window']) await t.test('reject a switch after losing the last source: '+kind, async () => {
    const id=await add(kind==='es');
    if (kind==='window') await db('windows').insert(window(id));
    else await row(id, randomUUID(), kind==='es');
    const change=await app.inject({method:'PUT',url:url(id),payload:{...source(kind!=='es'),description:'unwanted'}});
    assert.equal(change.statusCode,409,change.body);
    assert.equal(change.json().code,'SYSTEM_HAS_HISTORY');
    assert.equal((await db('monitored_systems').where({id}).first()).description,null);
    assert.equal((await app.inject({method:'PUT',url:url(id),payload:{description:'allowed'}})).statusCode,200);
    assert.equal((await remove(id)).statusCode,204);
  });

  for (const a of [false,true]) for (const b of [false,true]) {
    await t.test('reject overlapping owners without losing a score or window: '+[a,b],async () => {
      const id=await add(a), other=await add(b), key=a&&b?'index/id-A':randomUUID();
      await row(id,key,a); await row(other,key,b,2);
      await db('event_scores').insert({event_id:key});
      await db('windows').insert(window(id));
      await db('log_sources').insert({id:randomUUID(),system_id:id});
      if (!a) assert.equal((await bulk({system_id:id})).statusCode,409);
      const result=await remove(id);
      assert.equal(result.statusCode,409,result.body);
      assert.equal(result.json().code,'AMBIGUOUS_EVENT_OWNER');
      assert.equal(await n('audit_log',{action:'system_delete',resource_id:id}),0);
      for (const table of ['windows','log_sources',a?'es_event_metadata':'events']) {
        assert.equal(await n(table,{system_id:id}),1);
      }
      assert.equal(await n(b?'es_event_metadata':'events',{system_id:other}),1);
      assert.equal(await n('event_scores',{event_id:key}),1);
      // Only the fixture resolves this ambiguity.
      await db('event_scores').where({event_id:key}).del();
      assert.equal((await remove(id)).statusCode,204);
      assert.equal((await remove(other)).statusCode,204);
    });
  }

  for (const es of [false,true]) await t.test('delete both local histories without contacting ES: '+es,async () => {
    const id=await add(es), key=randomUUID();
    await row(id,key,false); await row(id,'external-A',true);
    await db('event_scores').insert([{event_id:key},{event_id:'external-A'}]);
    assert.equal((await remove(id)).statusCode,204);
    for (const table of ['events','es_event_metadata','event_scores']) assert.equal(await n(table,{}),0);
  });

  await t.test('fully scoped PG privacy cleanup, no other windows or partial writes',async () => {
    const a=await add(), b=await add(), c=await add(true), key=randomUUID();
    await row(a,key,false);
    await db('event_scores').insert({event_id:key});
    await db('windows').insert([window(a),window(b),window(c),
      {...window(a),to_ts:'2026-12-01T10:06:00Z'}]);
    for (const fields of [{},{system_id:a,from:false},{system_id:null,to:end},{from:end,to:start},{from:[start]},
      {from:'2026-02-30'}, {from:'2026-02-30T15:00:00Z'}, {from:'2026-10-21T24:00:00Z'}]) {
      assert.equal((await bulk(fields)).statusCode,400);
    }
    await pg.exec(`CREATE FUNCTION reject_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test failure'; END $$;
      CREATE TRIGGER no_delete BEFORE DELETE ON windows FOR EACH ROW EXECUTE FUNCTION reject_delete();`);
    assert.equal((await bulk({from:start,to:end})).statusCode,500);
    assert.equal(await n('events',{id:key}),1);
    assert.equal(await n('event_scores',{event_id:key}),1);
    await pg.exec('DROP TRIGGER no_delete ON windows');
    const out=await bulk({from:start,to:end});
    assert.equal(out.statusCode,200,out.body);
    assert.equal(out.json().deleted_events,1);
    assert.equal(out.json().deleted_scores,1);
    assert.equal(out.json().deleted_windows,1);
    for (const id of [a,b,c]) assert.equal(await n('windows',{system_id:id}),1);
  });
});
