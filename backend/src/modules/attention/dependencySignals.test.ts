import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dependencySignals, type DependencyRow } from './dependencySignals.js';

const start=Date.parse('2026-12-21T08:00:00Z');
const endpoint='inventory.svc.internal';
const id=(name:string)=>createHash('sha256').update(name).digest('hex');
const request=(i:number)=>{
  const hex=id('req'+i);
  return [hex.slice(0,8),hex.slice(8,12),'4'+hex.slice(13,16),'a'+hex.slice(17,20),hex.slice(20,32)].join('-');
};
const available=(resource=endpoint)=>JSON.stringify({resource,required_replicas:1,total_replicas:2,available_replicas:2});
const operation=(i:number,target=endpoint)=>JSON.stringify({operation:'reserve',target,outcome:i===1?'failed':'success',request_id:request(i)});
function sample(traced=false,n=3) {
  const events:DependencyRow[]=[];
  for(let i=0;i<n;i++)for(const server of [true,false]){
    const system=server?'storage':'checkout';
    events.push({
      id:system+i,system_id:system,log_source_id:system+'-source',program:system+'-daemon',
      connector_id:null,service:server?endpoint:system,host:system+'-node',source_ip:null,
      timestamp:new Date(start+i*60_000+(server?0:200)),message:server?'serving inventory':operation(i),
      trace_id:traced?id('trace'+i).slice(0,32):null,span_id:traced?id(system+i).slice(0,16):null,
      blocked:false,
    });
  }
  return events;
}
const suggest=(events:DependencyRow[])=>dependencySignals('checkout',events,new Set(['storage']));

test('explicit operations and a unique service produce a scoped suggestion, with stable bounded references',()=>{
  for(const traced of [true,false]) {
    const rows=sample(traced,5),before=structuredClone(rows);
    const result=suggest(rows);
    assert.deepEqual(result,[{
      depends_on:'storage',basis:traced?'trace':'target',observations:5,
      first_seen:'2026-12-21T08:00:00.200Z',last_seen:'2026-12-21T08:04:00.200Z',
      client_refs:['checkout0','checkout2','checkout4'],provider_refs:['storage0','storage2','storage4']
    }]);
    assert.deepEqual(rows,before);
    assert.deepEqual(suggest(rows.reverse()),result);
    assert.deepEqual(dependencySignals('storage',rows,new Set(['checkout'])),[]);
    assert.deepEqual(dependencySignals('checkout',rows,new Set(['checkout','other'])),[]);
    assert.doesNotMatch(JSON.stringify(result),/inventory|reserve|request_id|daemon/);
  }
});

test('structured endpoint measurements can identify a supplier even without service labels',()=>{
  for(const traced of [true,false]) {
    const rows=sample(traced);
    for(const e of rows.filter(e=>e.system_id==='storage')) {
      e.service=null;
      e.host=endpoint;
      e.message=available();
    }
    assert.equal(suggest(rows)[0].depends_on,'storage');
    const remote=structuredClone(rows);
    for(const r of remote.filter(r=>r.system_id==='storage'))r.host='unrelated-monitor';
    assert.deepEqual(suggest(remote),[]);
    rows[4].message=available('inventory2.svc.internal');
    assert.deepEqual(suggest(rows),[]);
  }
});

test('failed calls without request IDs need separate traces and an identified provider',()=>{
  const rows=sample(true);
  for(const e of rows.filter(e=>e.system_id==='checkout'))
    e.message='- - {"action":"read","target":"inventory.svc.internal","status":"failed"}';
  assert.equal(suggest(rows)[0].basis,'trace');
  for(const e of rows){e.trace_id=null;e.span_id=null;}
  assert.deepEqual(suggest(rows),[]);
});

test('an ambiguous owner, retry, mixed sender or weak identity veto the proposal even with three other matches',()=>{
  const changes:Record<string,(events:DependencyRow[])=>void>={
    'ineligible owner':r=>r.push({...r[0],id:'other',system_id:'ineligible',blocked:true}),
    'competing host':r=>r.push({...r[0],id:'other',system_id:'other',host:endpoint,service:'other'}),
    'self reference':r=>r[1].service=endpoint,
    'duplicate row':r=>r.push({...r[0]}),
    'caller changes':r=>r[1].log_source_id='other',
    'provider changes':r=>r[0].program='other',
    'simulated call':r=>r[1].program='simulation',
    'non-live service':r=>r[0].host='host-staging',
    'blocked sender':r=>r[1].blocked=true,
    'blocked provider':r=>r[0].blocked=true,
    'self-address':r=>r.forEach(e=>e.host='localhost'),
    'same host':r=>r.forEach(e=>e.host='shared'),
    'incomparable identities':r=>r.filter(e=>e.system_id==='checkout').forEach(e=>{e.host=null;e.source_ip='10.11.12.13';}),
    'unrelated resource':r=>r[0].message=available('other.svc.internal'),
    'same operation retried':r=>r[1].message=r[3].message,
    'same request different destination':r=>r[1].message=operation(1,'other.service.internal'),
    'forwarded report':r=>r.push({...r[1],id:'copy',system_id:'another'}),
    'synthetic request':r=>r[1].message=operation(0).replace(request(0),'00000000-0000-4000-8000-000000000001'),
    'invalid clock':r=>r[0].timestamp='not a timestamp',
    'service mismatch':r=>r[1].message=operation(0,endpoint.toUpperCase()),
    'same instant':r=>r[1].timestamp=r[3].timestamp,
  };
  for(const [reason,change] of Object.entries(changes))for(const traced of [true,false]) {
    const rows=sample(traced,4);change(rows);
    assert.deepEqual(suggest(rows),[],reason);
  }
});

test('a two-sided trace must contain fully formed distinct spans in provider-to-client order',()=>{
  const changes:Record<string,(events:DependencyRow[])=>void>={
    'third participant':r=>r.push({...r[0],id:'third',system_id:'other',service:'proxy',blocked:true,span_id:id('extra').slice(0,16)}),
    'orphan':r=>r[1].trace_id=id('untied').slice(0,32),
    'unknown trace':r=>r[1].trace_id='0'.repeat(32),
    'missing span':r=>r[1].span_id=null,
    'same span':r=>r[1].span_id=r[0].span_id,
    'other span reused':r=>r[1].span_id=r[3].span_id,
    'mixed mode':r=>{r[1].trace_id=null;r[1].span_id=null;},
    'reported after caller':r=>r[2].timestamp=new Date(start+61_000),
    'too late':r=>r[3].timestamp=new Date(start+65_001),
  };
  for(const [reason,change] of Object.entries(changes)) {
    const rows=sample(true,4);change(rows);
    assert.deepEqual(suggest(rows),[],reason);
  }
});

test('bare names, IPs, unverified labels and short-lived observations do not establish direction',()=>{
  for(const traced of [true,false]){
    const rows=sample(traced);
    assert.deepEqual(suggest(rows.slice(0,4)),[]);
    const brief=structuredClone(rows);
    for(const e of brief.slice(-2))e.timestamp=new Date(+new Date(e.timestamp)-1);
    assert.deepEqual(suggest(brief),[]);
    for(const value of ['192.168.32.9','demo.dept.internal','127.0.0.1','localhost']){
      const attempt=structuredClone(rows);
      for(const [i,e] of attempt.entries()) {
        if(e.system_id==='storage')e.service=value;
        else e.message=operation((i-1)/2,value);
      }
      assert.deepEqual(suggest(attempt),[],value);
    }
    for(const e of rows.filter(e=>e.system_id==='storage')){
      e.host=endpoint;e.service=null;e.message='Service '+endpoint+' is running';
    }
    assert.deepEqual(suggest(rows),[]);
  }
});

test('allow one uniquely identified internal service without leaking its name, reject an ambiguous second one',()=>{
  const rows=sample();
  for(const [i,e] of rows.entries()) {
    if(e.system_id==='storage')e.service='stock-lookup';
    else e.message=operation((i-1)/2,'stock-lookup');
  }
  const result=suggest(rows);
  assert.equal(result.length,1);
  assert.doesNotMatch(JSON.stringify(result),/stock-lookup/);
  const parallel=sample().map((e,i)=>({...e,id:e.id+'-2',message:e.system_id==='checkout'?operation(i+30):e.message}));
  assert.deepEqual(suggest([...rows,...parallel]),[]);
});
