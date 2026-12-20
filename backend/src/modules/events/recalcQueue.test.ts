import { test } from 'node:test';
import assert from 'node:assert/strict';
import knex from 'knex';
import { queueEffectiveScoreRecalc } from './recalcQueue.js';

test('recalc promises follow coalesced runs even after an in-flight failure',async t => {
  const db = knex({client:'pg', pool:{min:0,max:1}});
  t.after(()=>db.destroy());
  const sql:string[]=[];
  let enter!:()=>void;
  const entered = new Promise<void>(resolve=>{enter=resolve;});
  let release!:()=>void;
  const held = new Promise<void>(resolve=>{release=resolve;});
  db.client.acquireConnection = async () => ({
    query({text}:{text:string},cb:(err:unknown,result?:unknown)=>void) {
      const response = {rows:[],rowCount:7,command:text.trim().split(/\s/)[0].toUpperCase()};
      if (!text.includes('UPDATE effective_scores')) return cb(null,response);
      sql.push(text);
      if (sql.length===1) {
        enter();
        void held.then(()=>cb(new Error('synthetic lock failure')));
      } else cb(null,response);
    },
  });
  db.client.releaseConnection = async () => {};
  const first = queueEffectiveScoreRecalc(db,'one');
  const full = queueEffectiveScoreRecalc(db,'one');
  assert.equal(first,full);
  await entered;
  const next = queueEffectiveScoreRecalc(db,'one');
  assert.notEqual(first,next);
  assert.equal(queueEffectiveScoreRecalc(db,'one'),next);
  release();
  assert.deepEqual(await first,{ok:false});
  assert.deepEqual(await next,{ok:true,updated_rows:7});
  assert.equal(sql.length,2);
  assert.match(sql[0],/FROM normal_behavior_templates n/);
  assert.match(sql[1],/FROM normal_behavior_templates n/);
  assert.match(sql[0],/trigger <> 'manual'/);
  assert.deepEqual(await queueEffectiveScoreRecalc(db,'one'),{ok:true,updated_rows:7});
  assert.equal(sql.length,3);
});
