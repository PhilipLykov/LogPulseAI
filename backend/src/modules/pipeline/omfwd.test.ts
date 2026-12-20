import assert from 'node:assert/strict';
import test from 'node:test';
import { CRITERIA } from '../../types/index.js';
import type { MetaAnalysisResult } from '../llm/adapter.js';
import { groundReport, recoveryTarget, type Example } from './metaEvidence.js';
import { blocksForwardRecovery, readOmfwd } from './omfwd.js';

const action = "action 'action-4-builtin:omfwd'";
const pause = action + " suspended (module 'builtin:omfwd')";
const resume = action + " resumed (module 'builtin:omfwd')";
const retry = ', retry 0. There should be messages before this one giving the reason for suspension.';
const suffix = (code:number) => ' [v8.2312.0 try https://www.rsyslog.com/e/' + code + ' ]';
const stopped = pause + retry + suffix(2007);
const restored = resume + suffix(2359);
const row = (message:string, severity='warning'): Example => ({
  id:'x',program:'rsyslogd',host:'test',message,severity,count:1,acknowledged:false,
  scores:{...Object.fromEntries(CRITERIA.map(c=>[c.slug,0])),compliance_audit:0.3,operational_risk:0.2},
});

test('omfwd direct outcomes require an exact code, status, retry, module, emitter and level', () => {
  assert.deepEqual(readOmfwd(row(stopped)),{action,state:'suspended'});
  assert.deepEqual(readOmfwd(row('- - '+restored,'info')),{action,state:'resumed'});
  assert.ok(readOmfwd(row(stopped.replace('https://www.','http://').replace(' ]',']'))));
  for (const e of [row(pause),row(resume,'info'),row(stopped,'error'),row(restored),row(stopped+' '),
    row(stopped.replace('retry 0','retry 1')),row(stopped.replace('2007','2359')),row(pause+suffix(2007)),
    row(stopped.replace('action-4','custom')),row(stopped.replace('module','module2')),
    row(stopped.replace('.com/', '.com.invalid/')),row('simulated '+stopped),
    row(stopped+'\n'),row(stopped+'; queue full'),row(restored.replace('2359','2007'),'info'),
    row(resume+retry+suffix(2359),'info'),row('omfwd: remote server closed connection'),
    {...row(stopped),program:'rsyslogd[42]'},{...row(stopped),program:'audit'}]) {
    assert.equal(readOmfwd(e),undefined,e.message);
  }
});

test('only complete resumptions qualify, while unknown forwarding changes can disprove them', () => {
  for (const m of [restored,resume,'- - '+resume]) {
    assert.equal(recoveryTarget(row(m,'info')),action);
    assert.equal(blocksForwardRecovery(row(m,'info'),action),false);
  }
  for (const m of [resume+' expected',resume+'; discarding records',resume+suffix(2007),
    restored+' (simulated)',restored+'\n',resume+' [v8.2312.0 try https://example.invalid/e/2359 ]',
    'rsyslogd: '+stopped,stopped.toUpperCase(),action+' disabled',action+' lost connection',
    'omfwd: remote server closed connection']) {
    assert.equal(recoveryTarget(row(m,'info')),undefined,m);
    assert.ok(blocksForwardRecovery(row(m,'info'),action),m);
  }
  assert.equal(blocksForwardRecovery(row(stopped.replace('action-4','action-14')),action),false);
  assert.equal(recoveryTarget({...row(restored,'info'),program:'sudo'}),undefined);
});

test('only an isolated forwarding finding is corrected, including legacy audit-dominant scores', () => {
  const issue = 'rsyslog '+action+' suspended.';
  const classify = (rows:Example[], text=issue, criterion?:string, enabled=true, custom=false) => {
    const result = { findings:[{text,criterion,event_refs:rows.map((_,i)=>i+1)}],
      stillActiveFindingIndices:[] } as unknown as MetaAnalysisResult;
    groundReport(result,rows,custom,true,enabled);
    return result.findings[0]?.criterion;
  };
  const audit = 'compliance_audit';
  assert.equal(classify([row(stopped)]),'operational_risk');
  assert.equal(classify([row(stopped),row('- - '+stopped)],'rsyslog forwarding suspended.',audit),'operational_risk');
  assert.equal(classify([row(stopped)],issue,'it_security'),'it_security');
  assert.equal(classify([row(stopped)],issue,audit,false),audit);
  assert.equal(classify([row(stopped)],issue,audit,true,true),audit);
  assert.equal(classify([row(stopped)],issue+' Queue overflow and evidence lost.',audit),audit);
  assert.equal(classify([row(stopped)],issue.replace('action-4','action-3'),audit),audit);
  assert.equal(classify([...Array.from({length:20},()=>row(stopped)),row('audit records lost')],issue,audit),audit);
  for (const other of [row(stopped.replace('action-4','action-3')),row(pause),row(restored,'info'),
    row('audit records discarded'),{...row(stopped),host:'elsewhere'},{...row(stopped),program:'sudo'}]) {
    assert.equal(classify([row(stopped),other],issue,audit),audit);
  }
});
