import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { exitStatus, priorUnitFailure, verifiedUnitRefs } from './unitRecurrence.js';
import { jaccardSimilarity } from './findingDedup.js';

test('a new scheduled unit failure after verified recovery uses causal evidence instead of prose', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { await closeDb(); await pg.close(); });
  let calls = 0;
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      calls++;
      pg.query(text,values).then((r:any) => cb(null, { ...r,command:'SELECT',rowCount:r.rows.length }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  const [system, old, healthy, latest, pastMeta, goodMeta] = Array.from({length:6},()=>randomUUID());
  const unit = 'mail-worker@team7.service';
  const prior = {id:randomUUID(), text:unit+' failed with status 1. No later success.', criterion_slug:'operational_risk'};
  const text = unit+' reports an exit-code error in outbound delivery.';
  assert.equal(jaccardSimilarity(prior.text,text),0);
  await pg.exec(`
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid,from_ts timestamptz,to_ts timestamptz,trigger text);
    INSERT INTO windows VALUES
      ('${old}','${system}','2026-01-01 00:00','2026-01-01 00:05','time'),
      ('${healthy}','${system}','2026-01-01 00:05','2026-01-01 00:10','time'),
      ('${latest}','${system}','2026-01-01 00:10','2026-01-01 00:15','time');
    CREATE TABLE meta_results(id uuid PRIMARY KEY,window_id uuid);
    INSERT INTO meta_results VALUES ('${pastMeta}','${old}'), ('${goodMeta}','${healthy}');
    CREATE TABLE findings(id uuid PRIMARY KEY, system_id uuid,status text, text text, criterion_slug text,
      meta_result_id uuid,resolved_by_meta_id uuid,resolved_at timestamptz,key_event_ids jsonb,resolution_evidence text);
    CREATE TABLE event_scores(event_id text,criterion_id int,score_type text,score real,reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE events(id uuid PRIMARY KEY,system_id uuid,host text,source_ip text,log_source_id uuid,message text,
      severity text,program text,timestamp timestamptz,acknowledged_at timestamptz,scored_at timestamptz,template_id uuid);
  `);
  const origin = {system_id:system,host:'local',source_ip:'192.0.2.1',log_source_id:randomUUID(),scored_at:new Date()};
  const failure = (timestamp:string) => [
    unit+": Failed with result 'exit-code'.",
    unit+': Main process exited, code=exited, status=1/FAILURE',
    'Failed to start '+unit+' - Deliver mail.',
    'BlockingIOError',
  ].map((message,i)=>({...origin,id:randomUUID(),timestamp,message,program:i<3?'systemd':'worker',
    severity:i<3?'error':'info'}));
  const priorEvents = failure('2026-01-01T00:01:00Z');
  const current = failure('2026-01-01T00:11:00Z');
  const ok = {...origin,id:randomUUID(),timestamp:'2026-01-01T00:06:00Z',message:'Finished '+unit+' - Deliver mail.',
    severity:'info',program:'systemd'};
  await db('events').insert([...priorEvents,ok,...current]);
  await db('findings').insert({id:prior.id,text:prior.text,system_id:system,status:'resolved',criterion_slug:prior.criterion_slug,
    meta_result_id:pastMeta,resolved_by_meta_id:goodMeta,resolved_at:'2026-01-01T00:06:40Z',
    key_event_ids:JSON.stringify(priorEvents.map(r=>r.id)),resolution_evidence:JSON.stringify({event_ids:[ok.id]})});
  const evidence=current.map(r=>({...r,count:1,acknowledged:false,scores:{}}));
  const check=()=>priorUnitFailure(db,system,latest,text,evidence,[prior]);
  calls=0;
  assert.equal(await check(),prior);
  assert.equal(calls,2);
  assert.equal(await priorUnitFailure(db,system,latest,text,[evidence[3]],[prior]),undefined);
  for (const row of evidence.slice(0,3)) {
    assert.equal(await priorUnitFailure(db,system,latest,text,[row],[prior]),null);
  }
  assert.equal(await priorUnitFailure(db,system,latest,text,[{...evidence[2],program:'systemd[1]'}],[prior]),null);
  assert.equal(await priorUnitFailure(db,system,latest,text,evidence,[{...prior,criterion_slug:'anomaly'}]),null);
  assert.equal(await priorUnitFailure(db,system,latest,text,evidence.slice(0,2),[prior]),null);
  assert.equal(await priorUnitFailure(db,system,latest,text+' also misc.service',evidence,[prior]),null);
  assert.equal(await priorUnitFailure(db,system,latest,text,evidence.map(x=>({...x,count:2})),[prior]),null);
  for (const change of [
    ['events',priorEvents[0].id,{host:'another'}],
    ['events',priorEvents[1].id,{message:unit+': Main process exited, code=exited, status=2/FAILURE'}],
    ['events',priorEvents[2].id,{message:'Failed to start mail-worker@team8.service.'}],
    ['events',priorEvents[2].id,{message:'Failed to start '+unit+' - Delete cache.'}],
    ['events',current[2].id,{message:'Failed to start '+unit+' - Delete cache.'}],
    ['events',ok.id,{message:'Finished '+unit+' - Delete cache.'}],
    ['events',priorEvents[3].id,{log_source_id:randomUUID()}],
    ['events',current[3].id,{source_ip:'192.0.2.2'}],
    ['events',current[3].id,{severity:'critical'}],
    ['events',current[3].id,{message:'Finished '+unit+'.'}],
    ['events',current[0].id,{timestamp:'2026-01-01T00:11:01Z'}],
    ['events',current[1].id,{scored_at:null}],
    ['events',current[2].id,{acknowledged_at:new Date()}],
    ['events',ok.id,{timestamp:'2026-01-01T00:10:00Z'}],
    ['events',ok.id,{message:'Started '+unit+'.'}],
    ['events',ok.id,{message:'Finished '+unit+' - test.'}],
    ['windows',healthy,{trigger:'manual'}],
    ['windows',latest,{system_id:randomUUID()}],
    ['windows',old,{to_ts:'2026-01-01T00:05:00.000001Z'}],
    ['findings',prior.id,{resolution_evidence:'previous format'}],
    ['findings',prior.id,{resolved_by_meta_id:null}],
    ['findings',prior.id,{status:'acknowledged'}],
  ] as const) {
    const [table,id,patch]=change;
    await pg.exec('BEGIN');
    try {
      await db(table).where({id}).update(patch);
      assert.equal(await check(),null,table+' '+Object.keys(patch));
    } finally { await pg.exec('ROLLBACK'); }
  }
  assert.equal(await check(),prior);

  const template_id = randomUUID();
  const completed = (timestamp:string) => ({...ok, template_id, timestamp, id:randomUUID()});
  const a = completed('2026-01-01T00:00:12Z'), b = completed('2026-01-01T00:00:41Z');
  const c = completed('2026-01-01T00:10:12Z'), d = completed('2026-01-01T00:10:41Z');
  const cited = {...c, lastTimestamp:d.timestamp, count:2, acknowledged:false, scores:{}};
  const mixed = (sample=cited) => priorUnitFailure(db,system,latest,text,[sample,...evidence],[prior]);
  const citePast = async (...extra:string[]) => db('findings').where({id:prior.id})
    .update({key_event_ids:JSON.stringify([...priorEvents.map(r=>r.id),...extra])});
  await db('events').insert([a,b,c,d]);
  await t.test('00:40:43 and 00:43:00 both precede the 00:45:01 failure regardless of citation order', async () => {
    await pg.exec('BEGIN');
    try {
      await db('windows').where({id:latest}).update({from_ts:'2026-01-01T00:40:10Z',to_ts:'2026-01-01T00:45:10Z'});
      const failAt = '2026-01-01T00:45:01Z';
      const start = '2026-01-01T00:40:43Z';
      await db('events').whereIn('id',current.map(r=>r.id)).update({timestamp:failAt});
      await db('events').where({id:c.id}).update({timestamp:start});
      const episode = evidence.map(r=>({...r,timestamp:failAt,lastTimestamp:failAt}));
      for (const lastTimestamp of ['2026-01-01T00:43:00Z',failAt,'2026-01-01T00:45:02Z']) {
        await db('events').where({id:d.id}).update({timestamp:lastTimestamp});
        const group = {...cited,timestamp:start,lastTimestamp};
        assert.equal(await priorUnitFailure(db,system,latest,text,[...episode,group],[prior]),
          lastTimestamp<failAt ? prior : null);
      }
    } finally { await pg.exec('ROLLBACK'); }
  });
  await t.test('one earlier group on either or both cards, with no relaxation of recovery', async () => {
    calls=0;
    assert.equal(await mixed(),prior);
    assert.equal(calls,2);
    const refs=[1,2,3,4,5], representatives=[cited,...evidence];
    const summary=new Set([evidence[0].id]);
    assert.deepEqual(verifiedUnitRefs(refs,representatives,summary),[2,3,4,5]);
    assert.deepEqual([...summary],[evidence[0].id,cited.id]);
    const full=new Set(Array.from({length:26},()=>randomUUID()));
    assert.deepEqual(verifiedUnitRefs(refs,representatives,full),refs);
    assert.equal(full.size,26);
    // PgEventSource maps a missing program to undefined on a companion row.
    await db('events').where({id:current[3].id}).update({program:null});
    assert.equal(await priorUnitFailure(db,system,latest,text,
      [cited,...evidence.slice(0,3),{...evidence[3],program:undefined}],[prior]),prior);
    await db('events').where({id:current[3].id}).update({program:current[3].program});
    await citePast(a.id);
    assert.equal(await check(),prior);
    assert.equal(await mixed(),prior);
    const plain = [...current,c].map(r=>({...r,at:r.timestamp}));
    assert.equal(exitStatus(unit,plain),undefined);
    assert.equal(exitStatus(unit,plain.slice(0,4)),'1/FAILURE');
    await citePast(a.id,b.id);
    assert.equal(await mixed(),null);
    await citePast(a.id);
    await db('events').where({id:d.id}).del();
    assert.equal(await mixed(),null);
    assert.equal(await mixed({...cited,count:1,lastTimestamp:c.timestamp}),prior);
    await db('events').insert(d);
  });
  await t.test('the current representative, description, count and last time must be complete and current', async () => {
    for (const patch of [
      {lastTimestamp:''}, {lastTimestamp:c.timestamp}, {lastTimestamp:current[0].timestamp},
      {timestamp:''}, {timestamp:d.timestamp}, {count:1}, {count:3}, {acknowledged:true},
      {host:'other'}, {message:'Finished '+unit+' - Other.'}, {program:'other'}, {severity:'notice'},
    ]) assert.equal(await mixed({...cited,...patch}),null,JSON.stringify(patch));
    for (const timestamp of ['',c.timestamp,d.timestamp]) {
      const inconsistent = evidence.map(r=>({...r,timestamp}));
      assert.equal(await priorUnitFailure(db,system,latest,text,[cited,...inconsistent],[prior]),null);
    }
    assert.equal(await priorUnitFailure(db,system,latest,text,
      [...evidence,{...cited,count:1,lastTimestamp:c.timestamp},{...cited,...d,count:1}],[prior]),null);
  });
  await t.test('an earlier group cannot hide another origin, later success, ACK or missing evidence', async () => {
    for (const [id,patch] of [
      [a.id,{host:'other'}], [b.id,{source_ip:'192.0.2.4'}], [c.id,{log_source_id:randomUUID()}],
      [d.id,{host:'other'}], [d.id,{template_id:randomUUID()}], [c.id,{template_id:null}],
      [b.id,{timestamp:priorEvents[0].timestamp}], [b.id,{timestamp:'2026-01-01T00:01:00.000001Z'}],
      [d.id,{timestamp:current[0].timestamp}], [c.id,{timestamp:'2026-01-01T00:11:01Z'}],
      [a.id,{acknowledged_at:new Date()}], [b.id,{acknowledged_at:new Date()}],
      [d.id,{acknowledged_at:new Date()}], [c.id,{acknowledged_at:new Date()}],
      [b.id,{scored_at:null}], [d.id,{scored_at:null}], [d.id,{severity:'error'}], [a.id,{severity:'notice'}],
      [c.id,{program:'worker'}], [c.id,{message:'Finished other.service - Deliver mail.'}],
      [d.id,{message:'Finished '+unit+' - Other.'}], [priorEvents[2].id,{message:'Failed to start '+unit+' - Other.'}],
      [ok.id,{message:'Finished '+unit+' - Other.'}],
      [current[2].id,{message:'Failed to start '+unit+' - Other.'}],
    ] as const) {
      await pg.exec('BEGIN');
      try {
        await db('events').where({id}).update(patch);
        assert.equal(await mixed(),null,id+' '+JSON.stringify(patch));
      } finally { await pg.exec('ROLLBACK'); }
    }
    for (const timestamp of ['2026-01-01T00:01:23Z','2026-01-01T00:11:00Z','2026-01-01T00:12:00Z']) {
      const late = {...completed(timestamp),template_id:randomUUID(),acknowledged_at:new Date(),
        message:'- - systemd[1]: Finished '+unit+' - Another description.'};
      await db('events').insert(late);
      assert.equal(await mixed(),null);
      await db('events').where({id:late.id}).del();
    }
    await db('events').insert(completed('2026-01-01T00:15:00Z'));
    assert.equal(await mixed(),prior);
  });
});
