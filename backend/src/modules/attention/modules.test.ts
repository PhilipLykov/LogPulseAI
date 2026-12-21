import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reduceWindow, type Fact } from './incidents.js';
import { trendFacts } from './trend.js';
import { balance } from './modules.js';

const t0=Date.parse('2026-12-21T00:00Z');
const at=(seconds:number)=>t0+seconds*1000;
const row=(seconds:number,message:string,options:Partial<Fact>={}):Fact=>({
  id:String(seconds),timestamp:new Date(at(seconds)),message,system_id:'s',host:'svc',log_source_id:'primary',
  program:'worker',axis:2,score:0,modules:['job_delivery'],...options,
});
const job=(seconds:number,status='retrying',item='42',age=60,options:Partial<Fact>={})=>
  row(seconds,JSON.stringify({status,age_seconds:age,queue:'operations',target:'alpha',job_id:item}),options);

test('one task is local, independent senders and ambiguous confirmations cannot clear it',()=>{
  assert.deepEqual(reduceWindow([],[job(1,'retrying','42',60,{modules:[]})],'a',at(5)),[]);
  const [task]=reduceWindow([],[job(1,'retrying','42',60,{score:.8}), job(10,'retrying','42',70)],'a',at(15));
  assert.equal(task.level,'review');
  assert.equal(task.count,2);
  assert.doesNotMatch(JSON.stringify(task),/operations|alpha/);
  assert.equal(reduceWindow([task],[
    job(0,'completed'),job(16,'completed','43'),job(17,'completed','42',71,{host:'other'}),
    job(18,'completed','42',71,{log_source_id:'other'}),job(19,'completed','42',1),
    job(20,'completed','42',72,{modules:[]}),
  ],'b',at(22)).length,0);
  assert.equal(task.state,'open');
  const [done]=reduceWindow([task],[job(24,'completed','42',74)],'c',at(30));
  assert.equal(done.state,'resolved');
  assert.match(done.detail,/same job/i);
  const [failed]=reduceWindow([],[job(31,'failed'),job(32,'completed')],'d',at(40));
  assert.equal(failed.level,'action');
  assert.equal(failed.state,'open');
});

test('Postfix acceptance is scoped to a delivery and the same agent instance',()=>{
  const mail=(seconds:number,to:string,ok=false)=>row(seconds,
    'BA1245: to=<'+to+'@example.org>, relay=mx, delay='+seconds+', dsn='+(ok?'2.0.0, status=sent (250 2.0.0 OK)':'4.4.1, status=deferred (timeout)'),
    {modules:['postfix'],program:'postfix/smtp'});
  const [issue]=reduceWindow([],[mail(1,'one'),mail(2,'two',true)],'a',at(3));
  assert.equal(issue.state,'open');
  assert.equal(issue.kind,'delivery');
  assert.equal(reduceWindow([issue],[mail(5,'one',true)],'b',at(7))[0].state,'resolved');
  assert.doesNotMatch(JSON.stringify(issue),/@example/);
});

test('restart count uses distinct attempts, unit and origin, no outage by counter alone',()=>{
  const retry=(i:number,n:number,host='svc')=>row(i,'upload.service: Scheduled restart job, restart counter is at '+n+'.',
    {modules:['systemd'],host,program:'systemd',score:.4,axis:6});
  const [service]=reduceWindow([],[retry(1,12),retry(2,12),retry(3,13),retry(4,14,'other')],'a',at(5));
  assert.equal(service.level,'history');
  const [loop]=reduceWindow([service],[retry(6,14)],'b',at(8));
  assert.equal(loop.level,'review');
  assert.match(loop.title,/loop/);
});

test('optional forecast works on custom units with separate series and no extrapolation across gaps',()=>{
  const make=(i:number,v:number)=>row(i*60,JSON.stringify({resource:'quota',remaining_units:v,total_units:100,response_seconds:240}));
  const points=[make(0,60),make(1,50),make(2,40),make(3,30)];
  assert.equal(trendFacts(points,[]).length,0);
  const forecast=trendFacts(points,[],true);
  assert.equal(forecast.length,1);
  assert.match(forecast[0].message,/units:quota/);
  assert.equal(trendFacts([...points.slice(0,3),make(81,20)],[],true).length,0);
  assert.equal(trendFacts([...points.slice(0,3),{...points[3],host:'other'}],[],true).length,0);
  assert.equal(balance(points[0].message.replace('60,','60,"remaining_units":12,')),undefined);
});
