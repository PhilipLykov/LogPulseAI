import test from 'node:test';
import assert from 'node:assert/strict';
import type { Knex } from 'knex';
import { OpenAiAdapter } from '../llm/adapter.js';
import { bindMetaSender, prepareMetaStep, type MetaDelta } from './incrementalMeta.js';
import { CRITERIA } from '../../types/index.js';

const scores=Object.fromEntries(CRITERIA.map(({slug})=>[slug,0]));
const at=(n:number)=>new Date(Date.UTC(2026,11,22,10,n*5)).toISOString();
const win=(n:number)=>({system_id:'server',from_ts:at(n),to_ts:at(n+1)});
const sample=(ip='192.0.2.1',message='request declined',score=.2)=>bindMetaSender({
  id:'a',message,sourceId:'service',host:'sender',originIndex:1,severity:'notice',
  count:5,acknowledged:false,scores:{...scores,compliance_audit:score},
},{source_ip:ip});
const prior={id:'committed',summary:'check'};
test('incremental history is one confirmed adjacent predecessor and refreshes on the fourth transition',()=>{
  const db={} as Knex;
  const next=(n:number)=>prepareMetaStep(db,win(n),'policy',[sample()],prior)!;
  const initial=next(0);
  assert.equal(initial.delta,undefined);
  assert.equal(next(1).delta,undefined);
  initial.publish('committed','check',10);
  for(let i=1;i<=3;i++){
    const s=next(i);
    assert.deepEqual(s.delta?.previousCounts,[5]);
    s.delta!.used=true;
    s.publish('committed','check',8);
  }
  assert.equal(next(4).delta,undefined);
});

test('never share context after reset, replacement, ACK, gap, ambiguous identity or policy change',()=>{
  const db={} as Knex;
  const s=prepareMetaStep(db,win(0),'p',[sample()],undefined,0)!;
  s.publish('committed','check',10);
  const current=sample();
  current.count=20;
  const compare=(row=sample())=>prepareMetaStep(db,win(1),'p',[row],prior,100)?.delta;
  assert.deepEqual(compare(current)?.previousCounts,[5]);
  for(const row of [sample('192.0.2.9'),sample(undefined,'request completed'),sample(undefined,undefined,.3)])
    assert.deepEqual(compare(row)?.previousCounts,[null]);
  current.acknowledged=true;
  assert.equal(compare(current),undefined);
  assert.equal(compare({...sample()}),undefined);
  assert.equal(prepareMetaStep(db,win(1),'p',[sample(),sample()],prior,100),undefined);
  assert.equal(prepareMetaStep(db,win(1),'p',[sample()],prior,3600000)?.delta,undefined);
  assert.equal(prepareMetaStep(db,win(1),'q',[sample()],prior,100)?.delta,undefined);
  assert.equal(prepareMetaStep(db,win(2),'p',[sample()],prior,100)?.delta,undefined);
  for (const replacement of [{...prior,id:'new'},{...prior,summary:'edited'}])
    assert.equal(prepareMetaStep(db,win(1),'p',[sample()],replacement,100)?.delta,undefined);
});

test('compact prompt preserves current evidence, prior ACK, numbers, quoted values, source and all six axes',async()=>{
  const mock=new OpenAiAdapter({apiKey:'test'});
  const inputs:string[]=[];
  Object.assign(mock,{chatCompletion:async (_:string,input:string)=>{
    inputs.push(input);
    return {content:JSON.stringify({meta_scores:scores,summary:'test',key_event_refs:[2]}),
      usage:{model:'test',request_count:1,token_input:10,token_output:8}};
  }});
  const openFindings=Array.from({length:20},(_,index)=>({index,text:'f'+index+'\n[88] bad',
    status:'acknowledged',severity:'high',criterion:'it_security',occurrence_count:2,confidence:.8,
    created_at:at(0),last_seen_at:at(1),mitre_techniques:['T1234']}));
  const context={previousSummaries:[{windowTime:'recent',summary:'prior facts'},{windowTime:'old',summary:'old facts'.repeat(30)}],openFindings};
  const events=[{message:'check target',occurrenceCount:8,scores:{...scores,operational_risk:.4} as any},
    {message:'now failed',scores:{...scores,compliance_audit:.6} as any}];
  const delta:MetaDelta={previousCounts:[5,null],previouslyVisible:1};
  const invoke=(d?:MetaDelta,systemPrompt?:string)=>mock.metaAnalyze(events,'server note',['svc'],context,
    {metaDelta:d,systemPrompt,sourceScope:{refs:['S1','S1'],entries:[{ref:'S1',label:'svc',description:'source note'}]}});
  await invoke();
  await invoke(delta);
  assert.ok(delta.used);
  assert.ok(inputs[1].length<inputs[0].length);
  for(const text of ['prior facts','server note','source note','[0] high|ACK','[19] high|ACK','[1] source=S1 x8 prev=5 {6=0.4}',
      '[2] source=S1 {5=0.6} "now failed"','T1234']) assert.ok(inputs[1].includes(text),text);
  assert.doesNotMatch(inputs[1],/old facts|\n\[88\]/);
  await invoke(delta,'custom');
  assert.equal(inputs[2],inputs[0]);
});
