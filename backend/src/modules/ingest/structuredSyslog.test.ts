import assert from 'node:assert/strict';
import test from 'node:test';
import type { IngestEntry } from '../../types/index.js';
import { DeliveryBatch } from './ingestFlow.js';
import { DeliveryPrecision } from './deliveryPrecision.js';
import { computeNormalizedHash, deliveryRemainder, expandStructuredLogs, normalizeEntry } from './normalize.js';
import { redactEvent } from './redact.js';
import { adaptSyslog, syslogHeader } from './syslogWire.js';

const received = '2026-12-19T17:26:00.000Z';
const millisecond = '2026-12-19T17:25:11.521Z';
const sender = '2026-12-19T19:25:11.521215+02:00';
const line = (time = millisecond) => JSON.stringify({
  time, level: 'error', message: 'Application status changed', method: 'GET', path: '/api/status',
});
const frame = {
  collector:'fluent-bit', pri:'14', host:'node-a', program:'svc', pid:'123', msgid:'-', extradata:'-',
  syslog_time:sender, syslog_mixed:'1', source_ip:'udp://192.0.2.1:51302',
  timestamp:'2026-12-19T17:25:11.521897Z', message:line(),
};
const owner = {system_id:'node',log_source_id:'stream'};
function unpack(entries: unknown[]) {
  return expandStructuredLogs(entries.map(row=>adaptSyslog(row,300)),received,100).map(value=>{
    const entry = value as IngestEntry;
    const event = normalizeEntry(entry);
    assert.ok(event);
    return {entry,event:redactEvent(event)};
  });
}

test('a single JSON log preserves precise RFC 5424 delivery times and recognises a real retry', () => {
  const precision = new DeliveryPrecision({at:received,through:received});
  const batch = new DeliveryBatch();
  const rows = unpack([
    frame,
    {...frame,syslog_time:'2026-12-19T17:25:11.521216Z'},
    {...frame,syslog_time:'2026-12-19T17:25:11.521215Z',source_ip:'tcp://192.0.2.1:51999'},
    {...frame,syslog_time:'2026-12-19T17:25:11.521216001Z',syslog_mixed:undefined},
  ]);
  assert.deepEqual(rows.map(r=>deliveryRemainder(r.event)),[215000,216000,215000,216001]);
  const accepted = rows.map(({entry,event})=>{
    assert.ok(syslogHeader(entry));
    assert.equal(event.timestamp,millisecond);
    assert.equal(event.severity,'error');
    assert.match(event.message,/method=GET path=\/api\/status$/);
    assert.doesNotMatch(JSON.stringify(event),/syslog_time|syslog_mixed|52121[56]/);
    return batch.take(owner.system_id,precision.key(event,owner),entry);
  });
  assert.deepEqual(accepted,[true,true,false,true]);
  assert.equal(batch.sources.get(owner.system_id)?.within_batch,1);
  const msKeys = rows.map(({event})=>computeNormalizedHash(event,owner,false,true));
  assert.equal(new Set(msKeys).size,1);
  assert.equal(precision.splits(rows.filter((_,i)=>accepted[i]).map(({event})=>({
    normalized_hash:computeNormalizedHash(event,owner),timestamp:event.timestamp,
  }))),2);
});

test('different application timestamps are not collapsed into one RFC 5424 envelope time', () => {
  const next = '2026-12-19T17:25:11.522Z';
  const rows = unpack([frame,{...frame,message:line(next)}]);
  assert.deepEqual(rows.map(r=>r.event.timestamp),[millisecond,next]);
  assert.deepEqual(rows.map(r=>deliveryRemainder(r.event)),[215000,0]);
  assert.notEqual(computeNormalizedHash(rows[0].event,owner),computeNormalizedHash(rows[1].event,owner));
});

test('a receipt clock is never promoted to a sender clock by a JSON payload', () => {
  const docker = {collector:'fluent-bit',timestamp:frame.timestamp,message:line()};
  const entries = [
    docker, {...docker,time:'Dec 19 17:25:11',pri:'14',pid:'123'},
    {...frame,syslog_time:'-'}, {...frame,syslog_time:'bad'},
    {...frame,syslog_time:'2036-12-19T17:25:11.521215Z'},
    {...frame,collector:'other'}, {...docker,syslog_sender_time:sender},
  ];
  const rows = unpack(entries);
  assert.equal(rows.length,entries.length);
  for (const {event} of rows) {
    assert.equal(event.timestamp,millisecond);
    assert.equal(deliveryRemainder(event),0);
  }
});

test('separate JSON lines in one envelope retain their own timestamps', () => {
  const next = '2026-12-19T17:25:11.522Z';
  const rows = unpack([{...frame,message:line()+'\r\n'+line(next)}]);
  assert.deepEqual(rows.map(r=>r.event.timestamp),[millisecond,next]);
  assert.deepEqual(rows.map(r=>deliveryRemainder(r.event)),[0,0]);
  assert.notEqual(computeNormalizedHash(rows[0].event,owner),computeNormalizedHash(rows[1].event,owner));
});
