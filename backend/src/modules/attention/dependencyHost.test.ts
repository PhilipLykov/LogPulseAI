import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hostCandidate,hostPlan,hostingHint,type Sender,type Source} from './dependencyHost.js';
import {eligibleProviders} from './dependencyReview.js';
import type {DependencyRow} from './dependencySignals.js';

function fixture(){
  const address='192.0.2.91',host='compute-n7';
  const sources:Source[]=[
    {system_id:'api',id:'app',selector:{host:'^compute-n7$',program:'^stock.*$'},updated_at:null},
    {system_id:'machine',id:'vm',selector:{source_ip:'^127\\.0\\.0\\.1$'},updated_at:null},
    {system_id:'machine',id:'os',selector:{source_ip:address},updated_at:null},
  ];
  const sender=(index:number,program:string):Sender=>({
    system_id:sources[index].system_id,log_source_id:sources[index].id,host,program,connector_id:null,
    service:null,source_ip:index===2?address:'127.0.0.1',
  });
  const senders=[sender(0,'stock-api'),sender(1,'local-worker'),sender(2,'kernel'),sender(2,'containerd')];
  const eligible=new Set(['machine']);
  const rows:DependencyRow[]=senders.flatMap((s,i)=>[0,165,330].map(n=>({
    ...s,id:i+'-'+n,timestamp:new Date(1700000000000+n*1000+i*100),message:'log '+i+' '+n,
    span_id:null,trace_id:null,blocked:false,
  })));
  const suggest=()=>{
    const plan=hostPlan('api',sources,senders,eligible);
    return plan&&hostingHint(plan,rows);
  };
  return {eligible,sources,senders,rows,suggest};
}

test('host review needs three independent client minutes and separate local, system and runtime feeds',()=>{
  const {suggest,rows}=fixture();
  const proof=suggest();
  assert.equal(proof?.basis,'host');
  assert.equal(proof.depends_on,'machine');
  assert.equal(proof.observations,3);
  assert.deepEqual(proof.client_refs,['0-0','0-165','0-330']);
  assert.deepEqual(proof.provider_refs,['2-330','3-330']);
  assert.doesNotMatch(JSON.stringify(proof),/compute-|local-worker|log |192\.|^127\./);
  rows.reverse();
  assert.deepEqual(suggest(),proof);
  rows.push({...rows.at(-1)!,id:'retry',timestamp:new Date(+new Date(rows[0].timestamp)+240000)});
  assert.deepEqual(suggest(),proof);
});

test('shared machine, generic selectors, repeated arrivals and missing layers do not invent hosting',()=>{
  const controls:Record<string,(s:ReturnType<typeof fixture>)=>void>={
    ambiguous:({senders})=>senders.push({...senders[3],system_id:'second'}),
    duplicateIp:({senders})=>senders.push({...senders[2],system_id:'third',host:'different'}),
    reusedClient:({senders})=>senders.push({...senders[0],host:'another'}),
    otherSource:({sources})=>sources.push({...sources[0],id:'other'}),
    wildcard:({sources})=>sources[0].selector.host='.*',
    glob:({sources})=>sources[0].selector.program='^s.*$',
    unbound:({sources})=>sources[2].selector.source_ip='192.*',
    uppercaseMismatch:({senders})=>senders[2].host='COMPUTE-N7',
    repeatedApp:({senders})=>senders[1].program=senders[0].program,
    remoteTransport:({senders})=>senders[0].connector_id='remote',
    duplicateApplication:({senders})=>senders.push({...senders[0],program:'stock-db'}),
    missingOS:({senders})=>senders[2].program='export',
    missingRuntime:({senders})=>senders[3].program='agent',
    repeatedDelivery:({rows})=>rows[1].message=rows[2].message,
    blocked:({rows})=>rows[2].blocked=true,
    noLocal:({rows})=>rows.filter(e=>e.log_source_id==='vm').forEach(e=>e.blocked=true),
    late:({rows})=>rows[0].timestamp=new Date(0),
    cycle:({eligible})=>eligible.clear(),
    conflict:({rows})=>rows.push(rows[0]),
  };
  for(const [why,mutate] of Object.entries(controls)){
    const sample=fixture();mutate(sample);
    assert.equal(sample.suggest(),undefined,why);
  }
  assert.equal(hostCandidate([],'api'),undefined);
});

test('filter indirect ancestors, descendants and existing edges but leave siblings available',()=>{
  const graph=[['client','middle'],['middle','provider'],['consumer','client'],['ui','consumer'],['sibling','middle']].map(
    ([system_id,depends_on])=>({system_id,depends_on}));
  const pool=[...new Set(graph.flatMap(e=>[e.system_id,e.depends_on]))];
  assert.deepEqual([...eligibleProviders('client',pool,graph)],['sibling']);
});
