import { test } from 'node:test';
import assert from 'node:assert/strict';
import {assessCriteria, criterionHint, type CriterionEvent} from './criterionImpact.js';
import {CRITERIA} from '../../types/index.js';
import {scoredWindow} from '../pipeline/systemScore.js';

const end=Date.parse('2026-12-21T10:00Z');
const event=(i:number,scores:Record<number,number>={1:.67,2:.67,3:.67,4:.67,5:.67}):CriterionEvent=>({
  id:'id'+i,system_id:'system',log_source_id:'source',program:'spool',host:'node',source_ip:'192.0.2.3',
  timestamp:new Date(end-280000+i*32000),template_id:'template',scores,
  message:JSON.stringify({operation:'write',target:'copy',object_id:'item-'+i,request_id:'req-'+i,outcome:'failed'}),
});
const group=(n=8)=>Array.from({length:n},(_,i)=>event(i));
const measured=(axis:number,n=6)=>group(n).map((e,i)=>({...e,scores:{[axis]:.62},message:JSON.stringify({
  criterion:CRITERIA[axis-1].slug,signal:'check',observation_id:'obs-'+i,object_id:'resource',
  ...([1,5].includes(axis)?{outcome:'violation'}:{unit:'ms',value:200+i,limit:180,direction:'above'})
})}));
const change=(e:CriterionEvent,fields:Record<string,unknown>)=>({...e,message:JSON.stringify({...JSON.parse(e.message),...fields})});

test('five independent reviews, previous direct score, secondary evidence, bounded prompt and no blending across axes',()=>{
 const rows=group();
 const m=assessCriteria(rows,end);
 assert.equal(m.size,5);
 assert.equal(new Set([...m.values()].map(p=>p.fingerprint)).size,5);
 assert.equal(criterionHint(m,[]),undefined);
 assert.equal(criterionHint(m,[{id:rows[0].id,acknowledged:true}]),undefined);
 const hint=criterionHint(m,[rows[0]])!;
 assert.match(hint,/it_security #1/);
 assert.match(hint,/compliance_audit #1/);
 assert.doesNotMatch(hint,/spool|id0|req-|operational_risk|192.0/);
 for(const c of CRITERIA) {
   const policy={mode:'guarded',criterion:c.slug,criterionImpacts:m,impactColumn:true} as const;
   const result=scoredWindow(.1,.67,policy);
   if(c.id===6) {assert.equal(result.impact,null);continue;}
   assert.equal(result.effective_value,.75);
   assert.equal(result.impact?.axis,c.id);
   assert.equal(result.impact?.subjects,8);
   assert.equal(result.impact?.rate,null);
   assert.equal(result.impact?.refs.length,6);
   assert.equal(scoredWindow(.95,.9,policy).impact,null);
   assert.equal(scoredWindow(.1,.67,{...policy,mode:'blend'}).impact,null);
   assert.equal(scoredWindow(.1,.67,{...policy,criterionImpacts:new Map([[c.id,m.get(c.id%5+1)!]])}).impact,null);
 }
 const isolated=assessCriteria(group().map((e,i)=>({...e,scores:{6:.95,5:.60,1:i<2 ? .9 : 0}})),end);
 assert.deepEqual([...isolated.keys()],[5]);
 assert.equal(assessCriteria(group().map(e=>({...e,scores:{6:1}})),end).size,0);
});
test('ordinary services must establish subjects, scope, eligible independent evidence and time',()=>{
 const rows=group();
 for(const patch of ['program','system_id','log_source_id','source_ip','connector_id','host','service'] as const) {
   assert.equal(assessCriteria(rows.map((e,i)=>({...e,[patch]:'a'+i})),end).size,0,patch);
 }
 for(const subset of [
   rows.map(e=>change(e,{object_id:'one'})),rows.map(e=>change(e,{request_id:'one'})),
   rows.map(e=>({...e,blocked:true})),rows.concat({...event(8),pending:true}),
   rows.concat({...rows[0]}),rows.concat({...event(8),message:'é'.repeat(2050)}),
   rows.map(e=>({...e,timestamp:rows[0].timestamp})),rows.map(e=>({...e,log_source_id:null})),
   rows.map(e=>({...e,scores:{1:.49,2:0,4:NaN,5:1.1}})),rows.map(e=>({...e,program:'test'})),
   rows.concat({...change(event(8),{outcome:'success'}),scores:{}}),Array(4097).fill(rows[0]),
 ])assert.equal(assessCriteria(subset,end).size,0);
 const duplicate=rows.flatMap(r=>[r,{...r,id:r.id+'z'}]);
 assert.equal(assessCriteria(duplicate,end).get(2)?.failures,8);
 assert.equal(assessCriteria(group(3),end).get(3),undefined);
 assert.equal(assessCriteria(group(3),end).get(4)?.floor,.65);
 assert.equal(assessCriteria(group(5),end).get(3)?.floor,.7);
});
test('portable control outcomes, metric limits, baseline and deteriorating signal are axis scoped',()=>{
 for(let axis=1;axis<=5;axis++) {
   const input=measured(axis);
   const p=assessCriteria(input,end);
   assert.deepEqual([...p.keys()],[axis]);
   assert.equal(p.get(axis)?.basis,'pattern');
   assert.equal(p.get(axis)?.floor,.65);
   assert.equal(assessCriteria(input.map(e=>change(e,{observation_id:'only'})),end).size,0);
   const contrary=[1,5].includes(axis)?{outcome:'passed'}:{value:120};
   assert.equal(assessCriteria([...input,{...change(eventFrom(input),contrary),scores:{}}],end).size,0);
   assert.equal(assessCriteria(input.map(e=>change(e,{extra:'undeclared'})),end).size,0);
 }
 assert.equal(assessCriteria(measured(3).map(e=>change(e,{value:300})),end).size,0);
 assert.equal(assessCriteria(measured(3).map((e,i)=>change(e,{value:150-i,direction:'below'})),end).size,1);
 assert.equal(assessCriteria(measured(4).map((e,i)=>change(e,{limit:90+i})),end).size,0);
 assert.equal(assessCriteria(measured(2).map((e,i)=>change(e,{unit:'unit'+i})),end).size,0);
 function eventFrom(list:CriterionEvent[]){return {...change(list[0],{observation_id:'last'}),id:'last',timestamp:new Date(end-1)}}
});
test('an unknown format requires independent emitters and matching source and template',()=>{
 const rows=group().map((r,i)=>({...r,host:'node-'+i,source_ip:'192.0.2.'+(i+1),message:'proprietary observation '+i}));
 assert.equal(assessCriteria(rows,end).get(4)?.basis,'emitters');
 assert.equal(assessCriteria(rows.map(r=>({...r,host:'shared'})),end).size,0);
 assert.equal(assessCriteria(rows.map(r=>({...r,source_ip:'192.0.2.1'})),end).size,0);
 assert.equal(assessCriteria(rows.map((r,i)=>({...r,template_id:'pattern'+i})),end).size,0);
});
