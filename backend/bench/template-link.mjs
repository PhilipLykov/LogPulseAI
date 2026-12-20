// Run against the previous dist with --baseline, then against the new dist.
// Real PostgreSQL 16, disposable local database. No input credentials or provider.
import assert from 'node:assert/strict';
import { temporaryDatabase } from './pg16.mjs';
import { extractTemplatesAndDedup } from '../dist/modules/pipeline/dedup.js';

const baseline = process.argv.includes('--baseline');
const { db, version, close } = await temporaryDatabase();
const owner = 'afa7a80e-94fa-4557-b807-111ffc057b15';
const other = '556c9572-0bf2-4aed-8888-8d45cac4dddb';
const ts = '2026-12-20 12:00:00.123456+02';
try {
  await db.raw(`CREATE TABLE events(id uuid,system_id uuid not null,"timestamp" timestamptz,message text,
    template_id uuid,acknowledged_at timestamptz,scored_at timestamptz,
    PRIMARY KEY (id,"timestamp")) PARTITION BY RANGE("timestamp");
    CREATE INDEX event_owner_time ON events(system_id,"timestamp");
    CREATE INDEX waiting ON events(system_id,"timestamp") WHERE scored_at IS NULL AND acknowledged_at IS NULL;
    CREATE TABLE message_templates(id uuid PRIMARY KEY,system_id uuid,template_text text,pattern_hash text UNIQUE,
      occurrence_count int,last_seen_at timestamptz);
    CREATE TABLE events_default PARTITION OF events DEFAULT`);
  for (let n=0;n<7;++n) {
    const start = new Date(Date.UTC(2026,8+n,1)).toISOString();
    const stop = new Date(Date.UTC(2026,9+n,1)).toISOString();
    await db.raw(`CREATE TABLE events_m${n} PARTITION OF events FOR VALUES FROM ('${start}') TO ('${stop}')`);
    if (n<4) await db.raw(`INSERT INTO events(id,system_id,"timestamp",message)
      SELECT gen_random_uuid(),?::uuid,?::timestamptz,'periodic check' FROM generate_series(1,40000)`,
      [owner, n===3 ? ts : start]);
  }
  await db.raw('ANALYZE events');
  const sample = (await db.raw(`SELECT id,system_id,message,"timestamp"::text AS "timestamp"
    FROM events WHERE "timestamp"=?::timestamptz LIMIT 1000`,[ts])).rows;
  assert.equal(sample.length,1000);
  let statement;
  db.on('query',q=>{ if (q.sql.includes('WITH linked AS (UPDATE events')) statement=q; });
  await extractTemplatesAndDedup(db,sample);
  assert.ok(statement);
  // Use the worker's compiled SQL, including the real update and link counter.
  // Each plan rolls back. Keep the per-event timestamp shared across 40k rows.
  const {sql,bindings} = statement;
  const runs=[];
  for(let i=0;i<5;i++){
    const trx = await db.transaction();
    try {
      await trx.raw(`UPDATE events SET template_id=null WHERE "timestamp"=? AND template_id IS NOT NULL`,[ts]);
      const explain = 'EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON,TIMING OFF) '+sql.replace(/\$\d+/g,'?');
      const plan = (await trx.raw(explain,bindings)).rows[0]['QUERY PLAN'][0];
      const m={ms:plan['Execution Time'],buffers:plan.Plan['Shared Hit Blocks']+plan.Plan['Shared Read Blocks'],
        probes:0,active:0,scans:0};
      function walk(p) {
        if (p['Relation Name']?.startsWith('events_') && p['Node Type'].includes('Scan') && p['Actual Loops']) {
          m.active++; m.probes+=p['Actual Loops'];m.scans+=(p['Actual Rows']+Number(p['Rows Removed by Filter']||0))*p['Actual Loops'];
        }
        for(const child of p.Plans??[])walk(child);
      }
      walk(plan.Plan);
      assert.equal((await trx('events').whereNotNull('template_id').count('* as n').first()).n,'1000');
      if(!baseline){assert.equal(m.active,1);assert.equal(m.probes,1000);assert.equal(m.scans,1000);}
      runs.push(m);
    } finally {await trx.rollback();}
  }
  // The scoring preflight rejects known collisions. Recreate an arrival
  // between the check and the template link, before the publication recheck.
  const chosen = sample[0];
  await db.raw(`INSERT INTO events(id,system_id,"timestamp",message) VALUES
    (?,?,?::timestamptz+interval '1 microsecond','404'),
    (?,?,?::timestamptz-interval '1 month','503'),
    (?,?,?::timestamptz+interval '2 microseconds','403')`,
    [chosen.id,owner,ts,chosen.id,owner,ts,chosen.id,other,ts]);
  await extractTemplatesAndDedup(db,[chosen]);
  const extra=await db('events').where({id:chosen.id}).whereNot('timestamp',ts).whereNotNull('template_id');
  const total=(await db('message_templates').first('occurrence_count')).occurrence_count;
  assert.equal(extra.length,baseline?2:0);
  assert.equal(total,baseline?1002:1000);
  console.log('MEASUREMENTS '+JSON.stringify({version,baseline,total,wrongLinks:extra.length,runs}));
} finally {await close();}
