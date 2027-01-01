import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { DeliveryPrecision } from './deliveryPrecision.js';
import { DeliveryBatch } from './ingestFlow.js';
import { computeNormalizedHash, hasDeliveryHeader, normalizeEntry } from './normalize.js';
import { redactEvent } from './redact.js';
import { adaptSyslog } from './syslogWire.js';

// Synthetic records shaped like Fluent Bit output on the mixed UDP/TCP port.
const route = { system_id: 'site', log_source_id: 'device' };
const base = {
  collector:'fluent-bit', pri:'14', host:'device', program:'app', source_ip:'udp://127.0.0.1:51412',
  timestamp:'2026-12-19T19:25:11.185000Z', time:'2026-12-19T19:25:11.185Z', message:'sample-202',
};
const event = (extra:Record<string,unknown>) => redactEvent(normalizeEntry({...base,...extra})!);
const key = (extra:Record<string,unknown>) => computeNormalizedHash(event(extra),route);

test('3164, NILVALUE and existing numeric PID / safe MSGID records retain the delivery-v2 key', () => {
  // Freeze the previous wire key independently of the new identifier handling.
  function old(stamp:string, fields?:unknown[]) {
    const parts = ['delivery-v2','site','device',null,null,stamp,'sample-202','info','device',
      '127.0.0.1',null,'app','user',null,null];
    if (fields) parts.push('syslog',JSON.stringify(fields));
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  }
  const ms = '2026-12-19T19:25:11.185Z';
  assert.equal(key({timestamp:'2026-12-19T19:25:11.000000Z',time:'Dec 19 19:25:11',pid:'123'}),
    old('2026-12-19T19:25:11.000Z',[123,null,null]));
  assert.equal(key({pid:'-',msgid:'-',extradata:'-'}),old(ms));
  assert.equal(key({pid:'124',msgid:'test',extradata:'-'}),old(ms,[124,null,'test']));
  assert.equal(key({pid:124,msgid:'test'}),old(ms,[124,null,'test']));
  assert.equal(key({pid:'0',seq:'0',msgid:'id@7.a:b-c'}),old(ms,[0,0,'id@7.a:b-c']));
});

test('extended RFC 5424 fields distinguish deliveries without persisting their clear text', () => {
  const sd = '[example@32473 iut="3"][private@32473 token="sample-private-data"]';
  const header = {pid:'app-3',msgid:'private/id',extradata:sd};
  const normalized = event(header);
  assert.equal(normalized.message,base.message);
  assert.equal(normalized.severity,'info');
  assert.equal(normalized.source_ip,'127.0.0.1');
  assert.doesNotMatch(JSON.stringify(normalized),/app-3|private|example@32473/);
  assert.equal(normalized.raw,undefined);
  assert.ok(hasDeliveryHeader(normalized));
  assert.doesNotMatch(JSON.stringify(normalized),/[a-f0-9]{64}/);
  // Raw metadata cannot forge this key. Even a custom raw redaction pattern
  // matching the entire digest must not make distinct events collapse.
  assert.equal(key({raw:{syslog_identity:{rfc5424_sha256:'a'.repeat(64)}}}),key({}));
  assert.equal(computeNormalizedHash({...normalized,raw:undefined},route),key(header));
  assert.equal(key(header),key({...header,source_ip:'tcp://127.0.0.1:59664'}));
  for (const changed of [{pid:'app-4'},{seq:1},{msgid:'private/other'},{extradata:sd.replace('data','other')},
    {extradata:'-'},{pid:'-'},{msgid:'-'}]) {
    assert.notEqual(key(header),key({...header,...changed}));
  }
  assert.notEqual(key({pid:'app-3',msgid:'-',extradata:'-'}),key({pid:'app-4',msgid:'-',extradata:'-'}));
  assert.notEqual(key({msgid:'private/id'}),key({msgid:'private/other'}));
  const fixed = {pid:'124',msgid:'test',extradata:'[example@32473 iut="3"]'};
  assert.notEqual(key(fixed),key({...fixed,extradata:'[example@32473 iut="4"]'}));
  assert.notEqual(key(fixed),key({...fixed,pid:'125'}));
  assert.notEqual(key(fixed),key({...fixed,msgid:'other'}));
  for (const ignored of [{collector:'another'},{pri:'192'},{pri:undefined}]) {
    assert.equal(key({...header,...ignored}),key(ignored));
  }
});

test('millisecond compatibility keeps distinct 5424 headers and the batch rejects only a true replay', () => {
  const boundary = '2026-12-20T00:00:00Z';
  const precision = new DeliveryPrecision({at:boundary,through:boundary});
  const batch = new DeliveryBatch();
  const header = {pid:'124',msgid:'test',extradata:'[example@32473 iut="3"]'};
  const one = {...header,timestamp:'2026-12-19T17:25:11.521215Z'};
  const two = {...one,extradata:'[example@32473 iut="4"]'};
  const three = {...one,timestamp:'2026-12-19T17:25:11.521216Z'};
  const replay = {...one,timestamp:'2026-12-19T19:25:11.521215+02:00',source_ip:'udp://127.0.0.1:40207'};
  const ms = (v:typeof one) => computeNormalizedHash(event(v),route,false,true);
  assert.notEqual(ms(one),ms(two));
  assert.notEqual(ms(one),ms({...one,extradata:'-'}));
  assert.equal(ms(one),ms(three));
  const unique = [];
  for (const row of [one,two,three,replay]) {
    const normalized = event(row);
    const hash = precision.key(normalized,route);
    const accepted = batch.take(route.system_id,hash,{...base,...row},
      () => computeNormalizedHash(normalized,route,true));
    assert.equal(accepted,row !== replay);
    if (accepted) unique.push({normalized_hash:hash,timestamp:normalized.timestamp});
  }
  assert.equal(precision.splits(unique),1);
  assert.equal(batch.separated,1);
});

test('recover the exact empty MSG frame emitted by the mixed collector without disclosing SD',async()=>{
  const { adaptSyslog,syslogHeader }=await import('./syslogWire.js');
  const raw={collector:'fluent-bit',source_ip:'udp://127.0.0.1:55047',timestamp:'2026-12-19T19:25:12.345909Z',
    pri:'30',syslog_invalid:'1',message:'syslog.invalid_header',
    extradata:'2026-12-19T19:25:11.521218Z zero-host agent 457 - - '};
  const packet=adaptSyslog(raw,300);
  const parse=(row:unknown)=>normalizeEntry(row as Parameters<typeof normalizeEntry>[0])!;
  const received=parse(packet);
  assert.equal(received.message,'Syslog record without MSG');
  assert.equal(received.program,'agent');
  assert.equal(received.host,'zero-host');
  assert.equal(received.timestamp,'2026-12-19T19:25:11.521Z');
  assert.equal(received.severity,'info');
  assert.equal(syslogHeader(packet)?.legacyPid,'457');
  assert.equal(syslogHeader(packet)?.invalid,false);
  assert.equal(syslogHeader(packet)?.recoveredEmpty,true);
  const normal=adaptSyslog({collector:raw.collector,timestamp:raw.timestamp,pri:'30',source_ip:raw.source_ip,
    syslog_time:'2026-12-19T19:25:11.521218Z',host:'zero-host',program:'agent',pid:'457',msgid:'-',
    extradata:'-',message:'syslog.empty_message',syslog_mixed:'1'},300);
  assert.equal(computeNormalizedHash(received,route),computeNormalizedHash(parse(normal),route));
  assert.notEqual(computeNormalizedHash(received,route),computeNormalizedHash(parse(adaptSyslog({...raw,
    extradata:raw.extradata.replace('521218','521219')},300)),route));
  const header=(extra:unknown)=>adaptSyslog({...raw,...(extra as Record<string,unknown>)},300);
  assert.equal(syslogHeader(header({source_ip:'tcp://127.0.0.1:23100'}))?.legacyPid,undefined);
  assert.equal(syslogHeader(header({collector:'different'})),undefined);
  for (const extra of [
    {pri:'999'}, {host:'already-parsed'}, {message:'other'}, {pid:'bad'},
    {extradata:raw.extradata+'not empty'}, {extradata:raw.extradata+'\n'},
    {extradata:raw.extradata.replace('agent','a'.repeat(49))},
    {extradata:raw.extradata.replace('zero-host','x'.repeat(256))},
    {extradata:raw.extradata.replace('2026-12-19','2026-02-31')},
    {extradata:raw.extradata.replace('- - ','- [example@3 value="fixture-private"] body')},
  ]) {
    const malformed=header(extra);
    assert.equal(syslogHeader(malformed)?.invalid,true);
    assert.equal(parse(malformed).message,'Invalid RFC 5424 header');
    assert.doesNotMatch(JSON.stringify(parse(malformed)),/fixture-private/);
  }
});

test('yearless sequenced messages keep the code, priority and sender fraction across retries', () => {
  const frame = {collector:'fluent-bit', pri:'188', seq:'4521', message:'%MODULE-4-REDUNDANCY_LOSS: member unavailable',
    device_clock:'Dec 31 23:59:59.683245', timestamp:'2027-01-01T00:00:01.411000Z',source_ip:'udp://192.0.2.10:51002'};
  const read = (overrides: Record<string,unknown>={}) =>
    normalizeEntry(adaptSyslog({...frame,...overrides},300) as Parameters<typeof normalizeEntry>[0])!;
  const a=read();
  assert.equal(a.timestamp,'2026-12-31T23:59:59.683Z');
  assert.equal(a.message,frame.message);
  assert.equal(a.severity,'warning');
  assert.equal(a.host,'192.0.2.10');
  assert.equal(a.program,undefined);
  assert.equal(a.raw?.device_clock,frame.device_clock);
  const h=computeNormalizedHash(a,route);
  assert.equal(h,computeNormalizedHash(read(),route));
  assert.notEqual(h,computeNormalizedHash(read({seq:'4522'}),route));
  assert.notEqual(h,computeNormalizedHash(read({device_clock:'Dec 31 23:59:59.683246'}),route));
  assert.equal(read({device_clock:'Jan  1 00:00:00.011'}).timestamp,'2027-01-01T00:00:00.011Z');
  assert.equal(read({device_clock:'Jan  1 00:00:00 UTC'}).timestamp,'2027-01-01T00:00:00.000Z');
});

test('clock quality, unrelated messages and implausible network clocks retain collector time', () => {
  const row={collector:'fluent-bit',pri:'11',seq:'3',timestamp:'2027-03-01T00:00:00.100000Z',
    device_clock:'Mar  1 00:00:00.020',message:'%LINK-3-STATE: sample'};
  for (const changes of [{collector:'other'},{pri:'192'},{message:'not a device header'},
    ...['Feb 29 23:59:59','Mar 1 02:00:00','Mar 1 00:00:07','Mar 1 00:00:01 PST',
        '*Mar 1 00:00:00','.Mar 1 00:00:00','Feb 28 23:54:59'].map(device_clock=>({device_clock}))]) {
    const input={...row,...changes};
    assert.equal(adaptSyslog(input,300),input);
  }
});
