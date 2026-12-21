import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Fact } from './incidents.js';
import { trackModules } from './moduleTracker.js';
import { compatible,validatedCandidate } from './customAi.js';
import { overlapping } from './customMatch.js';

const base={system_id:'system',log_source_id:'9ed49cc3-57f0-43c6-8071-e8ba8f35d754',host:'node-a',source_ip:null,service:null,connector_id:null};
const row=(n:number,message:string,program='worker',options:Partial<Fact>={}):Fact=>({
  ...base,service:undefined,connector_id:undefined,source_ip:undefined,
  id:String(n),message,program,timestamp:new Date(n*1000),score:.1,axis:6,...options});
const http=(sec:number,item:number,extra:Partial<Fact>={})=>row(sec,
  'Gateway request failed http_status=503 method=PUT path=/organisations/22/files/'+item,'api',extra);

test('correlated symptoms need three distinct instants and cannot become paging or quiet evidence',()=>{
  assert.deepEqual(trackModules([],[http(1,1)],[],[],'a',5000),[]);
  const [one]=trackModules([],[http(1,1),http(1,1),http(1,1,{id:'duplicate'}),http(2,1)],['http'],[],'a',4000);
  assert.equal(one.level,'history');
  const result=trackModules([one],[http(3,2),http(4,1,{host:'node-b'})],['http'],[],'b',5000);
  assert.equal(result.length,2);
  assert.equal(one.level,'review');
  assert.equal(one.data.opened,undefined);
  assert.match(one.detail,/items.*: 2\./);
  assert.doesNotMatch(JSON.stringify(one),/organisations/);
  assert.equal(result.filter(i=>i.level==='review').length,1);
  const [after]=trackModules([one],[http(1000,3)],['http'],[],'c',1100000);
  assert.equal(after.data.members?.length,1);
  const [archived]=trackModules([after],[],[],[],'d',1200000);
  assert.match(archived.detail,/without recovery/);
});

test('out-of-order, simultaneous, different-container and non-probe observations cannot establish recovery',()=>{
  const line=(n:number,status:string,id='a')=>row(n,'container '+status+' '+id.repeat(64),'docker',{id:[n,status,id].join('/')});
  const items=trackModules([],[
    line(2,'health_status: healthy'),line(2,'health_status: unhealthy','a'),
    line(3,'health_status: healthy','b'),line(4,'oom'),line(5,'restart'),
  ],['container'],[],'a',6000);
  assert.equal(items.length,3);
  assert.ok(items.every(i=>i.state==='open'));
  assert.deepEqual(trackModules(items,[line(1,'health_status: healthy')],['container'],[],'b',7000),[]);
  const [closed]=trackModules(items,[line(8,'health_status: healthy')],['container'],[],'c',9000);
  assert.match(closed.title,/unhealthy/);
  assert.equal(closed.state,'resolved');
  assert.equal(items.find(i=>i.title.includes('out of memory'))?.state,'open');
});

test('model cannot set the scope, change the paired identity, add fields or provide unmatched patterns',()=>{
  const a={...base,id:'a',program:'job',timestamp:new Date(1000),message:'Run ABC failed'};
  const b={...a,id:'b',timestamp:new Date(2000),message:'Run ABC resumed'};
  const proposal={name:'Job',opening:'Run {key} failed',closing:'Run {key} resumed',axis:6};
  assert.ok(compatible(a,b));
  assert.ok(!compatible(b,a));
  assert.ok(!compatible(a,{...b,service:'different'}));
  const text=JSON.stringify(proposal);
  const d=validatedCandidate(text,a,b)!;
  assert.equal(d.source_id,base.log_source_id);
  assert.ok(overlapping(d,{...d,opening:'Run ABC failed',closing:'Run ABC done'}));
  assert.ok(!overlapping(d,{...d,program:'agent'}));
  assert.equal(validatedCandidate(text,a,{...b,message:'Run XYZ resumed'}),undefined);
  assert.equal(validatedCandidate(JSON.stringify({...proposal,source_id:'outside'}),a,b),undefined);
  assert.equal(validatedCandidate('not json',a,b),undefined);
});
