import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterEventForLlm, filterMetaEventForLlm, filterText, PRIVACY_FILTER_DEFAULTS,
  invalidatePrivacyFilterCache, loadPrivacyFilterConfig,
} from './llmPrivacyFilter.js';
import type {Knex} from 'knex';
import { logVector } from '../features/logVector.js';

const enabled = {...PRIVACY_FILTER_DEFAULTS, llm_filter_enabled:true};
const config = {...enabled, filter_ipv4:false};
const prefix = "New client connected from 192.0.2.1:35432 as device-A (p4, c1, k60, u'";
const raw = prefix + "exampleName').";
const masked = prefix + "<USERNAME>').";

test('JSON credentials are masked in scoring and O2 evidence, including escaped and clipped values', () => {
  const message = JSON.stringify({password:'caseALPHA',api_key:'caseBETA',username:'caseGAMMA',
    auth_token:'part\\" caseDELTA',result:'error=-7'}).replace(/":/g,'" : ');
  for (const filter of [filterEventForLlm, filterMetaEventForLlm]) {
    const text = filter({message},enabled).message;
    assert.doesNotMatch(text,/case[A-Z]+|part/);
    assert.match(text,/error=-7/);
    assert.equal((text.match(/<API_KEY>/g)??[]).length,2);
    assert.match(text,/<USERNAME>/);
    assert.match(text,/<PASSWORD>/);
    assert.equal(filter({message},PRIVACY_FILTER_DEFAULTS).message,message);
  }
  assert.equal(filterText('password="prefix\\" tail value',enabled),'password=<PASSWORD>');
  assert.equal(filterText('{"uid":123,"result":"unavailable"}',enabled),'{"uid":<USERNAME>,"result":"unavailable"}');
  assert.equal(filterText('Bearer token',enabled),'Bearer <API_KEY>');
  const spaced = ' '.repeat(64000);
  assert.equal(filterText('detail'+spaced+'password='+spaced+'sample',enabled),
    'detail'+spaced+'password='+spaced+'<PASSWORD>');
  assert.equal(filterText('{"account":"A","uid":456,"password":"B"}',enabled),
    '{"account":<USERNAME>,"uid":<USERNAME>,"password":<PASSWORD>}');
  assert.equal(filterText('api_key : token',enabled),'api_key : <API_KEY>');
  const off={...enabled,filter_api_keys:false,filter_usernames:false,filter_passwords:false};
  assert.equal(filterText(message,off),message);
});

test('Mosquitto client and bridge login masking preserves client identity and protocol data', () => {
  for (const kind of ['client','bridge']) {
    for (const login of ["O'Neil", 'имя пользователя', 'a".b', "a').fragment", '1326500000000', '路', '']) {
      const source = ('- - 1700000000: ' + prefix + login + "').").replace('client',kind);
      const privacy = {...config, filter_phone:false};
      const result = filterText(source,privacy);
      assert.equal(result,('- - 1700000000: ' + masked).replace('client',kind));
      assert.equal(filterText(result,privacy),result);
    }
  }
  assert.equal(filterText("(p5,c0,k65535,u'sample').",config),"(p5,c0,k65535,u'<USERNAME>').");
  assert.equal(filterText("SQL u'example' and a disconnect (p4, c1, k60).",config),
    "SQL u'example' and a disconnect (p4, c1, k60).");
});

test('broker masking respects both switches and custom replacements, no raw change', () => {
  assert.equal(filterText(raw,PRIVACY_FILTER_DEFAULTS),raw);
  assert.equal(filterText(raw,{...config,filter_usernames:false}),raw);
  assert.equal(filterText(raw,{...config,custom_patterns:[{pattern:'<username>',replacement:'hidden'}]}),
    masked.replace('<USERNAME>','hidden'));
  const event = {host:'edge',message:raw,program:'mosquitto',severity:'notice'};
  const filtered = filterEventForLlm(event,enabled);
  assert.equal(filtered.message,masked.replace('192.0.2.1','<IPv4>'));
  assert.deepEqual(filterMetaEventForLlm(event,enabled),{...event,message:filtered.message});
  assert.equal(event.message,raw);
  assert.equal(logVector(filterText(prefix + "power supply failed').",config)),logVector(masked));
});

test('broker field boundaries protect clipped samples, separate clients and adjacent evidence', () => {
  const second=raw.replace('device-A','device-B').replace('exampleName','otherLogin');
  for (const sep of ['\r\n','\n','; ', ' / ']) {
    assert.equal(filterText(raw+sep+second+' alarm',config),
      masked+sep+masked.replace('device-A','device-B')+' alarm');
  }
  for (let i=prefix.length;i<raw.length;i++) {
    assert.equal(filterText(raw.slice(0,i),config),prefix+'<USERNAME>');
  }
  assert.equal(filterText(prefix+"first\nsecond').\nservice failed",config),masked+"\nservice failed");
  assert.equal(filterText(prefix+"first').tail",config),prefix+"<USERNAME>");
  assert.equal(filterText(prefix+"first\nunfinished",config),prefix+"<USERNAME>");
  assert.equal(filterText(prefix+"x".repeat(262144)+"').",config),masked);
  const row=raw+' ';
  assert.equal(filterText(row.repeat(200),config),(masked+' ').repeat(200));
});

test('a previous custom match depending on a broker name cannot expose the client', () => {
  const policy = {...config, custom_patterns:[{pattern:"as device-A .*u'exampleName'.*$",replacement:'[hidden]'}]};
  assert.equal(filterText(raw,policy),'<FILTERED>');
  assert.equal(filterText(raw,{...config,custom_patterns:[{pattern:'device-A',replacement:'edge'}]}),
    masked.replace('device-A','edge'));
});

const database = (first:()=>Promise<unknown>) => (()=>({where:()=>({first})})) as unknown as Knex;

test('an old privacy read cannot undo a newer policy or cross database handles', async () => {
  invalidatePrivacyFilterCache();
  let release!: (row:unknown)=>void;
  const old = new Promise(resolve=>{release=resolve;});
  let n=0;
  const db = database(async()=>++n===1 ? old : {value:{llm_filter_enabled:true}});
  const stale = loadPrivacyFilterConfig(db);
  const waiter = loadPrivacyFilterConfig(db);
  invalidatePrivacyFilterCache();
  const current = await loadPrivacyFilterConfig(db);
  assert.equal(current.llm_filter_enabled,true);
  release({value:{llm_filter_enabled:false}});
  assert.equal(await stale,current);
  assert.equal(await waiter,current);
  assert.equal((await loadPrivacyFilterConfig(database(async()=>undefined))).llm_filter_enabled,false);
  assert.equal(await loadPrivacyFilterConfig(db),current);
  assert.equal(n,2);
});

test('an unavailable or malformed privacy policy blocks dispatch and is retried', async () => {
  let reads=0;
  const db=database(async()=>{
    if (++reads===1) throw Error('private detail');
    return {value:{llm_filter_enabled:true}};
  });
  await assert.rejects(loadPrivacyFilterConfig(db),/^Error: Privacy settings unavailable or invalid\. Analysis deferred\.$/);
  assert.equal((await loadPrivacyFilterConfig(db)).llm_filter_enabled,true);
  for (const value of [null,'{',[],{llm_filter_enabled:'false'},{filter_usernames:null},
    {custom_patterns:[{pattern:'('}]},{custom_patterns:3}]) {
    await assert.rejects(loadPrivacyFilterConfig(database(async()=>({value}))),/Privacy settings unavailable/);
  }
});
