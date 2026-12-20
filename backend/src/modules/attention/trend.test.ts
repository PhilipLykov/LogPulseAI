import {test} from 'node:test';
import assert from 'node:assert/strict';
import {trendFacts} from './trend.js';
import {reduceWindow, observe, type Fact} from './incidents.js';
import {measuredReturn, operationalImpact} from '../ingest/operationalImpact.js';
import {normalizeEntry} from '../ingest/normalize.js';

const start=Date.parse('2026-01-02T00:00:00Z');
const at=(seconds:number)=>new Date(start+seconds*1000);
const make=(s:number,free:number,patch:Record<string,unknown>={},extra:Partial<Fact>={}):Fact=>{
  const raw=JSON.stringify({resource:'/data',response_seconds:300,available_bytes:free,total_bytes:10000,...patch});
  const event=normalizeEntry({message:raw,program:'agent[45]',host:'storage'})!;
  return {id:'id'+s,system_id:'sys',log_source_id:'source',source_ip:'192.0.2.13',host:event.host,
    connector_id:'conn',service:'store',program:event.program,timestamp:at(s),message:event.message,
    score:0.2,axis:6,template_id:'tpl'+s,high_axes:[1],...extra};
};
const down=[480,420,360,300].map((n,i)=>make(60*i,n));
const clear=[2400,2340,2280,2220].map((n,i)=>make(240+60*i,n));
function alarm() {
  const [issue]=reduceWindow([],trendFacts(down,[]),'first',+at(180));
  assert.equal(issue.kind,'capacity_deadline');
  assert.equal(issue.level,'action');
  return issue;
}
test('deadline uses the last real observation, preserves attribution and does not mutate input',()=>{
  const source=[...down].reverse();
  const before=structuredClone(source);
  const result=trendFacts(source,[]);
  assert.equal(result.length,1);
  assert.deepEqual(source,before);
  const [f]=result;
  assert.equal(f.id,down[3].id);
  assert.equal(f.timestamp,down[3].timestamp);
  assert.equal(f.host,down[3].host);
  assert.equal(f.log_source_id,down[3].log_source_id);
  assert.equal(f.axis,3);assert.equal(f.score,0.9);
  assert.equal(f.high_axes,undefined);
  const impact=operationalImpact(f.message,f.program);
  assert.ok(impact?.kind==='capacity_deadline');
  assert.equal(impact.resource,'bytes:/data');
  assert.equal(impact.secondsRemaining,300);
  assert.equal(impact.responseSeconds,300);
  assert.deepEqual(alarm().evidence,[down[3].id]);
});
test('inode rates below one per second and bytes produce independent evidence on one record',()=>{
  const both=[480,420,360,300].map((n,i)=>make(60*i,n,{available_inodes:7-i,total_inodes:100}));
  const output=trendFacts(both,[]);
  assert.equal(output.length,2);
  const signal=operationalImpact(output[1].message,output[1].program);
  assert.ok(signal?.kind==='capacity_deadline');
  assert.equal(signal.resource,'inodes:/data');
  assert.equal(signal.secondsRemaining,240);
  const items=reduceWindow([],output,'first',+at(180));
  assert.equal(items.length,2);
  assert.notEqual(items[0].incident_key,items[1].incident_key);
  assert.equal(trendFacts(both.map(f=>{
    const r=JSON.parse(f.message);
    delete r.total_bytes;delete r.available_bytes;
    return {...f,message:JSON.stringify(r)};
  }),[]).length,1);
});
test('health requires a previous open risk of the same sender, resource and unit and four newer observations',()=>{
  const prev=alarm();
  assert.deepEqual(trendFacts(clear,[]),[]);
  assert.deepEqual(trendFacts(clear,[{...prev,state:'resolved'}]),[]);
  assert.equal(trendFacts(clear,[{...prev,state:'acknowledged'}]).length,1);
  assert.deepEqual(trendFacts(clear,[{...prev,last_seen:at(240)}]),[]);
  for(const patch of [{system_id:'other'}, {log_source_id:'other'}, {host:'other'}, {source_ip:'192.0.2.99'},
    {program:'other'}, {service:'other'}, {connector_id:'other'}]) {
    assert.deepEqual(trendFacts(clear.map(f=>({...f,...patch})),[prev]),[]);
  }
  assert.deepEqual(trendFacts(clear.map(f=>({...f,message:f.message.replace('/data','/other')})),[prev]),[]);
  const healthy=trendFacts(clear.map(f=>({...f,program:'agent[99]'})),[prev]);
  assert.equal(healthy.length,1);
  assert.deepEqual(measuredReturn(healthy[0].message,healthy[0].program),
    {resource:'bytes:/data',kinds:['capacity_deadline']});
  const [closed]=reduceWindow([prev],healthy,'next',+at(420));
  assert.equal(closed.id,prev.id);
  assert.equal(closed.state,'resolved');
  assert.deepEqual(closed.evidence,[down[3].id,clear[3].id]);
});
test('insufficient or ambiguous observations do not assert downtime, deadlines or recovery',()=>{
  const prev=alarm();
  const none=(rows:Fact[])=>assert.deepEqual(trendFacts(rows,[prev]),[]);
  none(down.slice(1));
  none(down.map(f=>({...f,id:'same-id'})));
  none([make(60,0,{}, {program:'replay'})]);
  none([make(60,0,{}, {program:'-'})]);
  none([{...down[0],message:down[0].message.replace('480','1e-500')}]);
  none(down.map((f,i)=>({...f,timestamp:at(i*10)})));
  none(down.map((f,i)=>({...f,timestamp:at(i*1500)})));
  none([...down.slice(0,2),down[1],down[2]]);
  none([...down,make(180,100)]);
  none([...down.slice(0,3),make(180,300,{response_seconds:600})]);
  none([...down.slice(0,3),make(180,300,{total_bytes:20000})]);
  for (const values of [
    [2000,1840,1600,350], // spike
    [2200,2140,4500,3200], // cleanup
    [350,300,300,290], // zero rate
    [490,430,370,310], // deadline margin
    [510,465,390,330], // observed range straddles budget
  ]) none(values.map((n,i)=>make(i*60+240,n)));
  for (const changes of [{host:'other'}, {program:'agent-test'}, {system_id:'other'}, {source_ip:'192.0.2.7'},
    {log_source_id:undefined}, {timestamp:'invalid'}]) none([...down.slice(0,3),{...down[3],...changes}]);
  for (const changes of [{simulated:true},{response_seconds:0},{total_bytes:200},{available_bytes:null},
    {available_inodes:12},{resource:'unknown'},{total_bytes:'10000'},{available_bytes:5.3}]) {
    none([...down.slice(0,3),make(180,300,changes)]);
  }
  none([...down.slice(0,3),{...down[3],message:down[3].message.replace('total_bytes','available_bytes')}]);
});
test('a measured zero without a rate yields a stable review without inventing an outage or closing a risk',()=>{
  const zero1=make(240,0),zero2=make(300,0);
  const prev=alarm();
  const output=trendFacts([zero1,zero2],[prev]);
  assert.equal(output.length,2);
  assert.equal(observe(output[0])?.key,observe(output[1])?.key);
  assert.equal(operationalImpact(output[0].message,output[0].program),undefined);
  assert.equal(measuredReturn(output[0].message,output[0].program),undefined);
  const [review]=reduceWindow([prev],output,'review',+at(300));
  assert.equal(review.level,'review');assert.equal(review.count,2);
  assert.equal(prev.state,'open');
});
