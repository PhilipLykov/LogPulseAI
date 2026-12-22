import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { askQuestion } from './rag.js';
import { buildRagContext } from './ragContext.js';

const systemId = '00000000-0000-4000-8000-000000000001';

test('Ask AI evidence boundaries and empty results', async t => {
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (err: unknown, result?: unknown) => void) {
      pg.query(text, values).then(result => cb(null, {
        ...result, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: result.affectedRows,
      }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => { await db.destroy(); await pg.close(); });
  // Non-overlapping months isolate the retrieval cases. No event partitions,
  // external credentials, application DB connection or provider are needed.
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY, value jsonb);
    INSERT INTO app_config VALUES
      ('openai_api_key','"local-fixture"'), ('openai_base_url','"https://local.invalid/v1"');
    CREATE TABLE llm_usage(id uuid,system_id uuid,run_type text,model text,token_input int,token_output int,
      request_count int,cost_estimate float8);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, name text);
    CREATE TABLE windows(id uuid PRIMARY KEY, system_id uuid, from_ts timestamptz, to_ts timestamptz, trigger text);
    CREATE INDEX ON windows(system_id,from_ts,to_ts);
    CREATE TABLE analysis_jobs(window_id uuid PRIMARY KEY, system_id uuid, to_ts timestamptz,
      available_at timestamptz DEFAULT now(), held boolean DEFAULT false);
    CREATE TABLE meta_results(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), window_id uuid,
      created_at timestamptz DEFAULT now(), summary text, findings jsonb DEFAULT '[]', recommended_action text);
    CREATE INDEX ON meta_results(window_id);
    CREATE TABLE findings(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),system_id uuid,meta_result_id uuid,
      text text,severity text DEFAULT 'high',status text,criterion_slug text,created_at timestamptz,
      last_seen_at timestamptz,acknowledged_at timestamptz,resolved_at timestamptz,occurrence_count int,
      reopen_count int,is_flapping boolean,resolution_evidence text);
    CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,effective_value real);
    INSERT INTO monitored_systems VALUES ('${systemId}','storage');
    WITH new_systems AS (
      INSERT INTO monitored_systems SELECT gen_random_uuid(), 'busy' || i FROM generate_series(1,30) i RETURNING id
    ), pending AS (
      INSERT INTO windows SELECT gen_random_uuid(), id, '2025-01-02 00:00Z', '2025-01-02 00:05Z', 'time'
      FROM new_systems RETURNING id,system_id,to_ts
    ) INSERT INTO analysis_jobs(window_id,system_id,to_ts) SELECT id,system_id,to_ts FROM pending;
    WITH published AS (
      INSERT INTO windows SELECT gen_random_uuid(), '${systemId}', dt, dt + interval '5 minutes', 'time'
      FROM (VALUES (timestamptz '2025-01-01 00:00Z'), ('2025-02-01 00:00Z'),
                   ('2025-03-01 00:00:00.000499Z'), ('2025-03-01 00:05:00.000500Z')) AS x(dt)
      RETURNING id,from_ts,to_ts
    ) INSERT INTO meta_results(window_id,created_at,summary)
      SELECT id,to_ts,CASE from_ts
        WHEN '2025-01-01 00:00Z' THEN 'ready-summary'
        WHEN '2025-02-01 00:00Z' THEN 'device-failure'
        WHEN '2025-03-01 00:00:00.000499Z' THEN 'one-microsecond-too-early'
        ELSE 'exact-boundaries' END
      FROM published;
    INSERT INTO findings(system_id,meta_result_id,text,status,created_at,last_seen_at,acknowledged_at)
      SELECT '${systemId}',id,'fan stopped','acknowledged','2025-02-01 00:05Z','2025-02-01 00:06Z','2025-02-02 00:00Z'
      FROM meta_results WHERE summary='device-failure';
    -- Reopen on Feb 4 erases the ACK timestamp. That mutable row alone
    -- cannot prove how the issue stood at the end of Feb 2.
    UPDATE findings SET status='open', acknowledged_at=NULL WHERE status='acknowledged';
  `);

  await t.test('30 newer pending systems cannot evict the only automatic summary', async () => {
    const answer = await buildRagContext(db, 'What happened?', { from: '2025-01-01', to: '2025-01-03' });
    assert.equal(answer.count, 1);
    assert.match(answer.userContent, /ready-summary/);
  });

  await t.test('a historical query keeps evidence without claiming present-day Open after Reopen', async () => {
    const { userContent } = await buildRagContext(db, 'fan', { systemId, from: '2025-02-01', to: '2025-02-03' });
    const line = userContent.split('\n').find(s => s.includes('"fan stopped"'));
    assert.ok(line, 'retain the dated observation');
    const record = JSON.parse(line);
    assert.equal('status' in record, false);
    assert.ok(record.created_at && record.last_seen_at);
    assert.match(userContent, /(?:status|state)[^\n]*(?:unknown|unavailable|not |cannot|omitted|unreconstruc)/i);
  });

  await t.test('a current query still reports the actual open status', async () => {
    const { userContent } = await buildRagContext(db, 'fan', { systemId, from: '2025-02-01' });
    const line = userContent.split('\n').find(s => s.includes('"fan stopped"'));
    assert.ok(line);
    assert.equal(JSON.parse(line).status, 'open');
  });

  await t.test('from preserves a microsecond offset across timezone conversion', async () => {
    const { userContent } = await buildRagContext(db, 'period', {
      systemId, from: '2025-03-01T01:00:00.000500+01:00', to: '2025-03-01T00:11:00Z',
    });
    assert.match(userContent, /exact-boundaries/);
    assert.doesNotMatch(userContent, /one-microsecond-too-early/);
  });

  await t.test('a complete window ending exactly at to is included, one microsecond later is excluded', async () => {
    const from = '2025-03-01T00:05:00.000500Z';
    const exact = await buildRagContext(db, 'period', { systemId, from, to: '2025-03-01T00:10:00.000500Z' });
    assert.match(exact.userContent, /exact-boundaries/);
    assert.match(exact.userContent, /"from":"2025-03-01T00:05:00\.000500Z","to":"2025-03-01T00:10:00\.000500Z"/);
    const short = await buildRagContext(db, 'period', { systemId, from, to: '2025-03-01T00:10:00.000499Z' });
    assert.equal(short.count, 0);
  });

  await t.test('a positive sub-millisecond range is valid but reversed or equal bounds are not', async () => {
    const from = '2025-03-01T00:05:00.000500Z', to = '2025-03-01T00:05:00.000501Z';
    const range = await buildRagContext(db, 'period', { systemId, from, to });
    assert.equal(range.count, 0);
    await assert.rejects(buildRagContext(db, 'period', { systemId, from: to, to: from }), /start date/);
    await assert.rejects(buildRagContext(db, 'period', { systemId, from, to: from }), /start date/);
  });

  await t.test('invalid dates or a missing selected system never broaden a question',async () => {
    for (const from of ['2025-02-29', '2025-03-01T00:00:00.0000001Z', '31-01-2025', 'yesterday']) {
      await assert.rejects(buildRagContext(db, 'test', {from}), /Invalid date/);
    }
    await assert.rejects(buildRagContext(db, 'test', {systemId:''}), /Invalid system/);
    const absent = await buildRagContext(db, 'test', {systemId:'dddddddd-0000-4000-8000-000000000001'});
    assert.equal(absent.count,0);
  });

  await t.test('a relevant resolved finding survives 129 more recent open findings', async () => {
    await pg.exec(`
      INSERT INTO findings(system_id,meta_result_id,text,status,created_at,last_seen_at)
        SELECT '${systemId}',id,'recent observation '||i,'open','2025-02-01 02:01Z','2025-02-01 02:01Z'
        FROM meta_results CROSS JOIN generate_series(1,129) i WHERE summary='device-failure';
      INSERT INTO findings(system_id,meta_result_id,text,status,created_at,last_seen_at,resolved_at,resolution_evidence)
        SELECT '${systemId}',id,'rare operator signal','resolved','2025-02-01 00:05Z',
          '2025-02-01 00:06Z','2025-02-01 00:09Z','confirmed restoration'
        FROM meta_results WHERE summary='device-failure';
    `);
    const {userContent} = await buildRagContext(db,'rare operator signal',{systemId,from:'2025-02-01'});
    const result = JSON.parse(userContent.split('\n').find(l=>l.startsWith('{"system"'))!);
    assert.equal(result.text,'rare operator signal');
    // Preserve the old record for search. Unsupported prose is not evidence.
    assert.equal(result.status,'closed_without_verified_recovery');
    assert.equal(result.evidence_state,'unconfirmed');
    assert.equal(result.resolution,undefined);
    assert.ok(!userContent.includes('confirmed restoration'));
    assert.ok(userContent.length < 33_000);
  });

  await t.test('empty evidence returns a local answer without spending or logging provider usage', async child => {
    const provider = child.mock.method(globalThis, 'fetch', async () => Response.json({
      choices: [{ finish_reason: 'stop', message: { content: 'external answer' } }],
      usage: { prompt_tokens: 100, completion_tokens: 10 },
    }));
    const answer = await askQuestion(db, 'Status?', { systemId, from: '2024-01-01', to: '2024-01-02' });
    assert.equal(answer.context_used, 0);
    assert.deepEqual({ requests: provider.mock.callCount(), usage: (await db('llm_usage')).length },
      { requests: 0, usage: 0 });
    assert.ok(answer.answer.trim());
    assert.notEqual(answer.answer, 'external answer');
  });
  await t.test('a rare error number beats newer partial matches within a busy time slice', async () => {
    await pg.exec(`
      WITH w AS (
        INSERT INTO windows SELECT gen_random_uuid(), s.id, d, d+interval '5 minutes', 'time'
        FROM (SELECT id FROM monitored_systems ORDER BY name LIMIT 24) s
        CROSS JOIN generate_series(timestamptz '2025-04-01 UTC','2025-04-01 04:00 UTC',interval '5 minutes') d
        RETURNING id,system_id,from_ts
      ) INSERT INTO meta_results(window_id,created_at,summary)
      SELECT id,from_ts, CASE
        WHEN system_id=(SELECT id FROM monitored_systems ORDER BY name LIMIT 1) AND from_ts='2025-04-01 00:05Z'
          THEN 'Disk error errno 28'
        ELSE 'Disk error errno 281' END FROM w;
    `);
    const {userContent} = await buildRagContext(db,'Где возникла errno 28?',{from:'2025-04-01',to:'2025-04-02'});
    const lines = userContent.split('\n').filter(l => l.startsWith('{"system"')).map(l => JSON.parse(l));
    assert.equal(lines[0].summary,'Disk error errno 28');
    assert.equal(lines.filter(l => l.summary === 'Disk error errno 28').length,1);
  });
  await t.test('a backlog cannot hide the only published window inside an unsampled gap',async () => {
    await pg.exec(`
      WITH w AS (
        INSERT INTO windows SELECT gen_random_uuid(), '${systemId}', d, d+interval '5 minutes','time'
        FROM generate_series(timestamptz '2025-05-01 UTC','2025-05-17 UTC',interval '5 minutes') d
        RETURNING id,from_ts
      ) INSERT INTO meta_results(window_id,created_at,summary)
      SELECT id,from_ts,'only completed summary' FROM w WHERE from_ts='2025-05-01 00:05Z';
    `);
    const answer = await buildRagContext(db, 'status', {systemId,from:'2025-05-01',to:'2025-05-18'});
    assert.equal(answer.count,1);
    assert.match(answer.userContent,/only completed summary/);
  });
});
