import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { closeDb, getDb } from '../../db/index.js';
import { invalidateRoleCache } from '../../middleware/permissions.js';
import { historyRoutes } from './routes.js';

type Count = { total: number; exact: number };
type Result = {
  scanned:number; running: boolean; as_of: string; partial: boolean; reason?: string;
  anchor: {id:string; message:string; system_id:string};
  systems: {id:string; name:string}[];
  sources: {id:string; name:string; system_id:string}[];
  periods: (Count & {period:string})[];
  timeline: (Count & {start:string; end:string})[];
  heatmap: (Count & {weekday:number; hour:number})[];
  breakdown: (Count & {system_id:string})[];
  examples: {id:string; system_id:string; message:string; changes:number; percent:number}[];
  filtered: number;
};
const counts = (items: Count[]) => items.reduce(
  (sum, x) => [sum[0] + x.total, sum[1] + x.exact], [0, 0]);

test('event history through authenticated Fastify and PostgreSQL queries', async t => {
  const pg = new PGlite(), db = getDb(), app = Fastify();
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

  await pg.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), username text, role text, is_active boolean DEFAULT true);
    CREATE TABLE sessions(id uuid DEFAULT gen_random_uuid(), user_id uuid, token_hash text, expires_at timestamptz);
    CREATE TABLE role_permissions(role_name text, permission text);
    INSERT INTO users(username,role) VALUES ('reader','reader'),('dashboard','dashboard');
    INSERT INTO role_permissions VALUES ('reader','events:view'),('dashboard','dashboard:view');
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,event_source text DEFAULT 'postgresql',
      retention_days int,description text DEFAULT 'PRIVATE-METADATA',es_config jsonb);
    CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid,label text,
      selector jsonb DEFAULT '{"token":"PRIVATE-METADATA"}',description text DEFAULT 'PRIVATE-METADATA');
    CREATE TABLE events(
      id uuid NOT NULL,system_id uuid NOT NULL,log_source_id uuid NOT NULL,connector_id uuid,
      timestamp timestamptz NOT NULL, received_at timestamptz NOT NULL,message text NOT NULL,
      host text DEFAULT 'node',program text DEFAULT 'monitor',service text DEFAULT 'sensors',severity text DEFAULT 'info',
      source_ip text,facility text,trace_id text,span_id text,raw jsonb DEFAULT '{"raw":"PRIVATE-METADATA"}',
      normalized_hash text DEFAULT 'PRIVATE-METADATA',external_id text,template_id uuid,
      acknowledged_at timestamptz,scored_at timestamptz, PRIMARY KEY (id, timestamp)
    );
  `);
  for (const {username,id} of await db('users')) {
    await db('sessions').insert({user_id:id, token_hash:createHash('sha256').update(username).digest('hex'),
      expires_at:new Date(Date.now() + 3600_000)});
  }
  const a = randomUUID(), b = randomUUID(), remote = randomUUID();
  const main = randomUUID(), branch = randomUUID(), other = randomUUID(), external = randomUUID();
  await db('monitored_systems').insert([
    {id:a,name:'Billing',event_source:'postgresql'}, {id:b,name:'Gateway',event_source:'postgresql'},
    {id:remote,name:'External',event_source:'elasticsearch'},
  ]);
  await db('log_sources').insert([
    {id:main,system_id:a,label:'Worker'}, {id:branch,system_id:a,label:'Backup'},
    {id:other,system_id:b,label:'Worker'}, {id:external,system_id:remote,label:'External'},
  ]);
  const asOf = new Date(Date.now() - 86400_000);
  asOf.setUTCHours(12,18,53,0);
  const at = (hours:number) => new Date(+asOf - hours * 3600_000);
  const exact = 'порт🙂', near = 'порт🚀';
  const event = (message:string, age:number, system_id=a, log_source_id=main, received=age) => ({
    id:randomUUID(), system_id, log_source_id, message, timestamp:at(age), received_at:at(received),
  });
  const anchor = event(exact,2), changed = event(near,7,a,branch);
  const delayed = event(exact,72,a,main,4), second = event(exact,6,b,other);
  const pages = Array.from({length:24}, () => event('Deployment completed successfully.',1));
  await db('events').insert([
    anchor, changed, delayed, second, event('пирт🚀',5), event(near,16*24), event(exact,190*24),
    event(exact,389*24), event(exact,-1), event(exact,5,remote,external), ...pages,
  ]);

  await app.register(historyRoutes);
  const query = { event_id:anchor.id, system_id:a, threshold:20, timezone:'UTC',
    clock:'event', period:'24h', as_of:asOf.toISOString() };
  const request = (patch:object={}, who='reader') => app.inject({
    method:'POST', url:'/api/v1/events/history', payload:{...query,...patch},
    headers:who ? {authorization:'Bearer '+who} : {},
  });
  const history = async (patch:object={}) => {
    let next = patch;
    for (let attempt=0; attempt<100; attempt++) {
      const response = await request(next);
      assert.equal(response.statusCode,200,response.payload);
      assert.doesNotMatch(response.payload,/PRIVATE-METADATA/);
      const data = response.json<Result>();
      assert.equal(Date.parse(data.as_of),Date.parse({...query, ...patch}.as_of));
      if (!data.running) return data;
      next = {...patch, as_of:data.as_of};
      await delay(20);
    }
    throw new Error('History query did not complete');
  };

  await t.test('session permission, selected anchor owner and input limits', async () => {
    assert.equal((await request({},'')).statusCode,401);
    assert.equal((await request({},'dashboard')).statusCode,403);
    assert.equal((await request({system_id:b,systems:[]})).statusCode,404);
    assert.equal((await request({event_id:randomUUID()})).statusCode,404);
    assert.equal((await request({systems:[a],sources:[other]})).statusCode,400);
    assert.equal((await request({systems:[remote]})).statusCode,400);
    const duplicate = event('Shared event identifier', 30);
    await db('events').insert([duplicate, {...duplicate, timestamp:at(31)}]);
    assert.equal((await request({event_id:duplicate.id})).statusCode,404);
    for (const patch of [
      {event_id:'bad'}, {system_id:null}, {systems:['not-a-uuid']}, {sources:['bad']},
      {threshold:-1}, {threshold:21}, {threshold:0.5}, {period:'25h'}, {clock:'invalid'},
      {timezone:'Not/A_Zone'}, {offset:-1}, {hour:24}, {weekday:0}, {as_of:'invalid'},
    ]) {
      const res = await request(patch);
      assert.equal(res.statusCode,400,JSON.stringify({patch,response:res.payload}));
    }
  });

  await t.test('all periods include exact and changed code points in the default system only', async () => {
    const data = await history();
    assert.equal(data.partial,false,data.reason);
    assert.deepEqual(new Set(data.systems.map(s=>s.id)),new Set([a,b]));
    assert.equal(data.sources.find(s=>s.id===other)?.system_id,b);
    assert.equal(data.anchor.id,anchor.id);
    assert.equal(data.anchor.system_id,a);
    assert.equal(data.anchor.message,exact);
    assert.deepEqual(Object.fromEntries(data.periods.map(x=>[x.period,[x.total,x.exact]])), {
      '24h':[2,1], '7d':[3,2], month:[4,2], year:[5,3],
    });
    assert.deepEqual(counts(data.timeline),[2,1]);
    assert.deepEqual(counts(data.heatmap),[2,1]);
    assert.deepEqual(counts(data.breakdown),[2,1]);
    assert.equal(data.filtered,2);
    assert.deepEqual(new Set(data.examples.map(e=>e.id)),new Set([anchor.id,changed.id]));
    const variant = data.examples.find(e=>e.id===changed.id)!;
    assert.equal(variant.percent,20);
    assert.equal(variant.changes,1);
    assert.equal((await history({threshold:19})).filtered,1);
    assert.equal((await history({threshold:0,period:'year'})).filtered,3);
  });

  await t.test('narrowing a pinned search reuses matches but excludes wider bands everywhere',async()=>{
    const wide=await history();
    const narrow=await history({threshold:19,period:'year'});
    assert.equal(narrow.scanned,wide.scanned);
    assert.deepEqual(narrow.periods.map(x=>x.total),[1,2,2,3]);
    for (const items of [narrow.timeline,narrow.heatmap,narrow.breakdown]) assert.deepEqual(counts(items),[3,3]);
    assert.equal(narrow.examples.length,3);
    assert.ok(narrow.examples.every(e=>!e.changes));
    assert.equal((await history({threshold:0,period:'24h'})).examples[0]?.id,anchor.id);
    assert.equal((await history()).filtered,2);
  });

  await t.test('matching labels across systems do not bypass filters or include remote data', async () => {
    const all = await history({systems:[]});
    assert.deepEqual(counts(all.breakdown),[3,2]);
    assert.deepEqual(new Set(all.examples.map(e=>e.system_id)),new Set([a,b]));
    assert.deepEqual((await history({systems:[b]})).examples.map(e=>e.id),[second.id]);
    assert.deepEqual((await history({systems:[],sources:[other]})).examples.map(e=>e.id),[second.id]);
    assert.deepEqual((await history({systems:[a,b],sources:[branch]})).examples.map(e=>e.id),[changed.id]);
    assert.deepEqual(counts((await history()).timeline),[2,1]);
  });

  await t.test('local heatmap, drill-through and receipt clock preserve period totals', async () => {
    // The anchor is 10:18 UTC. A 45-minute offset crosses an additional hour.
    const timezone = 'Asia/Kathmandu';
    const local = await history({timezone});
    const weekday = anchor.timestamp.getUTCDay() || 7;
    const cell = local.heatmap.find(x=>x.weekday===weekday && x.hour===16);
    assert.equal(cell?.total,1);
    assert.equal(local.heatmap.length,168);
    const selected = await history({timezone,weekday,hour:16});
    assert.equal(selected.filtered,1);
    assert.deepEqual(selected.examples.map(e=>e.id),[anchor.id]);
    assert.deepEqual(counts(selected.heatmap),[2,1]);
    const bucket = local.timeline.find(x=>Date.parse(x.start)<=+anchor.timestamp && +anchor.timestamp<Date.parse(x.end))!;
    const drill = await history({timezone,bucket:bucket.start});
    assert.equal(drill.filtered,1);
    assert.deepEqual(drill.examples.map(e=>e.id),[anchor.id]);
    assert.deepEqual(counts(drill.timeline),[2,1]);
    const received = await history({clock:'received'});
    assert.deepEqual(counts(received.heatmap),[3,2]);
    assert.ok(received.examples.some(e=>e.id===delayed.id));
  });

  await t.test('equal timestamps paginate without gaps or overlap', async () => {
    const filter = {event_id:pages[0].id,threshold:0};
    const first = await history(filter);
    const last = await history({...filter, offset:20});
    assert.equal(first.filtered,24);
    assert.equal(first.examples.length,20);
    assert.equal(last.filtered,24);
    assert.equal(last.examples.length,4);
    assert.deepEqual(new Set([...first.examples,...last.examples].map(e=>e.id)),new Set(pages.map(e=>e.id)));
  });

  await t.test('a burst larger than the slot sample still has complete counts and detail pages', async () => {
    const hot = Array.from({length:264}, () => event('Cluster reports the same heartbeat', 2));
    await db('events').insert(hot);
    const filter = {event_id:hot[0].id,threshold:0};
    const summary = await history(filter);
    assert.equal(summary.filtered,264);
    assert.equal(summary.examples.length,20);
    const tail = await history({...filter,offset:260});
    assert.deepEqual(counts(tail.timeline),[264,264]);
    assert.equal(tail.examples.length,4);
    const descending = hot.map(e=>e.id).sort().reverse();
    assert.deepEqual(tail.examples.map(e=>e.id),descending.slice(260));
  });

  await t.test('both hours in a daylight-saving fold stay distinct in the timeline and share one heat cell', async () => {
    const reports = [5,6].map(h => {
      const timestamp = new Date(Date.UTC(2024,10,3,h,30));
      return {...event('Clock changed',1),timestamp,received_at:timestamp};
    });
    await db('events').insert(reports);
    const data = await history({event_id:reports[0].id,threshold:0,
      timezone:'America/New_York',as_of:'2024-11-03T12:00:00.000Z'});
    assert.equal(data.timeline.filter(x=>x.total===1).length,2);
    assert.equal(data.heatmap.find(x=>x.weekday===7 && x.hour===1)?.total,2);
    assert.deepEqual(counts(data.timeline),[2,2]);
  });

  await t.test('an oversized reference reports exact-only results and an explicit limitation',async()=>{
    const long=event('a'.repeat(4097),2);
    await db('events').insert([long,event(long.message+'!',1)]);
    const data=await history({event_id:long.id});
    assert.equal(data.filtered,1);
    assert.equal(data.partial,true);
    assert.match(data.reason!,/exact text only/);
    assert.equal((await history({event_id:long.id,threshold:0})).partial,false);
  });

  await t.test('a new snapshot picks up arrivals without moving the pinned cutoff',async()=>{
    const fresh=event('Archive finished with pending tasks',6);
    await db('events').insert([fresh,event(fresh.message,5,a,main,-1)]);
    const q={event_id:fresh.id,threshold:0};
    assert.equal((await history(q)).filtered,1);
    assert.equal((await history({...q,as_of:at(-2).toISOString()})).filtered,2);
    assert.equal((await history(q)).filtered,1);
  });

  await t.test('the event key includes timestamp when loading examples from a partitioned table', async () => {
    const source = event('Subject of time scope',2);
    const duplicate = event(source.message,3);
    await db('events').insert([source,duplicate,{...duplicate,timestamp:at(30),received_at:at(30)}]);
    const data = await history({event_id:source.id,threshold:0});
    assert.equal(data.filtered,2);
    assert.equal(data.examples.length,2);
    assert.deepEqual(new Set(data.examples.map(e=>e.id)),new Set([source.id,duplicate.id]));
  });
});
