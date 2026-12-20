// Run after npm run build. Only the new local test database and a fake model
// are used. Two real PostgreSQL sessions race an ACK against score publication.
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { temporaryDatabase } from './pg16.mjs';
import { runPerEventScoringJob } from '../dist/modules/pipeline/scoringJob.js';

const { db, version, close } = await temporaryDatabase();
try {
  for (const stage of ['migrations', 'seeds']) {
    const directory = fileURLToPath(new URL('../dist/db/' + stage + '/', import.meta.url));
    const cfg = { directory, loadExtensions: ['.js'] };
    if (stage === 'migrations') await db.migrate.latest(cfg);
    else await db.seed.run(cfg);
  }
  await db('app_config').insert({ key: 'token_optimization', value: JSON.stringify({
    severity_filter_enabled: true, severity_skip_levels: ['debug'], severity_default_score: 0,
    score_cache_enabled: true, score_cache_ttl_minutes: 360, scoring_batch_size: 20,
  }) }).onConflict('key').merge();

  const system_id = randomUUID(), log_source_id = randomUUID();
  await db('monitored_systems').insert({ id:system_id, name:'ack', event_source:'postgresql' });
  await db('log_sources').insert({ id:log_source_id, system_id, label:'local', selector:'{}' });
  const start = Date.now() - 45000;
  const events = ['same job','same job','other outcome','ignored job'].map((message, i) => {
    const id = randomUUID(), timestamp = new Date(start + i);
    return {id, timestamp, received_at:timestamp, normalized_hash:id, system_id, log_source_id,
      message, severity:'error', host:'sensor', program:'worker'};
  });
  await db('events').insert(events);
  let requests = 0, waiting = false, conflicts = 0, acknowledged = 0;
  db.on('query-error', err => { if (err.code === '40001') conflicts++; });
  let ack;
  const adapter = {
    async scoreEvents(batch) {
      requests++;
      if (requests === 1) {
        // Do not commit until the scoring transaction has its snapshot
        // and is blocked on the update of the same row.
        let signal;
        const entered = new Promise((resolve,reject) => { signal={resolve,reject}; });
        ack = db.transaction(async trx => {
          acknowledged = await trx('events').whereIn('id',[events[0].id,events[3].id])
            .update({ acknowledged_at:trx.fn.now() });
          signal.resolve();
          for (let i = 0; i < 150; i++) {
            const {rows} = await trx.raw(`select exists (
              select from pg_locks where not granted and pid is not null
              and pg_backend_pid() = ANY(pg_blocking_pids(pid))
            ) as waiting`);
            if (rows[0].waiting) { waiting = true; break; }
            await delay(20);
          }
        });
        ack.catch(signal.reject);
        await entered;
      }
      const scores = batch.map(e => ({
        it_security:e.message.includes('other outcome') ? 0.75 : 0.25,
        performance_degradation:0, failure_prediction:0, anomaly:0, compliance_audit:0, operational_risk:0,
      }));
      return {scores,usage:{model:'gpt-6-luna', request_count:1, token_input:1000, token_output:100}};
    },
  };
  const pass = () => runPerEventScoringJob(db, adapter, {systemId:system_id, maxChunks:1});
  const first = await pass();
  await ack;
  const second = await pass();
  const results = (await db.raw(`SELECT e.acknowledged_at IS NOT NULL AS ack,
    e.scored_at IS NOT NULL AS done,s.score FROM events e
    LEFT JOIN event_scores s ON s.event_id=e.id::text ORDER BY e.timestamp`)).rows;
  const ledger = Number((await db('llm_usage').where({run_type:'per_event'}).sum('request_count as n').first()).n);
  console.log('MEASUREMENTS ' + JSON.stringify({version, waiting, conflicts, acknowledged, requests,
    ledger, passes:[first,second].map(p => ({scored:p.scored, errors:p.errors})),results}));
  assert.ok(waiting);
  assert.equal(conflicts,1);
  assert.equal(acknowledged,2);
  assert.deepEqual(results,[
    {ack:true,done:false,score:null}, {ack:false,done:true,score:0.25},
    {ack:false,done:true,score:0.75}, {ack:true,done:false,score:null},
  ]);
  assert.equal(ledger,1);
  assert.equal(requests,1);
  assert.equal(first.errors + second.errors,0);
  assert.equal(first.scored,2);
  assert.equal(second.scored,0);
} finally {
  await close();
}
