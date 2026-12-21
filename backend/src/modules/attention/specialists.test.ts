import assert from 'node:assert/strict';
import { test } from 'node:test';
import { specialist, specialists } from './specialists.js';

const first='ed7ee4f3-4197-49df-b05c-c81d27ecf0cb';
const second='fe159a0d-fd19-42d7-b538-528508445f7d';
const path='/tenants/22/items/';
const gateway=(raw:string)=>'Gateway request failed '+raw;
const http=(message:string,program='gateway')=>specialist('http',{message,program});
const failed=(id:string,route=path,method='GET',status=503)=>http(gateway(JSON.stringify({path:route+id,status,method})))!;
const access=(code:number,leaf='1')=>'192.0.2.18 - user [01/Jan/2025:00:00:01 +0000] "GET '+path+leaf+' HTTP/1.1" '+code+' 503 "http://sample/502" "client 504"';

test('gateway envelopes preserve route identity and distinguish affected IDs, not request IDs',()=>{
  const a=failed(first);
  const b=http('- - '+gateway('http_status=503 method=GET path='+path+first.toUpperCase()+' reason=Internal failure detail suppressed.'))!;
  const c=http(gateway(JSON.stringify({requestId:'trace-4',statusCode:503,method:'GET',path:path+second,reason:'Internal failure detail suppressed.'})))!;
  assert.equal(a.state,'symptom');
  assert.deepEqual(a,b);
  assert.equal(c.identity,a.identity);
  assert.ok(a.member && c.member && a.member!==c.member);
  for(const other of [failed(first,'/tenants/23/items/'),failed(first,path,'PUT'),failed(first,path,'GET',504),failed('12')])
    assert.notEqual(other.identity,a.identity);
  assert.equal(failed('1').identity,failed('2').identity);
  assert.notEqual(failed('1').member,failed('2').member);
  assert.notEqual(failed('slug1').identity,failed('slug2').identity);
  assert.equal(failed('slug1').member,undefined);
  assert.doesNotMatch(JSON.stringify([a,b,c]),/ed7ee4f3|fe159a0d|tenants|trace-4/);
});

test('both observed gateway encodings identify the same object with and without syslog framing',()=>{
  const uri='/api/v1/documents/11112222-aaaa-1234-abcd-123456789012';
  const expected=http(gateway('http_status=503 method=GET path='+uri+' reason=Internal failure detail suppressed.'))!;
  assert.equal(expected.state,'symptom');
  assert.ok(expected.member);
  for(const prefix of ['','- - ']) {
    const json='{"method":"GET","path":"'+uri+'","status":503,"reason":"Internal failure detail suppressed."}';
    assert.deepEqual(http(prefix+gateway(json)),expected);
    assert.deepEqual(http(prefix+gateway('http_status=503 method=GET path='+uri+' reason=Internal failure detail suppressed.')),expected);
  }
});

test('access log uses only the response column, never route, size, agent or referrer as evidence',()=>{
  assert.equal(http(access(504))!.axis,2);
  assert.deepEqual(http(access(503)),failed('1'));
  for(const status of [200,301,401,404,429,499]) assert.equal(http(access(status,'503'))!.state,'routine');
  assert.equal(http('192.0.2.1 - - [18/May/2025:13:00:01 +0200] "GET / HTTP/2" 500 -')!.state,'symptom');
  assert.equal(http(access(200)+' 503'),undefined);
  assert.equal(http(access(503,'123?user=secret')),undefined);
});

test('contradictions, duplicate JSON fields, nested status and simulations cannot create HTTP evidence',()=>{
  const json='{"method":"GET","path":"/ok","status":502';
  for(const extra of [',"status":503',',"statusCode":502',',"resolved":true',',"error":"ignored"',
    ',"requestId":{"name":"no"}',',"reason":"recovered"',',"path":"/other"','.0','e0'])
    assert.equal(http(gateway(json+extra+'}')),undefined,extra);
  for(const msg of ['{"method":"GET","path":"/","status":200}','{"method":["GET"],"path":"/","status":503}',
    '{"method":"GET","path":"/","response":{"status":503}}','{"method":"GET","path":"/","status":[500]}',
    'http_status=503 method=GET path=/ok status=200','http_status=503 method=GET path=/ok reason=simulated'])
    assert.equal(http(gateway(msg)),undefined,msg);
  assert.equal(http(gateway(json+'}'),'gateway-replay'),undefined);
  assert.equal(http(gateway(json.replace(':502',' : 5.02e2')+'}')),undefined);
});

test('network layer, interface and state are independent. UP is for the core link tracker',()=>{
  const link=(message:string)=>specialist('network',{message});
  const down='%LINK-3-UPDOWN: Interface GigabitEthernet1/0/14, changed state to down';
  const signal=link(down)!;
  assert.equal(signal.state,'symptom');
  assert.equal(signal.resource,'GigabitEthernet1/0/14');
  assert.deepEqual(link('- - '+down+'.'),signal);
  assert.notEqual(link(down.replace('0/14','0/13'))!.identity,signal.identity);
  assert.notEqual(link(down.replace('LINK-3-UPDOWN: ','LINEPROTO-5-UPDOWN: Line protocol on '))!.identity,signal.identity);
  assert.equal(link(down.replace('to down','to up'))!.state,'routine');
  assert.equal(link(down.replace('Interface','Line protocol on Interface')),undefined);
  assert.equal(link(down+' and recovered'),undefined);
  assert.equal(link('%PORT_SECURITY-2-PSECURE_VIOLATION: '+down),undefined);
  assert.doesNotMatch(JSON.stringify(link(down.replace('GigabitEthernet1/0/14','Customer-private-name'))),/private-name/);
});

test('PostgreSQL errors require the emitter and complete level. Readiness cannot clear contention',()=>{
  const read=(message:string,program='postgres[124]')=>specialist('database',{message,program});
  const pref='- - 2025-05-21 10:11:12.310 UTC [124] login@catalog ';
  const lock='ERROR:  deadlock detected';
  const hit=read(pref+lock)!;
  assert.equal(hit.state,'symptom');
  assert.equal(hit.axis,2);
  assert.doesNotMatch(JSON.stringify(hit),/login|catalog/);
  assert.equal(hit.identity,read(pref.replace('login','other')+lock)!.identity);
  assert.notEqual(hit.identity,read(pref.replace('catalog','archive')+lock)!.identity);
  assert.equal(read('FATAL:  sorry, too many clients already','postgresql')!.state,'symptom');
  const timeout='ERROR:  canceling statement due to lock timeout';
  assert.notEqual(read(timeout)!.identity,read(timeout.replace('lock','statement'))!.identity);
  assert.equal(read('LOG: database system is ready to accept connections')!.state,'routine');
  assert.equal(read(pref+'LOG:  checkpoint starting: time')!.state,'routine');
  for(const msg of ['STATEMENT: '+lock,lock+'\nDETAIL: something','LOG: deadlock detected','ERROR: canceling statement due to user request'])
    assert.equal(read(msg),undefined);
  assert.equal(read(lock,'client'),undefined);
});

test('Docker requires a full container ID and an explicit, matching probe. OOM and restart stay separate',()=>{
  const id='a'.repeat(64);
  const event=(action:string,key=id,program='docker-events')=>specialist('container',{program,message:'container '+action+' '+key});
  const unhealthy=event('health_status: unhealthy')!;
  const healthy=event('health_status: healthy')!;
  assert.equal(unhealthy.state,'direct');
  assert.equal(healthy.state,'return');
  assert.equal(unhealthy.identity,healthy.identity);
  assert.match(healthy.title,/healthy/);
  assert.notEqual(event('health_status: healthy',id.slice(0,-1)+'b')!.identity,healthy.identity);
  assert.equal(event('oom')!.state,'direct');
  assert.notEqual(event('oom')!.identity,healthy.identity);
  assert.equal(event('restart')!.state,'symptom');
  assert.notEqual(event('restart')!.identity,healthy.identity);
  for(const action of ['start','stop','die','destroy','health_status: running'])
    assert.equal(event(action)!.state,'routine');
  for(const key of ['0'.repeat(64),id.slice(0,12),id+' (name=private)',id+' status=failed'])
    assert.equal(event('health_status: healthy',key),undefined);
  assert.equal(event('health_status: healthy',id,'web'),undefined);
  assert.equal(event('health_status: healthy retry'),undefined);
});

test('OpenSSH groups a peer across ports and equivalent IPv6 notations. An acceptance never clears failures',()=>{
  const ssh=(message:string,program='sshd-session[123]')=>specialist('auth',{message,program});
  const fail='Failed password for invalid user privateUser from 2001:db8::11 port 2222 ssh2';
  const a=ssh(fail)!;
  assert.equal(a.axis,1);
  assert.equal(a.state,'symptom');
  assert.deepEqual(ssh('- - '+fail.replace('2222','3000').replace('db8::','0DB8:0:0:0:0:0:')),a);
  const b=ssh(fail.replace('privateUser','otherUser'))!;
  assert.equal(a.identity,b.identity);
  assert.ok(a.member && b.member && a.member!==b.member);
  assert.notEqual(a.identity,ssh(fail.replace('::11','::12'))!.identity);
  assert.doesNotMatch(JSON.stringify([a,b]),/privateUser|otherUser|db8/);
  assert.equal(ssh('Accepted publickey for admin from 192.0.2.3 port 54321 ssh2: ED25519 SHA256:'+'a'.repeat(43),'sshd')!.state,'routine');
  for(const msg of [fail.replace('2222','65536'),fail.replace('2001:db8::11','400.0.0.1'),fail.replace('Failed','Accepted'),
    'quoted '+fail,fail+' (simulated)',fail.replace('2001:db8::11','::')]) assert.equal(ssh(msg),undefined);
  assert.equal(ssh(fail,'shell'),undefined);
  assert.equal(ssh(fail,'sshd[0]'),undefined);
});

test('parsers ignore unrelated prose, multiline input and oversized records',()=>{
  assert.deepEqual(specialists.map(s=>s.id),['http','network','database','container','auth']);
  for(const {id} of specialists) {
    for(const message of ['','ok, all issues resolved','test\n'+access(503),access(503)+' '.repeat(4097)])
      assert.equal(specialist(id,{message}),undefined);
  }
});
