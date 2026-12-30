import test from 'node:test';
import assert from 'node:assert/strict';
import { groupTemplateEvents } from './dedup.js';
import { undecodableOutput, OUTPUT_NOTICE } from './outputQuality.js';
import { filterEventForLlm, filterMetaEventForLlm, PRIVACY_FILTER_DEFAULTS } from '../llm/llmPrivacyFilter.js';

const bytes = '��\u0003�F!␀�1'.repeat(7);
const event = {id:'1',system_id:'s',log_source_id:'src',program:'batch',host:'sender',
  timestamp:'2026-01-01T00:00:01.000Z',message:bytes,severity:null};
const second = {...event, id:'2',message:bytes+'?!',timestamp:'2026-01-01T00:00:54.000Z'};

test('corrupt output is quality evidence within one source-minute, not removal or recovery', () => {
  assert.ok(undecodableOutput(bytes));
  const grouped = groupTemplateEvents([event,second],false,true);
  assert.equal(grouped.length,1);
  assert.equal(grouped[0].templateText,OUTPUT_NOTICE);
  assert.deepEqual(grouped[0].events,[event,second]);
  for (const [k,v] of Object.entries({system_id:'another', log_source_id:'2',host:'sender-2',program:'other',
    severity:'info',timestamp:'2026-01-01T00:01:01.000Z',facility:'user',source_ip:'192.0.2.7'})) {
    assert.equal(groupTemplateEvents([event,{...second,[k]:v}],false,true).length,2,k);
  }
  for (const options of [{severity:'error'},{timestamp:undefined},{log_source_id:null},{connector_id:'external'}]) {
    assert.equal(groupTemplateEvents([{...event,...options},{...second,...options}],false,true).length,2);
  }
  assert.equal(groupTemplateEvents([event,second]).length,2);
  assert.equal(groupTemplateEvents([event,second],false,true,new Set(['s'])).length,2);
  for (const enabled of [true,false]) {
    const cfg={...PRIVACY_FILTER_DEFAULTS,llm_filter_enabled:enabled};
    const sample={message:bytes,severity:'warning',host:'sender'};
    assert.equal(filterEventForLlm(sample,cfg).message,OUTPUT_NOTICE);
    assert.equal(filterMetaEventForLlm(sample,cfg).message,OUTPUT_NOTICE);
    assert.equal(filterMetaEventForLlm(sample,cfg).severity,'warning');
    assert.equal(sample.message,bytes);
  }
});

test('NUL alone, replacement chars, readable outcomes, metrics and errors still reach analysis', () => {
  for (const value of ['␀'.repeat(100), '�'.repeat(100), 'reported ␀', '8\x00b','正常运行',
    ...['failed','ошибка','recovered','ERR','OK','HTTP 503','OOM','拒绝访问','123','disk full'].map(x=>bytes+' '+x+' '+bytes)]) {
    assert.equal(undecodableOutput(value),false);
    assert.equal(filterMetaEventForLlm({message:value},{...PRIVACY_FILTER_DEFAULTS,llm_filter_enabled:false}).message,value);
  }
});