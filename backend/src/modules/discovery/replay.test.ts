import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { invalidateSourceCache } from '../ingest/sourceMatch.js';
import { systemGroupKey } from './selection.js';
import { registerDiscoveryRoutes } from './routes.js';

test('Discovery replay rechecks the accepted owner and source before each commit',async t=>{
  const pg=new PGlite();
  const db=getDb();
  t.after(async()=>{invalidateSourceCache();await closeDb();await pg.close();});
  const network=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Unexpected network call');});
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,description text,event_source text DEFAULT 'postgresql',
      created_at timestamptz,updated_at timestamptz);
    CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid REFERENCES monitored_systems ON DELETE CASCADE,
      label text,selector jsonb,priority int,created_at timestamptz,updated_at timestamptz);
    CREATE TABLE discovery_suggestions(id uuid PRIMARY KEY,status text DEFAULT 'pending',host_pattern text,
      suggested_name text,program_patterns jsonb,merge_target_id uuid,updated_at timestamptz DEFAULT now(),
      group_key text,last_seen_at timestamptz DEFAULT now(),event_count int DEFAULT 502);
    CREATE TABLE discovery_buffer(host text,source_ip text,program text,facility text,severity text,
      message_sample text,received_at timestamptz DEFAULT now());
    INSERT INTO discovery_buffer(host,message_sample) SELECT 'worker','log '||n FROM generate_series(1,501) n;
    INSERT INTO discovery_buffer SELECT * FROM discovery_buffer LIMIT 1;
    INSERT INTO discovery_buffer(host,message_sample) VALUES ('other','ignored');
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    INSERT INTO app_config VALUES ('discovery_config','{"group_by_ip":false}');
    CREATE TABLE audit_log(id uuid,actor text,action text,resource_type text,resource_id text,details jsonb,
      ip text,user_id text,session_id text);
    -- Production partitioned events have no foreign key to their owner or source.
    CREATE TABLE events(id uuid,system_id uuid,log_source_id uuid,message text,host text,source_ip text,
      program text,facility text,severity text,"timestamp" timestamptz,received_at timestamptz,normalized_hash text,
      PRIMARY KEY(id,"timestamp"), UNIQUE(normalized_hash,"timestamp"));
  `);
  let before='',between='',inserted=0,commits=0,inTransaction=false;
  const statements:string[]=[];
  db.client.acquireConnection=async()=>({
    query({text,values}:any,cb:any){
      const run=async()=>{
        const res=await pg.query(text,values);
        statements.push(text);
        if (/^BEGIN/i.test(text)) inTransaction=true;
        if (/^(COMMIT|ROLLBACK)/i.test(text)) inTransaction=false;
        // PGlite has one session. Inject only committed changes at real
        // statement boundaries, never a concurrent write inside the batch.
        if (/from "discovery_buffer"/i.test(text)){
          await pg.exec("UPDATE monitored_systems SET description='Operator supplied';"+before);
        }
        if (/^insert into "events"/i.test(text)) inserted++;
        if (!inTransaction && inserted>commits) {
          commits++;
          if (commits===1 && between) await pg.exec(between);
        }
        return {...res,command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:res.affectedRows};
      };
      run().then(res=>cb(null,res),cb);
    },
  });
  db.client.releaseConnection=async()=>{};
  let accept:Function|undefined;
  await registerDiscoveryRoutes({get(){},put(){},delete(){},
    post(path:string,_opts:unknown,handler:Function){if(path.endsWith('/:id/accept')) accept=handler;},
  } as any);
  const replay=async(beforeFirst='',afterFirst='')=>{
    await pg.exec('TRUNCATE events,log_sources,monitored_systems,discovery_suggestions');
    const id=randomUUID();
    await db('discovery_suggestions').insert({id,host_pattern:'worker',group_key:systemGroupKey('worker',null),suggested_name:'worker'});
    before=beforeFirst;
    between=afterFirst;
    inserted=commits=0;
    statements.length=0;
    let code=200;
    const result=await accept!({body:{replay_events:true},params:{id},ip:'127.0.0.1'},
      {code(n:number){code=n;return this;},send(data:unknown){return data;}});
    assert.equal(code,200);
    assert.ok(result.system_id);
    await new Promise<void>(resolve=>setImmediate(resolve));
    return db('events').select('system_id','host');
  };
  await t.test('valid replay keeps the selector and duplicate filter and locks the owner first',async()=>{
    const rows=await replay();
    assert.equal(rows.length,501);
    const source=await db('log_sources').first();
    assert.ok(rows.every(row=>row.host==='worker' && row.system_id===source.system_id));
    assert.equal(commits,2);
    const stages=statements.slice(statements.findIndex(q=>q.includes('from "discovery_buffer"'))).flatMap(q=>{
      if (/^BEGIN/i.test(q)) return ['begin'];
      if (/^COMMIT/i.test(q)) return ['commit'];
      if (/for key share/i.test(q)) return [q.includes('"monitored_systems"')?'owner':'source'];
      if (/^insert into "events"/i.test(q)) return ['events'];
      return [];
    });
    const batch=['begin','owner','source','events','commit'];
    assert.deepEqual(stages,[...batch,...batch]);
  });
  await t.test('lost source or changed storage before the first insert stops the entire replay',async()=>{
    for (const change of ['DELETE FROM log_sources',"UPDATE monitored_systems SET event_source='elasticsearch'",
      'WITH other AS (INSERT INTO monitored_systems(id) VALUES(gen_random_uuid()) RETURNING id) '+
      'UPDATE log_sources SET system_id=other.id FROM other']) {
      assert.equal((await replay(change)).length,0);
      assert.equal(inserted,0);
    }
  });
  await t.test('an owner deleted between batches leaves no late orphan',async()=>{
    assert.equal((await replay('','DELETE FROM events; DELETE FROM monitored_systems')).length,0);
    assert.equal(inserted,1);
    assert.equal((await db('monitored_systems')).length,0);
  });
  await t.test('deleting just the source preserves the committed prefix and stops the next batch',async()=>{
    const rows=await replay('','DELETE FROM log_sources');
    assert.equal(inserted,1);
    assert.equal(commits,1);
    assert.ok(rows.length===499 || rows.length===500); // one possible duplicate in the first 500 rows
  });
  assert.equal(network.mock.callCount(),0);
});
