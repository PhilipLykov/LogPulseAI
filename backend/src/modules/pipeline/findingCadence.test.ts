import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCadence, MAX_FRESH_MS, MINUTE, usableCadence } from './findingCadence.js';
import { lifecycle, type Observation } from './findingLifecycle.js';

const at=Date.UTC(2026,11,23,3);
const hour=60*MINUTE;
const history=(spacing:number,n=9)=>Array.from({length:n},(_,i)=>at-i*spacing);
const observed=new Date(at).toISOString();
const o:Observation={version:1,checked_at:observed,observed_at:observed,
  window_end:observed,basis:'repeat',event_ids:['10000000-0000-4000-8000-000000000001']};

test('frequent probes, hourly and daily schedules yield different time limits',()=>{
  for (const [gap,count,want] of [[MINUTE,40,10*MINUTE],[15*MINUTE,9,23*MINUTE],
    [hour,10,90*MINUTE],[24*hour,7,MAX_FRESH_MS],[24*hour+10_000,7,MAX_FRESH_MS]]) {
    const times=history(gap,count);
    const c=estimateCadence(times,at)!;
    assert.equal(c.fresh_ms,want);
    const row={status:'open',observation:{...o,cadence:c}};
    assert.equal(lifecycle(row,at+want).state,'active');
    assert.equal(lifecycle(row,at+want+1).state,'unconfirmed');
    assert.equal(lifecycle(row,at+168*hour).state,'archived');
    assert.match(lifecycle(row,at+1).reason,/Typical interval/);
    assert.equal(lifecycle({...row,status:'acknowledged'},at+want+1).state,'unconfirmed');
  }
});
test('retry bursts, disorder and duplicate timestamps do not invent cycles',()=>{
  const times=history(hour);
  const shuffled=times.flatMap(t=>[t-3000,t,t-2000,t,t-1000]).reverse();
  assert.deepEqual(estimateCadence(shuffled,at),estimateCadence(times,at));
  for(const input of [history(1000,500),history(hour,6),history(MINUTE,10),history(25*hour),
    [at+500,...times],history(20000,120),times.slice(1),[],history(0,50)])
    assert.equal(estimateCadence(input,at),undefined);
});
test('prior observations predict the two most recent gaps without training on them',()=>{
  const regular=history(hour,12);
  regular[6]+=5*MINUTE;
  assert.equal(estimateCadence(regular,at)?.period_ms,hour);
  for(const index of [0,1,2]) {
    const changed=regular.slice();
    changed[index]-=25*MINUTE;
    assert.equal(estimateCadence(changed,changed[0]),undefined);
  }
  assert.equal(estimateCadence(history(hour,12).map((t,i)=>i%2?t-25*MINUTE:t),at),undefined);
});
test('a stale or malformed profile cannot extend the validity of evidence',()=>{
  const c=estimateCadence(history(hour),at)!;
  for (const bad of [{period_ms:NaN},{fresh_ms:37*hour},{through:'missing'},{observations:6},{fresh_ms:20*hour}]) {
    const cadence={...c,...bad};
    assert.equal(usableCadence(cadence,at),undefined);
    assert.equal(lifecycle({status:'open',observation:{...o,cadence}},at+31*MINUTE).state,'unconfirmed');
  }
  for (const basis of ['excluded','shared','pending','ambiguous','external','missing']) {
    assert.equal(lifecycle({status:'open',observation:{...o,basis,cadence:c}},at+1000).state,'unconfirmed');
  }
});
