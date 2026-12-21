import assert from 'node:assert/strict';
import test from 'node:test';
import { appliedImpact, assessImpact, impactHint, lowerFraction, type ImpactEvent } from './serviceImpact.js';
import { scoredWindow } from '../pipeline/systemScore.js';

const start=Date.UTC(2026,0,1);
const end=start+300_000;
function event(n:number,fail=true,object=n,req=n):ImpactEvent {
  return {id:'event-'+n,system_id:'fleet',log_source_id:'source',connector_id:'c',service:'ops',
    program:'worker',host:'main',source_ip:'192.0.2.15',timestamp:new Date(start+n*12000),score:fail ? .45 : 0,
    message:JSON.stringify({operation:'synchronize',target:'district',resource_id:'entry-'+object,
      request_id:'transaction-'+req,outcome:fail?'failed':'success'})};
}
const custom=Array.from({length:12},(_,i)=>event(i));
const earlier=[...custom,...Array.from({length:6},(_,i)=>event(i+12,false))];
const mixed=earlier.map(r=>({...r,timestamp:new Date(+new Date(r.timestamp)+80000)}));
const incoming=(rows:ImpactEvent[])=>assessImpact(rows,end);
test('operation breadth, observed denominator and timing are distinct from the number of messages',()=>{
  const unknown=incoming(custom)!;
  assert.equal(unknown.rate,null);
  assert.equal(unknown.subjects,12);
  assert.equal(unknown.floor,.7);
  assert.ok(unknown.refs.length<=6);
  assert.equal(impactHint(unknown,[]),undefined);
  assert.match(impactHint(unknown,[{id:unknown.refs[0]}])!,/denominator unknown/);
  assert.equal(impactHint(unknown,[{id:unknown.refs[0],acknowledged:true}]),undefined);
  assert.equal(incoming(earlier)?.floor,.7); // no recent failure in the final 90s
  const verified=incoming(mixed)!;
  assert.equal(verified.rate,12/18);
  assert.equal(verified.floor,.8);
  assert.ok(lowerFraction(12,18)>.2);
  assert.ok(lowerFraction(2,3)<.21);
  assert.doesNotMatch(JSON.stringify(verified),/district|synchronize|192\.0|worker|entry-|transaction-/);
  assert.equal(incoming([...mixed].reverse())?.fingerprint,verified.fingerprint);
  assert.notEqual(incoming([...mixed,event(18,false)])?.fingerprint,verified.fingerprint);
  assert.equal(incoming(mixed.map(r=>({...r,timestamp:new Date(start+1)}))),undefined);
  assert.equal(incoming(mixed.map((r,i)=>({...r,timestamp:new Date(start+(i===0?0:170000+i))})))?.floor,.7);
});
test('one item, aliases, conflicting request results, unknown identity and normal skips cannot prove an outage',()=>{
  assert.equal(incoming(custom.map((_,i)=>event(i,true,4))),undefined);
  assert.equal(incoming(custom.map((_,i)=>event(i,true,i,4))),undefined);
  assert.equal(incoming(custom.map((_,i)=>event(i,true,4,4))),undefined);
  assert.equal(incoming(custom.map(e=>({...e,host:'-',source_ip:'-',service:null}))),undefined);
  assert.equal(incoming(custom.map(e=>({...e,blocked:true}))),undefined);
  assert.equal(incoming([...custom,{...event(19),pending:true}]),undefined);
  assert.equal(incoming([...custom,custom[0]]),undefined);
  assert.equal(incoming(Array.from({length:4097},(_,i)=>event(i))),undefined);
  assert.equal(incoming([...custom,event(13,false,1,1)]),undefined);
  assert.equal(incoming([...custom,...custom.map((_,i)=>event(i+12,false,i))]),undefined);
  assert.equal(incoming([...custom,{...event(13,false),blocked:true}]),undefined);
  const rare=Array.from({length:500},(_,i)=>({...event(i,i<12),timestamp:new Date(start+i*500)}));
  assert.equal(incoming(rare),undefined);
});
test('scope isolation and a security event independent of a weaker operational symptom',()=>{
  for(const field of ['host','service','source_ip','system_id','log_source_id','connector_id','program']) {
    const rows=custom.map((r,i)=>({...r,[field]:'owner'+i}));
    assert.equal(incoming(rows),undefined,field);
  }
  const impact=incoming(mixed)!;
  const opts={impact,impactColumn:true,mode:'guarded' as const,criterion:'operational_risk' as const};
  assert.equal(scoredWindow(.4,.45,opts).effective_value,.8);
  assert.equal(scoredWindow(.4,.45,{...opts,mode:'blend'}).impact,null);
  assert.equal(scoredWindow(.4,.45,{...opts,criterion:'it_security'}).impact,null);
  assert.ok(scoredWindow(.95,.95,opts).effective_value>.9);
  assert.equal(appliedImpact(.85,impact),null);
  assert.equal(scoredWindow(.2,.1,opts).impact,null);
  assert.equal(incoming(custom.map(e=>({...e,score:.15}))),undefined);
});
test('unknown syntax needs the same strong template across different named and addressed emitters',()=>{
  const fleet=custom.map((e,i)=>({...e,host:'edge'+i,source_ip:'192.0.2.'+(20+i),template_id:'f',
    message:'Nonstandard response payload',score:.60}));
  assert.equal(incoming(fleet)?.kind,'fleet');
  assert.equal(incoming(fleet)?.rate,null);
  for(const field of ['host','source_ip']) assert.equal(incoming(fleet.map(e=>({...e,[field]:'same'}))),undefined);
  assert.equal(incoming(fleet.map((e,i)=>({...e,template_id:String(i)}))),undefined);
  assert.equal(incoming(fleet.map(e=>({...e,score:.55}))),undefined);
  assert.equal(incoming(fleet.map(e=>({...e,program:'demo'}))),undefined);
});
