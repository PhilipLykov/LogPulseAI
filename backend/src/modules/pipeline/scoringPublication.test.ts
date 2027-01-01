import {randomUUID} from 'node:crypto';
import {startRapid,observeCommitted,prioritySelection,completedPriority} from '../attention/rapid.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { PgEventSource } from '../../services/PgEventSource.js';
import { EsEventSource } from '../../services/EsEventSource.js';
import { invalidateAiConfigCache } from '../llm/aiConfig.js';
import { estimateCost } from '../llm/pricing.js';
import { OpenAiAdapter, type LlmAdapter } from '../llm/adapter.js';
import { runPerEventScoringJob } from './scoringJob.js';
import { extractTemplatesAndDedup } from './dedup.js';
import { localPageStats } from './localPageStats.js';

test('atomic event publication and accounting on PostgreSQL', async t => {
  // Real Knex SQL and transactions in memory. No provider or ES connection.
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min:0, max:1 } });
  let ownerQueries = 0;
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text:string; values:unknown[] }, cb:(err:unknown,res?:unknown)=>void) {
      if (text.includes('AS unavailable_id')) ownerQueries++;
      pg.query(text,values).then(result => cb(null, { ...result, rowCount:result.affectedRows,
        command:text.trim().split(/\s/)[0].toUpperCase() }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => { invalidateAiConfigCache(); await db.destroy(); await pg.close(); });
  invalidateAiConfigCache();
  await pg.exec(`
    CREATE FUNCTION skip_score() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    INSERT INTO app_config VALUES('token_optimization','{"scoring_batch_size":1}');
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text,es_connection_id uuid,es_config jsonb);
    INSERT INTO monitored_systems VALUES(md5('pg')::uuid,'postgresql',NULL,NULL),
      (md5('es')::uuid,'elasticsearch',gen_random_uuid(),'{"index_pattern":"unused"}');
    CREATE TABLE log_sources(id uuid,system_id uuid,label text);
    CREATE TABLE normal_behavior_templates(enabled boolean,system_id uuid,pattern_regex text);
    CREATE TABLE events(id uuid,system_id uuid,"timestamp" timestamptz,message text,severity text,
      host text,program text,service text,source_ip text,log_source_id uuid,scored_at timestamptz,facility text,connector_id uuid,
      acknowledged_at timestamptz,template_id uuid,received_at timestamptz,PRIMARY KEY(id,"timestamp")) PARTITION BY RANGE ("timestamp");
    CREATE TABLE events_default PARTITION OF events DEFAULT;
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,event_timestamp timestamptz,template_id uuid,
      acknowledged_at timestamptz,scored_at timestamptz,PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE event_scores(id uuid PRIMARY KEY,event_id text,criterion_id int,score real,score_type text,
      UNIQUE(event_id,criterion_id,score_type),reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE message_templates(id uuid PRIMARY KEY,system_id uuid,template_text text,pattern_hash text UNIQUE,
      occurrence_count int,last_seen_at timestamptz,last_scored_at timestamptz,cached_scores jsonb,
      score_count int,avg_max_score numeric);
    CREATE TABLE llm_usage(id uuid PRIMARY KEY,run_type text,model text,system_id uuid REFERENCES monitored_systems,
      event_count int,token_input int,token_output int,request_count int,cost_estimate numeric);
  `);
  const [pgId, esId] = await Promise.all(['postgresql','elasticsearch'].map(async event_source =>
    (await db('monitored_systems').where({event_source}).first()).id as string));
  const usage = { model:'gpt-6-luna', request_count:1, token_input:1000, token_output:100, token_cached:100 };
  const score = { it_security:0.9, performance_degradation:0, failure_prediction:0,
    anomaly:0, compliance_audit:0, operational_risk:0 };
  const reset = async (n = 1) => {
    ownerQueries = 0;
    await pg.exec(`
      TRUNCATE events,es_event_metadata,event_scores,message_templates,llm_usage;
      INSERT INTO events(id,system_id,"timestamp",message,severity)
      SELECT md5(n::text)::uuid,md5('pg')::uuid,date_trunc('hour',now())-interval '1 hour'+n*interval '1 microsecond',
        'failed job','error' FROM generate_series(1,${n}) n;
    `);
  };
  const run = (onCall: () => Promise<void> = async () => {}, systemId = pgId) =>
    runPerEventScoringJob(db, { async scoreEvents() {
      await onCall();
      return { scores:[score], usage };
    } } as unknown as LlmAdapter, {systemId,chunkSize:1000,maxChunks:1});
  const count = async (table:string) => Number((await db(table).count('* AS n').first())?.n);
  await t.test('a stale batch cannot recreate templates after a source switch or deletion',async () => {
    await reset();
    const selected = (await db.raw('SELECT id,system_id,message,"timestamp"::text AS "timestamp" FROM events')).rows;
    await db('monitored_systems').where({id:pgId}).update({event_source:'elasticsearch'});
    try {
      await assert.rejects(extractTemplatesAndDedup(db,selected),/ownership/);
      await assert.rejects(extractTemplatesAndDedup(db,[{...selected[0],system_id:'10000000-0000-4000-8000-000000000099'}]),/ownership/);
      assert.equal(await count('message_templates'),0);
      assert.equal(await count('es_event_metadata'),0);
    } finally {
      await db('monitored_systems').where({id:pgId}).update({event_source:'postgresql'});
    }
  });
  await t.test('a reused ID arriving after preflight cannot acquire the selected template',async () => {
    await reset();
    const selected = (await db.raw('SELECT id,system_id,message,"timestamp"::text AS "timestamp" FROM events')).rows;
    await pg.exec(`INSERT INTO events(id,system_id,"timestamp",message,severity)
      SELECT id,system_id,"timestamp"+interval '1 microsecond','other task','notice' FROM events`);
    await extractTemplatesAndDedup(db,selected);
    await extractTemplatesAndDedup(db,selected);
    const rows = await db('events').orderBy('timestamp');
    assert.ok(rows[0].template_id);
    assert.equal(rows[1].template_id,null);
    assert.equal((await db('message_templates').first()).occurrence_count,1);
    await assert.rejects(extractTemplatesAndDedup(db,[{...selected[0],timestamp:undefined}]),/partition key/);
    assert.equal((await db('message_templates').first()).occurrence_count,1);
  });

  await t.test('idle scans skip ES, ACK, stale rows, paid work and the recovery probe', async tc => {
    await reset(1);
    await pg.exec(`
      INSERT INTO events(id,system_id,"timestamp",message,severity,acknowledged_at)
        SELECT gen_random_uuid(),md5(owner)::uuid,now()-interval '1 second',
          'Failed to start worker.service - Daily inventory.','error',CASE WHEN ack THEN now() END
        FROM (VALUES('pg',false),('es',false),('pg',true)) x(owner,ack);
      INSERT INTO events(id,system_id,"timestamp",message,severity) VALUES
        (gen_random_uuid(),md5('pg')::uuid,now()-interval '1 second','Failed to start worker.service - Example.','info');
    `);
    let calls = 0;
    const local = () => runPerEventScoringJob(db, {
      async scoreEvents() { calls++; throw new Error('unexpected cloud request'); },
    } as unknown as LlmAdapter, {localOnly:true, maxChunks:1});
    tc.after(async () => { await db('app_config').where({key:'llm_provider_health'}).del(); });
    await db('app_config').insert({key:'llm_provider_health',value:{
      state:'paused',pause_until:new Date(Date.now()-10000).toISOString(),consecutive_failures:1,
    }});
    assert.equal((await local()).scored,0);
    assert.equal(await count('message_templates'),0);
    await db('app_config').where({key:'llm_provider_health'}).del();
    assert.equal((await local()).scored,1);
    const rows=await db('events').whereNotNull('scored_at');
    assert.equal(rows.length,1);
    assert.equal(rows[0].system_id,pgId);
    assert.equal(rows[0].acknowledged_at,null);
    assert.equal((await db('events').whereNotNull('template_id')).length,2);
    assert.equal(await count('message_templates'),2);
    assert.equal((await local()).templates,0);
    assert.equal(calls,0);
    assert.equal(await count('llm_usage'),0);
  });

  const idle = () => runPerEventScoringJob(db, {
    async scoreEvents() { assert.fail('unexpected provider call on a local page'); },
  } as unknown as LlmAdapter, { localOnly:true });
  const recentCopy = async (key:string, message = 'failed job') => {
    const rows = await db.raw(`
      INSERT INTO events(id,system_id,"timestamp",received_at,message,severity)
      VALUES(md5(?)::uuid,md5('pg')::uuid,date_trunc('second',now())-interval '2 seconds'
          + interval '791 microseconds',now(),?,'error') RETURNING id`, [key, message]);
    return rows.rows[0].id;
  };

  await t.test('local cache hit, direct evidence and a miss share one link update per event', async tc => {
    await reset();
    assert.equal((await run()).scored,1);
    const original = await db('message_templates').first();
    const a = await recentCopy('hitA'), b = await recentCopy('hitB');
    const c = await recentCopy('direct','Failed to start worker.service - Scheduler.');
    const d = await recentCopy('pending','nonstandard fresh probe');
    await pg.exec(`
      CREATE TABLE writes(id uuid, marked bool);
      CREATE FUNCTION record_link() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO writes VALUES(NEW.id,NEW.scored_at IS NOT NULL); RETURN NEW; END $$;
      CREATE TRIGGER record_link AFTER UPDATE ON events FOR EACH ROW EXECUTE FUNCTION record_link();
    `);
    tc.after(async () => {await pg.exec('DROP TRIGGER record_link ON events; DROP FUNCTION record_link(); DROP TABLE writes');});
    const before = { ...localPageStats };
    const p = await idle();
    assert.equal(localPageStats.linked,before.linked+4);
    assert.equal(localPageStats.marked,before.marked+3);
    assert.equal(localPageStats.cache_marked,before.cache_marked+2);
    assert.equal(localPageStats.unscored,before.unscored+1);
    assert.equal(p.errors,0);
    assert.equal(p.scored,3);
    assert.equal(p.templates,3);
    assert.ok(p.batchWakeAt);
    assert.equal(await count('writes'),4);
    assert.equal((await db('writes').where({marked:true})).length,3);
    assert.equal((await db('events').whereIn('id',[a,b,c,d]).whereNotNull('template_id')).length,4);
    assert.equal((await db('events').where({id:d}).first()).scored_at,null);
    assert.equal((await db('event_scores').whereIn('event_id',[a,b]).andWhere('score','>',0.89)).length,2);
    assert.equal((await db('event_scores').where({event_id:d})).length,0);
    assert.equal((await db('events').where({id:c}).whereNotNull('scored_at')).length,1);
    const updated = await db('message_templates').where({id:original.id}).first();
    assert.equal(updated.occurrence_count,3);
    assert.equal(updated.score_count,original.score_count);
    assert.deepEqual(updated.last_scored_at,original.last_scored_at);
    assert.deepEqual(updated.cached_scores,original.cached_scores);
    assert.equal((await idle()).templates,0);
    assert.equal(await count('writes'),4);
    assert.equal(await count('llm_usage'),1);
  });

  await t.test('expiry and context changes never publish a local hit or replace the cache', async () => {
    await reset();
    await run();
    const first = await db('message_templates').first();
    await db('message_templates').update({last_scored_at:new Date(Date.now()-7*3600_000)});
    const expired = await recentCopy('expired');
    assert.equal((await idle()).scored,0);
    await db('message_templates').update({last_scored_at:new Date(Date.now()-1000)});
    await db('log_sources').insert({id:pgId,system_id:pgId,label:'changed'});
    try {
      const changed = await recentCopy('context');
      const p = await idle();
      assert.equal(p.scored,0);
      assert.equal(p.errors,0);
      assert.ok(p.batchWakeAt);
      const rows = await db('events').whereIn('id',[expired,changed]);
      assert.ok(rows.every(e=>e.template_id===first.id && e.scored_at===null));
      const after = await db('message_templates').first();
      assert.equal(after.occurrence_count,3);
      assert.deepEqual(after.cached_scores,first.cached_scores);
      assert.equal(await count('llm_usage'),1);
    } finally { await db('log_sources').where({id:pgId}).del(); }
  });

  await t.test('a suppressed score rolls back all new links and counters, then retries once', async () => {
    await reset();
    await run();
    const first=await db('message_templates').first();
    const a=await recentCopy('retryA');
    const b=await recentCopy('retryB','pending warm job');
    await pg.exec('CREATE TRIGGER skip_score BEFORE INSERT ON event_scores FOR EACH ROW EXECUTE FUNCTION skip_score()');
    try {
      const p = await idle();
      assert.equal(p.scored,0);
      assert.equal(p.errors,2);
      assert.equal(p.batchWakeAt,undefined);
      assert.equal((await db('events').whereIn('id',[a,b]).whereNull('scored_at').whereNull('template_id')).length,2);
      assert.equal(await count('message_templates'),1);
      assert.deepEqual(await db('message_templates').first(),first);
    } finally {await pg.exec('DROP TRIGGER skip_score ON event_scores');}
    assert.equal((await idle()).scored,1);
    assert.equal((await db('message_templates').where({id:first.id}).first()).occurrence_count,2);
    assert.equal(await count('llm_usage'),1);
  });

  for (const code of ['40001','40P01']) {
    await t.test('local retry re-plans the entire page and counts once on ' + code, async tc => {
      await reset();
      await run();
      const id = await recentCopy(code);
      await pg.exec(`
        CREATE SEQUENCE idle_attempt;
        CREATE FUNCTION retry_idle() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF nextval('idle_attempt')=1 THEN RAISE EXCEPTION 'forced' USING ERRCODE='${code}'; END IF;
            RETURN NEW;
          END $$;
        CREATE TRIGGER retry_idle BEFORE UPDATE OF scored_at ON events FOR EACH ROW EXECUTE FUNCTION retry_idle();
      `);
      tc.after(async()=>{await pg.exec('DROP TRIGGER retry_idle ON events; DROP FUNCTION retry_idle(); DROP SEQUENCE idle_attempt');});
      const p=await idle();
      assert.equal(p.scored,1);
      assert.equal(p.errors,0);
      assert.equal(Number((await db('idle_attempt').first()).last_value),2);
      assert.equal((await db('message_templates').first()).occurrence_count,2);
      assert.equal((await db('event_scores').where({event_id:id})).length,1);
      assert.equal(await count('llm_usage'),1);
    });
  }

  for (const conflict of ['ES','microsecond','linked','prior score','ACK'] as const) {
    await t.test('local publication rechecks ' + conflict + ' after reservation', async tc => {
      await reset();
      await run();
      const id = await recentCopy('check');
      const before = { ...localPageStats };
      const change = {
        ES: "INSERT INTO es_event_metadata(system_id,es_event_id) VALUES(md5('es')::uuid,md5('check')::uuid::text)",
        microsecond: `UPDATE events SET "timestamp"="timestamp"+interval '1 microsecond' WHERE id=md5('check')::uuid`,
        linked: "UPDATE events SET template_id=(SELECT id FROM message_templates) WHERE id=md5('check')::uuid",
        'prior score': "INSERT INTO event_scores VALUES(gen_random_uuid(),md5('check')::uuid::text,1,0.7,'event')",
        ACK: "UPDATE events SET acknowledged_at=now() WHERE id=md5('check')::uuid",
      }[conflict];
      // Fire at reservation even when a conflict locked an existing row
      // without rewriting it. A counter update happens too late for this race.
      await pg.exec(`
        CREATE FUNCTION during_reserve() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN ${change}; RETURN NULL; END $$;
        CREATE TRIGGER during_reserve AFTER INSERT ON message_templates
          FOR EACH STATEMENT EXECUTE FUNCTION during_reserve();
      `);
      tc.after(async()=>{await pg.exec('DROP TRIGGER during_reserve ON message_templates; DROP FUNCTION during_reserve()');});
      const p = await idle();
      const row = await db('events').where({id}).first();
      assert.equal(p.scored,0);
      assert.equal(row.scored_at,null);
      assert.equal((await db('event_scores').where({event_id:id})).length,0);
      assert.equal(await count('llm_usage'),1);
      if (conflict === 'ACK') {
        assert.ok(row.template_id && row.acknowledged_at);
        assert.equal(p.errors,0);
        assert.equal(localPageStats.acknowledged,before.acknowledged+1);
        assert.equal(localPageStats.marked,before.marked);
        assert.equal((await db('message_templates').first()).occurrence_count,2);
      } else {
        assert.equal(row.template_id,null);
        assert.equal(p.errors,1);
        assert.equal(localPageStats.aborted,before.aborted+1);
        assert.equal(localPageStats.linked,before.linked);
        assert.equal((await db('message_templates').first()).occurrence_count,1);
      }
    });
  }

  await t.test('an oversized local page keeps the bounded commit path and never calls the model', async () => {
    await reset(0);
    const before = { ...localPageStats };
    await pg.exec(`
      INSERT INTO events(id,system_id,"timestamp",received_at,message,severity)
        SELECT gen_random_uuid(),md5('pg')::uuid,now()-interval '1 second',now(),
          'worker.service: Failed with result ''exit-code''.','error' FROM generate_series(1,1001)
    `);
    const p = await idle();
    assert.equal(p.errors,0);
    assert.equal(p.scored,1001);
    assert.equal(localPageStats.fallback_pages,before.fallback_pages+1);
    assert.equal(localPageStats.fallback_events,before.fallback_events+1001);
    assert.equal(localPageStats.committed,before.committed);
    assert.equal(await count('llm_usage'),0);
    assert.equal((await db('message_templates').first()).occurrence_count,1001);
  });

  await t.test('scheduled PostgreSQL pages combine fresh and retained links', async group => {
    await reset(0);
    await pg.exec(`
      CREATE TABLE windows(id uuid,from_ts timestamptz);
      CREATE TABLE analysis_jobs(system_id uuid,window_id uuid,to_ts timestamptz,held boolean,historical boolean);
      CREATE TABLE event_changes(id uuid, marked bool, linked bool);
      CREATE FUNCTION count_event_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO event_changes VALUES(NEW.id,NEW.scored_at IS NOT NULL,
            OLD.template_id IS DISTINCT FROM NEW.template_id);
          RETURN NEW;
        END $$;
      CREATE TRIGGER count_event_change AFTER UPDATE ON events FOR EACH ROW EXECUTE FUNCTION count_event_change();
    `);
    group.mock.method(EsEventSource.prototype,'getUnscoredEvents',async () => []);
    group.after(async () => {await pg.exec(`
      DROP TRIGGER count_event_change ON events;
      DROP FUNCTION count_event_change();
      DROP TABLE event_changes,windows,analysis_jobs;
    `);});
    const calls:string[] = [];
    const scheduled = () => runPerEventScoringJob(db, {
      async scoreEvents(batch:Array<{message:string}>) {
        calls.push(...batch.map(e=>e.message));
        return { scores:batch.map(()=>score), usage };
      },
    } as unknown as LlmAdapter, {passMs:90_000,prioritizeLive:true,maxChunks:1,chunkSize:2000});
    const clear = async () => { calls.length=0; await db('event_changes').del(); };

    await group.test('mixed retries combine new cache hits, keep existing counts and avoid writes on retained misses', async () => {
      await reset();
      await run();
      const original=await db('message_templates').first();
      const oldHit=await recentCopy('old-hit');
      const oldMiss=await recentCopy('old-miss','previously deferred job');
      const selected=(await db.raw('SELECT id,system_id,message,severity,"timestamp"::text AS "timestamp" FROM events WHERE scored_at IS NULL')).rows;
      await extractTemplatesAndDedup(db,selected);
      const newHit=await recentCopy('fresh-hit');
      const direct=await recentCopy('direct','Failed to start worker.service - Scheduler.');
      const newMiss=await recentCopy('new-miss','previously deferred job');
      await clear();
      const p=await scheduled();
      assert.equal(p.errors,0);
      assert.equal(p.scored,5);
      assert.deepEqual(calls,['previously deferred job']);
      const writes = await db('event_changes');
      const writesFor = (id:string) => writes.filter(r=>r.id===id).map(r=>[r.linked,r.marked]);
      assert.deepEqual(writesFor(oldHit),[[false,true]]);
      assert.deepEqual(writesFor(oldMiss),[[false,true]]);
      assert.deepEqual(writesFor(newHit),[[true,true]]);
      assert.deepEqual(writesFor(direct),[[true,true]]);
      assert.deepEqual(writesFor(newMiss),[[true,false],[false,true]]);
      assert.equal((await db('message_templates').where({id:original.id}).first()).occurrence_count,3);
      assert.equal((await db('message_templates').where({id:(await db('events').where({id:newMiss}).first()).template_id}).first()).occurrence_count,2);
      assert.equal(await count('llm_usage'),2);
      assert.equal((await scheduled()).scored,0);
      assert.equal(await count('event_changes'),6);
    });

    await group.test('an ACK during another request excludes the next template before billing', async () => {
      await reset(0);
      const one=await recentCopy('one','first candidate');
      const two=await recentCopy('two','other candidate');
      await clear();
      const p=await runPerEventScoringJob(db,{
        async scoreEvents(batch:Array<{message:string}>) {
          calls.push(batch[0].message);
          if (calls.length===1) {
            await db('events').where({id:batch[0].message==='first candidate' ? two : one})
              .update({acknowledged_at:db.fn.now()});
          }
          return {scores:[score],usage};
        },
      } as unknown as LlmAdapter,{passMs:90_000,prioritizeLive:true,maxChunks:1});
      assert.equal(p.scored,1);
      assert.equal(p.errors,0);
      assert.equal(calls.length,1);
      assert.equal(await count('llm_usage'),1);
      assert.equal(await count('event_scores'),1);
    });

    await group.test('an existing link can move to a different group exactly once', async () => {
      await reset();
      await run();
      const prior=await db('message_templates').first();
      const id=await recentCopy('reassigned','Failed to start worker.service - Scheduler.');
      await db('events').where({id}).update({template_id:prior.id});
      await clear();
      const p=await scheduled();
      assert.equal(p.scored,1);
      assert.equal(p.errors,0);
      assert.equal(calls.length,0);
      assert.equal(await count('event_changes'),1);
      const event=await db('events').where({id}).first();
      assert.notEqual(event.template_id,prior.id);
      assert.equal((await db('message_templates').where({id:event.template_id}).first()).occurrence_count,1);
      await db('events').where({id}).update({scored_at:null});
      await db('event_scores').where({event_id:id}).del();
      await clear();
      assert.equal((await scheduled()).scored,1);
      assert.equal(await count('event_changes'),1);
      assert.equal((await db('message_templates').where({id:event.template_id}).first()).occurrence_count,1);
    });

    await group.test('a scheduled retry uses a fresh snapshot and bills only once', async tc => {
      await reset(0);
      await recentCopy('fail-once','data flow interrupted');
      await pg.exec(`
        CREATE SEQUENCE scheduled_attempt;
        CREATE FUNCTION retry_scheduled() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF nextval('scheduled_attempt')=1 THEN RAISE EXCEPTION 'retry' USING ERRCODE='40001'; END IF;
            RETURN NEW;
          END $$;
        CREATE TRIGGER retry_scheduled BEFORE UPDATE OF template_id ON events FOR EACH ROW EXECUTE FUNCTION retry_scheduled();
      `);
      tc.after(async()=>{await pg.exec('DROP TRIGGER retry_scheduled ON events; DROP FUNCTION retry_scheduled(); DROP SEQUENCE scheduled_attempt');});
      await clear();
      const before=localPageStats.regular_retries;
      const p=await scheduled();
      assert.equal(p.errors,0);
      assert.equal(p.scored,1);
      assert.equal(localPageStats.regular_retries,before+1);
      assert.equal((await db('message_templates').first()).occurrence_count,1);
      assert.equal(await count('llm_usage'),1);
      assert.equal(calls.length,1);
    });

    for (const remaining of [0,1]) {
      await group.test('ACK before dispatch leaves '+remaining+' eligible occurrence(s) on the invoice', async tc => {
        await reset(0);
        const first=await recentCopy('first','delayed request');
        await db.raw(`UPDATE events SET "timestamp"="timestamp"-interval '1 second' WHERE id=?`,[first]);
        if (remaining) await recentCopy('second','delayed request');
        await pg.exec(`
          CREATE FUNCTION ack_link() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN UPDATE events SET acknowledged_at=now() WHERE id=md5('first')::uuid; RETURN NEW; END $$;
          CREATE TRIGGER ack_link AFTER INSERT ON message_templates FOR EACH ROW EXECUTE FUNCTION ack_link();
        `);
        tc.after(async()=>{await pg.exec('DROP TRIGGER ack_link ON message_templates; DROP FUNCTION ack_link()');});
        await clear();
        const p=await scheduled();
        assert.equal(p.errors,0);
        assert.equal(p.scored,remaining);
        assert.equal(calls.length,remaining);
        assert.equal(await count('llm_usage'),remaining);
        if (remaining) assert.equal((await db('llm_usage').first()).event_count,1);
        const e=await db('events').where({id:first}).first();
        assert.ok(e.acknowledged_at && e.template_id && !e.scored_at);
        assert.equal((await db('message_templates').first()).occurrence_count,remaining+1);
        assert.equal((await db('event_scores').where({event_id:first})).length,0);
      });
    }

    await group.test('failure to publish a local result rolls back assignments before billing another group', async () => {
      await reset(0);
      await recentCopy('failure','Failed to start worker.service - Scheduler.');
      await recentCopy('miss','not cached yet');
      await pg.exec('CREATE TRIGGER skip_score BEFORE INSERT ON event_scores FOR EACH ROW EXECUTE FUNCTION skip_score()');
      try {
        await clear();
        const p=await scheduled();
        assert.ok(p.errors && p.morePending);
        assert.equal(calls.length,0);
        assert.equal(await count('llm_usage'),0);
        assert.equal(await count('event_changes'),0);
        assert.equal(await count('message_templates'),0);
      } finally { await pg.exec('DROP TRIGGER skip_score ON event_scores'); }
    });
  });

  await t.test('a billed truncation uses the scoring policy endpoint and stays unscored',async tc=>{
    await reset();
    tc.after(async()=>{ await db('app_config').whereIn('key',['openai_model','openai_api_key','openai_base_url']).del(); });
    await pg.exec(`INSERT INTO app_config(key,value) VALUES
      ('openai_model','"gpt-6-luna"'),('openai_api_key','"test"'),('openai_base_url','"https://new.invalid/v1"')`);
    invalidateAiConfigCache();
    tc.after(()=>invalidateAiConfigCache());
    const adapter=new OpenAiAdapter({apiKey:'test',baseUrl:'https://old.invalid/v1',model:'stale'});
    const sent:{url:string;model:string}[]=[];
    tc.mock.method(globalThis,'fetch',async (url:string,options:RequestInit)=>{
      sent.push({url:String(url),model:JSON.parse(String(options.body)).model});
      return new Response(JSON.stringify({
        choices:[{finish_reason:'length',message:{content:'{}'}}],
        usage:{prompt_tokens:1000,completion_tokens:100,prompt_tokens_details:{cached_tokens:100}},
      }));
    });
    const job=await runPerEventScoringJob(db,adapter,{systemId:pgId,maxChunks:1});
    assert.equal(job.errors,1);
    assert.equal(await count('event_scores'),0);
    assert.equal((await db('events').first()).scored_at,null);
    const rows=await db('llm_usage').select('*');
    assert.equal(rows.length,1);
    assert.equal(rows[0].model,'gpt-6-luna');
    assert.equal(rows[0].request_count,1);
    assert.equal(rows[0].token_input,1000);
    assert.equal(rows[0].token_output,100);
    assert.equal(Number(rows[0].cost_estimate),estimateCost(1000,100,'gpt-6-luna',100,true));
    assert.deepEqual(sent,[{url:'https://new.invalid/v1/chat/completions',model:'gpt-6-luna'}]);
    assert.equal(rows[0].run_type,'per_event');
    assert.equal(rows[0].system_id,pgId);
  });
  await t.test('scheduled billed truncations defer only the failed template before paging and after linking', async tc => {
    await reset(0);
    // Isolate both the temporary tables and any scheduler state keyed by Knex.
    const trx = await db.transaction();
    tc.after(async () => { await trx.rollback(); invalidateAiConfigCache(); });
    await trx.raw('CREATE TEMP TABLE windows(id uuid, from_ts timestamptz)');
    await trx.raw('CREATE TEMP TABLE analysis_jobs(system_id uuid, window_id uuid, to_ts timestamptz, held boolean, historical boolean)');
    await trx('monitored_systems').where({id:esId}).update({event_source:'postgresql'});
    await trx('app_config').insert([
      { key:'openai_model', value:'"gpt-6-luna"' },
      { key:'openai_api_key', value:'"test"' },
      { key:'openai_base_url', value:'"https://scheduled.invalid/v1"' },
    ]);
    invalidateAiConfigCache();
    const start = Date.now();
    let elapsed = 0;
    tc.mock.method(Date, 'now', () => start + elapsed);
    const row = (n:number, message:string, system_id = pgId) => ({
      id:trx.raw('gen_random_uuid()'), system_id, message, severity:'error',
      timestamp:new Date(start - 60_000 + n * 1000),
    });
    // One oldest + three newest hides the middle. The tail is a second
    // batch for this sender. Once row 6 arrives, all four slots would be
    // repeats of the failed template without filtering before LIMIT.
    await trx('events').insert([
      row(1,'probeBroken'), row(2,'probeMiddle'), row(3,'probeTail'),
      row(4,'probeBroken'), row(5,'probeBroken'), row(1,'probeOther',esId),
    ]);
    const calls:string[] = [];
    tc.mock.method(globalThis, 'fetch', async (_url:string, init:RequestInit) => {
      const prompt = JSON.parse(String(init.body)).messages.at(-1).content;
      const message = prompt.match(/probe(?:Broken|Middle|Tail|Other)/)?.[0];
      calls.push(message);
      const truncate = message === 'probeBroken' && elapsed < 180_000;
      return Response.json({
        choices:[{finish_reason:truncate ? 'length' : 'stop',
          message:{content:truncate ? '{}' : JSON.stringify({scores:[{event_id:1, ...score}]})}}],
        usage:{prompt_tokens:1000,completion_tokens:100,prompt_tokens_details:{cached_tokens:100}},
      });
    });
    const adapter = new OpenAiAdapter({apiKey:'test',baseUrl:'https://scheduled.invalid/v1'});
    const step = (ms:number) => {
      elapsed = ms;
      return runPerEventScoringJob(trx,adapter,{chunkSize:4,maxChunks:1,passMs:90_000,prioritizeLive:true});
    };
    const first = await step(0);
    assert.equal(first.errors,1);
    assert.equal(first.scored,1);
    assert.deepEqual([...calls].sort(),['probeBroken','probeOther']);
    assert.equal((await trx('llm_usage').where({system_id:pgId}).first()).event_count,3);
    await trx('events').insert(row(6,'probeBroken'));
    assert.equal((await trx('events').where({message:'probeBroken'}).whereNull('template_id')).length,1);
    assert.equal((await step(30_000)).scored,2);
    assert.deepEqual([...calls].sort(),['probeBroken','probeMiddle','probeOther','probeTail']);
    const blocked = await trx('events').where({message:'probeBroken'}).whereNull('scored_at');
    assert.equal(blocked.length,4);
    assert.ok(blocked[0].template_id && blocked.every(r => r.template_id === blocked[0].template_id));
    await step(59_999);
    assert.equal(calls.length,4);
    assert.equal((await step(60_000)).errors,1);
    assert.equal(calls.length,5);
    await step(120_000);
    await step(179_999);
    assert.equal(calls.length,5);
    assert.equal((await step(180_000)).scored,4);
    await step(180_001);
    assert.deepEqual(calls.slice(4),['probeBroken','probeBroken']);
    assert.equal((await trx('events').whereNull('scored_at')).length,0);
    assert.equal((await trx('event_scores')).length,7);
    const template = await trx('message_templates').where({id:blocked[0].template_id}).first();
    assert.equal(template.occurrence_count,4);
    assert.equal(template.score_count,1);
    const billed = await trx('llm_usage').orderBy('event_count');
    assert.deepEqual(billed.map(r => r.event_count),[1,1,1,3,4,4]);
    assert.ok(billed.every(r => r.request_count === 1 && r.token_input === 1000 && r.token_output === 100 &&
      Number(r.cost_estimate) === estimateCost(1000,100,'gpt-6-luna',100,true)));
  });
  await t.test('a broker connection keeps each event, ACK boundary and separate errors under a shared score',async()=>{
    await reset(0);
    const start=Math.floor(Date.now()/3600000)*3600-3600;
    const row=(n:number)=>({system_id:pgId,log_source_id:pgId,facility:'daemon',host:'broker',source_ip:'192.0.2.9',
      timestamp:new Date((start+n)*1000).toISOString(),program:'mosquitto',severity:'notice',
      message:(start+n)+': New connection from 192.0.2.5:'+(40000+n)+' on port 1883.'});
    const insert=async(n:number)=>db('events').insert({...row(n),id:db.raw('md5(?::text)::uuid',[String(n)])});
    let calls=0;
    const llm={async scoreEvents(items:{message:string}[]){
      calls++;
      return {scores:items.map(e=>({...score,it_security:e.message.includes('denied')?0.9:0})),usage};
    }} as unknown as LlmAdapter;
    const compute=()=>runPerEventScoringJob(db,llm,{systemId:pgId,maxChunks:1});
    await insert(1);await insert(2);
    assert.equal((await compute()).scored,2);
    assert.equal(calls,1);
    const saved=await db('events').orderBy('timestamp');
    assert.equal(saved[0].template_id,saved[1].template_id);
    assert.equal(saved[0].message,row(1).message);
    assert.equal(saved[1].message,row(2).message);
    await db('events').where('id',saved[0].id).update({acknowledged_at:db.fn.now()});
    await insert(3);
    await db('events').insert({...row(4),id:db.raw('gen_random_uuid()'),message:row(4).message+' denied'});
    assert.equal((await compute()).scored,2);
    assert.equal(calls,2);
    const report=await new PgEventSource(db).getWindowEvidence(pgId,row(0).timestamp,row(5).timestamp,
      {limit:10,excludeAcknowledged:false,filterNormal:false});
    assert.equal(report.active,3);
    assert.equal(report.examples.find(e=>e.acknowledged)?.count,1);
    assert.equal(report.examples.find(e=>!e.acknowledged && !e.message.includes('denied'))?.count,2);
    assert.ok(report.maxima.it_security>0.8);
    assert.equal(await count('events'),4);
    assert.equal(await count('message_templates'),2);
    await reset(0);
    await db('app_config').where({key:'token_optimization'}).update({value:{scoring_batch_size:1,score_cache_enabled:false}});
    try {
      await insert(1);await insert(2);
      assert.equal((await compute()).scored,2);
      assert.equal(calls,4);
      assert.equal(await count('message_templates'),2);
    } finally {
      await db('app_config').where({key:'token_optimization'}).update({value:{scoring_batch_size:1}});
    }
  });
  await t.test('auto-resume keeps verified caches, with a single probe only if all templates hit',async tc=>{
    await reset(2);
    await pg.exec("UPDATE events SET message='kernel panic' WHERE id=md5('2')::uuid");
    tc.after(async()=>{ await db('app_config').whereIn('key',['llm_quota_recovery_v2','llm_provider_health']).del(); });
    await db('app_config').insert({key:'llm_quota_recovery_v2',value:{done_at:new Date().toISOString()}});
    assert.equal((await run()).scored,2);
    const originals=await db('message_templates').whereNotNull('cached_scores').orderBy('id');
    assert.equal(originals.length,2);
    const pause=async()=>{
      const state={state:'paused',reason:'quota',consecutive_failures:1,
        last_error_at:new Date(Date.now()-90000).toISOString(),pause_until:new Date(Date.now()-30000).toISOString()};
      await db('app_config').insert({key:'llm_provider_health',value:state}).onConflict('key').merge();
      await db('events').update({scored_at:null});
      await db('event_scores').del();
    };
    await pause();
    await pg.exec(`INSERT INTO events(id,system_id,"timestamp",message,severity)
      VALUES(gen_random_uuid(),md5('pg')::uuid,now()-interval '1 second','redirect loop','error')`);
    let calls=0;
    assert.equal((await run(async()=>{ calls++; })).scored,3);
    assert.equal(calls,1);
    const health=async()=> (await db('app_config').where({key:'llm_provider_health'}).first()).value.state;
    assert.equal(await health(),'ok');
    const retained=await db('message_templates').whereIn('id',originals.map(x=>x.id)).orderBy('id');
    assert.deepEqual(retained.map(x=>x.last_scored_at),originals.map(x=>x.last_scored_at));
    assert.deepEqual(retained.map(x=>x.cached_scores),originals.map(x=>x.cached_scores));
    await pause();
    calls=0;
    assert.equal((await run(async()=>{ calls++; })).scored,3);
    assert.equal(calls,1);
    assert.equal(await health(),'ok');
    assert.equal((await db('message_templates').whereNotNull('cached_scores')).length,3);
    await pause();
    const failed=await run(async()=>{throw new Error('probe interrupted');});
    assert.equal(failed.errors,1);
    assert.equal(failed.scored,2);
    assert.equal(await health(),'paused');
    assert.equal((await db('message_templates').whereNotNull('cached_scores')).length,3);
    assert.equal(await count('llm_usage'),4);
  });
  await t.test('microsecond keys, batch checks and durable billing before a second invalid response', async () => {
    await reset(100);
    const result = await run();
    assert.equal(result.scored,100);
    assert.equal(ownerQueries,2);
    assert.equal(await count('event_scores'),100);
    assert.equal((await db('llm_usage').first()).event_count,100);
    assert.equal((await db('events').whereNull('scored_at')).length,0);
    await reset(2);
    await pg.exec("UPDATE events SET message='kernel panic' WHERE id=md5('2')::uuid");
    let billedBeforeNext = -1;
    let calls = 0;
    const llm = { async scoreEvents() {
      if (++calls === 2) billedBeforeNext = await count('llm_usage');
      return { scores:calls === 1 ? [score] : [], usage };
    } } as unknown as LlmAdapter;
    const partial = await runPerEventScoringJob(db,llm,{systemId:pgId,maxChunks:1});
    assert.equal(billedBeforeNext,1);
    assert.equal(partial.scored,1);
    assert.equal(partial.errors,1);
    const rows = await db('llm_usage');
    assert.equal(rows.length,2);
    assert.ok(rows.every(r=>r.system_id===pgId && r.token_input===1000 && r.cost_estimate>0));
  });
  await t.test('one timestamp can contain many unrelated event identifiers', async () => {
    await reset(200);
    await pg.exec("UPDATE events SET timestamp=date_trunc('hour',now())-interval '10 min'");
    const result = await run();
    assert.equal(result.scored,200);
    assert.equal(result.errors,0);
    assert.equal((await db('events').whereNull('scored_at')).length,0);
    assert.equal(await count('event_scores'),200);
    assert.equal(await count('llm_usage'),1);
  });
  await t.test('PG duplicates at either selection boundary, outside the page and across stores', async () => {
    await reset();
    await pg.exec(`INSERT INTO events(id,system_id,"timestamp",message)
      SELECT id,system_id,"timestamp"+interval '1 microsecond',message FROM events`);
    const page = await new PgEventSource(db).getUnscoredEvents(pgId,2);
    assert.equal(page.length,2);
    assert.notEqual(page[0].timestamp,page[1].timestamp);
    assert.equal((await run()).scored,0);
    await pg.exec(`UPDATE events SET "timestamp"=now()-interval '12 days'
      WHERE "timestamp"=(SELECT min("timestamp") FROM events)`);
    assert.equal((await run()).scored,0);
    await reset();
    await pg.exec('INSERT INTO es_event_metadata(system_id,es_event_id) SELECT gen_random_uuid(),id::text FROM events');
    assert.equal((await run()).scored,0);
    assert.equal(await count('llm_usage'),0);
    assert.equal(await count('message_templates'),0);
    assert.equal((await db('events').whereNotNull('scored_at')).length,0);
    await pg.exec("DELETE FROM es_event_metadata; INSERT INTO event_scores SELECT gen_random_uuid(),id::text,1,0.1,'event' FROM events");
    assert.equal((await run()).scored,0);
    assert.equal(await count('llm_usage'),0);
    assert.equal((await db('event_scores').first()).score,0.1);
  });
  await t.test('ACK during a paid batch preserves sibling rows, positional scores and usage', async tc => {
    await reset(4);
    const configure = (size:number) => db('app_config').where({key:'token_optimization'})
      .update({value:{scoring_batch_size:size}});
    tc.after(async () => { await configure(1); });
    await configure(20);
    await pg.exec(`UPDATE events SET message='independent' WHERE id=md5('3')::uuid;
      UPDATE events SET message='cancelled' WHERE id=md5('4')::uuid`);
    const calls:string[][] = [];
    const llm = {async scoreEvents(batch:Array<{message:string}>) {
      calls.push(batch.map(e=>e.message));
      // Cancel the representative of a repeated group and all rows of a
      // different template after selection, before publishing the response.
      await pg.exec("UPDATE events SET acknowledged_at=now() WHERE id IN (md5('1')::uuid,md5('4')::uuid)");
      return {scores:[0.25,0.75,0.5].map(it_security=>({...score,it_security})),usage};
    }} as unknown as LlmAdapter;
    const step = () => runPerEventScoringJob(db,llm,{systemId:pgId,maxChunks:1});
    const first = await step();
    assert.equal(first.scored,2);
    assert.equal(first.errors,0);
    assert.equal((await step()).scored,0);
    assert.deepEqual(calls,[['failed job','independent','cancelled']]);
    const {rows} = await db.raw(`
      SELECT acknowledged_at IS NOT NULL AS ack, scored_at IS NOT NULL AS done, s.score
      FROM events e LEFT JOIN event_scores s ON s.event_id=e.id::text ORDER BY e.timestamp
    `);
    assert.deepEqual(rows,[
      {ack:true,done:false,score:null}, {ack:false,done:true,score:0.25},
      {ack:false,done:true,score:0.75}, {ack:true,done:false,score:null},
    ]);
    const templates=await db('message_templates').orderBy('template_text');
    assert.deepEqual(templates.map(t=>[t.template_text,t.occurrence_count,t.score_count ?? 0]),[
      ['cancelled',1,0], ['failed job',2,1], ['independent',1,1],
    ]);
    assert.equal(templates[0].cached_scores,null);
    assert.deepEqual(await db('llm_usage').select('request_count','event_count','token_input'),
      [{request_count:1,event_count:4,token_input:1000}]);
  });
  await t.test('a fully acknowledged response cannot cancel later requests or populate the cache', async () => {
    await reset(2);
    await pg.exec("UPDATE events SET message='other' WHERE id=md5('2')::uuid");
    let calls=0;
    const result=await run(async()=>{
      if (++calls===1) await pg.exec("UPDATE events SET acknowledged_at=now() WHERE id=md5('1')::uuid");
    });
    assert.equal(result.errors,0);
    assert.equal(result.scored,1);
    assert.equal(calls,2);
    assert.equal(await count('llm_usage'),2);
    assert.equal((await db('events').whereNotNull('scored_at').first()).message,'other');
    assert.equal((await db('message_templates').where({template_text:'failed job'}).first()).cached_scores,null);
    assert.equal(await count('event_scores'),1);
  });
  await t.test('ACK also excludes only the matching ES metadata row, even for opaque IDs', async tc => {
    await reset(0);
    tc.mock.method(EsEventSource.prototype,'getUnscoredEvents',async () =>
      ['index::A','index::B'].map(id=>({id,system_id:esId,message:'same',timestamp:'2026-01-01T00:00:00.123Z'})));
    const result=await run(async()=>{
      await db('es_event_metadata').where({es_event_id:'index::A'}).update({acknowledged_at:db.fn.now()});
    },esId);
    assert.equal(result.scored,1);
    assert.equal(result.errors,0);
    assert.equal((await db('es_event_metadata').where({es_event_id:'index::A'}).first()).scored_at,null);
    assert.deepEqual(await db('event_scores').select('event_id'),[{event_id:'index::B'}]);
    assert.equal(await count('llm_usage'),1);
  });
  await t.test('a serialization failure retries only publication, never the paid call', async tc => {
    await reset(2);
    await pg.exec(`
      CREATE SEQUENCE publish_attempt;
      CREATE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF nextval('publish_attempt')=1 THEN RAISE EXCEPTION 'concurrent change' USING ERRCODE='40001'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER retry_marker BEFORE UPDATE OF scored_at ON events FOR EACH ROW EXECUTE FUNCTION fail_once();
    `);
    tc.after(async()=>{await pg.exec('DROP TRIGGER retry_marker ON events; DROP FUNCTION fail_once(); DROP SEQUENCE publish_attempt');});
    let calls=0;
    const result=await run(async()=>{calls++;});
    assert.equal(result.scored,2);
    assert.equal(result.errors,0);
    assert.equal(await count('event_scores'),2);
    assert.equal(calls,1);
    assert.equal(await count('llm_usage'),1);
    assert.equal((await db('message_templates').first()).score_count,1);

    // A second conflict is a real failure. Keep usage, publish nothing
    // and let the scheduler decide when to retry.
    await reset(2);
    await pg.exec(`CREATE OR REPLACE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      RAISE EXCEPTION 'deadlock' USING ERRCODE='40P01';
    END $$`);
    const failed=await run(async()=>{calls++;});
    assert.equal(failed.scored,0);
    assert.equal(failed.errors,2);
    assert.equal(ownerQueries,3); // selection, initial publication and a single retry
    assert.equal(calls,2);
    assert.equal(await count('llm_usage'),1);
    assert.equal(await count('event_scores'),0);
    assert.equal((await db('events').whereNotNull('scored_at')).length,0);
  });
  await t.test('deleted, moved and conflicting rows are not marked even with ACK, but usage survives', async () => {
    for (const sql of [
      'DELETE FROM events',
      'UPDATE events SET "timestamp"="timestamp"+interval \'1 microsecond\'',
      'UPDATE events SET system_id=gen_random_uuid()',
      'UPDATE events SET acknowledged_at=now(), "timestamp"="timestamp"+interval \'1 microsecond\'',
      "UPDATE events SET acknowledged_at=now(); UPDATE monitored_systems SET event_source='elasticsearch' WHERE id=md5('pg')::uuid",
      'INSERT INTO es_event_metadata(system_id,es_event_id) SELECT gen_random_uuid(),id::text FROM events',
    ]) {
      await reset();
      const result = await run(async () => { await pg.exec(sql); });
      await db('monitored_systems').where({id:pgId}).update({event_source:'postgresql'});
      assert.equal(result.scored,0);
      assert.equal(result.errors,1);
      assert.equal(await count('event_scores'),0);
      assert.equal((await db('events').whereNotNull('scored_at')).length,0);
      assert.equal(await count('llm_usage'),1);
    }
  });
  await t.test('a suppressed score insert rolls back all markers but retains the billed reply', async () => {
    await reset(2);
    await pg.exec(`CREATE TRIGGER skip_score BEFORE INSERT ON event_scores FOR EACH ROW EXECUTE FUNCTION skip_score()`);
    const result = await run();
    assert.equal(result.scored,0);
    assert.equal((await db('events').whereNotNull('scored_at')).length,0);
    assert.equal(await count('llm_usage'),1);
    await pg.exec('DROP TRIGGER skip_score ON event_scores');
  });
  await t.test('missing markers roll back publication even for valid all-zero results', async () => {
    await reset(2);
    const zero = { ...score, it_security: 0 };
    const llm = { async scoreEvents() { return { scores:[zero],usage }; } } as unknown as LlmAdapter;
    await pg.exec(`CREATE TRIGGER skip_marker BEFORE UPDATE OF scored_at ON events
      FOR EACH ROW EXECUTE FUNCTION skip_score()`);
    const blocked = await runPerEventScoringJob(db,llm,{systemId:pgId,maxChunks:1});
    assert.equal(blocked.scored,0);
    assert.equal((await db('events').whereNotNull('scored_at')).length,0);
    await pg.exec('DROP TRIGGER skip_marker ON events');
    const valid = await runPerEventScoringJob(db,llm,{systemId:pgId,maxChunks:1});
    assert.equal(valid.scored,2);
    assert.equal((await db('events').whereNotNull('scored_at')).length,2);
    assert.equal(await count('event_scores'),0);
  });
  await t.test('usage failure stops further paid calls before any score publication', async () => {
    await reset(2);
    await pg.exec(`UPDATE events SET message='different' WHERE id=md5('2')::uuid;
      CREATE TRIGGER skip_usage BEFORE INSERT ON llm_usage FOR EACH ROW EXECUTE FUNCTION skip_score()`);
    let calls = 0;
    const result = await run(async () => { calls++; });
    assert.equal(calls,1);
    assert.equal(result.scored,0);
    assert.equal(result.morePending,true);
    assert.equal(await count('llm_usage'),0);
    assert.equal(await count('event_scores'),0);
    assert.equal((await db('events').whereNotNull('scored_at')).length,0);
    await pg.exec('DROP TRIGGER skip_usage ON llm_usage');
  });
  await t.test('ES text IDs use only local metadata and reject ambiguous or removed owners', async t => {
    let id = 'index::text-id';
    t.mock.method(EsEventSource.prototype,'getUnscoredEvents', async () =>
      [{id,system_id:esId,message:'failure',timestamp:'2026-01-01T00:00:00.123Z'}]);
    await reset(0);
    assert.equal((await run(undefined,esId)).scored,1);
    assert.equal((await db('es_event_metadata').first()).es_event_id,id);
    assert.equal((await db('event_scores').first()).event_id,id);
    await reset(0);
    assert.equal((await run(async () => { await pg.exec('DELETE FROM es_event_metadata'); },esId)).scored,0);
    assert.equal(await count('es_event_metadata'),0);
    await reset(0);
    await db('es_event_metadata').insert({system_id:pgId,es_event_id:id});
    assert.equal((await run(undefined,esId)).scored,0);
    await reset();
    id = (await db('events').first()).id;
    assert.equal((await run(undefined,esId)).scored,0);
    assert.equal(await count('llm_usage'),0);
  });
  await t.test('priority miss survives local linking and deadline, bills once and skips an ACK', async () => {
    await reset(5);
    await pg.exec(`UPDATE events SET "timestamp"=now()-interval '2 seconds',received_at=now()-interval '1 second',
      message=CASE WHEN id=md5('5')::uuid THEN 'ordinary row' ELSE 'red widget' END`);
    const rows = await db('events').whereNot('message','ordinary row');
    const stop = startRapid(db,async()=>false);
    let calls = 0;
    const llm = {async scoreEvents(batch: unknown[]){
      calls++;
      assert.equal(batch.length,1);
      return { scores:[score], usage };
    }} as unknown as LlmAdapter;
    try {
      observeCommitted(rows,new Set(rows.map(e=>e.id)));
      const ids=prioritySelection(Date.now());
      assert.equal(ids.length,4);
      const page=await runPerEventScoringJob(db,llm,{localOnly:true,priorityIds:ids});
      assert.equal(page.scored,0);
      assert.equal(calls,0);
      assert.equal((await db('events').whereNotNull('template_id')).length,4);
      assert.equal(prioritySelection(Date.now()+31000).length,4);
      await db('events').where({id:ids[0]}).update({acknowledged_at:new Date()});
      const focused=()=>runPerEventScoringJob(db,llm,{priorityIds:ids,prioritizeLive:true,passMs:12000,maxChunks:1,chunkSize:512});
      assert.equal((await focused()).scored,3);
      assert.equal((await focused()).scored,0);
      assert.equal((await db('events').whereNull('scored_at')).length,2);
      assert.equal((await db('message_templates').first()).occurrence_count,4);
      assert.equal(await count('llm_usage'),1);
      assert.equal(calls,1);
    } finally {
      completedPriority(prioritySelection(Date.now()),0);
      await stop();
    }
  });
  await t.test('yield between requests only for a new priority ID outside the selected page',async t=>{
    await pg.exec('CREATE TEMP TABLE windows(id uuid,from_ts timestamptz); CREATE TEMP TABLE analysis_jobs(system_id uuid,window_id uuid,to_ts timestamptz,held boolean,historical boolean)');
    const stop=startRapid(db,async()=>false);
    let clock=Date.now();
    t.mock.method(Date,'now',()=>clock);
    try{
      for(const arrival of [false,true]){
        await reset(2);
        await pg.exec(`UPDATE monitored_systems SET event_source='postgresql' WHERE id=md5('es')::uuid;
          UPDATE events SET system_id=md5('es')::uuid,message='failure-B' WHERE id=md5('2')::uuid;
          UPDATE events SET message='failure-A' WHERE id=md5('1')::uuid`);
        const ids=await db('events').pluck('id');
        let calls=0;
        const llm={async scoreEvents(batch:unknown[]){
          calls++;
          clock+=13000;
          if(calls===1){
            const id=arrival?randomUUID():ids[0];
            observeCommitted([{id,system_id:pgId,message:'operation failed',severity:'error',
              timestamp:new Date(clock),received_at:new Date(clock)}],new Set([id]));
          }
          return {scores:batch.map(()=>score),usage};
        }} as unknown as LlmAdapter;
        const step=()=>runPerEventScoringJob(db,llm,{prioritizeLive:true,maxChunks:1,chunkSize:1000,passMs:90000});
        const result=await step();
        assert.equal(calls,arrival?1:2);
        assert.equal(result.scored,calls);
        completedPriority(prioritySelection(clock),0);
        if(arrival){
          assert.ok(result.morePending);
          assert.equal((await step()).scored,1);
        }
        assert.equal(calls,2);
        assert.equal(await count('llm_usage'),2);
      }
    }finally{await stop();await pg.exec('DROP TABLE windows,analysis_jobs');}
  });
  await t.test('a slow failing sender cannot occupy the first request in every scheduled pass', async t => {
    await reset(2);
    await pg.exec(`UPDATE monitored_systems SET event_source='postgresql' WHERE event_source='elasticsearch';
      UPDATE events SET system_id=md5('es')::uuid,message='failure-B' WHERE id=md5('2')::uuid;
      UPDATE events SET message='failure-A' WHERE id=md5('1')::uuid`);
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const visits: string[] = [];
    const llm = {async scoreEvents(batch: Array<{message:string}>) {
      visits.push(batch[0].message);
      clock += 91000;
      if (visits.length===1) throw new Error('test: failed request after a slow response');
      return {scores:[score], usage};
    }} as unknown as LlmAdapter;
    const step = () => runPerEventScoringJob(db,llm,{maxChunks:1,chunkSize:1000,passMs:90000});
    assert.equal((await step()).scored,0);
    assert.equal((await step()).scored,1);
    assert.equal(visits.length,2);
    assert.notEqual(visits[0],visits[1]);
    assert.equal((await step()).scored,1);
    assert.equal(visits[2],visits[0]);
    assert.equal((await db('events').whereNull('scored_at')).length,0);
  });
});
