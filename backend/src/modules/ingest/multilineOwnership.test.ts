import assert from 'node:assert/strict';
import test from 'node:test';
import type { Knex } from 'knex';
import { getSourceHints, invalidateSourceCache, matchSource } from './sourceMatch.js';
import { _resetFragmentBuffer, reassembleMultilineEntries, type MultilineSourceHint } from './multiline.js';
import { normalizeEntry } from './normalize.js';

const base = {timestamp:'2026-12-20T09:10:11Z', host:'lab', source_ip:'192.0.2.11', program:'lab-app'};
const head = {...base, message:'2026-12-20 09:10:11 routine operation', severity:'info'};
const detail = {...base, message:'operation details', severity:'info'};
const mysql:MultilineSourceHint = {
  source_id:'second',selector:{host:'^lab$'},parse_profile:'mysql',
  multiline_mode:'timestamp_head',multiline_start_re:/^\d{4}-/,
};

test('unprofiled rules retain precedence before and after reassembly',async t=>{
  invalidateSourceCache();
  t.after(()=>invalidateSourceCache());
  const selector = {host:'^lab$',severity:'^error$'};
  const db=(()=>({join(){return this;},where(){return this;},orderBy(){return this;},select:async()=>[
    {id:'first',system_id:'A',selector,parse_profile:null},
    {id:'second',system_id:'B',selector:mysql.selector,parse_profile:'mysql'},
  ]})) as unknown as Knex;
  const route = async (event:typeof head) => (await matchSource(db,normalizeEntry(event)!))?.system_id;
  const hints=await getSourceHints(db);
  const error={...detail,message:'Failed password for synthetic user',severity:'err'};
  const items=[head,error];
  const after = reassembleMultilineEntries(items,hints,false);
  assert.deepEqual(after,items);
  assert.deepEqual(await Promise.all(items.map(route)),['B','A']);
  assert.deepEqual(hints.map(h=>h.source_id),['first','second']);
  assert.equal(reassembleMultilineEntries([head,detail],hints,false).length,1);
  const all=[{...hints[0],selector:mysql.selector},hints[1]];
  assert.deepEqual(reassembleMultilineEntries([head,detail],all,false),[head,detail]);
});

test('profiles and generic continuations preserve distinct levels, identities and envelopes',()=>{
  const tail={...detail,message:'  at worker.js:1'};
  assert.equal(reassembleMultilineEntries([head,tail],[],false).length,1);
  for (const entry of [
    {...tail,severity:'critical'}, {...tail,level:50}, {...tail,pri:11},
    {...tail,trace_id:'other'}, {...tail,facility:'other'},
    {...tail,message:'{"level":50,"msg":"service failed"}'},
  ]) {
    for (const hints of [[],[mysql]]) assert.deepEqual(
      reassembleMultilineEntries([head,entry],hints,false),[head,entry]);
  }
  const hidden={...mysql,multiline_mode:'none' as const};
  const lines=[{...head,message:'[1-1] job'}, {...tail,message:'[1-2] detail'}];
  assert.deepEqual(reassembleMultilineEntries(lines,[hidden],false),lines);
  assert.equal(reassembleMultilineEntries(lines,[],false).length,1);
  const split=reassembleMultilineEntries([lines[0],{...lines[1],severity:'error'}],[],false);
  assert.equal(split.length,2);
});

test('a merged message cannot switch the winning source',()=>{
  const dynamic={...mysql,source_id:'other',selector:{message:'routine operation[\\s\\S]+details'}};
  assert.deepEqual(reassembleMultilineEntries([head,detail],[dynamic,mysql],false),[head,detail]);
  const fallback={...mysql,source_id:'fallback',selector:{source_ip:'192.0.2.1'}};
  const local=[head,detail].map(e=>({...e,source_ip:undefined}));
  assert.equal(reassembleMultilineEntries(local,[fallback],false,'192.0.2.1').length,1);
  assert.deepEqual(reassembleMultilineEntries(local,[fallback],false,'192.0.2.2'),local);
});

test('orphan buffer respects the winning source on the next batch',t=>{
  _resetFragmentBuffer();
  t.after(()=>_resetFragmentBuffer());
  const shuffled={...mysql,source_id:'first'};
  assert.equal(reassembleMultilineEntries([detail],[mysql]).length,0);
  assert.deepEqual(reassembleMultilineEntries([head],[shuffled]),[head]);
  const merged=reassembleMultilineEntries([head],[mysql]) as typeof head[];
  assert.equal(merged[0].message,head.message+'\n'+detail.message);
});
