import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clipMetaText, metaPromptText } from './metaText.js';

test('bound redacted evidence, preserve prefix, error suffix and Unicode boundaries', () => {
  assert.equal(clipMetaText('unchanged', 512), 'unchanged');
  for (const length of [50,51,80,512,1024,10000,NaN,0]) {
    const s = clipMetaText('[ACK] 🔎' + '😀'.repeat(8209) + ' errno=28', length);
    assert.ok(s.startsWith('[ACK]'));
    assert.ok(s.endsWith(' errno=28'));
    assert.match(s, /truncated/);
    assert.equal(Buffer.from(s).toString(),s);
    assert.ok(s.length <= (Number.isNaN(length) ? 512 : length || 50));
  }
});
test('the full acknowledgment policy survives short message limits and is never attached to a live event', () => {
  const instruction = 'Previously acknowledged. Do not score or raise findings. Contact [REDACTED].';
  const text = 'A'.repeat(1024);
  for (const n of [50,128,512]) {
    const plain = metaPromptText(text, n);
    assert.equal(plain, clipMetaText(text, n));
    assert.equal(metaPromptText(text, n, instruction), '[ACK] ' + plain + ' — ' + instruction);
  }
});
test('twenty-one large records do not pass all 172k characters to the summary', () => {
  const records = Array.from({length:21},()=> 'x'.repeat(8209));
  assert.equal(records.map(x=>clipMetaText(x,512)).join('').length,10752);
  assert.equal(records[0].length,8209);
});
