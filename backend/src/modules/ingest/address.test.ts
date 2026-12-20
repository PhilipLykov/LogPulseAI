import test from 'node:test';
import assert from 'node:assert/strict';
import type { Knex } from 'knex';
import { cleanTransportAddress, computeNormalizedHash, normalizeEntry } from './normalize.js';
import { matchSource, invalidateSourceCache } from './sourceMatch.js';
import { reassembleMultilineEntries } from './multiline.js';

const event = {message:'authentication failure',timestamp:'2026-12-19T22:43:11Z',program:'sshd'};
test('bare IPv6 retains its final segment and bracketed ports do not split deliveries',()=>{
  const key = (source_ip:string)=>computeNormalizedHash(normalizeEntry({...event,source_ip})!);
  for (const ip of ['::1','2001:db8::13','2001:0:0:0:0:0:0:1','::ffff:192.0.2.51','fe80::1%eth0']) {
    assert.equal(cleanTransportAddress(ip),ip);
    assert.equal(cleanTransportAddress('tcp://['+ip+']:514'),ip);
    assert.equal(key(ip),key('udp://['+ip+']:5514'));
    assert.equal(normalizeEntry({...event,host:ip,source_ip:'192.0.2.2'})!.host,ip);
  }
  assert.notEqual(key('2001:db8::13'),key('2001:db8::14'));
  assert.equal(cleanTransportAddress('tcp://192.0.2.20:514'),'192.0.2.20');
  assert.equal(cleanTransportAddress('unix:///run/syslog'),undefined);
  assert.equal(cleanTransportAddress('[::1]ignored'),undefined);
});

test('lookup distinguishes loopback from a peer, accepts alternate spellings and preserves regexes',async t=>{
  invalidateSourceCache();
  t.after(()=>invalidateSourceCache());
  const db=(()=>({join(){return this;},where(){return this;},orderBy(){return this;},select:async()=>[
    {id:'a',system_id:'loop',selector:{source_ip:'::1'}},
    {id:'b',system_id:'edge',selector:{source_ip:'^2001:db8::1$'}},
    {id:'c',system_id:'other',selector:{source_ip:'^2001:db8:.*$'}},
    {id:'d',system_id:'v4',selector:{source_ip:'^192\\.0\\.2\\.51$'}},
  ]})) as unknown as Knex;
  const get = async (source_ip:string)=>(await matchSource(db,normalizeEntry({...event,source_ip})!))?.system_id;
  assert.equal(await get('::1'),'loop');
  assert.equal(await get('udp://[2001:db8::1]:514'),'edge');
  assert.equal(await get('2001:0DB8:0000:0000:0000:0000:0000:0001'),'edge');
  assert.equal(await get('2001:db8::2'),'other');
  assert.equal(await get('fe80::1'),undefined);
  assert.equal(await get('udp://192.0.2.51:514'),'v4');
});

test('a selector reload after invalidation also refreshes requests already awaiting the old query',async t=>{
  invalidateSourceCache();
  t.after(()=>invalidateSourceCache());
  let release!:(rows:unknown[])=>void;
  const pending=new Promise<unknown[]>(done=>{ release=done; });
  let reads=0;
  const source=(id:string)=>({id,system_id:id,selector:{source_ip:'192.0.2.1'}});
  const db=(()=>({join(){return this;},where(){return this;},orderBy(){return this;},
    select:()=>++reads===1?pending:Promise.resolve([source('current')])})) as unknown as Knex;
  const lookup=async(ip='192.0.2.1')=>(await matchSource(db,normalizeEntry({...event,source_ip:ip})!))?.system_id;
  const first=lookup(), second=lookup();
  invalidateSourceCache();
  const third=lookup();
  release([source('removed')]);
  assert.deepEqual(await Promise.all([first,second,third]),['current','current','current']);
  assert.equal(await lookup('192.0.2.10'),undefined);
  assert.equal(reads,2);
});

test('preprocessing chooses the matching source profile before grouping stack traces',()=>{
  const head={...event,source_ip:'udp://[2001:db8::1]:514',host:'device'};
  const lines=[head,{...head,message:'    at handler.ts:30'}];
  assert.equal(reassembleMultilineEntries(lines,[],false).length,1);
  assert.equal(reassembleMultilineEntries(lines,[{
    source_id:'exact',selector:{source_ip:'^2001:db8::1$'},parse_profile:null,multiline_mode:'none'
  }],false).length,2);
});
