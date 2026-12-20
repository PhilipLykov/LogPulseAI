import test from 'node:test';
import assert from 'node:assert/strict';
import { calibratedOutcome, observedOutcome } from './outcomePolicy.js';
import { archiveDigest, evidenceIds, groundReport, provesRecovery, selected, type Example } from './metaEvidence.js';
import { CRITERIA } from '../../types/index.js';

const fail = "alpha.service: Failed with result 'exit-code'.";
const msg = 'Failed to start alpha.service - Database daemon.';
const start = 'Started alpha.service - Database.';
const port = '%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address aaaa.bbbb.cccc on port GigabitEthernet1/0/1.';
const zero = Object.fromEntries(CRITERIA.map(c => [c.slug, 0]));
const row = (message: string, opts: Partial<Example> = {}): Example => ({
  message, id: 'local', severity: 'info', host: 'h1', acknowledged: false, scores: zero, count: 1,
  timestamp: '2026-12-01T12:00:00Z', lastTimestamp: '2026-12-01T12:00:00Z', ...opts,
});

test('a present failure, an indicator and a control violation belong on separate axes', () => {
  for(const m of [fail,msg,
    '- - alpha.service: Scheduled restart job, restart counter is at 117.',
    '{"summary":"Logging: Needs attention: daemon failure (exit-code)","event":"service_health_transition","service":"logs","message":"FAULT: daemon failure (exit-code)"}',
    '{"summary":"RSSI archive queue is full; an RSSI batch was lost.","event":"telemetry_rssi_queue_full","dropped":4}','- - systemd[1]: '+fail,'alpha.service: Main process exited, code=exited, status=17/FAILURE',
    'Gateway request failed {"status":503,"method":"GET","path":"/api/v1/status","reason":"Internal failure detail suppressed."}',
    '- - {"summary":"Telegram cannot read or write its notification queue. state: notification storage is unavailable or failed validation;","event":"telegram_storage_fault"}']) {
    const r = observedOutcome(m)!;
    assert.ok(r.operational_risk > 0, m);
    assert.equal(r.failure_prediction, 0);
    assert.equal(r.anomaly, 0);
  }
  assert.equal(observedOutcome(port)?.it_security, 0.75);
  assert.equal(calibratedOutcome(port, {...observedOutcome(port)!, it_security:0.9}).it_security, 0.9);
  assert.equal(observedOutcome('alpha.service: Deactivated successfully.')?.operational_risk, 0);
  for (const m of ['See '+port,port+' recovered',fail+' (test)',fail+'\n'+start, 'Last month '+msg,
    'alpha.service: Scheduled restart job, restart counter is at 12. recovered',
    '{"summary":"Logging: Needs attention: daemon failure (exit-code)","event":"service_health_transition","service":"logs","message":"Recovered"}',
    'Gateway request failed {"path":"/503","status":204,"method":"GET"}',
    'Gateway request failed {"status":500,"statusCode":200,"method":"GET","path":"/api"}',
    'Gateway request failed {"status":503,"method":"GET","path":"/","error":"access denied"}',
    'alpha.service: Main process exited, code=exited, status=0/FAILURE','disk will fill in two hours']) {
    assert.equal(observedOutcome(m),undefined,m);
  }
});

test('current references only, old UUIDs, ACK, PID and invalid references cannot support findings', () => {
  const rows = [row(fail,{scores:{...zero,operational_risk:0.65}}), row(port,{id:'ack',acknowledged:true})];
  for (const refs of [[2],[1,3],[1.4],[0],[-1]]) assert.deepEqual(selected(refs,rows),[]);
  const report: any = { findings: [
    { text:'problem [2]', event_refs:[1], criterion:'failure_prediction' },
    { text:'process[1]' }, {text:'stale',event_refs:[2]}], key_event_ids:['forged'],
    stillActiveFindingIndices:[0,1], activeEvidence:[{index:0,event_refs:[1]}] };
  groundReport(report,rows);
  assert.deepEqual(report.key_event_ids,['local']);
  assert.deepEqual(report.findingsFlat,['problem [2]']);
  assert.equal(report.findings[0].criterion,'operational_risk');
  assert.deepEqual(report.stillActiveFindingIndices,[0]);
  assert.deepEqual(evidenceIds(CRITERIA.map(c => row(c.slug,{id:c.slug,scores:{...zero,[c.slug]:0.6}}))),CRITERIA.map(c => c.slug));
});

test('success-only refs do not prove new unit failures, but a single real error among successes remains', () => {
  const rows = [row(start,{program:'systemd',count:100}),row(fail,{id:'rare',program:'systemd',
    severity:'error',scores:{...zero,operational_risk:0.65}})];
  const check=(refs:number[],custom=false,guardUnits=true,criterion:string|null='operational_risk')=>{
    const report:any={findings:[{text:msg,criterion,event_refs:refs}],stillActiveFindingIndices:[]};
    const conflicts=groundReport(report,rows,custom,guardUnits);
    return [report.findingsFlat,[...conflicts],report.key_event_ids];
  };
  assert.deepEqual(check([1]),[[],['alpha.service'],['rare']]);
  assert.deepEqual(check([1],false,true,null),[[],['alpha.service'],['rare']]);
  for (const result of [check([1,2]),check([2]),check([1],true),check([1],false,false),
    check([1],false,true,'it_security')]) assert.deepEqual(result,[[msg],[],['rare']]);
});

test('require same host, service and operation, complete data, no later failure or contradictory proof', () => {
  const verify = (r: Example, rest: Example[]=[], n=rest.length+1, note='now started') =>
    provesRecovery(msg, note, [r], [r,...rest], n, [row(msg)]);
  assert.equal(verify(row(start)),true);
  assert.equal(provesRecovery(msg,'now healthy',[row(start)],[row(start)],1,[row('Unrelated failure')]),false);
  assert.equal(verify(row(start),[row(fail,{lastTimestamp:'2026-12-01T12:00:01Z'})]),false);
  assert.equal(verify(row(start),[row(fail,{lastTimestamp:'2026-12-01T11:59:59Z'})]),true);
  for(const p of [row(start,{host:'h2'}),row(start,{severity:'error'}),row(start,{severity:undefined}),
    row(start,{acknowledged:true}),row('Started beta.service.'),row('Started session-x.scope - Session of user alpha.')])
    assert.equal(verify(p),false);
  assert.equal(verify(row(start),[],1,'still failing'),false);
  assert.equal(verify(row(start),[],2),false);
  assert.equal(provesRecovery('PostgreSQL login rejected','login healthy',[row('New session a of user x.')],
    [row('New session a of user x.')],1,[row('FATAL: role x missing')]),false);
});

test('historical summary requires complete low-risk eligible records and preserves each peak', () => {
  const maxima = {...zero,compliance_audit:0.2};
  const data = {active:2, pending:0, allRoutineLevels:true, maxima, examples:[row('audit heartbeat',{count:2,scores:maxima})]};
  const digest=archiveDigest(data)!;
  const gateway='Gateway request failed http_status=503 method=GET path=/api/v1/1 reason=Internal failure detail suppressed.';
  assert.equal(observedOutcome(gateway)?.operational_risk,0.45);
  assert.equal(observedOutcome(gateway + ' recovered'),undefined);
  const group = {...data, active:3, maxima:{...maxima,operational_risk:0.45},allRoutineLevels:false,
    examples:[row(gateway,{count:3,severity:'error'})]};
  assert.match(archiveDigest(group)!.summary,/HTTP 5xx/);
  assert.equal(archiveDigest({...group,active:4,examples:[...group.examples,row(fail)]}),undefined);
  assert.equal(archiveDigest({...group,active:1,examples:[row(gateway,{severity:'error'})]}),undefined);
  assert.equal(archiveDigest({...group,maxima:{...group.maxima,it_security:0.8}}),undefined);
  const lease='offering lease 192.0.2.1 for 00:11:22:33:44:55 without success';
  assert.match(archiveDigest({...data,allRoutineLevels:false,examples:[row(lease,{count:2,severity:'warning'})]})!.summary,/DHCP/);
  const reset='2026-01-01 LOG:  could not receive data from client: Connection reset by peer';
  assert.match(archiveDigest({...data,examples:[row(reset,{count:2})]})!.summary,/2 client/);
  assert.equal(archiveDigest({...data,examples:[row(reset+' ERROR',{count:2})]}),undefined);
  assert.ok(digest.summary.includes('compliance_audit 0.2'));
  assert.deepEqual(digest.ids,['local']);
  for(const extra of [{pending:1},{active:3},{confirmedPortSecurity:true},{allRoutineLevels:false},
    {maxima:{...maxima,anomaly:0.26}},{examples:[row(fail,{count:2})]},{examples:[row(start,{count:2})]}])
    assert.equal(archiveDigest({...data,...extra}),undefined);
});
