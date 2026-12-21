import { test } from 'node:test';
import assert from 'node:assert/strict';
import { causeProofs, type CauseRow, type CauseIncident } from './causeProof.js';
import { reduceWindow, type Fact } from './incidents.js';
import { randomUUID } from 'node:crypto';

const start=Date.parse('2026-10-20T10:00:00.000Z');
const tx=(i:number)=>'28a2bf0b52cc4176b493e88f737ece0'+i;
const target='catalog-private';
const loss='ERROR: backend '+target+' unavailable: no healthy endpoints';
const request=(name=target,outcome='failed')=>JSON.stringify({operation:'retrieve',target:name,outcome});
const measure=(n:number)=>JSON.stringify({resource:target,required_replicas:2,available_replicas:n,total_replicas:3});
function row(i:number,client?:string):CauseRow {
  const system=client??'upstream';
  return {id:randomUUID(),system_id:system,log_source_id:system+'-source',host:system+'-host',
    service:null,connector_id:null,program:'agent',source_ip:null,
    message:client?request():loss,score:client ? .7 : .95,
    timestamp:new Date(start+i*3000+(client?470:0)),
    trace_id:tx(i),span_id:(client?'9694aeb2a064abf':'4cef3cd34b92e8e')+i};
}

function sample(measured=false,multiple=false) {
  const names=multiple?['store','warehouse']:['store'];
  const edges=names.map(system_id=>({system_id,depends_on:'upstream'}));
  const rows:CauseRow[]=[], incidents:CauseIncident[]=[];
  for(const [i,name] of names.entries()) {
    for(const n of [2*i,2*i+1]) {
      const root=row(n);
      if(measured)root.message=measure(1);
      rows.push(root,row(n,name));
    }
  }
  for(const system of ['upstream',...names]) {
    const facts=rows.filter(r=>r.system_id===system).map((r):Fact=>({
      ...r,program:r.program!,host:r.host!,service:undefined,source_ip:undefined,connector_id:undefined,axis:6,
    }));
    const items=reduceWindow([],facts,'scheduled',start+300_000);
    assert.equal(items.length,1);
    incidents.push(items[0]);
  }
  const [root,child]=incidents;
  const run=()=>causeProofs(incidents,rows,edges);
  return {rows,edges,incidents,root,child,run};
}

test('separate matching operation traces plus directed dependency support one cause, never expose raw labels',()=>{
  for(const measured of [false,true]) {
    const {incidents,root,child,rows,edges,run}=sample(measured);
    assert.equal(root.level,'action');
    assert.equal(root.kind,measured?'quorum_lost':'service_unavailable');
    assert.equal(child.level,'review');
    const expected=structuredClone({incidents,rows,edges});
    const [g]=run();
    assert.equal(g.root,root.id);assert.deepEqual(g.children,[child.id]);
    assert.equal(g.first,start);assert.equal(g.last,start+3470);assert.equal(g.observations,2);
    assert.doesNotMatch(JSON.stringify(g),/catalog-private|28a2bf|retrieve|4cef3c/);
    assert.deepEqual({incidents,rows,edges},expected);
    child.parent_id=root.id; // A legacy upstream hint is never sufficient by itself.
    assert.deepEqual(causeProofs([...incidents].reverse(),[...rows].reverse(),edges),[g]);
    edges.length=0;assert.deepEqual(run(),[]);
  }
});
test('one shared service can affect two direct clients with independently witnessed calls',()=>{
  const {incidents,root,run,rows}=sample(true,true);
  const [g]=run();
  assert.equal(g.root,root.id);assert.equal(g.observations,4);
  assert.deepEqual(g.children,incidents.slice(1).map(i=>i.id).sort());
  rows[7].message=request('unrelated');
  assert.deepEqual(run(),[]);
});
test('ordering, destination, outcome and distinct spans are all required for every pair',()=>{
  const patches:Partial<CauseRow>[]=[
    {timestamp:new Date(start+3000)},{timestamp:new Date(start+2950)},{timestamp:new Date(start+8001)},
    {log_source_id:'upstream-source'},{host:'unrelated'},{program:'analyzer-test'},
    {system_id:'another'},{score:.80},{score:.4},{blocked:true},
    {trace_id:null},{trace_id:'0'.repeat(32)},{trace_id:tx(4)},{trace_id:tx(0)},
    {span_id:'4cef3cd34b92e8e1'},{span_id:null},{span_id:'0'.repeat(16)},{span_id:'broken'},
    {message:request('other')},{message:request(target,'completed')},
    {message:request().replace('retrieve','other')},{message:request().replace('target','resource_id')},
    {message:request().replace('target','target":"wrong","target')},{message:'Service '+target+' down'},
    {message:request().replace('{','{"simulated":true,')},
  ];
  for(const patch of patches){
    const {rows,run,child}=sample();
    Object.assign(rows[3],patch);child.last_seen=rows[3].timestamp;
    assert.deepEqual(run(),[],JSON.stringify(patch));
  }
  const {rows,run,child,root}=sample();
  rows.splice(2);child.evidence.pop();root.evidence.pop();
  child.count=root.count=1;child.last_seen=child.first_seen;root.last_seen=root.first_seen;
  assert.deepEqual(run(),[]);
});
test('independent, masked or partial evidence cannot provide a cause',()=>{
  for(const patch of [{blocked:true},{message:'Service '+target+' down'},{message:measure(3)},
     {message:loss.replace(target,'another')},{trace_id:tx(3)},{score:.65}]) {
    const {rows,run}=sample();Object.assign(rows[0],patch);assert.deepEqual(run(),[]);
  }
  for(const k of [0,1]) {
    for(const patch of [{state:'acknowledged'},{state:'resolved'},{parent_id:'other'},{evidence:['missing']},
       {level:'history'},{kind:'security'},{count:10},{first_seen:new Date(start-1250)}]) {
      const {incidents,run}=sample();Object.assign(incidents[k],patch);assert.deepEqual(run(),[]);
    }
    for(const patch of [{axis:1},{axis:5},{strong:!!k},{family:'local'},{impact:'storage'},
        {started:start},{firstFinish:start}]) {
      const {incidents,run}=sample();Object.assign(incidents[k].data,patch);assert.deepEqual(run(),[]);
    }
  }
});
test('ambiguous topology, competing claims and local families cannot be merged',()=>{
  const reversed={system_id:'upstream',depends_on:'store'};
  const alternative={system_id:'store',depends_on:'second'};
  const changes:((v:ReturnType<typeof sample>)=>void)[]=[
    v=>v.edges.splice(0,1,reversed),v=>v.edges.push(reversed),
    v=>v.edges.push({system_id:'upstream',depends_on:'other'},{system_id:'other',depends_on:'store'}),
    v=>v.edges.splice(0,1,alternative,{system_id:'second',depends_on:'upstream'}),
    v=>{v.edges.push(alternative);v.incidents.push({...v.root,system_id:'second',id:randomUUID(),evidence:[]});},
    v=>v.incidents.push({...v.child,id:randomUUID(),parent_id:v.child.id,evidence:[]}),
    v=>v.incidents.push({...v.root,id:randomUUID(),evidence:[]}),
    v=>v.rows.push({...v.rows[1],system_id:'extra',id:randomUUID()}),
    v=>v.rows.push({...v.rows[1]}),
    v=>v.rows.push({...row(2),message:measure(3),blocked:true}),
    v=>v.rows.push({...row(2),message:'Service '+target+' restored'}),
    v=>v.rows.push({...row(2,'store'),message:request(target,'succeeded')}),
  ];
  for(const change of changes) {
    const v=sample();change(v);
    assert.deepEqual(v.run(),[],String(change));
  }
});

test('same emitter, same request, or a successful call between the cause and first symptom prevent attribution',()=>{
  for(const mutate of [
    (rows:CauseRow[])=>{for(const r of rows)r.host='duplicate-stream';},
    (rows:CauseRow[])=>{for(const r of rows)r.service='same-service';},
    (rows:CauseRow[])=>{for(const r of [rows[1],rows[3]])r.message=request().replace('{','{"request_id":"same-call",');},
    (rows:CauseRow[])=>rows.push({...row(5,'store'),message:request(target,'completed'),timestamp:new Date(start+200)}),
  ]) {
    const {rows,run}=sample();mutate(rows);assert.deepEqual(run(),[]);
  }
  const {rows,run}=sample();
  rows.push({...row(5,'store'),message:request('unrelated','completed'),timestamp:new Date(start+200)});
  assert.equal(run().length,1);
});

function untraced() {
  const target='stock.prod.internal';
  const edges=[{system_id:'client',depends_on:'upstream'}];
  const rows:CauseRow[]=[],incidents:CauseIncident[]=[];
  const make=(seconds:number,message:string,score:number,client=false):CauseRow=>({
    ...row(0,client?'client':undefined),trace_id:null,span_id:null,message,score,
    service:client?'checkout':target,timestamp:new Date(start+1000*seconds)
  });
  const loss=JSON.stringify({resource:target,available_replicas:0,total_replicas:3,required_replicas:1});
  const symptom='Endpoint '+target+' is unavailable';
  const failed=()=>JSON.stringify({operation:'lookup',target,request_id:randomUUID(),outcome:'failed'});
  rows.push(make(0,loss,.91),make(55,loss,.93),make(10,symptom,.7,true),make(40,symptom,.7,true),
    make(11,failed(),.51,true),make(39,failed(),.48,true));
  for(const system of ['upstream','client']) {
    const facts=rows.filter(r=>r.system_id===system).map((r):Fact=>({
      ...r,program:r.program!,host:r.host!,service:r.service!,source_ip:undefined,connector_id:undefined,axis:6,
    }));
    const items=reduceWindow([],facts,'scheduled',start+300_000);
    assert.equal(items.length,1);
    incidents.push(items[0]);
  }
  const run=()=>causeProofs(incidents,rows,edges);
  return {run,edges,rows,incidents,make,target,loss,failed};
}

test('without traces, require zero capacity on both sides of separately witnessed failed work',()=>{
  const {run,rows,incidents}=untraced();
  const [root,child]=incidents;
  assert.equal(root.level,'action');assert.equal(child.level,'review');
  const proof=run();
  assert.equal(proof.length,1);
  assert.equal(proof[0].root,root.id);assert.deepEqual(proof[0].children,[child.id]);
  assert.equal(proof[0].observations,2);
  assert.deepEqual(proof[0].support?.[child.id],rows.slice(4).map(r=>r.id));
  rows.reverse();
  assert.deepEqual(run(),proof);
});

test('untraced dependencies fail closed under alternative explanations, retries and missing evidence',()=>{
  const controls:Record<string,(s:ReturnType<typeof untraced>)=>void>={
    'no calls':({rows})=>rows.splice(4),
    'no named identity':({rows})=>rows.slice(0,2).forEach(e=>e.service=null),
    'competing provider':({edges})=>edges.push({system_id:'client',depends_on:'other'}),
    'intermediate':({edges})=>edges.push({system_id:'upstream',depends_on:'other'}),
    'other observer':({rows})=>rows.push({...rows[0],id:randomUUID(),system_id:'another'}),
    'quorum only':({rows})=>rows[1].message=rows[1].message.replace('replicas":0','replicas":1'),
    'capacity change':({rows})=>rows[1].message=rows[1].message.replace('replicas":3','replicas":4'),
    'same reporter':({rows})=>rows.slice(2).forEach(e=>e.host=rows[0].host),
    'partial trace':({rows})=>rows[0].span_id='0123456789abcdef',
    'partial call trace':({rows})=>rows[4].trace_id='',
    'retry':({rows})=>rows[4].message=rows[5].message,
    'nearby target':({rows})=>rows[5].message=rows[5].message.replace('stock','stock2'),
    'wrong emitter':({rows})=>rows[4].program='other',
    'missing scored proof':({rows})=>rows[4].blocked=true,
    'separate issue':({rows})=>rows[4].score=.8,
    'later calls':({rows})=>rows[5].timestamp=new Date(start+58000),
    'caller restored':({rows,make,target})=>rows.push(make(49,'Endpoint '+target+' is available',.1,true)),
    'later success':({rows,make,failed})=>rows.push(make(50,failed().replace('failed','success'),.1,true)),
    'acknowledged':({incidents})=>incidents[1].state='acknowledged',
    'partial history':({incidents})=>incidents[0].count=9,
  };
  for(const [reason,change] of Object.entries(controls)){
    const s=untraced();change(s);assert.deepEqual(s.run(),[],reason);
  }
});
