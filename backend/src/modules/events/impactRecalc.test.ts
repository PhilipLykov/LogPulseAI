import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { closeDb, getDb } from '../../db/index.js';
import { appliedImpact, loadImpacts } from '../attention/serviceImpact.js';
import { loadCriterionImpacts } from '../attention/criterionImpact.js';
import { CRITERIA } from '../../types/index.js';
import { calculateEffectiveScore, scoredWindow } from '../pipeline/systemScore.js';
import { recalcEffectiveScores } from './recalcScores.js';

test('scheduled impact survives recalculation only while the same evidence is eligible', async t => {
  const db = getDb(), pg = new PGlite();
  const previous = process.env.LOGPULSE_SCORE_MODE;
  delete process.env.LOGPULSE_SCORE_MODE;
  db.client.pool.min = 0;
  db.client.pool.max = 1;
  db.client.acquireRawConnection = async () => ({
    query({text, values}: {text:string; values:unknown[]}, cb:(err:unknown, result?:unknown)=>void) {
      pg.query(text, values).then(r => cb(null, {
        ...r, rowCount:r.affectedRows, command:text.trim().split(/\s/)[0].toUpperCase(),
      }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => {
    if (previous === undefined) delete process.env.LOGPULSE_SCORE_MODE;
    else process.env.LOGPULSE_SCORE_MODE = previous;
    await closeDb();
    await pg.close();
  });
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text DEFAULT 'postgresql',name text,description text);
    CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid,label text,description text);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid,from_ts timestamptz,to_ts timestamptz,
      trigger text DEFAULT 'time',created_at timestamptz DEFAULT now());
    CREATE TABLE events(id uuid PRIMARY KEY,system_id uuid,log_source_id uuid,host text,source_ip text,connector_id uuid,
      service text,template_id uuid,facility text,severity text,message text,program text,timestamp timestamptz,
      received_at timestamptz,acknowledged_at timestamptz,scored_at timestamptz);
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,template_id uuid,event_timestamp timestamptz,
      acknowledged_at timestamptz,scored_at timestamptz);
    CREATE TABLE normal_behavior_templates(id uuid PRIMARY KEY,system_id uuid,program_pattern text,
      host_pattern text,pattern_regex text,enabled boolean,attention_mode text);
    CREATE TABLE event_scores(event_id text,criterion_id int,score_type text,score real,reason_codes jsonb,
      created_at timestamptz DEFAULT now(),PRIMARY KEY(event_id,criterion_id,score_type));
    CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz,impact jsonb,PRIMARY KEY(window_id,system_id,criterion_id));
    CREATE TABLE system_dependencies(system_id uuid,depends_on uuid);
    CREATE TABLE attention_policies(rule_id uuid, mode text);
  `);
  const system = randomUUID(), source = randomUUID(), window = randomUUID();
  const manual = randomUUID(), mask = randomUUID();
  const start = Date.now()-600000;
  const at = (sec:number) => new Date(start+sec*1000);
  const scope = {system_id:system,from_ts:at(0),to_ts:at(300)};
  const config = (mode:string) => db('app_config').insert({
    key:'pipeline_config',value:JSON.stringify({effective_score_mode:mode,effective_score_meta_weight:0.7}),
  }).onConflict('key').merge();
  await config('guarded');
  await db('monitored_systems').insert({id:system,name:'Archive'});
  await db('log_sources').insert({id:source,system_id:system,label:'Requests'});
  await db('windows').insert([{...scope,id:window,trigger:'time'},{...scope,id:manual,trigger:'manual'}]);
  const items = Array.from({length:8},()=>randomUUID());
  const events = items.map((item,index)=>({
    id:randomUUID(),system_id:system,log_source_id:source,host:'api-node',source_ip:'192.0.2.11',service:'assets',
    program:'gateway',severity:'error',timestamp:at(10+index*30),received_at:at(11+index*30),scored_at:at(12+index*30),
    message:'Gateway request failed http_status=503 method=GET path=/v1/assets/'+item+' reason=Internal failure detail suppressed.',
  }));
  await db('events').insert(events);
  await db('event_scores').insert(events.map(e=>({event_id:e.id,criterion_id:6,score_type:'event',score:0.45})));
  const max = Math.fround(0.45), meta = Math.fround(0.2);
  const base = Math.fround(calculateEffectiveScore(meta,max,{mode:'guarded',criterion:'operational_risk',wMeta:0.7})!);
  const original = {system_id:system,window_id:window,criterion_id:6,effective_value:base,
    meta_score:meta,max_event_score:max,updated_at:at(310)};
  await db('effective_scores').insert([original,{...original,window_id:manual},
    {...original,criterion_id:2,meta_score:0,max_event_score:0,effective_value:0}]);
  const current = () => db('effective_scores').where({system_id:system,window_id:window,criterion_id:6}).first();
  const refresh = () => recalcEffectiveScores(db,system);
  const expected = appliedImpact(base,(await loadImpacts(db,[window])).get(window));
  assert.ok(expected && expected.floor === 0.75);
  const check = async (raised:boolean) => {
    const row = await current();
    assert.deepEqual(row.impact,raised ? expected : null);
    assert.equal(Math.fround(row.max_event_score),max);
    assert.equal(Math.fround(row.meta_score),meta);
    assert.equal(Math.fround(row.effective_value),raised ? Math.fround(expected.floor) : base);
    assert.equal(await refresh(),0);
    assert.deepEqual((await current()).updated_at,row.updated_at);
  };

  await t.test('one operational row receives the same floor as publication, without altering other criteria or manual reports',async()=>{
    assert.equal(await recalcEffectiveScores(db,null),1);
    await check(true);
    assert.equal((await db('effective_scores').where({window_id:manual}).first()).impact,null);
    assert.equal((await db('effective_scores').where({criterion_id:2}).first()).effective_value,0);
  });
  await t.test('ACK removes the floor while the event peak stays unchanged and Undo restores the same evidence',async()=>{
    const ack = at(330);
    const filter = () => db('events').whereIn('id',events.slice(2).map(e=>e.id));
    await filter().update({acknowledged_at:ack});
    assert.equal(await recalcEffectiveScores(db,system,{ack:[{
      system_id:system,from:scope.from_ts.toISOString(),to:scope.to_ts.toISOString(),ackAt:ack.toISOString(),
    }]}),1);
    await check(false);
    await filter().update({acknowledged_at:null});
    assert.equal(await refresh(),1);
    await check(true);
  });
  await t.test('Ignore and expected block escalation while important allows it',async()=>{
    await db('normal_behavior_templates').insert({id:mask,system_id:system,enabled:true,
      pattern_regex:items.slice(1).join('|'),program_pattern:'^gateway$',attention_mode:'ignore'});
    assert.equal(await refresh(),1);
    await check(false);
    await db('normal_behavior_templates').where({id:mask}).update({attention_mode:'expected'});
    await check(false);
    await db('normal_behavior_templates').where({id:mask}).update({attention_mode:'important'});
    assert.equal(await refresh(),1);
    await check(true);
  });
  await t.test('a late unscored neighbour defers recalculation without changing the published proof',async()=>{
    const extra = {...events[0],id:randomUUID(),message:'ordinary',timestamp:at(240),scored_at:null};
    await db('events').insert(extra);
    let skipped = false;
    assert.equal(await recalcEffectiveScores(db,system,{onSkipped:()=>{skipped=true;}}),0);
    assert.equal(skipped,true);
    await check(true);
    await db('events').where({id:extra.id}).del();
  });
  await t.test('repeated failures of the same item lose breadth even with eight eligible scores',async()=>{
    await db('events').update({message:events[0].message});
    assert.equal(await refresh(),1);
    await check(false);
    for(const row of events) await db('events').where({id:row.id}).update({message:row.message});
    assert.equal(await refresh(),1);
    await check(true);
  });
  await t.test('blend clears a previous floor and guarded mode can reapply it',async()=>{
    await config('blend');
    assert.equal(await refresh(),1);
    await check(false);
    await config('guarded');
    assert.equal(await refresh(),1);
    await check(true);
  });
  await t.test('a stronger summary supersedes the floor without erasing the event maximum',async()=>{
    const target = () => db('effective_scores').where({criterion_id:6,window_id:window});
    await target().update({meta_score:1});
    assert.equal(await refresh(),1);
    const row = await current();
    assert.equal(row.impact,null);
    assert.equal(Math.fround(row.effective_value),Math.fround(0.7+0.3*max));
    assert.equal(await refresh(),0);
    await target().update({meta_score:meta});
    assert.equal(await refresh(),1);
    await check(true);
  });
  await t.test('a full refresh checks multiple batches but never applies the same proof to a different owner',async()=>{
    const ids = Array.from({length:13},()=>randomUUID());
    await db('windows').insert(ids.map(id=>({...scope,id})));
    await db('effective_scores').insert(ids.map(id=>({...original,window_id:id})));
    const other = randomUUID(), otherWindow = randomUUID();
    await db('monitored_systems').insert({id:other,name:'Other'});
    await db('windows').insert({...scope,id:otherWindow,system_id:other});
    await db('effective_scores').insert({...original,window_id:otherWindow,system_id:other,max_event_score:0,
      effective_value:Math.fround(0.7*meta)});
    assert.equal(await recalcEffectiveScores(db,null),ids.length);
    const rows = await db('effective_scores').whereIn('window_id',ids);
    assert.equal(rows.length,ids.length);
    for(const row of rows) assert.deepEqual(row.impact,expected);
    assert.equal((await db('effective_scores').where({window_id:otherWindow}).first()).impact,null);
    assert.equal(await recalcEffectiveScores(db,null),0);
  });
  await t.test('multiple axes in one window keep their own proofs, peaks and eligibility',async()=>{
    const owner = randomUUID(), logSource = randomUUID(), w = randomUUID();
    const axes = CRITERIA.map(c=>c.id);
    const peak = (axis:number) => Math.fround(axis===6 ? 0.45 : 0.67);
    const baseline = (axis:number) => Math.fround(0.7*meta+0.3*peak(axis));
    await db('monitored_systems').insert({id:owner,name:'Ledger'});
    await db('log_sources').insert({id:logSource,system_id:owner,label:'Publishing'});
    await db('windows').insert({id:w,system_id:owner,from_ts:at(-600),to_ts:at(-480)});
    const inputs = Array.from({length:5},(_,i)=>({
      id:randomUUID(),system_id:owner,log_source_id:logSource,host:'publisher',source_ip:'192.0.2.30',
      service:'ledger',program:'publisher',severity:'error',timestamp:at(-590+25*i),
      received_at:at(-589+25*i),scored_at:at(-588+25*i),
      message:JSON.stringify({operation:'publish',target:'ledger',request_id:'t-'+i,object_id:'order-'+i,outcome:'failed'}),
    }));
    await db('events').insert(inputs);
    await db('event_scores').insert(inputs.flatMap(e=>axes.map(axis=>({
      event_id:e.id,criterion_id:axis,score_type:'event',score:peak(axis),
    }))));
    await db('effective_scores').insert(axes.map(axis=>({
      system_id:owner,window_id:w,criterion_id:axis,meta_score:meta,
      max_event_score:peak(axis),effective_value:baseline(axis),updated_at:at(-400),
    })));
    const proofs = (await loadCriterionImpacts(db,[w])).get(w);
    assert.ok(proofs);
    for(const axis of axes.slice(0,5)) {
      assert.equal(proofs.get(axis)?.kind,'criterion');
      assert.equal(proofs.get(axis)?.axis,axis);
    }
    const service = (await loadImpacts(db,[w])).get(w);
    assert.ok(service);
    const published = new Map(CRITERIA.map(({id,slug})=>[id,scoredWindow(meta,peak(id),{
      mode:'guarded',criterion:slug,wMeta:0.7,impactColumn:true,impact:service,criterionImpacts:proofs,
    })]));
    const read = () => db('effective_scores').where({system_id:owner,window_id:w}).orderBy('criterion_id');
    const run = () => recalcEffectiveScores(db,owner);
    const compare = async (eligible:number[]) => {
      const rows = await read();
      assert.equal(rows.length,axes.length);
      for(const row of rows) {
        const axis = Number(row.criterion_id);
        const initial = published.get(axis)!;
        assert.equal(initial.impact?.floor,0.70);
        assert.deepEqual(row.impact,eligible.includes(axis) ? initial.impact : null);
        assert.equal(Math.fround(row.effective_value),eligible.includes(axis) ? Math.fround(initial.effective_value) : baseline(axis));
        assert.equal(Math.fround(row.max_event_score),peak(axis));
        assert.equal(Math.fround(row.meta_score),meta);
      }
      assert.equal(await run(),0);
      assert.deepEqual(await read(),rows);
    };
    assert.equal(await run(),6);
    await compare(axes);

    // Only two qualifying performance samples remain. Their peak has not
    // changed and the same events still corroborate the other five axes.
    const performance = () => db('event_scores').where({criterion_id:2}).whereIn('event_id',inputs.slice(2).map(e=>e.id));
    await performance().update({score:0.49});
    assert.equal(await run(),1);
    await compare([1,3,4,5,6]);
    await performance().update({score:peak(2)});
    assert.equal(await run(),1);
    await compare(axes);

    // All six SQL prefilters still pass. Identical reports of one failed
    // request are insufficient to keep any previously established proof.
    await db('events').where({system_id:owner}).update({message:inputs[0].message});
    assert.equal(await run(),6);
    await compare([]);
    for (const e of inputs) await db('events').where({id:e.id}).update({message:e.message});
    assert.equal(await run(),6);
    await compare(axes);

    // A recorded success can have no stored score. The five criterion
    // classifiers must still see it, and the operational rate changes.
    const success = {...inputs[0],id:randomUUID(),timestamp:at(-485),received_at:at(-484),scored_at:at(-483),
      message:JSON.stringify({operation:'publish',target:'ledger',request_id:'t-9',object_id:'order-9',outcome:'success'})};
    await db('events').insert(success);
    assert.equal(await run(),6);
    const mixed = await read();
    for (const row of mixed.slice(0,5)) {
      assert.equal(row.impact,null);
      assert.equal(Math.fround(row.effective_value),baseline(row.criterion_id));
    }
    assert.equal(mixed[5].impact.successes,1);
    assert.equal(mixed[5].impact.rate,5/6);
    assert.equal(await run(),0);
    await db('events').where({id:success.id}).del();
    assert.equal(await run(),6);
    await compare(axes);

    // Four items still corroborate the other axes. Failure prediction
    // requires five distinct items when no explicit measurement is present.
    const last = () => db('events').where({id:inputs[4].id});
    await last().update({acknowledged_at:at(-380)});
    assert.equal(await run(),6);
    for (const row of await read()) {
      if (row.criterion_id===3) {
        assert.equal(row.impact,null);
        assert.equal(Math.fround(row.effective_value),baseline(3));
      } else {
        assert.equal(row.impact.subjects,4);
        assert.ok(!row.impact.refs.includes(inputs[4].id));
        assert.equal(Math.fround(row.effective_value),Math.fround(0.65));
      }
    }
    assert.equal(await run(),0);
    await last().update({acknowledged_at:null});
    assert.equal(await run(),6);
    await compare(axes);

    const subset = () => db('events').whereIn('id',inputs.slice(2).map(e=>e.id));
    await subset().update({acknowledged_at:at(-380)});
    assert.equal(await run(),6);
    await compare([]);
    await subset().update({acknowledged_at:null});
    assert.equal(await run(),6);
    await compare(axes);

    const rule = randomUUID();
    await db('normal_behavior_templates').insert({id:rule,system_id:owner,enabled:true,
      pattern_regex:'order-[234]',program_pattern:'^publisher$',attention_mode:'ignore'});
    assert.equal(await run(),6);
    await compare([]);
    await db('normal_behavior_templates').where({id:rule}).update({enabled:false});
    assert.equal(await run(),6);
    await compare(axes);

    // A strong independent model result needs no extra floor. Clear the
    // old explanation only on the axis whose underlying score changed.
    const audit = () => db('effective_scores').where({window_id:w,criterion_id:5});
    await audit().update({meta_score:1});
    assert.equal(await run(),1);
    const stronger = await audit().first();
    assert.equal(stronger.impact,null);
    assert.equal(Math.fround(stronger.effective_value),Math.fround(0.7+0.3*peak(5)));
    await audit().update({meta_score:meta});
    assert.equal(await run(),1);
    await compare(axes);
    await config('blend');
    assert.equal(await run(),6);
    await compare([]);
    await config('guarded');
    assert.equal(await run(),6);
    await compare(axes);
  });
});
