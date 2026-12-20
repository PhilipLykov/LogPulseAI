import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { registerDashboardRoutes } from './routes.js';

test('report evidence respects the owning system, report owner and full interval precision', async t => {
  const pg = new PGlite(), db = getDb();
  t.after(async () => { await closeDb(); await pg.close(); });
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      pg.query(text,values).then(res => cb(null, {
        ...res, command:text.trim().split(/\s/)[0].toUpperCase(), rowCount:res.affectedRows,
      }),cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid, event_source text);
    CREATE TABLE windows(id uuid,system_id uuid,trigger text,from_ts timestamptz,to_ts timestamptz);
    CREATE TABLE meta_results(window_id uuid, key_event_ids jsonb, summary text);
    CREATE TABLE audit_log(resource_type text,resource_id text,at timestamptz,action text,details jsonb);
    CREATE TABLE events(id uuid,system_id uuid,timestamp timestamptz,host text,program text,
                        severity text,message text,raw jsonb);
  `);
  const id=randomUUID(), other=randomUUID(), window_id=randomUUID(), manual=randomUUID();
  const from_ts='2026-12-20T04:00:00.000001Z', to_ts='2026-12-20T04:00:01.000002Z';
  await db('monitored_systems').insert([id,other].map(id=>({id,event_source:'postgresql'})));
  await db('windows').insert([{id:window_id,trigger:'time'},{id:manual,trigger:'manual'}].map(w=>({
    ...w,system_id:id,from_ts,to_ts,
  })));
  const [early,late,outside,wrong,unlinked,dup]=Array.from({length:6},()=>randomUUID());
  const event = (key:string,timestamp:string,system_id=id)=>({
    id:key,system_id,timestamp,message:'Log '+key,raw:'{"internal":"private"}',
  });
  await db('events').insert([
    event(late,'2026-12-20T04:00:01.000001Z'), event(early,from_ts), event(outside,to_ts),
    event(wrong,from_ts,other), event(unlinked,from_ts), event(dup,from_ts),event(dup,'2026-12-20T04:00:01Z'),
  ]);
  await db('meta_results').insert([window_id,manual].map(window_id=>({
    window_id,key_event_ids:JSON.stringify([late,early,dup,wrong,outside]),summary:'Summary',
  })));
  await db('audit_log').insert([
    {action:'manual_report_started',details:{owner:'user:alice',system_id:id}},
    {action:'manual_report_finished',details:{event_count:2}},
  ].map(e=>({...e,at:new Date(),resource_type:'manual_report',resource_id:manual})));
  const handlers=new Map();
  await registerDashboardRoutes({get(path:string,_opts:unknown,handler:any){handlers.set(path,handler)},post(){},put(){}} as any);
  const fetch=(win=window_id,system=id,user='alice',dashboard=true)=>handlers.get('/api/v1/systems/:id/meta/evidence')({
    params:{id:system},query:{window_id:win,event_ids:unlinked},currentUser:{id:user},
    grantedPermissions:new Set(dashboard ? ['dashboard:view','events:view'] : ['events:view']),
  },{code(n:number){return {send:()=>n}},header(){},send:(r:unknown)=>r});
  const result=await fetch();
  assert.equal(result.total,5);
  assert.deepEqual(result.events.map((r:any)=>r.id),[early,late]);
  assert.equal(result.events[0].timestamp,from_ts);
  assert.equal(result.events[1].timestamp,'2026-12-20T04:00:01.000001Z');
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.equal((await fetch(manual)).events.length,2);
  assert.equal(await fetch(manual,id,'bob'),404);
  assert.equal(await fetch(window_id,other),404);
  assert.equal(await fetch(window_id,id,'alice',false),403);
  assert.equal(await fetch('invalid'),400);
  for(const refs of [['bad'], Array.from({length:27},()=>randomUUID())]){
    await db('meta_results').where({window_id}).update({key_event_ids:JSON.stringify(refs)});
    assert.equal(await fetch(),409);
  }
  await db('meta_results').where({window_id}).update({key_event_ids:null});
  assert.deepEqual((await fetch()).events,[]);
  await db('monitored_systems').where({id}).update({event_source:'elasticsearch'});
  assert.equal(await fetch(manual),404);
});
