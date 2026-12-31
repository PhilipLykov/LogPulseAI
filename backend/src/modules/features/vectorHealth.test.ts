import test from 'node:test';
import assert from 'node:assert/strict';
import type { Knex } from 'knex';
import { startVectorWorker, TemplatePageBudget } from './vectorStore.js';
import { VectorHealth, observeVectorWorker, vectorHealthSnapshot } from './vectorHealth.js';

test('template cancellation scales the sweep and hints, then recovers only on committed work',()=>{
  const budget=new TemplatePageBudget();
  const current=()=>[budget.size,budget.hints];
  budget.failed('summary',{code:'57014'});
  budget.failed('template',{code:'55P03'});
  budget.failed(null,{code:'57014'});
  assert.deepEqual(current(),[192,64]);
  for (const expected of [[96,32],[48,16],[24,16],[24,16]]) {
    budget.failed('template',{code:'57014'});
    assert.deepEqual(current(),expected);
  }
  for (let i=0;i<12;i++) budget.completed(0);
  for (let i=0;i<7;i++) budget.completed(24);
  assert.deepEqual(current(),[24,16]);
  budget.failed('summary',{code:'57014'});
  budget.completed(24);
  assert.deepEqual(current(),[24,16]);
  for (let i=0;i<32;i++) budget.completed(24);
  assert.deepEqual(current(),[192,64]);
});

const start=Date.parse('2026-12-20T12:02:15Z');
const when=(minutes:number)=>start+minutes*60_000;
const at=(minutes:number)=>new Date(when(minutes)).toISOString();
const idle={template:{examined:0},summary:{examined:0}};
const templates={template:{examined:192},summary:{examined:0}};

function outage() {
  const h=new VectorHealth(when(-1));
  h.completed(templates,when(-0.1));
  for(let i=0;i<28;i++) h.failed({code:'22021',message:'private'},'template',when(i));
  return h;
}

test('vector index reports the 28-minute encoding incident and a committed recovery',()=>{
  const h=outage();
  assert.deepEqual(h.snapshot(when(27)),{
    state:'stalled',reason:'encoding',failures:28,since:at(0),last_success_at:at(-0.1),recovered_at:null,
  });
  h.completed(undefined,when(27.5));
  assert.equal(h.snapshot(when(27.5)).state,'stalled');
  h.completed(templates,when(28));
  assert.deepEqual(h.snapshot(when(28)),{
    state:'indexing',reason:null,failures:0,since:null,last_success_at:at(28),recovered_at:at(28),
  });
  h.completed(idle,when(29));
  assert.equal(h.snapshot(when(29)).recovered_at,at(28));
  assert.equal(h.snapshot(when(29)).state,'idle');
  h.failed({code:'57014'},null,when(30));
  assert.equal(h.snapshot(when(30)).reason,'timeout');
  assert.equal(h.snapshot(when(30)).recovered_at,null);
});

test('no invented recovery from lock contention, disablement, stale, idle or unrelated work',()=>{
  for (const result of [undefined,null,idle,{...idle,summary:{examined:3}}]){
    const h=outage();
    h.completed(result,when(28));
    assert.equal(h.snapshot(when(28)).recovered_at,null);
  }
  const awaiting=outage();
  awaiting.completed({...idle,summary:{examined:2}},when(28));
  assert.equal(awaiting.snapshot(when(28)).recovered_at,null);
  awaiting.completed(idle,when(29));
  awaiting.completed(templates,when(30));
  assert.equal(awaiting.snapshot(when(30)).recovered_at,at(30));
  const disabled=outage();
  disabled.completed(null,when(28));
  disabled.completed(templates,when(29));
  assert.equal(disabled.snapshot(when(29)).recovered_at,null);
  const h=new VectorHealth(start);
  assert.equal(h.snapshot(start).state,'starting');
  h.completed(null,start);
  assert.equal(h.snapshot(start).state,'disabled');
  h.completed(undefined,when(1));
  assert.equal(h.snapshot(when(1)).failures,0);
  for(let i=1;i<=720;i++)h.completed(idle,when(i));
  assert.equal(h.snapshot(when(720)).state,'idle');
  assert.equal(h.snapshot(when(725)).state,'unknown');
});

test('vector failures require three real attempts and two elapsed minutes and expose no exception text',()=>{
  const h=new VectorHealth(start);
  h.failed({code:'ETIMEDOUT'},null,start);
  h.completed(undefined,when(1));
  assert.equal(h.snapshot(when(1)).failures,1);
  h.failed(null,'template',when(1));
  h.failed({code:'redacted-host',detail:'private-index'},'summary',when(2)-1);
  const early=h.snapshot(when(2)-1);
  assert.equal(early.state,'retrying');
  assert.equal(early.reason,'database');
  assert.doesNotMatch(JSON.stringify(early),/redacted-host|private-index/);
  h.failed({code:'55P03'},'summary',when(2));
  assert.equal(h.snapshot(when(2)).state,'stalled');
  h.completed(templates,when(3));
  assert.equal(h.snapshot(when(3)).recovered_at,null);
});

test('an earlier worker cannot report health for another database or a replacement worker',()=>{
  const a={} as Knex;
  const b={} as Knex;
  const old=observeVectorWorker(a);
  old.health.failed(null,'summary');
  assert.equal(vectorHealthSnapshot(a)?.failures,1);
  assert.equal(vectorHealthSnapshot(b),undefined);
  const fresh=observeVectorWorker(a);
  old.stop();
  assert.equal(vectorHealthSnapshot(a)?.state,'starting');
  assert.equal(vectorHealthSnapshot()?.state,'starting');
  fresh.stop();
  assert.equal(vectorHealthSnapshot(a),undefined);
  assert.equal(vectorHealthSnapshot(),undefined);
});

test('scheduled retries publish bounded diagnostics without polling PostgreSQL from the observer',async t=>{
  let tick:(()=>Promise<void>)|undefined;
  let now=start,calls=0;
  const pauses:number[]=[];
  const sql:string[]=[];
  const db={transaction:async (fn:(trx:unknown)=>Promise<unknown>)=>fn({
    raw:async (text:string)=>{
      sql.push(text);
      if (!text.includes('to_regclass')) return;
      if (++calls<=3) throw {code:'22021',message:'sensitive sql'};
      return {rows:[{ok:false}]};
    },
  })} as unknown as Knex;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'setTimeout',(callback:()=>Promise<void>,delay:number)=>{
    pauses.push(delay);
    tick=callback;
    return {unref(){return this;}};
  });
  t.mock.method(globalThis,'clearTimeout',()=>{tick=undefined;});
  const stop=startVectorWorker(db);
  try{
    for(const [i,want] of ['retrying','retrying','stalled','disabled'].entries()){
      now=when(i);
      assert.ok(tick);
      await tick();
      assert.equal(vectorHealthSnapshot(db)?.state,want);
      assert.equal(vectorHealthSnapshot()?.state,want);
      assert.equal(calls,i+1);
    }
    assert.match(sql[0],/SET LOCAL lock_timeout/);
    assert.match(sql[1],/SET LOCAL statement_timeout/);
    assert.match(sql[3],/to_regclass/);
    assert.deepEqual(pauses,[12000,60000,60000,60000,60000]);
  } finally { stop(); }
  assert.equal(vectorHealthSnapshot(db),undefined);
});
