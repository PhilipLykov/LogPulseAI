import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { PgEventSource } from '../../services/PgEventSource.js';
import { CRITERIA } from '../../types/index.js';

test('PG prompt budget reserves positive representatives across all six criteria', async t => {
  const pg = new PGlite();
  const compiler = knex({ client: 'pg' });
  t.after(async () => { await compiler.destroy(); await pg.close(); });
  let queries = 0;
  const source = new PgEventSource({
    async raw(sql: string, params: string[]) {
      queries++;
      const query = compiler.raw(sql, params).toSQL().toNative();
      return pg.query(query.sql, [...query.bindings]);
    },
  } as unknown as ReturnType<typeof knex>);
  const read = async (limit: number, excludeAcknowledged = false, filterNormal = true) => {
    const before = queries;
    const evidence = await source.getWindowEvidence('a', '2026-01-01T00:00:00Z', '2026-01-01T00:05:00Z',
      { limit, excludeAcknowledged, filterNormal });
    assert.equal(queries - before, 1);
    assert.ok(evidence.examples.length <= limit);
    return evidence;
  };
  await pg.exec(`
    CREATE TABLE events (
      id text PRIMARY KEY, system_id text DEFAULT 'a', timestamp timestamptz DEFAULT '2026-01-01T00:00:01Z',
      message text DEFAULT 'example', severity text DEFAULT 'warning', template_id text, acknowledged_at timestamptz,
      scored_at timestamptz DEFAULT now(), host text DEFAULT 'host-a', program text DEFAULT 'agent'
    );
    CREATE TABLE event_scores(event_id text, criterion_id int, score real, score_type text DEFAULT 'event',reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE normal_behavior_templates(
      system_id text, enabled boolean, pattern_regex text, host_pattern text, program_pattern text
    );
    INSERT INTO normal_behavior_templates VALUES ('a',true,'^routine$','^host-a$','^agent$');
    INSERT INTO events(id) SELECT 'busy-'||n FROM generate_series(1,700) n;
    INSERT INTO event_scores(event_id,criterion_id,score)
      SELECT id,1,0.98 FROM events;
    INSERT INTO events(id,template_id)
      SELECT 'peak-'||n,'group-'||n FROM generate_series(1,6) n;
    INSERT INTO event_scores(event_id,criterion_id,score)
      SELECT 'peak-'||n,n,1.05-n*0.1 FROM generate_series(2,6) n;
    INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('peak-1',1,0.99);
    INSERT INTO events(id,template_id,timestamp) VALUES ('later','group-2','2026-01-01T00:04:59Z');
    INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('later',2,0.55);
    INSERT INTO events(id,acknowledged_at,scored_at) VALUES ('ack',now(),null);
    INSERT INTO events(id,message,scored_at) VALUES ('normal','routine',null);
    INSERT INTO events(id,system_id) VALUES ('other','b');
    INSERT INTO events(id,timestamp) VALUES ('edge','2026-01-01T00:05:00Z');
    INSERT INTO event_scores(event_id,criterion_id,score)
      SELECT id,6,1 FROM events WHERE id IN ('ack','normal','other','edge');
  `);
  const top = await read(6);
  assert.equal(top.active, 707);
  assert.equal(top.pending, 0);
  assert.deepEqual(top.examples.map(r => r.id), CRITERIA.map(c => 'peak-' + c.id));
  for (const c of CRITERIA) {
    assert.ok(top.examples.some(r => r.scores[c.slug] === top.maxima[c.slug] && !r.acknowledged));
  }
  const repeated = top.examples[1];
  assert.equal(repeated.timestamp, '2026-01-01T00:00:01.000Z');
  assert.equal(repeated.lastTimestamp, '2026-01-01T00:04:59.000Z');
  assert.equal(repeated.host, 'host-a');
  assert.equal(repeated.program, 'agent');
  assert.equal(repeated.count, 2);
  const tiny = await read(1);
  assert.deepEqual(tiny.examples.map(r => r.id), ['peak-1']);
  assert.deepEqual(tiny.maxima, top.maxima);
  assert.equal((await read(0)).examples.length, 0);

  await t.test('one shared winner frees a slot for global risk, ties are deterministic', async () => {
    await pg.exec("INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('peak-2',6,0.8)");
    const rows = (await read(6)).examples;
    assert.deepEqual(rows.map(r => r.id), ['busy-1','peak-1','peak-2','peak-3','peak-4','peak-5']);
    assert.ok(!(await read(707)).examples.some(r => r.id === 'later'));
  });

  await t.test('acknowledged context cannot claim a slot before an active representative', async () => {
    const all = await read(707);
    assert.equal(all.examples.filter(r => r.acknowledged).length, 1);
    const active = await read(707, true);
    assert.equal(active.examples.length, 706);
    assert.ok(active.examples.every(r => !r.acknowledged));
    assert.deepEqual(active.maxima, all.maxima);
  });

  await t.test('pending data blocks every sample, even beyond the prompt limit', async () => {
    await pg.exec("UPDATE events SET scored_at=NULL WHERE id='busy-700'");
    const evidence = await read(6);
    assert.equal(evidence.pending, 1);
    assert.equal(evidence.examples.length, 0);
  });

  await t.test('minimal event projections may omit host and program', async () => {
    await pg.exec(`
      DELETE FROM events WHERE scored_at IS NULL;
      ALTER TABLE events DROP COLUMN host, DROP COLUMN program;
    `);
    const row = (await read(1, true, false)).examples[0];
    assert.equal(row.id, 'peak-1');
    assert.equal(row.host, undefined);
    assert.equal(row.program, undefined);
  });
});
