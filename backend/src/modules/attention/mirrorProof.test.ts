import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mirrorProofs, type MirrorRow} from './mirrorProof.js';

const t0=Date.parse('2026-11-03T10:00:00.101Z');
const item=(n:number)=>'1aef1203-4b5c-4987-aeed-'+String(n).padStart(12,'0');
const query=(n:number)=>'request-a0498b2-'+String(n).padStart(4,'0');
const iso=(offset:number)=>new Date(t0+offset).toISOString();
function row(stream:string,n:number,message:string):MirrorRow {
  return {id:stream+n,system_id:stream,log_source_id:'source-'+stream,
    host:'host-'+stream,source_ip:null,program:'export-'+stream,service:null,
    connector_id:null,timestamp:iso(n*15000),message,score:.45};
}
const both=(fn:(stream:string,n:number)=>MirrorRow,count=3)=>
  ['a','b'].flatMap(stream=>Array.from({length:count},(_,n)=>fn(stream,n+1)));
const gateway=(stream:string,n:number)=>{
  const method='GET',path='/v3/warehouse/'+item(n),status=503,reason='Internal failure detail suppressed.';
  return row(stream,n,'Gateway request failed '+(stream==='a'?JSON.stringify({method,path,status,reason}):
    'http_status='+status+' method='+method+' path='+path+' reason='+reason));
};
const operation=(stream:string,n:number)=>row(stream,n,JSON.stringify({
  operation:'replicate',target:'site-west',object_id:'box-'+n,request_id:query(n),outcome:'failed',
}));
const patch=(r:MirrorRow,values:object)=>({...r,message:JSON.stringify({...JSON.parse(r.message),...values})});

test('distinct copies of one operation need full evidence on both systems and keep every event ID',()=>{
  const rows=both(gateway,5);
  const blip={...rows[0],id:'a-repeat'};
  const [proof]=mirrorProofs([...rows,blip]);
  assert.equal(proof.family,'http');
  assert.equal(proof.status,503);
  assert.equal(proof.observations,5);
  assert.equal(proof.first,t0+15000);
  assert.equal(proof.last,t0+75000);
  assert.deepEqual(new Set(proof.systems.flatMap(s=>s.ids)),new Set([...rows,blip].map(x=>x.id)));
  assert.deepEqual(mirrorProofs([blip,...rows.reverse()]),[proof]);
  assert.equal(mirrorProofs(rows.map(r=>({...r,timestamp:new Date(+new Date(r.timestamp)+5000)})))[0].key,proof.key);
  assert.doesNotMatch(JSON.stringify(proof),/host-|source-|export-|warehouse|1aef1203|reason/);
  const burst=both(gateway,4);
  burst[1].timestamp=burst[5].timestamp=burst[0].timestamp;
  assert.equal(mirrorProofs(burst)[0].observations,4);
});

test('independent applications can use long request IDs or opaque object IDs, including at the precise score boundary',()=>{
  const rows=both(operation);
  const [proof]=mirrorProofs(rows.map(r=>({...r,score:Math.fround(.35),trace_id:'series-3'})));
  assert.equal(proof.family,'operation');
  assert.equal(proof.status,undefined);
  assert.equal(proof.observations,3);
  assert.doesNotMatch(JSON.stringify(proof),/series-|site-|box-|request-|replicate/);
  assert.equal(mirrorProofs(rows.map(r=>patch(r,{object_id:undefined}))).length,1);
  assert.equal(mirrorProofs(rows.map((r,i)=>patch(r,{object_id:item(i%3),request_id:undefined}))).length,1);
  assert.equal(mirrorProofs(rows.map(r=>({...r,message:'- - '+r.message}))).length,1);
  assert.notEqual(mirrorProofs(rows.map(r=>patch(r,{target:'site-east'})))[0].key,proof.key);
  assert.notEqual(mirrorProofs(rows.map(r=>({...r,host:'new-'+r.host})))[0].key,proof.key);
});

test('uncertainty about the actor, result or coverage rejects the whole series, including a hidden ninth conflict',()=>{
  const rows=both(gateway,10);
  const p=rows[8];
  const replace=(delta:Partial<MirrorRow>)=>rows.map(r=>r===p?{...r,...delta}:r);
  for(const delta of [
    {blocked:true},{score:.349},{score:NaN},{score:1.1},{host:'unknown'},{host:'node-test'},
    {program:'demo[77]'},{program:'export-b'},{program:null},{log_source_id:''},{log_source_id:'source-b'},
    {service:'tenant-3'},{connector_id:'other'},{trace_id:'other'},{span_id:'other'},
    {timestamp:iso(135001)},{timestamp:'unknown'},
    {timestamp:'2026-11-03T10:02:15.101001Z'},
    {message:p.message.replace('503','502')},{message:p.message.replace('GET','PUT')},
    {message:p.message.replace('warehouse','different')},{message:p.message.replace(item(9),item(20))},
    {message:p.message.replace('"status"', '"request_id":"r-2345","status"')},
    {message:p.message.replace('"status"', '"status":504,"status"')},
  ])assert.deepEqual(mirrorProofs(replace(delta)),[],JSON.stringify(delta));
  assert.deepEqual(mirrorProofs([...rows,p]),[]);
  assert.deepEqual(mirrorProofs(rows.filter(r=>r!==p)),[]);
  const access='192.0.2.9 - - [10/May/2026:01:32:10 +0000] "GET /v3/warehouse/'+item(1)+' HTTP/1.1" 200 34';
  for(const extra of [
    {...p,message:access},
    {...p,blocked:true},
    {...p,program:'second[1]'},
    {...p,host:'extra'},
    {...p,message:p.message.replace('503','504')},
  ])assert.deepEqual(mirrorProofs([...rows,{...extra,id:'extra'}]),[]);
});

test('no inference from partial overlap, periodic counters, attempts for one object or a chain of observers',()=>{
  const base=both(operation,5);
  assert.deepEqual(mirrorProofs(base.map(r=>patch(r,{request_id:'q4'}))),[]);
  assert.deepEqual(mirrorProofs(base.map(r=>patch(r,{request_id:query(1)}))),[]);
  assert.deepEqual(mirrorProofs(base.map(r=>patch(r,{request_id:undefined,object_id:item(1)}))),[]);
  assert.deepEqual(mirrorProofs(base.map((r,n)=>({...r,timestamp:iso((n%5)*7499)}))),[]);
  assert.deepEqual(mirrorProofs(base.map((r,n)=>({...r,timestamp:iso((n%5)%2*30000)}))),[]);
  assert.deepEqual(mirrorProofs(base.map(r=>({...r,system_id:'one'}))),[]);
  assert.deepEqual(mirrorProofs(base.map(r=>({...r,log_source_id:'one'}))),[]);
  assert.deepEqual(mirrorProofs([...base,operation('c',1)]),[]);
  assert.deepEqual(mirrorProofs([...base,operation('c',1),operation('c',2),operation('c',3)]),[]);
  assert.deepEqual(mirrorProofs(base.filter(r=>!['a1','b2'].includes(r.id))),[]);
  assert.deepEqual(mirrorProofs(base.map(r=>({...r,blocked:true}))),[]);
  for(const fields of [{outcome:'success'},{object_id:'box-7'},{request_id:query(9)},{target:'other'}])
    assert.deepEqual(mirrorProofs(base.map(r=>r.id==='a2'?patch(r,fields):r)),[]);
  const one=operation('a',1);
  const success={...patch(one,{outcome:'completed'}),id:'complete',timestamp:iso(99999)};
  assert.deepEqual(mirrorProofs([...base,success]),[]);
  // An unrelated action is never a bridge to another sender.
  assert.deepEqual(mirrorProofs([...base,patch(operation('c',1),{operation:'inspect'})]),mirrorProofs(base));
});

test('a batch of distinct objects followed only by retries of one object lacks three independent witnesses',()=>{
  const repeated=both((s,n)=>({...gateway(s,n<=3?n:1),id:s+n,timestamp:iso(n<=3?0:(n-3)*30000)}),5);
  assert.deepEqual(mirrorProofs(repeated),[]);
  // The first resource can recur, provided a separate third object also
  // fails. Looking at only the first item of each burst can lose this proof.
  const distinct=both((s,n)=>({...gateway(s,[1,2,1,3][n-1]),id:s+n,timestamp:iso(n<=2?0:(n-2)*15000)}),4);
  assert.equal(mirrorProofs(distinct)[0].observations,4);
  const precise=both(gateway).map(r=>({...r,timestamp:String(r.timestamp).replace('.101Z','.101402Z')}));
  assert.equal(mirrorProofs(precise).length,1);
  precise[0].timestamp=String(precise[0].timestamp).replace('.101402Z','.101403Z');
  assert.deepEqual(mirrorProofs(precise),[]);
});
