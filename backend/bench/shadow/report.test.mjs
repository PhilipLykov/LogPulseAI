import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { label } from './truth.mjs';
import { report } from './report.mjs';

// Common PG projection from migrations 001, 003, 004, 018 and 025.
// Exercise Knex's real PG response handling without a network connection.
async function setup(t) {
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  db.client.acquireRawConnection = async () => ({
    query({ text, values }, cb) {
      pg.query(text, values).then(result => cb(null, result), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => { await db.destroy(); await pg.close(); });
  await pg.exec(`
    CREATE TABLE criteria(id integer PRIMARY KEY, slug text);
    INSERT INTO criteria VALUES (1,'it_security'),(2,'performance_degradation'),
      (3,'failure_prediction'),(4,'anomaly'),(5,'compliance_audit'),(6,'operational_risk');
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid,from_ts timestamptz,to_ts timestamptz,trigger text);
    CREATE TABLE meta_results(window_id uuid);
    CREATE TABLE effective_scores(window_id uuid, system_id uuid, criterion_id int,
      effective_value real, max_event_score real, PRIMARY KEY(window_id,system_id,criterion_id));
    CREATE TABLE shadow_source(id uuid PRIMARY KEY,message text,program text,service text,severity text);
    CREATE TABLE events(id uuid,system_id uuid,"timestamp" timestamptz,severity text,scored_at timestamptz,
      PRIMARY KEY(id,"timestamp"));
    CREATE TABLE alert_history(id uuid PRIMARY KEY, rule_id uuid, system_id uuid, criterion_id int,
      window_id uuid, state text, created_at timestamptz);
    CREATE FUNCTION minute(n int) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS
      'SELECT to_timestamp(1700000000 + n * 60)';
  `);
  return { pg, db };
}

test('sparse evidence, strict negatives, dedicated owners, incomplete results and alert repeats', async t => {
  const { pg, db } = await setup(t);
  await pg.exec(`
    INSERT INTO windows SELECT md5('w'||n)::uuid,md5(owner)::uuid,minute(m),minute(m+1),
      CASE WHEN n=10 THEN 'manual' ELSE 'time' END FROM (VALUES
        (1,'a',0),(2,'b',0),(3,'a',1),(4,'a',2),(5,'a',3),(6,'a',4),
        (7,'a',5),(8,'a',6),(9,'a',7),(10,'a',0),(11,'a',8)) d(n,owner,m);
    INSERT INTO meta_results SELECT id FROM windows WHERE id<>md5('w6')::uuid;
    INSERT INTO effective_scores SELECT w.id,
      CASE WHEN w.id=md5('w9')::uuid AND c.id=1 THEN md5('b')::uuid ELSE w.system_id END,
      c.id, CASE WHEN w.id=md5('w1')::uuid AND c.id=6 THEN 0.799
        WHEN w.id=md5('w1')::uuid AND c.id=1 THEN 0.8
        WHEN w.id IN (md5('w2')::uuid,md5('w3')::uuid,md5('w8')::uuid) AND c.id=2 THEN 0.9
        WHEN w.id IN (md5('w5')::uuid,md5('w6')::uuid,md5('w9')::uuid) THEN 1
        ELSE 0 END, CASE WHEN c.id=6 THEN 0.95 ELSE 0 END FROM windows w CROSS JOIN criteria c;

    INSERT INTO shadow_source SELECT md5('e'||n)::uuid,msg,'systemd','private-service','debug' FROM (VALUES
      (1,'Failed to start private.service.'),(2,'Failed to start private.service.'),
      (3,'%PORT_SECURITY-7-PSECURE_VIOLATION: Security violation occurred.'),
      (4,'private text'),(5,'heartbeat ok'),(6,'readiness probe passed'),
      (7,'Gateway request failed: status=503'),(8,'GET /healthz 200'),
      (9,'Kernel panic - not syncing: internal'),(10,'Failed to start private.service.'),
      (11,'Telegram cannot read or write its notification queue'),(12,'heartbeat ok'),
      (13,'Failed to start private.service.'),(14,'Failed to start private.service.'),
      (15,'heartbeat ok')) d(n,msg);
    INSERT INTO events SELECT md5('e'||n)::uuid,md5(owner)::uuid,
      minute(m) - CASE WHEN n=2 THEN interval '1 microsecond' ELSE interval '0' END,
      sev, CASE WHEN n<>9 THEN now() END FROM (VALUES
      (1,'a',0,'warning'),(2,'a',1,'error'),(3,'a',0,'alert'),(4,'a',0,'error'),
      (5,'b',0,'info'),(6,'a',1,'debug'),(7,'a',1,'err'),(8,'a',2,'warning'),
      (9,'a',3,'crit'),(10,'a',4,'emerg'),(11,'a',6,NULL),(12,'a',7,'info'),
      (13,'a',9,'notice'),(15,'a',8,'info'),(16,'a',8,'info')) d(n,owner,m,sev);

    INSERT INTO alert_history SELECT md5('h'||n)::uuid,md5('rule')::uuid,md5('a')::uuid,6,
      md5('w'||w)::uuid,state,minute(n) FROM (VALUES
      (1,1,'firing'),(2,1,'firing'),(3,3,'firing'),(4,2,'resolved'),(5,NULL,'resolved')) d(n,w,state);
  `);
  const result = await report(db, event => {
    assert.equal(event.severity, 'debug');
    assert.deepEqual(Object.keys(event).sort(), ['message','program','service','severity']);
    return label(event);
  });
  assert.deepEqual(result.events, { source: 15, stored: 15, missingSource: 1, missingEvent: 1, scored: 14,
    ambiguousEvents: 0, noWindow: 2, overlapping: 0, incident: 8, incidentNoWindow: 2, probe: 5, uncertain: 3 });
  assert.deepEqual(result.windows, { total: 10, empty: 1, emptyPublished: 1, ready: 6, pending: 3,
    positive: 4, negative: 3, unknown: 2, tp: 1, fn: 1, fp: 1, tn: 1,
    pendingPositive: 2, pendingNegative: 1, high: 4, highUnknown: 1, highOtherOnly: 1 });
  assert.deepEqual(result.signals, { tp: 1, fn: 2, pending: 2, peakHigh: 2, peakHighBelowThreshold: 2 });
  assert.deepEqual(result.byCriterion.operational_risk, { tp: 0, fn: 2, pending: 2 });
  assert.deepEqual(result.byReason.service_start_or_runtime_failure,
    { events: 5, under: 2, exact: 1, over: 1, missing: 1, noWindow: 2, fn: 1, pending: 1 });
  assert.equal(result.byReason.no_decisive_evidence.unverifiedHigh, 1);
  assert.equal(result.byReason.gateway_explicit_5xx.exact, 1);
  assert.equal(result.byReason.gateway_explicit_5xx.fn, undefined);
  assert.deepEqual(result.severity.error, { normal: 1, warning: 1, error: 2, critical: 1, missing: 2 });
  assert.equal(result.severity.unknown, 2);
  assert.equal(result.severity.critical.critical, 2);
  assert.deepEqual(result.alerts, { total: 5, firing: 3, resolved: 2, unlinked: 1,
    ownerMismatch: 1, sameWindowRepeats: 1, repeatFiring: 2, repeatResolved: 1 });
  assert.doesNotMatch(JSON.stringify(result), /private|systemd|Telegram|internal|[0-9a-f]{8}-/i);
  const higher = await report(db, label, 0.85);
  assert.equal(higher.signals.tp, 0);
  assert.equal(higher.windows.fn, 2);
});

test('bounded reads, numeric metrics, untrusted labels, empty data and overlap', async t => {
  const { pg, db } = await setup(t);
  await assert.rejects(report(db, label, NaN), RangeError);
  const empty = await report(db, label);
  assert.equal(empty.windows.total, 0);
  assert.equal(empty.events.source, 0);
  assert.equal(empty.alerts.total, 0);
  await pg.exec(`
    INSERT INTO windows SELECT gen_random_uuid(),md5('a')::uuid,minute(0),minute(1),'time'
      FROM generate_series(1,2);
    INSERT INTO shadow_source(id,message) SELECT gen_random_uuid(),'secret-'||n FROM generate_series(1,1031) n;
    INSERT INTO events SELECT id,md5('a')::uuid,minute(0),'error',now() FROM shadow_source;
  `);
  const result = await report(db, e => ({ reason: e.message, criterion: e.service, level: null, incident: null }));
  assert.equal(result.events.overlapping, 1031);
  assert.equal(result.severity.unknown, 1031);
  assert.equal(result.windows.unknown, 2);
  assert.equal(result.windows.negative, 0);
  assert.equal(result.byReason.other.events, 1031);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 8000);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  function numeric(obj) {
    for (const value of Object.values(obj)) {
      if (typeof value === 'object') numeric(value);
      else assert.ok(Number.isFinite(value));
    }
  }
  numeric(result);

  // A UUID can be repeated under the partitioned events key, while the
  // reference can hold only one message. Never duplicate that evidence.
  await pg.exec(`INSERT INTO events SELECT id,system_id,minute(2),'error',now() FROM events LIMIT 1`);
  const repeated = await report(db, () => label({message: 'heartbeat ok'}));
  assert.equal(repeated.events.ambiguousEvents, 2);
  assert.equal(repeated.events.source, 1031);
  assert.equal(repeated.events.stored, 1032);
  assert.equal(repeated.severity.unknown, 2);
  assert.equal(repeated.windows.negative, 0);
});
