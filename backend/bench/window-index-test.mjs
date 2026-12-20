import assert from 'node:assert/strict';
import { temporaryDatabase } from './pg16.mjs';
import { repairWindowIndex } from './window-index.mjs';
const { db,close }=await temporaryDatabase();
try {
  await db.raw(`CREATE TABLE events (system_id uuid, "timestamp" timestamptz) PARTITION BY RANGE("timestamp");
    CREATE TABLE events_y2026m12 PARTITION OF events FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
    CREATE TABLE events_default PARTITION OF events DEFAULT;
    CREATE INDEX sparse ON events(system_id,"timestamp") WHERE system_id IS NULL;
    CREATE INDEX present ON events_default(system_id,"timestamp");
    INSERT INTO events SELECT gen_random_uuid(),'2026-12-01'::date FROM generate_series(1,5000)`);
  const report=await repairWindowIndex(db);
  assert.equal(report.created.length,1);
  assert.equal(report.attached.length,2);
  assert.equal(report.valid,true);
  assert.equal((await repairWindowIndex(db)).alreadyValid,true);
  await db.raw("CREATE TABLE events_y2027m01 PARTITION OF events FOR VALUES FROM ('2027-01-01') TO ('2027-02-01')");
  assert.equal((await repairWindowIndex(db)).partitions,3);
  assert.equal((await db('events').count().first()).count,'5000');
  console.log('Parent, existing leaf, new leaf, inherited index and idempotent rerun OK');
} finally { await close(); }
