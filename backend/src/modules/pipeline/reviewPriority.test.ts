import test from 'node:test';
import assert from 'node:assert/strict';
import { prioritizeGroups, reviewPriority } from './reviewPriority.js';
import { liveBatchDeadline, mixByAge } from './scoringJob.js';

test('priority can override a low label without deriving a score or trusting recovery examples', () => {
  for (const message of ['quorum lost','data corruption detected','сервис недоступен','all workers unavailable']) {
    assert.equal(reviewPriority({severity:'info',message}),2);
  }
  for (const message of ['dry run: quorum lost','recovered from fatal error','no data loss detected',
    '0 errors, service restored','example: service unavailable','no security violation']) {
    assert.equal(reviewPriority({severity:'error',message}),0,message);
  }
  assert.equal(reviewPriority({severity:'alert',message:'\uFFFD␀'.repeat(36)}),0);
  assert.equal(reviewPriority({severity:'critical',message:'sensor 4'}),2);
  assert.equal(reviewPriority({severity:'error',message:'Passed: 25, Failed: 0'}),0);
  assert.equal(reviewPriority({severity:'error',message:'Failed: 2, Passed: 25'}),1);
  assert.equal(reviewPriority({severity:'error',message:'Test run successful but quorum lost'}),2);
  assert.equal(reviewPriority({severity:'info',message:'fault: ' + '�'.repeat(16) + ' quorum lost'}),2);
  assert.equal(reviewPriority({severity:'error',message:'Test run successful.'}),0);
  assert.equal(reviewPriority({severity:'error',message:'Test run successful. Publishing artifacts failed.'}),1);
  assert.equal(reviewPriority({severity:'error',message:'Passed: 32, Failed: 0, export failed'}),1);
  assert.equal(reviewPriority({severity:'emergency'}),2);
  assert.equal(reviewPriority({message:'no output'}),0);
  assert.equal(reviewPriority({severity:'error',message:'operation failed'}),1);
  const now=Date.now();
  const event={severity:'notice',message:'cluster offline',timestamp:new Date(now).toISOString(),received_at:new Date(now)};
  assert.equal(liveBatchDeadline([{eventIds:['1']}],new Map([['1',event]]),40,now),now);
});

test('strongest sibling, ordinary turns, history and overdue capacity survive a flood', () => {
  const rows=Array.from({length:120},(_,i)=>({eventIds:[String(i)]}));
  rows[39].eventIds.push('danger');
  const priority=(id:string)=>id==='danger'?2 as const:Number(id)>8?1 as const:0 as const;
  const order=prioritizeGroups(rows,priority);
  assert.equal(order[0],rows[39]);
  assert.equal(order[1],rows[0]);
  assert.equal(order[3],rows[1]);
  assert.equal(order.length,rows.length);
  assert.equal(new Set(order).size,rows.length);
  const now=Date.now();
  const result=mixByAge(rows,id=>id==='danger'||Number(id)<60?now:Number(id)<90?now-1800000:now-7200000,
    now,new Date(now-3600000).toISOString(),priority);
  assert.equal(result[0],rows[39]);
  assert.equal(result[1],rows[0]);
  assert.equal(result[3],rows[90]);
  assert.equal(result[7],rows[60]);
  assert.equal(new Set(result).size,rows.length);
  assert.equal(result.length,rows.length);
});
