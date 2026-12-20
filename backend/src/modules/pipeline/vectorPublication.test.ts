import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import knex from 'knex';
import { installVectorStore, indexVectorPage } from '../features/vectorStore.js';
import { archiveCalibration } from './archiveSeries.js';
import { metaAnalyzeWindow } from './metaAnalyze.js';
import { groupTemplateEvents, reserveLocalPage, linkTemplateGroups, TEMPLATE_BATCH } from './dedup.js';
import { runPerEventScoringJob } from './scoringJob.js';
import type { LlmAdapter } from '../llm/adapter.js';

test('committed archive reports and event templates reach the sleeping vector worker', async t => {
  const pg = new PGlite({ extensions: { vector } });
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (err: unknown, res?: unknown) => void) {
      pg.query(text, values).then(r => cb(null, { ...r, command: text.trim().split(/\s/)[0].toUpperCase(),
        rowCount: r.affectedRows }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  const mode = process.env.LOGPULSE_SCORE_MODE;
  process.env.LOGPULSE_SCORE_MODE = 'guarded';
  t.after(async () => {
    if (mode === undefined) delete process.env.LOGPULSE_SCORE_MODE;
    else process.env.LOGPULSE_SCORE_MODE = mode;
    await db.destroy();
    await pg.close();
  });
  const noProvider = {} as LlmAdapter;
  await pg.exec(`
    CREATE SCHEMA logpulse_vec;
    CREATE EXTENSION vector WITH SCHEMA logpulse_vec;
    CREATE TABLE app_config(key text PRIMARY KEY, value jsonb);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, event_source text, name text, es_connection_id uuid, es_config jsonb);
    INSERT INTO monitored_systems VALUES (md5('pg')::uuid,'postgresql','fixture',NULL,NULL);
    CREATE TABLE log_sources(id uuid, system_id uuid, label text);
    INSERT INTO log_sources VALUES (md5('src')::uuid,md5('pg')::uuid,'sensor');
    CREATE TABLE normal_behavior_templates(enabled boolean, system_id uuid, pattern text, pattern_regex text,
      host_pattern text, program_pattern text);
    CREATE TABLE windows(id uuid PRIMARY KEY, system_id uuid, from_ts timestamptz, to_ts timestamptz, trigger text);
    CREATE TABLE analysis_jobs(window_id uuid, system_id uuid, to_ts timestamptz, historical boolean,
      held boolean, lease_id uuid, available_at timestamptz);
    CREATE TABLE meta_results(id uuid PRIMARY KEY, window_id uuid UNIQUE, meta_scores jsonb, analysis_confidence real,
      summary text, findings jsonb, recommended_action text, key_event_ids jsonb);
    CREATE TABLE events(id uuid, system_id uuid, "timestamp" timestamptz, message text, severity text, host text,
      program text, service text, source_ip text, log_source_id uuid, scored_at timestamptz, facility text,
      connector_id uuid, acknowledged_at timestamptz, template_id uuid, received_at timestamptz, PRIMARY KEY(id,"timestamp"));
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,event_timestamp timestamptz,template_id uuid,
      acknowledged_at timestamptz,scored_at timestamptz,PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE event_scores(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), event_id text, criterion_id int,
      score real, score_type text DEFAULT 'event', UNIQUE(event_id,criterion_id,score_type),reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz,PRIMARY KEY(window_id,system_id,criterion_id));
    CREATE TABLE message_templates(id uuid PRIMARY KEY,system_id uuid,template_text text,pattern_hash text UNIQUE,
      occurrence_count int,last_seen_at timestamptz,last_scored_at timestamptz,cached_scores jsonb,
      score_count int,avg_max_score numeric,created_at timestamptz DEFAULT now());
  `);
  await installVectorStore(db);
  await indexVectorPage(db);
  // Finish the initial UUID backfill first. All subsequent writes require
  // a queue hint, otherwise the next background sweep is twelve hours away.
  assert.equal((await db('logpulse_vector_progress').where('next_sweep', '>', db.fn.now())).length, 2);
  const { id: system_id } = await db('monitored_systems').first();
  const sample = { id: '00000000-0000-4000-8000-000000000023', system_id,
    message: 'Failed to start worker.service - Daily inventory.', severity: 'error' };

  await t.test('reserving inside a snapshot does not expose hints before publication', async () => {
    await assert.rejects(db.transaction(async trx => {
      await reserveLocalPage(trx, groupTemplateEvents([sample]));
      // A savepoint makes any premature hint observable deterministically.
      // A separate worker would consume it without seeing the uncommitted row.
      assert.equal((await indexVectorPage(trx))?.template.examined, 0);
      throw new Error('discard snapshot');
    }), /discard snapshot/);
    assert.equal((await db('message_templates')).length, 0);
  });

  await t.test('both combined and standalone committed template links notify the worker', async () => {
    await db('events').insert({ ...sample, timestamp: db.raw("now()-interval '1 second'") });
    assert.equal((await runPerEventScoringJob(db, noProvider, { localOnly:true, maxChunks:1 })).scored, 1);
    const local = await db('events').where({ id: sample.id }).first();
    assert.ok(local.template_id);
    assert.equal((await indexVectorPage(db))?.template.written, 1);
    assert.ok(await db('logpulse_template_vectors').where({ source_id: local.template_id }).first());
    const [other] = await db('events').insert({ ...sample, id:db.raw('gen_random_uuid()'),
      message:'No space left on device', timestamp:db.raw("now()-interval '1 second'") })
      .returning(['id','message','severity','system_id',db.raw('timestamp::text AS timestamp')]);
    const [rep] = await linkTemplateGroups(db, groupTemplateEvents([other]));
    assert.equal((await indexVectorPage(db))?.template.written, 1);
    assert.ok(await db('logpulse_template_vectors').where({source_id:rep.templateId}).first());
  });

  await t.test('a rejected second batch leaves the first committed batch discoverable', async () => {
    const { rows } = await db.raw(`
      INSERT INTO events(id,system_id,timestamp,message,severity)
      SELECT gen_random_uuid(), ?, now(), 'SSH failed login ' || n, 'error'
      FROM generate_series(1,?::int) n
      RETURNING id,system_id,timestamp::text AS timestamp,message,severity`, [system_id, TEMPLATE_BATCH + 1]);
    const groups = rows.map((event: typeof sample & {timestamp:string}, i: number) => ({
      patternHash: 'batch-' + String(i).padStart(5,'0'), templateText: event.message,
      events: [{...event, timestamp: i === TEMPLATE_BATCH ? undefined : event.timestamp}],
    }));
    await assert.rejects(linkTemplateGroups(db, groups), /partition key/);
    assert.equal((await db('message_templates').whereLike('pattern_hash','batch-%')).length, TEMPLATE_BATCH);
    let written = 0;
    for (let i=0; i<TEMPLATE_BATCH; i+=64) written += (await indexVectorPage(db))!.template.written;
    assert.equal(written, TEMPLATE_BATCH);
    assert.equal((await indexVectorPage(db))?.template.examined, 0);
  });

  // Bypass only the two paid calibration samples, preserving SQL validation
  // of the historical job, raw events, time, owner and all criterion scores.
  const calibrated = t.mock.method(archiveCalibration, 'take', () => true);
  for (const [index, message, severity, profile, expected] of [
    [0, '%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address 0011.2233.4455 on port GigabitEthernet1/0/8.',
      'critical', [0.7,0,0,0.6,0.5,0.3], /Port Security/],
    [1, 'Gateway request failed http_status=503 method=GET path=/api/v1/1 reason=Internal failure detail suppressed.',
      'error', [0,0,0,0,0,0.45], /HTTP 5xx/],
  ] as const) {
    await t.test('direct archive publication ' + expected, async () => {
      const [w] = await db('windows').insert({ id:db.raw('gen_random_uuid()'), system_id, trigger:'time',
        from_ts:new Date(Date.UTC(2025,0,1+index)), to_ts:new Date(Date.UTC(2025,0,1+index,0,5)) }).returning('*');
      await db('analysis_jobs').insert({window_id:w.id,system_id,to_ts:w.to_ts,historical:true,held:false,
        lease_id:db.raw('gen_random_uuid()'),available_at:db.raw("now()+interval '10 minutes'")});
      const {id:log_source_id} = await db('log_sources').first();
      for (let i=1; i<=3; i++) {
        const [e] = await db('events').insert({id:db.raw('gen_random_uuid()'),system_id,log_source_id,
          timestamp:new Date(Date.UTC(2025,0,1+index,0,i)),message,severity,scored_at:db.fn.now(),
          host:'switch',program:'syslog',source_ip:'192.0.2.3',template_id:db.raw("md5('tpl')::uuid")}).returning('id');
        await db('event_scores').insert(profile.flatMap((score,j) => score>0 ? [{event_id:e.id,criterion_id:j+1,score}] : []));
      }
      await metaAnalyzeWindow(db,noProvider,w.id,{historical:true,wMeta:0.7});
      const result = await db('meta_results').where({window_id:w.id}).first();
      assert.match(result.summary, expected);
      assert.equal((await indexVectorPage(db))?.summary.written, 1);
      assert.ok(await db('logpulse_summary_vectors').where({source_id:result.id}).first());
      assert.equal((await indexVectorPage(db))?.summary.examined, 0);
    });
  }
  assert.equal(calibrated.mock.callCount(), 1);

  await t.test('fresh inserts behind the sweep cursor outrank 2048 committed template reuses', async () => {
    // Simulate a sweep near the end of the UUID range. The next marker is
    // above the cursor, every v4 UUID generated by reserveBatch is below it.
    const cursor = 'ffffffff-ffff-ffff-ffff-000000002048';
    const marker = 'ffffffff-ffff-ffff-ffff-000000002049';
    await pg.exec(`
      -- Retire unscored test events from the failed publication above.
      DELETE FROM events WHERE scored_at IS NULL;
      INSERT INTO message_templates(id,system_id,template_text,pattern_hash,occurrence_count)
      SELECT ('ffffffff-ffff-ffff-ffff-'||lpad(n::text,12,'0'))::uuid,
        md5('pg')::uuid, 'SSH failed login '||n, 'reuse-'||n, 0 FROM generate_series(1,2049) n;
      INSERT INTO events(id,system_id,timestamp,message,severity,scored_at)
      SELECT gen_random_uuid(),system_id,now()-interval '2 seconds',template_text,'error',now()
      FROM message_templates WHERE pattern_hash LIKE 'reuse-%' AND id<='${cursor}';
    `);
    const { rows } = await db.raw(`
      SELECT e.id,e.system_id,e.timestamp::text AS timestamp,e.message,e.severity,t.pattern_hash
      FROM events e JOIN message_templates t ON e.message=t.template_text
      WHERE t.pattern_hash LIKE 'reuse-%' AND e.template_id IS NULL AND e.scored_at IS NOT NULL`);
    assert.equal(rows.length, 2048);
    await linkTemplateGroups(db, rows.map((event: typeof sample & {pattern_hash:string}) => ({
      patternHash:event.pattern_hash, templateText:event.message, events:[event],
    })));
    await db('logpulse_vector_progress').where({kind:'template'}).update({cursor, next_sweep:null});

    const [local] = await db('events').insert({ ...sample, id:db.raw('gen_random_uuid()'),
      message:'Failed to start priority.service - Daily inventory.', timestamp:db.raw("now()-interval '1 second'") })
      .returning('id');
    assert.equal((await runPerEventScoringJob(db, noProvider, {localOnly:true,maxChunks:1})).scored, 1);
    const {template_id} = await db('events').where({id:local.id}).first();
    const [other] = await db('events').insert({ ...sample, id:db.raw('gen_random_uuid()'),
      message:'Out of memory', timestamp:db.raw("now()-interval '1 second'") })
      .returning(['id','message','severity','system_id',db.raw('timestamp::text AS timestamp')]);
    const [standalone] = await linkTemplateGroups(db,groupTemplateEvents([other]));
    const inserted = [template_id,standalone.templateId];
    assert.ok(inserted.every(id => id < cursor));
    assert.equal((await indexVectorPage(db,1))?.template.examined, 65);
    assert.equal((await db('logpulse_vector_progress').where({kind:'template'}).first()).cursor, marker);
    const fresh = await db('logpulse_template_vectors').whereIn('source_id',inserted).pluck('source_id');
    assert.deepEqual(fresh.sort(), inserted.sort());
    const filled = () => db('logpulse_template_vectors').whereBetween('source_id',
      ['ffffffff-ffff-ffff-ffff-000000000001',cursor]).pluck('source_id');
    assert.equal((await filled()).length, 62);
    for (let i=1; i<32; i++) await indexVectorPage(db);
    assert.equal((await filled()).length, 2046);
    assert.equal((await indexVectorPage(db))?.template.examined, 0);
    // A durable sweep eventually repairs the two displaced reuse hints.
    await db('logpulse_vector_progress').where({kind:'template'}).update({cursor:null,next_sweep:null});
    for (let i=0; i<6; i++) await indexVectorPage(db,512);
    assert.equal((await filled()).length, 2048);
  });
});
