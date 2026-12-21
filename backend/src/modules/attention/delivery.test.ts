import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliveryFact } from './delivery.js';

const sender = 'postfix/smtp[134]';
const header = '9BADB10E00: to=<member+work@example.invalid>';
const retry = header + ', relay=none, delay=132966, delays=132936/0.01/30/0, dsn=4.4.1, status=deferred (connect to remote: Connection timed out)';
const ok = header + ', relay=mx.example.invalid[192.0.2.2]:25, conn_use=2, delay=133002.05, delays=132936/0.01/30/0.1, dsn=2.0.0, status=sent (250 2.0.0 Ok)';
const fail = header + ', relay=none, delay=133003, dsn=5.1.1, status=bounced (mailbox unavailable)';
const mail = (message: string, program = sender) => deliveryFact('postfix', message, program);

test('Postfix identifies one queued delivery through retries, failure and confirmed acceptance', () => {
  const first = mail(retry)!;
  assert.equal(first.state, 'deferred');
  assert.equal(first.ageSeconds,132966);
  assert.match(first.key,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(first),/member|example|9BADB10E00/);
  assert.deepEqual(mail('- - '+retry,'postfix/error'),first);
  assert.equal(mail(retry.replace('132966','132967'))?.key,first.key);
  assert.deepEqual(mail(ok,'postfix/smtp[789]'),{key:first.key,state:'completed',ageSeconds:133002.05});
  assert.deepEqual(mail(fail),{key:first.key,state:'failed',ageSeconds:133003});
  assert.equal(mail(ok.replace('example.invalid','EXAMPLE.INVALID'))?.key,first.key);
  assert.equal(mail(ok.replace('250 2.0.0 Ok','delivered to maildir'),'postfix/local')?.state,'completed');
});

test('different recipient, alias, case-sensitive ID and Postfix instance cannot clear this item', () => {
  const key = mail(retry)!.key;
  for (const candidate of [
    mail(ok.replace('member+work','Member+work')), mail(ok.replace('member+work','member')),
    mail(ok.replace('9BADB10E00','9BADB10E01')), mail(ok,'postfix-backup/smtp'),
    mail(ok.replace(', relay',', orig_to=<other@example.invalid>, relay')),
  ]) {
    assert.ok(candidate);
    assert.notEqual(candidate.key,key);
  }
  const long = retry.replace('9BADB10E00','4cYrNxT4tZzABCQ');
  assert.ok(mail(long));
  assert.notEqual(mail(long)?.key,mail(long.replace('4cY','4CY'))?.key);
  const expanded=mail(retry.replace(', relay',', orig_to=<root>, relay'));
  assert.ok(expanded);
  assert.equal(mail(ok.replace(', relay',', orig_to=<root>, relay'))?.key,expanded.key);
  assert.notEqual(mail(ok.replace(', relay',', orig_to=<admin>, relay'))?.key,expanded.key);
  assert.notEqual(expanded.key,key);
});

test('partial, ambiguous, relayed, stale-format and untrusted records never prove success', () => {
  for (const message of [
    ok.replace('2.0.0','4.4.1'), ok.replace('250 2.0.0 Ok','550 5.1.1 rejected'),
    ok.replace('250 2.0.0 Ok','250 OK queued as 9A1234'), ok.replace('250 2.0.0 Ok','250 OK partial'),
    ok.replace('250 2.0.0 Ok','250 forwarded'), ok.replace('250 2.0.0 Ok','status=deferred'),
    ok.replace('250 2.0.0 Ok','delivered to maildir'), ok.replace(', dsn=2.0.0',''),
    ok.replace('member+work','[EMAIL]'), ok.replace('member+work','redacted'),
    ok.replace('9BADB10E00','NOQUEUE'), ok.replace(header,header+', to=<another@example.invalid>'),
    ok.replace('delay=','delay=-'), ok.replace(', delay',', delay=1, delay'), ok.slice(0,-1),
    ok.replace('mx.example.invalid[192.0.2.2]:25','none'), ok + '\n' + retry,
    'Summary: '+ok, '9BADB10E00: removed', retry.replace('4.4.1','2.0.0'),
    retry.replace('Connection timed out','status=sent (250 OK)'), fail.replace('5.1.1','4.3.0'),
  ]) assert.equal(mail(message),undefined,message);
  for(const p of ['postfix/smtpd','postfix/qmgr','postfix-demo/smtp','mock','smtp','',null,undefined])
    assert.equal(deliveryFact('postfix',ok,p),undefined);
});

const item = { queue:'billing',job_id:'task-13',target:'cloud-a',status:'retrying' };
const task = (changes:object={},program='worker') =>
  deliveryFact('job_delivery',JSON.stringify({...item,...changes}),program);

test('custom job outcome requires the same queue, job, destination and producer',()=>{
  const original=task()!;
  assert.equal(original.state,'deferred');
  assert.deepEqual(task({status:'deferred'}),original);
  assert.deepEqual(task({status:'failed'}),{key:original.key,state:'failed'});
  assert.deepEqual(task({status:'completed',age_seconds:30},'worker[900]'),
    {key:original.key,state:'completed',ageSeconds:30});
  assert.doesNotMatch(JSON.stringify(original),/task-13|cloud-a|billing|worker/);
  for (const changed of [task({job_id:'Task-13'}),task({queue:'other'}),task({target:'cloud-b'}),
    task({},'worker-alt'),deliveryFact('job_delivery',JSON.stringify(item))]) {
    assert.ok(changed);
    assert.notEqual(changed.key,original.key);
  }
  assert.equal(deliveryFact('postfix',JSON.stringify(item),sender),undefined);
  assert.equal(deliveryFact('job_delivery',retry,sender),undefined);
});

test('custom job rejects a missing or duplicate field, simulation, invalid age, and mixed outcome',()=>{
  for(const patch of [{queue:undefined},{job_id:32},{job_id:'unknown'},{target:null},{status:'partial'},
      {status:'sent'},{status:'accepted'},{status:'completed',simulated:true},{status:'completed',error:'failed'},
      {queue:'test-producer'},{target:'x,y'},{age_seconds:-1},{age_seconds:1.7},{age_seconds:'1'}])
    assert.equal(task(patch),undefined);
  assert.equal(task({},'app/replay'),undefined);
  const valid=JSON.stringify(item);
  for (const raw of [valid.slice(0,-1)+',"status":"completed"}',
      valid.slice(0,-1)+',"age_seconds":1e2}',valid.slice(0,-1)+',"__proto__":"completed"}',
      valid+'\n', valid.replace('task-13','a'.repeat(4096)), JSON.stringify(valid),
      valid.replace('task-13','\\u0041'),valid.slice(0,-2),'[]','null','{}'])
    assert.equal(deliveryFact('job_delivery',raw,'worker'),undefined);
});
