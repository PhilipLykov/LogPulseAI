import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupTemplateEvents } from './dedup.js';
import { grpcSuccessTemplate } from './grpcTemplate.js';

const fields = [
  '"grpc_service":"service.Example"', '"grpc_method":"List"', '"grpc_type":"server_stream"',
  '"request_id":"18d3ef13-680c-4fe7-8d4a-82c8340206c0"', '"grpc_code":0',
  '"request.dispatch_throttled":false', '"request.datastore_throttled":false',
  '"query_duration_ms":"3"', '"peer.address":"192.0.2.1"',
  '"raw_request":{"user":"alice","resource":"foo,{}","actions":["see","list"]}',
  '"raw_response":{"object":"one"}','"raw_response":{"object":"two"}',
];
const line = (parts = fields) => 'INFO\tcall\t{' + parts.join(', ') + '}';
const event = {id:'a',system_id:'s',host:'host',log_source_id:'src',program:'app',
  source_ip:'192.0.2.4',message:line(),severity:null};
const other = {...event,id:'b',message:line([...fields.slice(2), ...fields.slice(0,2)]).replace('18d3ef13','28d3ef13')};

test('gRPC order and per-call UUID can vary without losing evidence or original event IDs', () => {
  assert.ok(grpcSuccessTemplate(event.message));
  assert.equal(grpcSuccessTemplate(event.message),grpcSuccessTemplate(other.message));
  const groups = groupTemplateEvents([event,other],false,true);
  assert.equal(groups.length,1);
  assert.deepEqual(groups[0].events,[event,other]);
  assert.equal(groupTemplateEvents([event,other]).length,2);
  assert.equal(groupTemplateEvents([event,other],false,true,new Set(['s'])).length,2);
  for (const key of ['system_id','log_source_id','host','program','source_ip','severity','facility','service']) {
    assert.equal(groupTemplateEvents([event,{...other,[key]:'different'}],false,true).length,2,key);
  }
});

test('preserve all streamed results, exact numbers, permissions, errors and resource identity', () => {
  const base=grpcSuccessTemplate(event.message);
  assert.ok(base?.includes('"one"') && base.includes('"two"'));
  for (const change of [
    line([...fields.slice(0,-2),fields.at(-1)!,fields.at(-2)!]),
    line(fields.slice(0,-1)),line(fields.slice(0,-2)),
    line().replace('"one"','"denied"'),line().replace('alice','bob'),
    line().replace('"3"','"4"'),line().replace('192.0.2.1','192.0.2.2'),
    line().replace('foo','bar'),line().replace('"List"','"Delete"'),
    line([...fields,'"error":"unavailable"']),line([...fields,'"allowed":false']),
    line().replace('call','close'),
  ]) assert.equal(groupTemplateEvents([event,{...other,message:change}],false,true).length,2);
  assert.notEqual(grpcSuccessTemplate(line([...fields,'"value":9007199254740992'])),
    grpcSuccessTemplate(line([...fields,'"value":9007199254740993'])));
  for (const invalid of [
    'ERROR'+line().slice(4),line().replace('code":0','code":7'),line().replace('false','true'),
    line([...fields,fields[3]]),line([...fields,'"grpc_code":0']),line().slice(0,-2),
    line().replace('foo','\\u0000'),line().replace('18d3ef13','invalid'),
    line([...fields,'"extra":"'+'x'.repeat(8192)+'"']),
  ]) assert.equal(grpcSuccessTemplate(invalid),undefined);
});
