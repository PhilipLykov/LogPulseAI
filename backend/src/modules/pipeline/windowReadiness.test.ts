import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { PgEventSource } from '../../services/PgEventSource.js';

test('PG readiness matches the full evidence query on the same eligible events', async t => {
  const pg = new PGlite();
  const compiler = knex({ client: 'pg' });
  t.after(async () => { await compiler.destroy(); await pg.close(); });
  const queries: string[] = [];
  const source = new PgEventSource({
    async raw(sql: string, params: string[]) {
      queries.push(sql);
      const query = compiler.raw(sql, params).toSQL().toNative();
      return pg.query(query.sql, [...query.bindings]);
    },
  } as unknown as ReturnType<typeof knex>);
  const from = '2026-01-01T00:00:00.123450Z';
  const to = '2026-01-01T00:00:00.123460Z';
  const check = async (expected: number, filterNormal = true) => {
    const before = queries.length;
    const pending = await source.hasPendingWindowEvents('a', from, to, filterNormal);
    assert.equal(queries.length, before + 1);
    assert.doesNotMatch(queries[before], /\bevent_scores\b/i);
    assert.equal(pending, expected > 0);
    for (const excludeAcknowledged of [false, true]) {
      const evidence = await source.getWindowEvidence('a', from, to,
        { limit: 1, excludeAcknowledged, filterNormal });
      assert.equal(evidence.pending, expected);
      assert.equal(pending, evidence.pending > 0);
    }
  };
  await pg.exec(`
    CREATE TABLE events (
      id text PRIMARY KEY, system_id text DEFAULT 'a', timestamp timestamptz DEFAULT '${from}',
      message text DEFAULT 'example', severity text DEFAULT 'warning', template_id text,
      acknowledged_at timestamptz, scored_at timestamptz, host text DEFAULT 'host-a', program text DEFAULT 'agent'
    );
    CREATE TABLE event_scores(event_id text, criterion_id int, score real, score_type text,
      reason_codes jsonb, created_at timestamptz DEFAULT now());
    CREATE TABLE normal_behavior_templates(
      system_id text, enabled boolean, pattern_regex text, host_pattern text, program_pattern text, attention_mode text
    );
    INSERT INTO events(id, timestamp) VALUES
      ('before', '${from}'::timestamptz - interval '1 microsecond'), ('end', '${to}');
    INSERT INTO events(id, system_id) VALUES ('other','b');
    INSERT INTO events(id, acknowledged_at) VALUES ('ack', now());
    INSERT INTO events(id, scored_at) VALUES ('measured-zero', now());
  `);
  await check(0, false);
  await pg.exec(`INSERT INTO events(id) VALUES ('start')`);
  await check(1);
  await pg.exec(`UPDATE events SET scored_at = now() WHERE id='start';
    INSERT INTO events(id, timestamp) VALUES ('last', '${to}'::timestamptz - interval '1 microsecond')`);
  await check(1);
  await pg.exec(`UPDATE events SET acknowledged_at = now() WHERE id='last';
    INSERT INTO normal_behavior_templates VALUES
      ('a', true, '^routine$', '^host-a$', '^agent$', NULL),
      (NULL, true, '^global$', NULL, NULL, NULL),
      ('b', true, '^foreign$', NULL, NULL, NULL),
      ('a', false, '^disabled$', NULL, NULL, NULL),
      ('a', true, '^important$', NULL, NULL, 'important');
    INSERT INTO events(id, message) VALUES ('mask', 'ROUTINE'), ('global', 'global')`);
  await check(0);
  await check(2, false);
  for (const name of ['foreign', 'disabled', 'important', 'wrong-host', 'wrong-program']) {
    await pg.query(`INSERT INTO events(id, message, host, program) VALUES ($1,$2,$3,$4)`,
      [name, name.startsWith('wrong-') ? 'routine' : name,
        name === 'wrong-host' ? 'host-b' : 'host-a', name === 'wrong-program' ? 'other' : 'agent']);
    await check(1);
    await pg.query('UPDATE events SET scored_at=now() WHERE id=$1', [name]);
  }
  await check(0);
});
