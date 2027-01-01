import {calibratedOutcome} from '../pipeline/outcomePolicy.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {failure,pressureSample,sustained} from './pressure.js';
import {reviewPriority} from '../pipeline/reviewPriority.js';

const sample=(sec:number,attempt:string,resource='store')=>pressureSample({
  id:'event'+sec,system_id:'sys',host:'worker',log_source_id:'logs',program:'engine',source_ip:'192.0.2.4',
  message:JSON.stringify({event:'capability_failure',resource,attempt,reason:'write_no_space'}),
  timestamp:new Date(sec*1000),received_at:new Date(sec*1000+1000),
})!;

test('storage, connection limits and memory require actual failed work',()=>{
  const pg='2026-12-31 08:01:19.008 EET [123] agent@service LOG:  could not write file "pg_stat_tmp/pgss_query_texts.stat": No space left on device';
  const oom='Out of memory: Killed process 502 (worker) total-vm:123456kB, anon-rss:600kB, file-rss:0kB, shmem-rss:0kB, UID:100 pgtables:10kB oom_score_adj:0';
  const base={it_security:.9,compliance_audit:.2,anomaly:.3,performance_degradation:.6,failure_prediction:0,operational_risk:0};
  assert.deepEqual(calibratedOutcome(pg,base,'postgres'),{...base,operational_risk:.45});
  assert.deepEqual(calibratedOutcome(oom,{...base,operational_risk:.97},'kernel'),{...base,operational_risk:.97});
  assert.equal(failure(pg,'postgres')?.kind,'storage');
  assert.equal(failure(oom,'kernel')?.kind,'memory');
  assert.equal(failure('FATAL:  sorry, too many clients already','postgres')?.kind,'admission');
  assert.equal(failure('ERROR: cannot accept connection: connection limit reached','worker')?.kind,'admission');
  assert.equal(reviewPriority({message:pg,program:'postgres',severity:'info'}),2);
  assert.equal(reviewPriority({message:oom,program:'kernel',severity:'notice'}),2);
  for(const line of ['example: '+pg,pg+' resolved',pg+'\nSTATEMENT: SELECT 1',pg.replace('pg_stat_tmp','base')])
    assert.equal(failure(line,'postgres'),undefined);
  assert.equal(failure(pg,'gateway'),undefined);
  assert.equal(failure(oom,'agent'),undefined);
  assert.equal(failure('ERROR: cannot accept connection: connection limit reached','worker-test'),undefined);
  const ok='{"event":"capability_failure","resource":"cluster","attempt":"3","reason":"process_oom_killed"}';
  assert.equal(failure(ok,'watch')?.kind,'memory');
  for(const line of [ok.replace('}',',"resolved":true}'),ok.replace('}',',"reason":"write_no_space"}'),
    ok.replace('cluster','mock'),ok.replace('attempt','other'),ok.replace('process_oom_killed','warning')])
    assert.equal(failure(line,'watch'),undefined);
});

test('an upstream refusal is specific to the endpoint, service and connection',()=>{
  const line='[error] 17#17: *372 connect() failed (111: Connection refused) while connecting to upstream, client: 192.0.2.3, server: api, request: "GET /order/5 HTTP/1.1", upstream: "http://192.0.2.5:8080/order/5", host: "api"';
  assert.equal(failure(line,'edge')?.kind,'upstream');
  assert.equal(failure(line,'edge')?.attempt,'17/372');
  assert.equal(failure(line.replace('111: Connection refused','113: Host is unreachable'),'edge')?.kind,'upstream');
  assert.equal(failure(line.replace('8080','99999'),'edge'),undefined);
  assert.equal(failure('reported '+line,'edge'),undefined);
  assert.equal(failure(line+' resolved','edge'),undefined);
  assert.notEqual(failure(line.replace('8080','8081'),'edge')?.target,failure(line,'edge')?.target);
});

test('only separate attempts, on the same resource in a bounded span, can corroborate a burst',()=>{
  const a=sample(0,'x'),b=sample(3,'y'),c=sample(10,'z');
  assert.deepEqual(sustained([b,c,a])?.refs,[a.id,b.id,c.id]);
  assert.equal(sustained([a,b,sample(12,'y')]),undefined);
  assert.equal(sustained([a,b,sample(12,'z','other')]),undefined);
  assert.equal(sustained([a,b,sample(9,'z')]),undefined);
  assert.equal(sustained([a,b,sample(61,'z')]),undefined);
  assert.equal(sustained([a,a,b,b]),undefined);
  assert.equal(sustained([a,b,{...c,scope:'other'}]),undefined);
  assert.equal(sustained([a,{...b,time:100},c]),undefined);
});
