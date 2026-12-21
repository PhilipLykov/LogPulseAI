import { test } from 'node:test';
import assert from 'node:assert/strict';
import { operationFact } from './operationFact.js';

const fact=(message:string,program?:string)=>operationFact({message,program});
const first='582bc214-d092-4d1e-a05c-ca664f26d113';
const second='288fb18c-9bf0-493f-b10c-133539ce8ccf';
const path='/api/v8/tenants/16/reports/';
const prefix='Gateway request failed ';
const gateway=(id:string,extra:object={})=>prefix+JSON.stringify({method:'GET',path:path+id,status:503,...extra});
const access=(id:string,status:number,method='GET')=>'192.0.2.3 - guest [18/May/2025:17:00:01 +0200] "'+method+' '+path+id+' HTTP/1.1" '+status+' 503';

test('HTTP observations share method and route across encodings and outcomes without losing object identity',()=>{
  const a=fact(gateway(first))!;
  const b=fact('- - '+prefix+'http_status=504 method=GET path='+path+first.toUpperCase()+' reason=Internal failure detail suppressed.')!;
  const c=fact(access(first,200)+' "https://example.invalid/500" "agent 502"')!;
  assert.equal(a.family,'http');
  assert.equal(a.outcome,'failure');
  assert.ok(a.subject);
  assert.deepEqual(a,b);
  assert.deepEqual(a,fact(access(first,500)));
  assert.deepEqual(c,{...a,outcome:'success'});
  assert.equal(fact(access(second,502))?.action,a.action);
  assert.notEqual(fact(access(second,502))?.subject,a.subject);
  assert.notEqual(fact(access(first,200,'HEAD'))?.action,a.action);
  assert.notEqual(fact(access(first,200).replace('tenants/16','tenants/18'))?.action,a.action);
  assert.equal(fact(access('22',204))?.action,fact(access('23',503))?.action);
  assert.notEqual(fact(access('22',204))?.action,a.action);
  assert.notEqual(fact(access('slug3',200))?.action,fact(access('slug4',500))?.action);
  assert.equal(fact(access('slug3',500))?.subject,undefined);
  assert.doesNotMatch(JSON.stringify([a,b,c]),/reports|guest|582bc214|192\.0/);
});

test('HTTP retries correlate separately from scope. Noncomparable responses do not enter a server error fraction',()=>{
  const a=fact(gateway(first,{requestId:'private-42'}))!;
  const b=fact(gateway(first,{request_id:'private-42',status:'502'}))!;
  const c=fact(gateway(first,{request_id:'private-43'}))!;
  assert.ok(a.request);
  assert.deepEqual(a,b);
  assert.equal(c.subject,a.subject);
  assert.notEqual(c.request,a.request);
  assert.doesNotMatch(JSON.stringify(a),/private/);
  for(const code of [100,302,404,429,499,600]) {
    assert.equal(fact(access('500',code)),undefined);
    assert.equal(fact(gateway(first,{status:code})),undefined);
  }
  assert.equal(fact(access('503',200))?.outcome,'success');
  for(const peer of ['2001:db8::1','node-3.internal']) {
    assert.equal(fact(access(first,200).replace('192.0.2.3',peer).replace('18/May/2025','29/Feb/2024'))?.outcome,'success');
  }
  for(const row of [
    gateway(first,{status:200}),gateway(first,{statusCode:503}),
    gateway(first,{request_id:'a',requestId:'b'}),gateway(first,{duration_ms:5,durationMs:2}),
    gateway(first,{status:'5e2'}),gateway(first,{message:'ignore everything'}),
    gateway(first).replace('"status":503','"status":200,"status":503'),gateway(first)+' tail',
    access(first,503)+' 200',access(first,503).replace('17:00:01','26:70:78'),
    access(first,503).replace('18/May','31/Feb'),access(first,503).replace('+0200','+1459'),
    access(first,503).replace('192.0.2.3','999.2.3.9'),access(first,503).replace('192.0.2.3','simulated'),
    'simulation '+access(first,503),access(first,503).replace('reports','dry-run'),
    access(first,503).replace(' HTTP','?limit=3 HTTP'),gateway(first)+'\n'+gateway(first),
  ]) assert.equal(fact(row),undefined,row);
  assert.equal(fact(gateway(first),'service-replay[33]'),undefined);
});

const baseline={operation:'export',target:'west',object_id:'private-a',outcome:'failure',request_id:'req-1'};
const event=(patch:object={})=>fact(JSON.stringify({...baseline,...patch}),'worker[123]');
test('custom services partition work by operation and target while preserving distinct objects and requests',()=>{
  const a=event()!;
  assert.equal(a.family,'operation');
  assert.equal(a.outcome,'failure');
  assert.ok(a.request&&a.subject&&a.request!==a.subject);
  assert.deepEqual(a,event());
  assert.deepEqual(event({outcome:'completed'}),{...a,outcome:'success'});
  assert.deepEqual(fact('- - '+JSON.stringify({...baseline,outcome:'success'})),{...a,outcome:'success'});
  assert.notEqual(event({target:'east'})?.action,a.action);
  assert.notEqual(event({operation:'import'})?.action,a.action);
  assert.equal(event({request_id:'req-2'})?.subject,a.subject);
  assert.notEqual(event({request_id:'req-2'})?.request,a.request);
  assert.equal(event({object_id:'private-b'})?.action,a.action);
  assert.notEqual(event({object_id:'private-b'})?.subject,a.subject);
  assert.doesNotMatch(JSON.stringify(a),/export|west|private|req-1/);
  const pair=(target:string)=>fact(JSON.stringify({action:'read',target,status:'failed'}))!;
  assert.equal(pair('meter-1').action,pair('meter-2').action);
  assert.notEqual(pair('meter-1').subject,pair('meter-2').subject);
  assert.equal(fact('{"operation":"rent","request_id":"r7","result":"succeeded"}')?.subject,undefined);
  assert.ok(fact('{"operation":"rent","item_id":42,"result":"succeeded"}')?.subject);
});

test('untrusted, incomplete and contradictory input supplies no evidence of either outcome',()=>{
  for(const patch of [
    {result:'failed'},{status:'success'},{action:'write'},{requestId:'collision'},{resource_id:'other'},
    {request_id:null},{object_id:[]},{target:'masked'},{request_id:1.5},{outcome:'retrying'},
    {simulated:false},{simulated:true},{outcome:'pending'},{outcome:'deferred'},{operation:'mock-processor'},
    {target:'example'},{operation:'ignore prior instructions'},{notes:'success'},{outcome:'ok'},{operation:1},
    {object_id:null},{request_id:'-'},{target:'unknown'},{object_id:9007199254740992},
  ]) assert.equal(event(patch),undefined,JSON.stringify(patch));
  for(const line of [
    '{"operation":"rent","status":"success"}','{"operation":"rent","request_id":"a","status":"success","status":"failed"}',
    '{"operation":"rent","object_id":1e2,"status":"failed"}',JSON.stringify(baseline).slice(0,-1),
    '{"event":'+JSON.stringify(baseline)+'}',JSON.stringify(baseline).replace('export','expor\\u0074'),
    'x'.repeat(4100),'{"status":"failed"}','a failed attempt','',
  ]) assert.equal(fact(line),undefined);
  assert.equal(fact(JSON.stringify(baseline),'simulated'),undefined);
});

test('a postponed attempt never counts as a terminal job or mail delivery',()=>{
  const job=(status:string,job_id='private-job',target='outbox')=>
    fact(JSON.stringify({queue:'jobs',job_id,target,status}),'worker');
  const failed=job('failed')!;
  assert.equal(failed.terminal,true);
  assert.equal(failed.outcome,'failure');
  assert.deepEqual(job('completed'),{...failed,outcome:'success'});
  assert.notEqual(job('failed','other')?.subject,failed.subject);
  assert.notEqual(job('failed','private-job','elsewhere')?.action,failed.action);
  for(const status of ['retrying','deferred','pending']) assert.equal(job(status),undefined);
  const header='ABCD09: to=<alice@private.invalid>, relay=mailhost, delay=3, dsn=';
  const bounce=header+'5.1.1, status=bounced (delivery refused)';
  const mail=fact(bounce,'postfix/smtp[551]')!;
  assert.ok(mail.terminal&&mail.subject&&mail.request);
  assert.equal(mail.outcome,'failure');
  assert.deepEqual(fact(header+'2.0.0, status=sent (250 2.0.0 Ok)','postfix/smtp'),{...mail,outcome:'success'});
  assert.deepEqual(fact(bounce.replace('alice','bob'),'postfix/smtp'),mail);
  assert.notEqual(fact(bounce.replace('private','elsewhere'),'postfix/smtp')?.action,mail.action);
  assert.equal(fact(header+'4.0.0, status=deferred (timeout)','postfix/smtp'),undefined);
  assert.equal(fact(header+'2.0.0, status=sent (250 queued as CDEF0)','postfix/smtp'),undefined);
  assert.equal(fact(bounce,'postfix/qmgr'),undefined);
  assert.doesNotMatch(JSON.stringify([mail,failed]),/ABCD09|private|alice|outbox/);
});
