import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { EsEventSource } from '../../services/EsEventSource.js';

test('ES scoring checks only this page and system before applying template deferrals', async t => {
  const pg = new PGlite();
  const db = knex({client:'pg', connection:{}, pool:{min:0, max:1}});
  t.after(async () => { await db.destroy(); await pg.close(); });
  const queries: Array<{text:string; values:unknown[]; returned:number}> = [];
  db.client.acquireRawConnection = async () => ({
    query({text,values}:{text:string;values:unknown[]}, cb:(err:unknown,result?:unknown)=>void) {
      pg.query(text,values).then(result => {
        queries.push({text,values,returned:result.rows.length});
        cb(null,{...result,command:'SELECT',rowCount:result.rows.length});
      },cb);
    },
  });
  db.client.destroyRawConnection = async () => {};

  const owner = '10000000-0000-4000-8000-000000000001';
  const other = '10000000-0000-4000-8000-000000000002';
  const delayed = '20000000-0000-4000-8000-000000000001';
  const ready = '20000000-0000-4000-8000-000000000002';
  await pg.exec(`
    CREATE TABLE es_event_metadata(system_id uuid, es_event_id varchar(255), template_id uuid,
      acknowledged_at timestamptz, scored_at timestamptz, PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE event_scores(event_id text, criterion_id int, score_type text DEFAULT 'event');
    INSERT INTO es_event_metadata VALUES
      ('${owner}','acked',null,now(),null),
      ('${owner}','scored',null,null,now()),
      ('${owner}','wait-1','${delayed}',null,null),
      ('${owner}','wait-2','${delayed}',null,null),
      ('${owner}','legacy-meta',null,null,null),
      ('${owner}','eligible','${ready}',null,null),
      ('${owner}','no-template',null,null,null),
      ('${other}','no-template','${delayed}',now(),now()),
      ('${other}','foreign-only',null,null,null);
    INSERT INTO es_event_metadata SELECT '${owner}', 'historical-'||n, null,null,now()
      FROM generate_series(1,3000) n;
    INSERT INTO event_scores(event_id,criterion_id) VALUES ('legacy',1),('legacy',2),('legacy-meta',1),('unrelated',1);
  `);

  const filter = {term:{tenant:'local'}};
  const source = new EsEventSource(owner,'fake',{
    index_pattern:'local-*',timestamp_field:'time',query_filter:filter,
  },db);
  const page = ['acked','scored','wait-1','wait-2','legacy','legacy-meta',
    'eligible','no-template','new','next','tail'];
  let ids = page;
  const sizes:number[] = [];
  const client = {
    async search(req:any) {
      sizes.push(req.size);
      assert.equal(req.index,'local-*');
      assert.deepEqual(req.query.bool.filter[0],filter);
      assert.ok(req.query.bool.filter[1].range.time.gte);
      assert.equal(req.sort[0].time.order,'desc');
      return {hits:{hits: ids.slice(0,req.size).map(id => ({
        _id:id,_source:{time:new Date().toISOString(),message:'local '+id},
      }))}};
    },
  };
  Object.defineProperty(source,'getClient',{value:async () => client});

  await assert.rejects(source.getUnscoredEvents(other,4),/mismatch/);
  assert.deepEqual(await source.getUnscoredEvents(owner,0),[]);
  assert.equal(sizes.length,0);
  const events = await source.getUnscoredEvents(owner,4,undefined,[delayed]);
  assert.deepEqual(events.map(e=>e.id),['eligible','no-template','new','next']);
  assert.ok(events.every(e=>e.system_id === owner && e.message === 'local '+e.id));
  assert.equal(events[0].template_id,ready);
  assert.equal(events[1].template_id,null);
  assert.equal(events[2].template_id,undefined);
  assert.deepEqual(sizes,[12]);
  assert.equal(queries.length,2);
  assert.match(queries[0].text,/"system_id" = \$1 and "es_event_id" in \(/i);
  assert.deepEqual(queries[0].values,[owner,...page]);
  assert.equal(queries[0].returned,7);
  assert.match(queries[1].text,/"event_scores".*"event_id" in \(/i);
  assert.deepEqual(queries[1].values,[...page.slice(4),'normal_skip_v1']);
  assert.equal(queries[1].returned,2);

  // The same template becomes eligible again without changing its metadata.
  const retried = await source.getUnscoredEvents(undefined,4);
  assert.deepEqual(retried.map(e=>e.id),['wait-1','wait-2','eligible','no-template']);
  ids = page.slice(0,4);
  queries.length = 0;
  assert.deepEqual(await source.getUnscoredEvents(owner,500,undefined,[delayed]),[]);
  assert.equal(queries.length,1);
  ids = [];
  queries.length = 0;
  assert.deepEqual(await source.getUnscoredEvents(owner,500),[]);
  assert.equal(queries.length,0);
  assert.deepEqual(sizes,[12,12,1000,1000]);
});
