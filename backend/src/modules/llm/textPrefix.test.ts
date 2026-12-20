import assert from 'node:assert/strict';
import { test } from 'node:test';
import { textPrefix } from './textPrefix.js';
import { buildChatCompletionBody } from './reasoning.js';

test('a supplementary character across the 512-unit scoring cap never becomes a lone surrogate',()=>{
  const lead='я'.repeat(511);
  const msg=lead+'📢'+'x'.repeat(81);
  assert.equal(msg.length,594);
  assert.equal(textPrefix(msg,512),lead);
  assert.equal(textPrefix(msg,513),lead+'📢');
  assert.equal(textPrefix(msg,0),'');
  assert.equal(textPrefix(msg,999),msg);
  for(let i=0;i<msg.length;i++){
    const part=textPrefix(msg,i);
    assert.ok(part.length<=i && part.length>=i-1);
    assert.equal(Buffer.from(part).toString(),part);
  }
});

test('shared chat serialization repairs stray halves, preserves ordinary Unicode and leaves inputs intact',()=>{
  const original='🚨 привет 𐐀 e\u0301 | \\ud83d | ';
  const messages=[{role:'system',content:original+'\udc00'},{role:'user',content:'\ud800'+original}];
  const body=buildChatCompletionBody({messages,model:'gpt-6-luna',reasoningEffort:'auto'});
  const data=JSON.parse(JSON.stringify(body));
  assert.equal(data.messages[0].content,original+'\ufffd');
  assert.equal(data.messages[1].content,'\ufffd'+original);
  assert.equal(messages[0].content.at(-1),'\udc00');
  assert.equal(messages[1].content.at(0),'\ud800');
});
