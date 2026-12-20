import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { EsEventSource } from '../../services/EsEventSource.js';
import type { LlmAdapter } from '../llm/adapter.js';
import { runPerEventScoringJob } from './scoringJob.js';

test('Mark OK revalidates before publishing completion markers', async t => {
  const pg = new PGlite();
  const db = knex({ client:'pg', connection:{}, pool:{min:0,max:1} });
  const sql: string[] = [];
  let afterRead = '', afterRollback = '', calls = 0;
  db.client.acquireRawConnection = async () => ({
    query({text, values}: {text:string; values:unknown[]}, cb:(err:unknown,res?:unknown)=>void) {
      sql.push(text);
      pg.query(text,values).then(async result => {
        // Complete an edit between the unlocked read and the first snapshot.
        if (afterRead && /select .+ from "normal_behavior_templates"/i.test(text) && !/for share/i.test(text)) {
          await pg.exec(afterRead);
          afterRead = '';
        }
        if (afterRollback && /^rollback/i.test(text)) {
          await pg.exec(afterRollback);
          afterRollback = '';
        }
        cb(null,{...result,rowCount:result.affectedRows,command:text.trim().split(/\s/)[0].toUpperCase()});
      }).catch(cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => { await db.destroy(); await pg.close(); });
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text,es_connection_id uuid,es_config jsonb);
    INSERT INTO monitored_systems VALUES(md5('pg')::uuid,'postgresql',NULL,NULL),
      (md5('es')::uuid,'elasticsearch',gen_random_uuid(),'{"index_pattern":"unused"}');
    CREATE TABLE log_sources(id uuid,system_id uuid,label text);
    CREATE TABLE normal_behavior_templates(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),enabled boolean DEFAULT true,
      system_id uuid,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE events(id uuid DEFAULT gen_random_uuid(),system_id uuid,"timestamp" timestamptz,message text,severity text,
      host text,program text,service text,source_ip text,log_source_id uuid,scored_at timestamptz,facility text,connector_id uuid,
      acknowledged_at timestamptz,template_id uuid,received_at timestamptz,PRIMARY KEY(id,"timestamp"));
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,event_timestamp timestamptz,template_id uuid,
      acknowledged_at timestamptz,scored_at timestamptz,PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE event_scores(id uuid PRIMARY KEY,event_id text,criterion_id int,score real,score_type text,
      UNIQUE(event_id,criterion_id,score_type),reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE message_templates(id uuid PRIMARY KEY,system_id uuid,template_text text,pattern_hash text UNIQUE,
      occurrence_count int,last_seen_at timestamptz,last_scored_at timestamptz,cached_scores jsonb,
      score_count int,avg_max_score numeric);
    CREATE TABLE llm_usage(id uuid PRIMARY KEY,run_type text,model text,system_id uuid,event_count int,
      token_input int,token_output int,request_count int,cost_estimate numeric);
  `);
  await db('app_config').insert({key:'normal_skip_format',value:1});
  const owner = (await db('monitored_systems').where({event_source:'postgresql'}).first()).id;
  const external = (await db('monitored_systems').where({event_source:'elasticsearch'}).first()).id;
  const reset = async (n=1) => {
    await pg.exec(`
      TRUNCATE normal_behavior_templates,events,es_event_metadata,event_scores,message_templates,llm_usage;
      INSERT INTO normal_behavior_templates(pattern_regex,host_pattern,program_pattern)
        VALUES('^Backup: 87 failed files$','^lab$','^worker$');
      INSERT INTO events(system_id,"timestamp",message,host,program,severity)
        SELECT md5('pg')::uuid,now()-interval '5 seconds','Backup: 87 failed files','lab','worker','error'
        FROM generate_series(1,${n});
    `);
    calls = 0;
    sql.length = 0;
  };
  const run = (systemId=owner) => runPerEventScoringJob(db, {
    async scoreEvents() {
      calls++;
      return { scores:[{it_security:0,performance_degradation:0,failure_prediction:0,anomaly:0,
        compliance_audit:0,operational_risk:0.95}],
        usage:{model:'gpt-6-luna',request_count:1,token_input:5,token_output:6} };
    },
  } as unknown as LlmAdapter, {systemId,chunkSize:1000,maxChunks:1});

  await t.test('one lock and one PG confirmation for 900 distinct IDs with the same timestamp',async () => {
    await reset(900);
    const result=await run();
    assert.deepEqual([calls,result.scored,result.errors],[0,0,0]);
    const owners=sql.findIndex(s=>/monitored_systems.*order by "id".*for key share/i.test(s));
    const rules=sql.findIndex(s=>/normal_behavior_templates.*order by "id".*for share/i.test(s));
    const marked=sql.findIndex(s=>s.includes('pg_marks AS'));
    assert.ok(owners>=0 && owners<rules && rules<marked);
    assert.equal(sql.filter(s=>/normal_behavior_templates.*for share/i.test(s)).length,1);
    assert.equal(sql.filter(s=>s.includes('JOIN normal_behavior_templates n')).length,1);
    assert.equal(sql.filter(s=>s.includes('pg_marks AS')).length,1);
    assert.equal(Number((await db('events').whereNotNull('scored_at').whereNull('template_id').count('* as n').first())?.n),900);
    assert.equal((await db('event_scores').where({score_type:'event'})).length,0);
    assert.equal((await db('event_scores').where({score_type:'normal_skip_v1'})).length,900);
  });
  for (const edit of ['SET enabled=false','SET system_id=md5(\'es\')::uuid',
    "SET host_pattern='^other$'","SET program_pattern='^other$'","SET pattern_regex='^other$'",'DELETE']) {
    await t.test('score on the same pass when a stale match no longer holds: '+edit,async()=>{
      await reset();
      afterRead=edit==='DELETE' ? 'DELETE FROM normal_behavior_templates' : 'UPDATE normal_behavior_templates '+edit;
      const result=await run();
      assert.equal(afterRead,'');
      assert.deepEqual([calls,result.scored,result.errors],[1,1,0]);
      assert.ok((await db('events').first()).template_id);
      assert.ok((await db('event_scores').first()).score>0.9);
    });
  }
  await t.test('the current stored PG event must match even if changed after selection',async()=>{
    await reset();
    afterRead="UPDATE events SET host='remote'";
    const result=await run();
    assert.deepEqual([calls,result.scored,result.errors],[1,1,0]);
  });
  await t.test('a JS-only legacy match cannot skip a PG event',async()=>{
    await reset();
    await db('events').update({message:'AB'});
    await db('normal_behavior_templates').update({pattern_regex:'^\\x41B$'});
    const result=await run();
    assert.deepEqual([calls,result.scored,result.errors],[1,1,0]);
    assert.equal((await db('normal_behavior_templates').first()).pattern_regex,'^\\x41B$');
  });
  await t.test('a second valid PG rule remains eligible after an earlier JS-only hit',async()=>{
    await reset();
    await db('events').update({message:'AB'});
    await db('normal_behavior_templates').update({id:'10000000-0000-4000-8000-000000000001',pattern_regex:'^\\x41B$'});
    await db('normal_behavior_templates').insert({id:'10000000-0000-4000-8000-000000000002',system_id:owner,
      pattern_regex:'^AB$',host_pattern:'^lab$',program_pattern:'^worker$'});
    const result=await run();
    assert.deepEqual([calls,result.scored,result.errors],[0,0,0]);
    assert.equal((await db('event_scores').where({score_type:'normal_skip_v1'})).length,1);
  });
  await t.test('one concurrent ACK cannot manufacture a completion or hide its other three siblings',async()=>{
    await reset(4);
    const protectedId=(await db('events').first()).id;
    afterRead=`UPDATE events SET acknowledged_at=now() WHERE id='${protectedId}'`;
    const result=await run();
    assert.deepEqual([calls,result.scored,result.errors],[0,0,0]);
    assert.equal((await db('events').where({id:protectedId}).first()).scored_at,null);
    const records=await db('event_scores').where({score_type:'normal_skip_v1'}).pluck('event_id');
    assert.equal(records.length,3);
    assert.ok(!records.includes(protectedId));
  });

  await t.test('ACK after selection prevents both a marker and a model call',async()=>{
    await reset();
    afterRead='UPDATE events SET acknowledged_at=now()';
    const result=await run();
    assert.deepEqual([calls,result.scored,result.errors],[0,0,0]);
    assert.equal((await db('events').first()).scored_at,null);
    assert.equal((await db('event_scores')).length,0);
  });
  await t.test('retry after a serialization failure uses the new rules',async()=>{
    await reset();
    await pg.exec(`
      CREATE FUNCTION fail_skip() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'retry after changed rule' USING ERRCODE='40001';
      END $$;
      CREATE TRIGGER fail_skip BEFORE UPDATE ON events FOR EACH ROW EXECUTE FUNCTION fail_skip();
    `);
    afterRollback='DROP TRIGGER fail_skip ON events; UPDATE normal_behavior_templates SET enabled=false';
    const result=await run();
    assert.equal(afterRollback,'');
    assert.deepEqual([calls,result.scored,result.errors],[1,1,0]);
    assert.equal(sql.filter(s=>/normal_behavior_templates.*for share/i.test(s)).length,2);
  });
  await t.test('ES uses current rules with the selected message and no local raw event',async tc=>{
    tc.mock.method(EsEventSource.prototype,'getUnscoredEvents',async()=>[{
      id:'ext::a',system_id:external,message:'Backup: 87 failed files',host:'lab',program:'worker',
      timestamp:'2026-01-03T12:03:04.000Z',
    }]);
    await reset(0);
    assert.equal((await run(external)).errors,0);
    assert.equal(calls,0);
    const marker=await db('es_event_metadata').first();
    assert.ok(marker.scored_at);
    assert.equal((await db('event_scores').where({score_type:'normal_skip_v1'})).length,1);
    assert.equal(marker.template_id,null);
    await reset(0);
    afterRead='UPDATE normal_behavior_templates SET enabled=false';
    const result=await run(external);
    assert.deepEqual([calls,result.scored,result.errors],[1,1,0]);
    assert.ok((await db('es_event_metadata').first()).template_id);
  });
});
