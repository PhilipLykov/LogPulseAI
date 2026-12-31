import { describe, it, type TestContext } from 'node:test';
import { PgEventSource } from '../../services/PgEventSource.js';
import assert from 'node:assert/strict';
import knex from 'knex';
import { cachedScoreForContext, mixByAge, runPerEventScoringJob } from './scoringJob.js';
import type { LlmAdapter } from '../llm/adapter.js';
import { invalidateAiConfigCache } from '../llm/aiConfig.js';

it('mixes recent and old templates inside the same request without losing shared groups', () => {
  const old = Array.from({length:1250}, (_,i) => ({eventIds:['old'+i]}));
  const live = Array.from({length:3750}, (_,i) => ({eventIds:['live'+i]}));
  live[0].eventIds.unshift('from-old-page');
  const all = [...old, ...live];
  const now = Date.now();
  const result = mixByAge(all, id => id.startsWith('live') ? now : now - 86_400_000, now);
  assert.equal(result[0],live[0]);
  assert.equal(result[3],old[0]);
  assert.equal(result.length,5000);
  assert.equal(new Set(result).size,all.length);
  for (let i=0;i<result.length;i+=40) {
    assert.equal(result.slice(i,i+40).filter(r=>r.eventIds.some(id=>id.startsWith('live'))).length,30);
  }
  assert.deepEqual(mixByAge(old, () => now-86_400_000, now),old);
});

it('a due page cannot occupy the oldest reserve when time slices end mid-page', () => {
  const now = Date.parse('2026-12-20T03:00:00Z');
  const boundary = now - 65 * 60_000;
  const group = (label: string, count: number) =>
    Array.from({length:count}, (_, i) => ({eventIds:[label+i]}));
  const due = group('d',1250), history = group('h',1250), live = group('l',2500);
  const stamp = (id:string) => id[0]==='l' ? now : id[0]==='h' ? boundary-1 : boundary;
  const all = [...due, ...history, ...live];
  const mixed = mixByAge(all, stamp, now, new Date(boundary).toISOString());
  assert.equal(mixed.length,all.length);
  assert.equal(new Set(mixed).size,all.length);
  assert.ok(mixed.every(g=>all.includes(g)));
  for (let start=0;start<200;start+=40) {
    const page = mixed.slice(start,start+40);
    for (const [kind,size] of [['l',30],['d',5],['h',5]] as const) {
      assert.equal(page.filter(g=>g.eventIds[0][0]===kind).length,size);
    }
  }
  assert.deepEqual(mixed.filter(g=>g.eventIds[0][0]==='h'),history);
  assert.deepEqual(mixed.filter(g=>g.eventIds[0][0]==='d'),due);
  assert.deepEqual(mixed.filter(g=>g.eventIds[0][0]==='l'),live);
});

it('a shared group follows its newest member and lanes lend all unused capacity', () => {
  const now = Date.parse('2026-12-20T03:00:00Z');
  const boundary = now - 3_600_000;
  const start = new Date(boundary).toISOString();
  const stamp = (id:string) => id==='new' ? now : id==='due' ? boundary : boundary-1;
  const old={eventIds:['old']}, overdue={eventIds:['old','due']}, fresh={eventIds:['due','new']};
  assert.deepEqual(mixByAge([overdue,old,fresh],stamp,now,start),[fresh,old,overdue]);
  assert.deepEqual(mixByAge([overdue,old],stamp,now,start),[old,overdue]);
  assert.deepEqual(mixByAge([overdue,old],stamp,now,'invalid'),[overdue,old]);
  assert.deepEqual(mixByAge([overdue,old],stamp,now),[overdue,old]);
});

it('an old due window cannot turn the entire backlog into fresh work', () => {
  const now = Date.parse('2026-12-20T03:00:00Z');
  const from = now - 2 * 60 * 60_000;
  const due = Array.from({length:200}, (_,i) => ({eventIds:['due-' + i]}));
  const fresh = {eventIds:['old-copy', 'fresh']};
  const stamp = (id: string) => id === 'fresh' ? now - 1_000 : from + 1_000;
  const ordered = mixByAge([...due, fresh], stamp, now, new Date(from).toISOString());
  assert.equal(ordered[0], fresh);
  assert.deepEqual(ordered.slice(1), due);
});

const score = {
  it_security: 0.9, performance_degradation: 0, failure_prediction: 0,
  anomaly: 0, compliance_audit: 0, operational_risk: 0,
};

describe('score cache', () => {
  it('refuses old, inconsistent, incomplete and malformed results', () => {
    const cached = { ...score, _context: 'current' };
    assert.deepEqual(cachedScoreForContext(JSON.stringify(cached), 'current'), cached);
    assert.equal(cachedScoreForContext(cached, 'other'), null);
    assert.equal(cachedScoreForContext(score, 'current'), null);
    for (const anomaly of [undefined, null, true, '0', NaN, Infinity, -1, 1.1]) {
      assert.equal(cachedScoreForContext({ ...cached, anomaly }, 'current'), null);
    }
    assert.equal(cachedScoreForContext('bad json', 'current'), null);
  });
});

// Use the real Knex PostgreSQL compiler with a scripted connection. No server,
// credentials, API traffic, or dependencies other than the backend are needed.
async function replay(t: TestContext, mode: 'valid' | 'partial' | 'failed' | 'write-failed' | 'paused' | 'late-failure' | 'expired' | 'sliced' | 'local-first' | 'slow-write' | 'retry-turn') {
  const db = knex({ client: 'pg', pool: { min: 0, max: 1 } });
  let reads = 0;
  let calls = 0;
  let marked = false;
  let pendingMarker = false;
  let usageWrites = 0;
  const split = ['late-failure','expired','sliced','local-first','slow-write'].includes(mode);
  const committedAtCall: number[] = [];
  const requests: string[][] = [];
  const retryTurns = mode === 'retry-turn';
  const retryStamp = new Date(Date.now() - 1000).toISOString();
  let commits = 0;
  let offset = 0;
  if (mode === 'expired' || mode === 'sliced' || retryTurns) {
    const now = Date.now.bind(Date);
    t.mock.method(Date, 'now', () => now() + offset);
  }
  const input = ['OOM', 'UPDATE failed', 'DROP TABLE users', 'Process 123 crashed'];
  t.mock.method(PgEventSource.prototype, 'getUnscoredEvents', async () => {
    reads++;
    if (retryTurns) {
      // The provider can finish only one request in each scheduled slice.
      const page = [['prior'], ['prior','freshA'], ['prior','freshB'], ['freshB']][reads - 1];
      return page.map(message => ({id:message,system_id:'prod',timestamp:retryStamp,message}));
    }
    if (reads > 2) throw new Error('scoring did not yield');
    return input.map((message, i) => ({ id: String(i), system_id: 'prod', timestamp:new Date(0).toISOString(), message, severity: mode === 'local-first' && i === 0 ? 'debug' : 'error' }));
  });
  db.client.acquireConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: Function) {
      let rows: unknown[] = [];
      if (split && values.includes('token_optimization')) {
        rows = [{value:{scoring_batch_size:2,severity_filter_enabled:true,severity_skip_levels:['debug']}}];
      }
      if (text.trim().startsWith('COMMIT') && pendingMarker) { commits++; marked = true; pendingMarker = false; }
      if (text.trim().startsWith('ROLLBACK')) pendingMarker = false;
      if (text.startsWith('insert into "llm_usage"')) { usageWrites++; rows = [{id:'usage'}]; }
      if (mode === 'paused' && reads > 0 && values.includes('llm_provider_health')) {
        rows = [{value:{state:'paused',pause_until:new Date(Date.now()+60_000).toISOString()}}];
      }
      if (text.includes('from "monitored_systems"')) rows = [{ id: 'prod' }];
      if (text.includes('INSERT INTO message_templates')) {
        const [ids,owners,bodies,hashes] = values as string[][];
        assert.ok([ids,owners,bodies].every(a=>a.length===hashes.length));
        rows = hashes.map((pattern_hash,i) => ({
          id: 'tpl-' + pattern_hash, system_id: owners[i], pattern_hash, inserted:true,
        }));
      }
      if (text.includes('INSERT INTO event_scores') && (mode === 'write-failed' || (mode === 'slow-write' && calls === 2))) {
        cb(new Error('simulated write failure'));
        return;
      }
      if (text.includes('AS updated') && text.includes('AS linked')) {
        const links = JSON.parse(String(values[0])) as Array<{mark:boolean; prior:string|null; tpl:string}>;
        const marked = links.filter(l=>l.mark).length;
        rows = [{updated:links.length,linked:links.filter(l=>l.prior!==l.tpl).length,marked}];
        pendingMarker = marked>0;
      } else if (text.includes('AS marked')) {
        rows = [{ marked: JSON.parse(String(values[0])).length }];
        pendingMarker = true;
      }
      const rowCount = text.includes('INSERT INTO event_scores') ? values.length / 5 : rows.length;
      cb(null, { rows, rowCount, command: text.trim().split(/\s/)[0].toUpperCase() });
    },
  });
  db.client.releaseConnection = async () => {};
  const adapter = {
    async scoreEvents(events: Array<{ message: string }>) {
      calls++;
      requests.push(events.map(e => e.message));
      committedAtCall.push(commits);
      if (mode === 'late-failure' && calls===2) throw new Error('late failure');
      if (mode === 'expired') offset = 601000;
      if (mode === 'sliced') offset = 91000;
      if (retryTurns) offset += 91_000;
      else if (!split) assert.deepEqual(events.map(e => e.message), input);
      if (mode === 'failed') throw new Error('simulated provider failure');
      const scores = mode === 'partial' ? [score] : events.map(() => score);
      return {
        scores: retryTurns && calls === 1 ? [] : scores,
        usage: { token_input: 1, token_output: 1, request_count: 1 },
      };
    },
  } as unknown as LlmAdapter;
  invalidateAiConfigCache();
  try {
    const options = retryTurns
      ? { maxChunks: 1, passMs: 90_000, prioritizeLive: true }
      : { chunkSize: 4, passMs: mode === 'sliced' ? 90_000 : undefined, maxChunks: mode === 'valid' || split ? 1 : 5 };
    const step = () => runPerEventScoringJob(db, adapter, options);
    if (retryTurns) {
      assert.equal((await step()).deferredErrors,1);
      offset += 61_000;
      assert.equal((await step()).scored,1);
      assert.equal((await step()).scored,1);
    }
    const result = await step();
    return { result, reads, calls, marked, committedAtCall, usageWrites, requests };
  } finally {
    invalidateAiConfigCache();
    await db.destroy();
  }
}

describe('scoring iteration bounds', () => {
  it('serves a due retry between fresh arrivals even with one request per pass', async t => {
    const { result, requests, usageWrites } = await replay(t,'retry-turn');
    assert.deepEqual(requests,[['prior'],['freshA'],['prior'],['freshB']]);
    assert.equal(usageWrites,4);
    assert.equal(result.scored,1);
  });
  for (const mode of ['late-failure','slow-write'] as const) {
    it('commits the first complete group before the second request and survives '+mode, async t => {
      const { result, committedAtCall, usageWrites } = await replay(t, mode);
      assert.equal(usageWrites, mode === 'late-failure' ? 1 : 2);
      assert.deepEqual(committedAtCall,[0,1]);
      assert.equal(result.scored,2);
      assert.equal(result.errors,2);
      assert.equal(result.morePending,true);
    });
  }
  it('publishes locally resolved zero scores before the first model request',async t=>{
    const {result, committedAtCall} = await replay(t,'local-first');
    assert.deepEqual(committedAtCall,[1,2]);
    assert.equal(result.scored,4);
    assert.equal(result.errors,0);
  });
  it('yields scheduled work after the current response, before the ten-minute manual guard', async t => {
    const {result,calls,usageWrites}=await replay(t,'sliced');
    assert.equal(calls,1);
    assert.equal(usageWrites,1);
    assert.equal(result.scored,2);
    assert.equal(result.morePending,true);
  });

  it('enforces the time guard within one page, after persisting the last answer',async t=>{
    const {result, calls} = await replay(t,'expired');
    assert.equal(calls,1);
    assert.equal(result.scored,2);
    assert.equal(result.morePending,true);
    assert.equal(result.errors,0);
  });
  it('scores standalone fragments and yields at maxChunks', async (t) => {
    const { result, reads, calls, marked } = await replay(t, 'valid');
    assert.equal(result.scored, 4);
    assert.equal(result.morePending, true);
    assert.equal(reads, 1);
    assert.equal(calls, 1);
    assert.equal(marked, true);
  });
  it('does not start another batch after a parallel window exhausted the quota', async t => {
    const { result, calls, marked } = await replay(t, 'paused');
    assert.equal(calls, 0);
    assert.equal(marked, false);
    assert.equal(result.scored, 0);
    assert.equal(result.llmPaused, true);
    assert.equal(result.morePending, true);
  });
  for (const mode of ['partial', 'failed', 'write-failed'] as const) {
    it('yields with no success markers on ' + mode, async (t) => {
      const { result, reads, calls, marked, usageWrites } = await replay(t, mode);
      assert.equal(usageWrites, mode === 'failed' ? 0 : 1);
      assert.equal(result.scored, 0);
      assert.equal(result.errors, 4);
      assert.equal(result.morePending, true);
      assert.equal(reads, 1);
      assert.equal(calls, 1);
      assert.equal(marked, false);
    });
  }
});
