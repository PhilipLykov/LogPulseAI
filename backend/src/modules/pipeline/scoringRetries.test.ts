import test from 'node:test';
import assert from 'node:assert/strict';
import { ScoringRetries } from './scoringRetries.js';
import { pipelineRetryMs } from './orchestrator.js';

const item = (templateId: string) => ({ templateId });
const ids = (pages: Array<{templateId:string}[]>) => pages.map(p => p.map(r => r.templateId));

test('charged error delay is bounded, follows a policy, never stores messages and expires', () => {
  const q = new ScoringRetries();
  const one = [{templateId:'t', message:'private text'}];
  let now = 0;
  for (const wait of [60,120,240,480,900,900]) {
    q.defer('s','policy',one,now);
    assert.deepEqual(q.excluded('s',now+100),['t']);
    assert.deepEqual(q.excluded('other',now+100),[]);
    assert.equal(q.senderWaiting('s',now+29_999), true);
    assert.equal(q.senderWaiting('s',now+30_000), false);
    assert.deepEqual(q.snapshot(now), {templates:1,systems:1,next_at:new Date(now+wait*1000).toISOString()});
    now += wait*1000;
    assert.deepEqual(q.pages(one,20,now-1),[]);
    assert.deepEqual(q.pages(one,20,now),[one]);
    assert.deepEqual(q.snapshot(now),{templates:0,systems:0,next_at:null});
  }
  q.defer('s2','policy',[item('u')],now);
  q.reconcile(name => name==='s'?'policy':'changed',now);
  assert.equal(q.size,1);
  q.reconcile(()=> 'policy',now+60*60_000);
  assert.equal(q.size,0);
  q.defer('s','new',[item('x')],now);
  q.reconcile(()=>undefined,now+20);
  assert.equal(q.size,0);
});

test('preserves order within a page, isolates suspects and splits only repeated failures', () => {
  const q = new ScoringRetries();
  const suspect = ['a','b','c','d'].map(item);
  const candidates = [...suspect,item('fresh'),item('more')];
  q.defer('s','p',suspect,0);
  assert.deepEqual(ids(q.pages(candidates,20,10)),[['fresh','more']]);
  assert.deepEqual(ids(q.pages(candidates,20,60_000)),[['fresh','more'],['a','b','c','d']]);
  q.defer('s','p',suspect,60_000);
  assert.deepEqual(ids(q.pages(candidates,20,180_000)),[['fresh','more'],['a','b'],['c','d']]);
  assert.deepEqual(ids(q.pages(candidates,1,180_000)),[['fresh'],['a'],['b'],['c'],['d'],['more']]);
  q.clear([item('a'),item('b')]);
  q.defer('s','p',[item('c'),item('d')],180_000);
  assert.deepEqual(ids(q.pages(suspect,20,420_000)),[['a','b'],['c'],['d']]);
  q.defer('s','p',Array.from({length:4200},(_,n)=>item('T'+n)),500_000);
  assert.equal(q.size,4096);
  assert.equal(q.excluded('s',500_001)[0],'T104');
});

test('only a dispatched request changes the next turn, independently for each sender', () => {
  const q = new ScoringRetries();
  q.defer('A','policy',[item('old')],0);
  q.defer('A','policy',[item('later')],1);
  q.defer('B','policy',[item('other')],0);
  const plan = () => q.pages([item('later'),item('old'),item('new'),item('more')],1,60_100);
  const initial = [['new'],['old'],['later'],['more']];
  assert.deepEqual(ids(plan()),initial);
  assert.deepEqual(ids(plan()),initial); // a pause or expired slice before dispatch
  const first = plan();
  q.requestStarted(first[0][0], first[1][0]);
  q.reconcile(()=>'policy',60_100);
  assert.deepEqual(ids(plan()),[['old'],['new'],['later'],['more']]);
  assert.deepEqual(ids(q.pages([item('other'),item('newB')],1,60_100)),[['newB'],['other']]);
  const second = plan();
  q.requestStarted(second[0][0], second[1][0]);
  q.clear(second[0]);
  assert.deepEqual(ids(q.pages([item('later'),item('new')],1,60_100)),[['new'],['later']]);
  q.requestStarted(item('new'), item('later'));
  q.reconcile(()=>'changed',60_101);
  q.defer('A','changed',[item('again')],60_102);
  assert.deepEqual(ids(q.pages([item('again'),item('new')],1,120_102)),[['new'],['again']]);
});

test('healthy queues continue despite isolated paid errors and active cooldowns wake on time', () => {
  const empty = {ready:false,next_due:null};
  const failed = {errors:4,deferredErrors:4,morePending:true};
  const due = new Date(45_000).toISOString();
  assert.equal(pipelineRetryMs(empty,true,false,failed,due,0),5_000);
  assert.equal(pipelineRetryMs(empty,false,false,failed,due,0),30_000);
  assert.equal(pipelineRetryMs(empty,true,true,failed,due,0),30_000);
  assert.equal(pipelineRetryMs(empty,true,false,{...failed,errors:5},due,0),30_000);
  assert.equal(pipelineRetryMs(empty,false,false,{errors:0},due,0),45_000);
  assert.equal(pipelineRetryMs(empty,false,false,{errors:0},due,48_000),5_000);
  assert.equal(pipelineRetryMs({...empty,next_due:new Date(13_000)},false,false,{errors:0},due,0),13_000);
  assert.equal(pipelineRetryMs({...empty,next_due:new Date(93_000)},false,false,{errors:0},null,0),60_000);
  assert.equal(pipelineRetryMs(empty,true,false,{errors:0},null,0),undefined);
});
