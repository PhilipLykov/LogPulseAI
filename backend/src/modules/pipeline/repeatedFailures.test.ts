import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { maskedReturns } from '../attention/maskedReturns.js';
import { repeatedActions } from '../attention/repeatedActions.js';
import { reduceWindow } from '../attention/incidents.js';
import { repeatedFailures, repeatedFailuresSQL, unitCompletionSQL, unitSeriesSQL } from './repeatedFailures.js';
import { recalcEffectiveScores } from '../events/recalcScores.js';
import { normalizeEntry } from '../ingest/normalize.js';
import { calibratedOutcome, observedOutcome } from './outcomePolicy.js';
import { calculateEffectiveScore } from './systemScore.js';

const system = randomUUID();
const otherSystem = randomUUID();
const source = randomUUID();
const windowId = randomUUID();
const nextWindow = randomUUID();
const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();

const unit = (name = 'worker@1', result = 'exit-code') =>
  name + ".service: Failed with result '" + result + "'.";
const port = (name = 'Gi1/2', mac = '0001.0002.0003') =>
  '%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address '
  + mac + ' on port ' + name;
const flags = (repeatedPort = false, repeatedUnit = false, confirmedImpact = false, confirmedDeadline = false) =>
  ({ repeatedPort, repeatedUnit, confirmedImpact, confirmedDeadline });

// Use a real PostgreSQL engine for regexes, DISTINCT timestamptz, LATERAL and NULLs.
// Only the Knex transport is replaced. No server connection or persistent files.
async function fixture(t: TestContext) {
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (err: unknown, res?: unknown) => void) {
      pg.query(text, values).then(res => cb(null, {
        ...res, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows,
      }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => { await db.destroy(); await pg.close(); });
  await pg.exec(`
    CREATE TABLE windows(id uuid PRIMARY KEY, system_id uuid NOT NULL,
      from_ts timestamptz NOT NULL, to_ts timestamptz NOT NULL);
    CREATE TABLE event_scores(event_id text,criterion_id int,score_type text,score real,reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE events(id uuid DEFAULT gen_random_uuid(),system_id uuid NOT NULL, log_source_id uuid NOT NULL,
      "timestamp" timestamptz NOT NULL, message text NOT NULL, host varchar(255),
      source_ip varchar(45), program varchar(255), scored_at timestamptz, acknowledged_at timestamptz, connector_id uuid);
    CREATE TABLE normal_behavior_templates(system_id uuid, enabled boolean NOT NULL DEFAULT true,
      pattern_regex text NOT NULL, host_pattern text, program_pattern text);
  `);
  await db('windows').insert([
    { id: windowId, system_id: system, from_ts: at(0), to_ts: at(60_000) },
    { id: nextWindow, system_id: system, from_ts: at(60_000), to_ts: at(120_000) },
  ]);
  return { db, pg };
}

function event(ms: number, message = unit()) {
  return {
    system_id: system, log_source_id: source, timestamp: at(ms), message,
    host: 'edge-a', source_ip: '192.0.2.5', program: 'systemd',
    scored_at: at(130_000), acknowledged_at: null,
  };
}

test('repeatedFailures on stored events', async t => {
  const { db, pg } = await fixture(t);
  const read = () => repeatedFailures(db, windowId);
  const check = (name: string, exercise: () => Promise<void>) => t.test(name, async () => {
    await pg.exec('TRUNCATE events, event_scores, normal_behavior_templates');
    await exercise();
  });

  await check('adjacent windows share prior evidence but must have a current witness in both query forms', async () => {
    assert.deepEqual(await read(), flags());
    assert.deepEqual(await repeatedFailures(db, randomUUID()), flags());
    await db('events').insert([
      event(-1), event(0), event(15_000), event(60_000), event(61_000), event(90_000),
    ]);
    assert.deepEqual(await read(), flags());
    assert.deepEqual(await repeatedFailures(db, nextWindow), flags(false, true));
    await db('events').insert(event(59_999));
    assert.deepEqual(await read(), flags(false, true));
    await db('events').where({ timestamp: at(61_000) }).update({ acknowledged_at: at(140_000) });
    const { rows } = await db.raw(`
      SELECT w.id, a.* FROM windows w LEFT JOIN LATERAL (${repeatedFailuresSQL}) a ON TRUE
      ORDER BY w.from_ts`);
    assert.deepEqual(rows, [
      { id: windowId, repeated_port: false, repeated_unit: true, confirmed_impact: false, confirmed_deadline: false },
      { id: nextWindow, repeated_port: false, repeated_unit: true, confirmed_impact: false, confirmed_deadline: false },
    ]);
    await db('events').where('timestamp','>=',at(60_000)).update({ acknowledged_at: at(150_000) });
    assert.deepEqual(await repeatedFailures(db, nextWindow), flags());
  });

  const series = async (cutoff='-infinity') => (await db.raw(`
    SELECT u.id,u.entity,u.n,u.first_failure,u.last_failure FROM windows w
    CROSS JOIN (SELECT ?::timestamptz AS closed_at) marker
    CROSS JOIN LATERAL (${unitSeriesSQL}) u WHERE w.id=? ORDER BY u.entity`,[cutoff,windowId])).rows;
  await check('slow operations survive scheduling jitter and use the same evidence for Telegram and manual closure', async () => {
    const oldest=-30*60_000-900;
    const latest=randomUUID();
    await db('events').insert([event(oldest),event(-15*60_000),event(-15*60_000),
      event(-8*60_000,'Started worker@1.service.'), {...event(3000),id:latest}]);
    assert.deepEqual(await read(), flags(false,true));
    const [row]=await series();
    assert.equal(row.id,latest);
    assert.equal(row.entity,'worker@1.service');
    assert.equal(row.n,3);
    assert.equal(+new Date(row.first_failure),Date.parse(at(oldest)));
    assert.equal(+new Date(row.last_failure),Date.parse(at(3000)));
    assert.deepEqual(await series(at(oldest)),[]);
    assert.deepEqual(await repeatedFailures(db,windowId,at(oldest)),flags());
    assert.deepEqual(await repeatedFailures(db,windowId,at(oldest-1)),flags(false,true));
    for(const change of [{timestamp:at(-35*60_000-1)},{acknowledged_at:at(5000)},
      {scored_at:null},{host:'other'},{source_ip:'192.0.2.99'},{connector_id:randomUUID()}]) {
      await db('events').where('timestamp','<',at(-20*60_000)).update(change);
      assert.deepEqual(await read(),flags());
      assert.deepEqual(await series(),[]);
      await db('events').where('timestamp','<',at(-20*60_000)).update({...event(oldest),connector_id:null});
    }
  });

  await check('an operation completion interrupts continuous failure but cannot clear an unrelated series', async () => {
    await pg.exec('ALTER TABLE events ADD COLUMN service text');
    const finish='Finished worker@1.service - Batch submission.';
    const id=randomUUID();
    const done={...event(-1000,finish),id};
    await db('events').insert([event(-40_000),event(-20_000),event(1000)]);
    for(const override of [{system_id:otherSystem},{log_source_id:randomUUID()},{service:'other'},
      {connector_id:randomUUID()},{host:'other'},{source_ip:'192.0.2.99'},{program:'samples'},
      {message:'quoted '+finish},{message:finish.replace('@1','@10')},{message:finish+'\nextra'},
      {message:'Started worker@1.service.'},{timestamp:at(60_000)}]) {
      await db('events').insert({...done,...override});
      assert.deepEqual(await read(), flags(false,true),JSON.stringify(override));
      await db('events').where({id}).del();
    }
    await db('events').insert({...done,scored_at:null});
    assert.deepEqual(await read(),flags());
    assert.deepEqual(await series(),[]);
    await db('events').where({id}).update({timestamp:at(1000),scored_at:at(2000)});
    await db('events').insert([event(20_000),event(45_000)]);
    assert.deepEqual(await read(),flags()); // ambiguous simultaneous outcomes
    await db('events').insert(event(50_000));
    assert.deepEqual(await read(),flags(false,true));
    assert.equal((await series())[0].n,3);
    await db('events').insert([event(51_000,'- - systemd[1]: '+finish),
      ...[0,20_000,44_000].map(ms=>event(ms,unit('other')))]);
    assert.deepEqual((await series()).map((u:{entity:string})=>u.entity),['other.service']);
    assert.deepEqual(await read(),flags(false,true));
  });

  await check('intermittent jobs do not receive a continuous-failure floor even when the last run failed',async()=>{
    await db('events').insert([0,15_000,30_000,45_000].flatMap(ms=>
      [event(ms,'Finished worker@1.service.'), event(ms+3000)]));
    assert.deepEqual(await read(),flags());
    assert.deepEqual(await series(),[]);
  });

  await check('post-window confirmation recognizes only complete, attributable Finished records',async()=>{
    const name='health@disk\\x2d2.service';
    const done='Finished '+name+' - Verify content.';
    const id=randomUUID();
    await db('events').insert({...event(65_000,done),id});
    for(const [program,message,expected] of [
      ['systemd',done,name],
      ['systemd[1]','- - '+done,name],
      [null,'- - systemd[1]: '+done,name],
      ['systemd','Finished '+name+'.',name],
      ['proxy','systemd[1]: '+done,null],
      ['systemd',done+'\ntrailing text',null],
      ['systemd','Started '+name+'.',null],
      ['systemd','Finished '+name+'...',null],
    ] as const) {
      await db('events').where({id}).update({program,message});
      const {rows}=await db.raw(`SELECT ${unitCompletionSQL('f')} AS name FROM events f WHERE id=?`,[id]);
      assert.equal(rows[0].name,expected);
    }
  });

  await check('only an exact PostgreSQL ENOSPC write is critical, including the matching HINT', async () => {
    const head = '2026-01-01 10:10:00.123 EET [77] app@db ';
    const line = 'ERROR:  could not extend file "base/123/456": No space left on device';
    const hint = 'HINT:  Check free disk space.';
    const yes = [
      line, '- - ' + head + line, line + '\n' + hint, head + line + '\n' + head + hint,
      line.replace('base/123/456', 'pg_tblspc/80/PG_18_202506291/123/456_vm.1'),
      line.replace('extend file', 'write blocks 0..4 in file'),
      line.replace('extend file "base/123/456"', 'write block 1 in file "global/1249"'),
      line.replace('":', '" with FileFallocate():'),
      'PANIC: could not write to file "pg_wal/xlogtemp.44": No space left on device',
    ];
    const no = [
      'STATEMENT: ' + line, 'example ' + line, 'recovered: ' + line, 'HINT: ' + line, hint,
      line + ' (simulation)', line + '\nrecovered', line + '\n' + hint + ' rescheduled',
      head + line + '\n' + head.replace('[77]', '[78]') + hint,
      line.replace('ERROR:', 'WARNING:'), line.replace('No space left on device', 'Permission denied'),
      line.replace('base/123/456', '/tmp/probe'), line.replace('base/123/456', 'base/../456'),
      'ERROR: No space left on device',
      'ERROR: could not resize shared memory segment "/PostgreSQL.42": No space left on device',
      'ERROR: could not extend file "base/123/' + '9'.repeat(16400) + '": No space left on device',
    ];
    const id = randomUUID();
    const program = 'postgres';
    await db('events').insert({ ...event(0), program, id });
    await db('event_scores').insert({ event_id: id, criterion_id: 6, score_type: 'event', score: 0.95 });
    for (const [expected, lines] of [[true, yes], [false, no]] as const) {
      for (const message of lines) {
        const label = message.slice(0, 160);
        assert.equal(normalizeEntry({ message, program, severity:'info' })?.severity === 'critical', expected, label);
        const score = observedOutcome(message, program);
        assert.equal(score?.operational_risk, expected ? 0.95 : undefined, label);
        if (score) {
          assert.equal(Object.values(score).filter(Boolean).length, 1);
          assert.equal(calibratedOutcome(message, { ...score, operational_risk:1 }, program).operational_risk, 1);
        }
        await db('events').where({id}).update({message});
        assert.deepEqual(await read(), flags(false, false, expected), label);
      }
    }
    assert.equal(normalizeEntry({ message:line, program, severity:'emergency' })?.severity, 'emergency');
    assert.notEqual(normalizeEntry({ message:line, program:'replay' })?.severity, 'critical');
    assert.equal(observedOutcome(line,'postgresql')?.operational_risk, 0.95);
    assert.equal(observedOutcome(line,'replay'), undefined);
    assert.equal(observedOutcome(line,null), undefined);
    assert.equal(observedOutcome(line), undefined);
    const prior = { ...observedOutcome(line, program)!, operational_risk:0.2 };
    assert.deepEqual(calibratedOutcome(line,prior,'replay'), prior);
  });

  await check('capability loss is guarded across products while forecasts retain their own axis', async () => {
    const id = randomUUID();
    await db('events').insert({ ...event(0), id });
    for (const [criterion_id,score] of [[3,0.9],[6,0.95]]) {
      await db('event_scores').insert({ event_id:id, criterion_id, score_type:'event', score });
    }
    const exhausted = '{"resource":"main","remaining_units":60,"consumption_per_second":2,"response_seconds":30}';
    const quorum = '{"resource":"orders","total_replicas":3,"available_replicas":1,"required_replicas":2}';
    const cases: [string,string,'blocked'|'forecast'|undefined][] = [
      ['scheduler', 'ERROR: failed to persist transaction: Input/output error','blocked'],
      ['ledger', 'FATAL: could not commit transaction: Read-only file system','blocked'],
      ['processor', 'ERROR: failed to append to journal: ENOSPC','blocked'],
      ['postgres', 'ERROR: could not extend file "base/22/173": Disk quota exceeded','blocked'],
      ['kernel', '[  23.45] EXT4-fs (sda2): Remounting filesystem read-only','blocked'],
      ['haproxy[142]', 'backend orders has no server available!','blocked'],
      ['proxy', 'CRITICAL: service orders unavailable: no healthy endpoints','blocked'],
      ['monitor', quorum,'blocked'],
      ['monitor', quorum.replace('":1,','":0,'),'blocked'],
      ['monitor', exhausted,'forecast'],
      ['agent', '{ "response_seconds": 600, "consumption_per_second": 4, "resource": "slots", "remaining_units": 100 }','forecast'],
      ['monitor', exhausted.replace(':60,',':61,'),undefined],
      ['monitor', exhausted.replace(':2,',':0,'),undefined],
      ['monitor', exhausted.replace(':2,',':-2,'),undefined],
      ['monitor', exhausted.replace(':2,',':"2",'),undefined],
      ['monitor', exhausted.replace('remaining_units','resource'),undefined],
      ['monitor', exhausted.replace('remaining_units','response_seconds'),undefined],
      ['monitor', exhausted.replace('resource','remaining_units'),undefined],
      ['monitor', exhausted.replace(':60,',':'+'9'.repeat(200)+','),undefined],
      ['monitor', exhausted.replace('main','\\u0000'),undefined],
      ['monitor', exhausted.slice(0,-1)+',"resolved":true}',undefined],
      ['monitor', exhausted.slice(0,-1)+',"resource":"bar"}',undefined],
      ['monitor', quorum.replace('":1,','":2,'),undefined],
      ['monitor', quorum.replace('":3,','":1,'),undefined],
      ['monitor', quorum.slice(0,-1)+',"dry_run":true}',undefined],
      ['replay', exhausted,undefined],
      ['-', quorum,undefined],
      ['archive-test', 'ERROR: failed to persist transaction: Input/output error',undefined],
      ['logger', 'backend orders has no server available!',undefined],
      ['proxy', 'backend orders has no server available! (historical)',undefined],
      ['proxy', 'ERROR: service orders unavailable: no healthy endpoints; recovered',undefined],
      ['kernel', 'EXT4-fs (sda2): Remounting filesystem read-only\nresolved',undefined],
      ['app', 'ERROR: failed to write cache: No space left on device',undefined],
      ['ledger', 'ERROR: failed to write journal: ENOSPC. Retry succeeded',undefined],
      ['worker', 'ERROR: out of disk space',undefined],
    ];
    for (const [program,message,expected] of cases) {
      const state = observedOutcome(message,program);
      const level = normalizeEntry({ program, message, severity:'info' })?.severity;
      if (expected) {
        assert.equal(level, expected === 'blocked' ? 'critical' : 'warning', message);
        assert.equal(state?.operational_risk, expected === 'blocked' ? 0.95 : 0, message);
        assert.equal(state?.failure_prediction, expected === 'forecast' ? 0.9 : 0, message);
        assert.equal(Object.values(state!).filter(Boolean).length,1);
      } else assert.equal(state,undefined,message);
      await db('events').where({id}).update({message,program});
      assert.deepEqual(await read(),flags(false,false,expected === 'blocked',expected === 'forecast'),message);
    }
    await db('events').where({id}).update({program:'agent',message:exhausted,host:'unknown',source_ip:'0.0.0.0'});
    assert.deepEqual(await read(),flags());
    await db('events').where({id}).update({host:'node-a'});
    await db('event_scores').where({event_id:id,criterion_id:3}).update({score:0.89});
    assert.deepEqual(await read(),flags());
    await db('event_scores').where({event_id:id,criterion_id:3}).update({score:0.9});
    await db('normal_behavior_templates').insert({system_id:system,pattern_regex:'remaining_units'});
    assert.deepEqual(await read(),flags());
  });

  await check('removing a rule cannot turn its skip into the third measured occurrence', async () => {
    await db('events').insert([event(0),event(15_000),event(30_000)]);
    assert.deepEqual(await read(),flags(false,true));
    await db.raw(`INSERT INTO event_scores(event_id,criterion_id,score_type,score,reason_codes,created_at)
      SELECT id::text,1,'normal_skip_v1',0,jsonb_build_array('pg',system_id,extract(epoch FROM timestamp)),scored_at
      FROM events WHERE timestamp=?`,[at(15_000)]);
    assert.deepEqual(await read(),flags());
    await db('events').where({timestamp:at(15_000)}).update({scored_at:at(130_001)});
    assert.deepEqual(await read(),flags(false,true));
  });

  await check('requires three distinct instants and at least 30 seconds, independent of insertion order', async () => {
    await db('events').insert([event(30_000), event(0), event(0), event(30_000)]);
    assert.deepEqual(await read(), flags());
    await db('events').where({ timestamp: at(30_000) }).update({ timestamp: at(29_999) });
    await db('events').insert(event(15_000));
    assert.deepEqual(await read(), flags());
    await db('events').where({ timestamp: at(29_999) }).update({ timestamp: at(30_000) });
    assert.deepEqual(await read(), flags(false, true));
  });

  await check('only a systemd sender can supply a repeated service failure, including legacy forwarding', async () => {
    const times = [0, 15_000, 30_000];
    for (const change of [
      { program:'fixture-replay' }, { program:'journal' }, { program:null },
      { program:'fixture-replay', message:'systemd[1]: ' + unit() },
      { program:'1', message:'- - ' + unit() },
      { program:'1', host:'systemd' },
      { program:'1', host:'systemd', message:'- - ' + unit(), source_ip:null },
      { program:'1', host:'systemd', message:'- - ' + unit(), source_ip:'-' },
      { program:'88', host:'systemd', message:'- - ' + unit() },
    ]) {
      await pg.exec('TRUNCATE events');
      await db('events').insert(times.map(ms => ({...event(ms),...change})));
      assert.deepEqual(await read(), flags(), JSON.stringify(change));
    }
    await pg.exec('TRUNCATE events');
    await db('events').insert([event(0),event(15_000),{...event(30_000),program:'fixture-replay'}]);
    assert.deepEqual(await read(), flags());
    for (const change of [
      { program:'systemd[1]' },
      { program:null, message:'systemd[1]: ' + unit() },
      { program:'systemd', message:'- - systemd[1]: ' + unit() },
      { program:'1', host:'systemd', message:'- - ' + unit() },
    ]) {
      await pg.exec('TRUNCATE events');
      await db('events').insert(times.map(ms => ({...event(ms),...change})));
      assert.deepEqual(await read(), flags(false,true),JSON.stringify(change));
    }
  });

  await check('separate connector streams cannot supply the third systemd failure for a shared host label', async () => {
    const a=randomUUID(), b=randomUUID();
    const via=(ms:number,connector_id:string|null,message=unit())=>({
      ...event(ms,message),source_ip:null,connector_id,
    });
    await db('events').insert([
      via(0,a),via(10_000,a),via(30_000,b),via(40_000,null),
      via(0,a,port()),via(10_000,a,port()),via(30_000,b,port()),
    ]);
    // Keep the existing independent Cisco rule.
    assert.deepEqual(await read(),flags(true));
    await db('events').insert(via(30_000,a));
    assert.deepEqual(await read(),flags(true,true));
  });

  await check('recognize escaped systemd instances, reject truncated or malformed escape sequences', async () => {
    const times=[0,15_000,30_000];
    for (const name of ['daily@disk\\x2d1','daily@disk\\x2D1']) {
      await db('events').insert(times.map(ms=>event(ms,unit(name))));
      assert.deepEqual(await read(),flags(false,true));
      await pg.exec('TRUNCATE events');
    }
    for (const name of ['daily@disk\\x','daily@disk\\x2','daily@disk\\xGG','daily@disk\\raw']) {
      await db('events').insert(times.map(ms=>event(ms,unit(name))));
      assert.deepEqual(await read(),flags());
      await pg.exec('TRUNCATE events');
    }
    await db('events').insert(times.map((ms,i)=>event(ms,unit('daily@disk\\x2d'+i))));
    assert.deepEqual(await read(),flags());
  });

  await check('a truncated status with trailing dots cannot corroborate the third failure', async () => {
    await db('events').insert([event(0),event(15_000),event(30_000,unit()+'..')]);
    assert.deepEqual(await read(),flags());
    await db('events').insert(event(30_000,unit().slice(0,-1)));
    assert.deepEqual(await read(),flags(false,true));
  });

  await check('a different system, host, IP, source, port or unit cannot supply the third occurrence', async () => {
    for (const message of [port(), unit()]) {
      await pg.exec('TRUNCATE events');
      const last = event(30_000, message);
      await db('events').insert([
        event(0, message), event(10_000, message),
        { ...last, system_id: otherSystem },
        { ...last, host: 'edge-b' },
        { ...last, source_ip: '192.0.2.6' },
        { ...last, log_source_id: randomUUID() },
        { ...last, message: message === port() ? port('Gi1/3') : unit('worker@2') },
      ]);
      assert.deepEqual(await read(), flags(), message);
      await db('events').insert(last);
      assert.deepEqual(await read(), flags(message === port(), message === unit()));
    }
  });

  await check('missing host and IP still isolate different log sources', async () => {
    const anonymous = (ms: number, log_source_id: string) =>
      ({ ...event(ms), host: null, source_ip: null, program: null, log_source_id });
    const second = randomUUID();
    await db('events').insert([
      anonymous(0, source), anonymous(15_000, source),
      anonymous(30_000, second), anonymous(45_000, second), anonymous(55_000, randomUUID()),
    ]);
    assert.deepEqual(await read(), flags());
  });

  await check('rejects missing device identity and malformed MACs, accepts forwarded Cisco events', async () => {
    await db('events').insert([0, 15_000, 30_000].flatMap(ms => [
      { ...event(ms), host: null, source_ip: null },
      { ...event(ms, unit('unknown')), host: '-', source_ip: '' },
      event(ms, port('Gi1/2','-')), event(ms, port('Gi1/2','abc')),
    ]));
    assert.deepEqual(await read(), flags());
    await db('events').insert([0, 15_000, 30_000].map(ms => event(ms, '- - ' + port())));
    assert.deepEqual(await read(), flags(true));
  });

  await check('ACK on one source leaves a second complete series active even without hostnames', async () => {
    const second = randomUUID();
    const third = randomUUID();
    await db('events').insert([0, 15_000, 30_000].flatMap(ms => [
      { ...event(ms, port()), host: null },
      { ...event(ms, port()), host: null, log_source_id: second },
      { ...event(ms), host: null, log_source_id: third },
    ]));
    for (const [id, expected] of [
      [source, flags(true, true)], [second, flags(false, true)], [third, flags()],
    ] as const) {
      await db('events').where({ log_source_id: id, timestamp: at(15_000) })
        .update({ acknowledged_at: at(140_000) });
      assert.deepEqual(await read(), expected);
    }
  });

  await check('ACK and unscored events do not count, restoring them affects only their own criterion', async () => {
    await db('events').insert([
      event(0), event(10_000), { ...event(30_000), acknowledged_at: at(140_000) },
      event(0, port()), event(15_000, port()), { ...event(35_000, port()), scored_at: null },
    ]);
    assert.deepEqual(await read(), flags());
    await db('events').whereNull('scored_at').update({ scored_at: at(150_000) });
    assert.deepEqual(await read(), flags(true));
    await db('events').whereNotNull('acknowledged_at').update({ acknowledged_at: null });
    assert.deepEqual(await read(), flags(true, true));
    await db('events').where({ timestamp: at(0) }).update({ acknowledged_at: at(160_000) });
    assert.deepEqual(await read(), flags());
  });

  await check('only enabled, matching normal templates suppress evidence, including one hit of three', async () => {
    await db('events').insert([
      event(0), event(20_000), event(40_000, unit('worker@1', 'timeout')),
      event(0, port()), event(20_000, port()), event(40_000, port()),
    ]);
    await db('normal_behavior_templates').insert([
      { system_id: otherSystem, pattern_regex: '.' },
      { enabled: false, pattern_regex: '.' },
      { host_pattern: '^edge-b$', pattern_regex: '.' },
      { program_pattern: '^other$', pattern_regex: '.' },
    ]);
    assert.deepEqual(await read(), flags(true, true));
    await db('normal_behavior_templates').insert({
      system_id: system, host_pattern: '^EDGE-A$', program_pattern: '^SYSTEMD$', pattern_regex: 'TIMEOUT',
    });
    assert.deepEqual(await read(), flags(true));
    await db('normal_behavior_templates').insert({ system_id: null, pattern_regex: 'psecure_violation' });
    assert.deepEqual(await read(), flags());
    await db('normal_behavior_templates').update({ enabled: false });
    assert.deepEqual(await read(), flags(true, true));
  });

  await check('only canonical failure records count, including changes of MAC or failure reason', async () => {
    await db('events').insert([
      event(0), event(0, port()),
      event(10_000, 'worker@1.service: Main process exited, code=exited, status=1/FAILURE'),
      event(20_000, 'Failed to start worker@1.service.'),
      event(30_000, unit('worker@1', 'success')), event(31_000, 'copied ' + unit()),
      event(35_000, 'copied ' + port()), event(40_000, port('')), event(41_000, port() + ' recovered'),
    ]);
    assert.deepEqual(await read(), flags());
    await db('events').insert([
      event(14_000, '- - ' + unit('worker@1', 'signal')), event(45_000, unit('worker@1', 'oom-kill')),
      event(18_000, port('Gi1/2', '00:11:22:33:44:55') + '.'), event(50_000, port()),
    ]);
    assert.deepEqual(await read(), flags(true, true));
  });

  await check('one eligible PG write protects only its operational window through ACK and recalculation', async () => {
    await pg.exec(`
      ALTER TABLE windows ADD COLUMN trigger text DEFAULT 'time';
      CREATE TABLE app_config(key text,value jsonb);
      CREATE TABLE monitored_systems(id uuid,event_source text);
      CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,event_timestamp timestamptz,scored_at timestamptz,acknowledged_at timestamptz);
      CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,meta_score real,max_event_score real,effective_value real,updated_at timestamptz);
    `);
    await db('app_config').insert({key:'pipeline_config',value:{effective_score_mode:'guarded'}});
    await db('monitored_systems').insert({id:system,event_source:'postgresql'});
    const start = Date.now() - 180_000;
    const time = (ms:number) => new Date(start + ms);
    const line = 'ERROR: could not extend file "base/1/42": No space left on device';
    const id = randomUUID();
    await db('events').insert({ ...event(0,line), program:'postgres[18]', id, timestamp:time(0) });
    await db('event_scores').insert({event_id:id,criterion_id:6,score_type:'event',score:0.95});
    for (const [window_id, offset] of [[windowId,0],[nextWindow,60_000]] as const) {
      await db('windows').where({id:window_id}).update({from_ts:time(offset),to_ts:time(offset+60_000)});
      const other = randomUUID();
      await db('events').insert({ ...event(0,'another alert'), id:other, timestamp:time(offset+1) });
      for (const criterion_id of [1,6]) {
        await db('event_scores').insert({event_id:other,criterion_id,score_type:'event',score:1});
        await db('effective_scores').insert({window_id,system_id:system,criterion_id,meta_score:0});
      }
    }
    async function verify(confirmed:boolean) {
      const evidence = await read();
      assert.deepEqual(evidence, flags(false,false,confirmed));
      const policy = { mode:'guarded', criterion:'operational_risk', ...evidence } as const;
      const score = calculateEffectiveScore(0,1,policy)!;
      assert.ok(Math.abs(score - (confirmed ? 0.95 : 0.3)) < 1e-6);
      assert.ok(calculateEffectiveScore(0,1,{...policy,mode:'blend'})! < 0.31);
      assert.ok(calculateEffectiveScore(0,1,{...policy,criterion:'it_security'})! < 0.31);
      assert.ok(calculateEffectiveScore(0,0.94,policy)! < 0.31);
      if (confirmed) assert.equal(calculateEffectiveScore(0, Math.fround(0.95),policy),0.95);
      await recalcEffectiveScores(db,system);
      const rows = await db('effective_scores').select('*');
      assert.equal(rows.length,4);
      for (const row of rows) {
        const expected = row.criterion_id === 6 && row.window_id === windowId ? score : 0.3;
        assert.ok(Math.abs(row.effective_value - expected) < 1e-6);
      }
    }
    const update = (change:Record<string,unknown>) => db('events').where({id}).update(change);
    await verify(true);
    await update({acknowledged_at:new Date()});
    await verify(false);
    await update({acknowledged_at:null,program:'replay'});
    await verify(false);
    await update({program:'postgres',system_id:otherSystem});
    await verify(false);
    await update({system_id:system,scored_at:null});
    assert.deepEqual(await read(),flags());
    await update({scored_at:time(10)});
    await db('event_scores').where({event_id:id}).update({score:0.94});
    await verify(false);
    await db('event_scores').where({event_id:id}).update({score:0.95});
    await db('normal_behavior_templates').insert({system_id:system,pattern_regex:'^ERROR:'});
    await verify(false);
    await db('normal_behavior_templates').update({enabled:false});
    await verify(true);
    const telemetry = '{"remaining_units":600000,"resource":"connection-pool","response_seconds":1200,"consumption_per_second":500}';
    await update({program:'resource-agent',message:telemetry});
    await db('event_scores').insert({event_id:id,criterion_id:3,score_type:'event',score:0.9});
    await db('effective_scores').insert({window_id:windowId,system_id:system,criterion_id:3,meta_score:0});
    const checkDeadline = async (confirmed: boolean) => {
      const evidence = await read();
      assert.deepEqual(evidence,flags(false,false,false,confirmed));
      const policy = { mode:'guarded', criterion:'failure_prediction', ...evidence } as const;
      const peak = confirmed ? Math.fround(0.9) : 0;
      const live = calculateEffectiveScore(0,peak,policy)!;
      assert.equal(live,confirmed ? 0.9 : 0);
      assert.ok(calculateEffectiveScore(0,peak,{...policy,mode:'blend'})! < 0.28);
      assert.ok(calculateEffectiveScore(0,1,{...policy,criterion:'operational_risk'})! < 0.31);
      await recalcEffectiveScores(db,system);
      const row = await db('effective_scores').where({window_id:windowId,criterion_id:3}).first();
      assert.ok(Math.abs(row.effective_value - live) < 1e-6);
    };
    await checkDeadline(true);
    await update({acknowledged_at:new Date()});
    await checkDeadline(false);
  });
});

test('board attributes a sustained system floor only to a matching open resource',async t=>{
  const {db,pg}=await fixture(t);
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, event_source text);
    INSERT INTO monitored_systems SELECT DISTINCT system_id,'postgresql' FROM windows;
    ALTER TABLE windows ADD COLUMN trigger text DEFAULT 'time';
    ALTER TABLE events ADD COLUMN service text;
    CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,effective_value real,
      max_event_score real,meta_score real);
  `);
  const now=Date.now()-90000;
  const date=(offset:number)=>new Date(now+offset);
  await db('windows').where({id:windowId}).update({from_ts:date(0),to_ts:date(60000)});
  const assessment={system_id:system,window_id:windowId,effective_value:.8,max_event_score:.75,meta_score:.5};
  await db('effective_scores').insert([1,6].map(criterion_id=>({...assessment,criterion_id})));
  async function add(ms:number,message:string,axis:number,service='main'){
    const row={...event(ms,message),id:randomUUID(),service,
      timestamp:date(ms),scored_at:date(ms+1)};
    const score=axis===1 ? .75 : .65;
    await db('events').insert(row);
    await db('event_scores').insert({event_id:row.id,score_type:'event',criterion_id:axis,score});
    return {...row,score,axis};
  }
  const old=await add(-320000,port(),1);
  const prior=await add(-3000,port(),1);
  const hit=await add(12000,port(),1);
  const different=await add(12000,port('Gi2/3'),1);
  const mixed=await add(12000,port(),1,'unrelated');
  const failed=await add(2000,unit(),6);
  await add(3000,unit(),6);
  const latest=await add(32000,unit(),6);
  function card(first:typeof hit,last:typeof hit) {
    const [item]=reduceWindow([], [first,last],windowId,+date(60000));
    assert.equal(item.level,'review');
    return item;
  }
  const portCard=card(old,hit),other=card(different,different),foreign=card(mixed,mixed),unitCard=card(failed,latest);
  const check=async()=>repeatedActions(db,[portCard,other,foreign,unitCard]);
  const both=await check();
  assert.equal(both.get(portCard.id),3);
  assert.equal(both.get(unitCard.id),3);
  assert.equal(both.size,2);
  assert.equal(portCard.level,'review');
  assert.equal((await db('events')).length,8);
  const early=await add(-30*60_000-500,unit('retention'),6);
  await add(-15*60_000,unit('retention'),6);
  const fresh=await add(2500,unit('retention'),6);
  const slow=card(early,fresh);
  assert.equal((await repeatedActions(db,[slow])).get(slow.id),3);
  await add(-1000,'Finished retention.service - Retention job.',6);
  assert.equal((await repeatedActions(db,[slow])).size,0);
  assert.deepEqual([...(await check()).keys()].sort(),[portCard.id,unitCard.id].sort());
  await db('events').where({id:prior.id}).update({acknowledged_at:new Date()});
  assert.deepEqual([...(await check()).keys()],[unitCard.id]);
  await db('events').where({id:prior.id}).update({acknowledged_at:null});
  await db('events').where({id:failed.id}).update({timestamp:date(2000).toISOString().replace('Z','500Z')});
  assert.deepEqual([...(await check()).keys()],[portCard.id]); // 29.9995 seconds
  await db('normal_behavior_templates').insert({pattern_regex:'PSECURE_VIOLATION',system_id:system});
  assert.equal((await check()).size,0);
  await db('normal_behavior_templates').del();
  for(const change of [{state:'acknowledged' as const},{level:'history' as const},
    {incident_key:foreign.incident_key,resource:other.resource},{system_id:otherSystem},
    {first_seen:date(-5000)},{evidence:[prior.id]},{data:{...portCard.data,mode:'expected' as const}}]) {
    assert.equal((await repeatedActions(db,[{...portCard,...change}])).size,0);
  }
  await db('effective_scores').where({criterion_id:1}).update({max_event_score:.85});
  assert.equal((await check()).size,0);
  await db('effective_scores').where({criterion_id:1}).update({max_event_score:.75});
  await db('windows').where({id:windowId}).update({trigger:'manual'});
  assert.equal((await check()).size,0);
  await db('windows').where({id:windowId}).update({trigger:'time'});
  await db('monitored_systems').update({event_source:'elasticsearch'});
  assert.equal((await check()).size,0);
  await db('monitored_systems').update({event_source:'postgresql'});
  await db('events').whereIn('id',[prior.id,old.id]).update({service:'other'});
  assert.equal((await check()).size,0);
  await db.transaction(async trx=>{
    await trx.raw('DROP TABLE effective_scores');
    assert.equal((await repeatedActions(trx,[portCard])).size,0);
    assert.equal((await trx('windows')).length,2);
  });
});

test('the board explains a masked return without declaring recovery or revealing excluded rows',async t=>{
  const {db,pg}=await fixture(t);
  await pg.exec(`
    ALTER TABLE events ADD COLUMN service text;
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text);
    INSERT INTO monitored_systems SELECT DISTINCT system_id,'postgresql' FROM windows;
  `);
  const link=(layer:string,state:string)=>'%'+layer+'-3-UPDOWN: '+(layer==='LINK'?'':'Line protocol on ')+
    'Interface Gi0/8, changed state to '+state;
  function line(ms:number,message:string) {
    return {...event(ms,message),id:randomUUID(),program:'switch',service:'edge',score:.2,axis:6};
  }
  const [card]=reduceWindow([],['LINK','LINEPROTO'].map(l=>line(0,link(l,'down'))),windowId,+new Date(at(1000)));
  assert.deepEqual(card.data.layers?.sort(),['LINEPROTO','LINK']);
  const before=JSON.stringify(card);
  async function add(ms:number,message:string,host='edge-a') {
    const {score,axis,...row}=line(ms,message);
    await db('events').insert({...row,host});
    return row.id;
  }
  const check=async()=>[...await maskedReturns(db,[card])];
  await db('normal_behavior_templates').insert({pattern_regex:'changed state to up$',system_id:system});
  await add(3000,link('LINK','up'));
  await add(3000,link('LINEPROTO','up'),'edge-b');
  await add(4000,link('LINEPROTO','up').replace('Gi0/8','Gi0/9'));
  await add(901000,link('LINEPROTO','up'));
  assert.deepEqual(await check(),[]);
  const proto=await add(3000,link('LINEPROTO','up'));
  assert.deepEqual(await check(),[card.id]);
  assert.equal(JSON.stringify(card),before);
  await db('events').where({id:proto}).update({acknowledged_at:at(6000)});
  assert.deepEqual(await check(),[]);
  await db('events').where({id:proto}).update({acknowledged_at:null});
  await db('normal_behavior_templates').update({enabled:false});
  assert.deepEqual(await check(),[]);
  await db('normal_behavior_templates').update({enabled:true});
  await add(5000,link('LINK','down'));
  assert.deepEqual(await check(),[]);
  const [endpoint]=reduceWindow([],[line(0,'Endpoint worker is unavailable')],windowId,+new Date(at(1000)));
  await db('normal_behavior_templates').insert({pattern_regex:'is available$',system_id:system});
  await add(3000,'Endpoint worker is available');
  assert.deepEqual([...await maskedReturns(db,[endpoint])],[endpoint.id]);
  assert.equal(endpoint.state,'open');
  assert.equal(endpoint.evidence.length,1);
});
