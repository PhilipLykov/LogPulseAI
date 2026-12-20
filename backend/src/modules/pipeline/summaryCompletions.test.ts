import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { closeDb, getDb } from '../../db/index.js';
import { PgEventSource } from '../../services/PgEventSource.js';
import type { Example } from './metaEvidence.js';
import { addSummaryCompletions } from './unitRecovery.js';

test('summary evidence for a systemd completion after a failed run', async t => {
  const pg = new PGlite();
  const db = getDb();
  let queries=0;
  t.after(async () => { await closeDb(); await pg.close(); });
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      queries++;
      pg.query(text, values).then((r: any) => cb(null, {
        ...r, command: /^\s*WITH\b/i.test(text) && r.fields?.length
          ? 'SELECT' : text.trim().split(/\s/)[0].toUpperCase(), rowCount: r.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE events(id uuid, system_id uuid, timestamp timestamptz, message text, severity text,
      template_id uuid, host text, program text, source_ip text, log_source_id uuid,
      scored_at timestamptz, acknowledged_at timestamptz, PRIMARY KEY(id,timestamp));
    CREATE TABLE event_scores(event_id text, criterion_id int, score real, score_type text DEFAULT 'event',reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE normal_behavior_templates(id uuid, system_id uuid, enabled boolean, pattern_regex text,
      program_pattern text, host_pattern text);
  `);
  const at = (time:string) => '2026-01-01T00:' + time + 'Z';
  const window = {system_id:randomUUID(), from_ts:at('40:00.000001'), to_ts:at('45:00.000001')};
  const source = new PgEventSource(db);
  const origin = {system_id:window.system_id, host:'runner', source_ip:'192.0.2.11',
    log_source_id:randomUUID(), program:'systemd', scored_at:window.to_ts};
  const unit = 'jobs@night.service';
  const event = (time:string, message:string, severity='info') => ({
    ...origin, id:randomUUID(), timestamp:at(time), template_id:randomUUID(), message, severity,
  });
  const first = event('40:43.123456', 'Finished '+unit+' - Run jobs.');
  const last = {...first, id:randomUUID(), timestamp:at('43:00.654321')};
  const failure = event('42:01', unit+": Failed with result 'exit-code'.", 'error');
  const start = event('40:41', 'Starting '+unit+' - Run jobs...');
  const stop = event('40:43.123456', unit+': Deactivated successfully.');
  const otherUnit = event('43:15', "elsewhere.service: Failed with result 'exit-code'.", 'error');
  await db('events').insert([
    start, first, stop, failure,
    event('42:01', unit+': Main process exited, code=exited, status=1/FAILURE', 'error'),
    event('42:01', 'Failed to start '+unit+' - Run jobs.', 'error'),
    {...start, id:randomUUID(), timestamp:at('42:58')}, last, {...stop, id:randomUUID(), timestamp:last.timestamp},
    otherUnit,
    // Matches the SQL substring prefilter but names a different service.
    event('44:01', 'unrelated-'+unit+": Failed with result 'exit-code'.", 'error'),
    // Neither a neighbouring interval nor another system can veto the cited pair.
    {...failure, id:randomUUID(), timestamp:at('40:00')},
    {...failure, id:randomUUID(), timestamp:window.to_ts},
    {...failure, id:randomUUID(), timestamp:at('44:00'), system_id:randomUUID()},
  ]);
  await db('event_scores').insert({event_id:failure.id, criterion_id:6, score:0.65});
  const read = async () => (await source.getWindowEvidence(window.system_id,window.from_ts,window.to_ts,
    {limit:50, excludeAcknowledged:false, filterNormal:true})).examples;
  const rows = await read();
  const selected = rows.find(r=>r.id===first.id)!;
  assert.equal(selected.count,2);
  assert.equal(selected.lastTimestamp,new Date(last.timestamp).toISOString());
  assert.ok(!rows.some(r=>r.id===last.id));
  const keys = [first.id, failure.id];
  const check = async (include:boolean, examples:Example[]=rows, initial:string[]=keys, label='') => {
    const snapshot = structuredClone(examples);
    const ids = new Set(initial);
    await addSummaryCompletions(db,window,examples,ids);
    assert.deepEqual([...ids], include ? [...initial,last.id] : initial, label);
    assert.deepEqual(examples,snapshot,'summary expansion must not rewrite the model evidence');
  };
  const isolated = async (fn:()=>Promise<void>) => {
    await pg.exec('BEGIN');
    try { await fn(); } finally { await pg.exec('ROLLBACK'); }
  };

  await t.test('append only the later raw ID, respect existing IDs and the 26-key budget',async()=>{
    const before=queries;
    await check(true);
    assert.equal(queries,before+1);
    await check(false,rows,[...keys,last.id]);
    const full=[...keys,...Array.from({length:24},()=>randomUUID())];
    const atCapacity=queries;
    await check(false,rows,full);
    assert.equal(queries,atCapacity);
    await check(true,rows,full.slice(0,25));
  });

  await t.test('both cited representatives must be present, eligible and for this unit',async()=>{
    const before=queries;
    for (const ids of [[],[first.id],[failure.id],[first.id,otherUnit.id],[first.id,start.id]])
      await check(false,rows,ids);
    for (const id of keys) {
      await check(false,rows.filter(e=>e.id!==id));
      await check(false,rows.map(e=>e.id===id ? {...e,acknowledged:true} : e));
      await check(false,rows.map(e=>e.id===id ? {...e,program:'sudo'} : e));
    }
    assert.equal(queries,before);
    for (const patch of [{count:1},{count:3},{lastTimestamp:selected.timestamp},
      {lastTimestamp:at('43:01')},{timestamp:at('40:44')}])
      await check(false,rows.map(e=>e.id===first.id ? {...e,...patch} : e),keys,JSON.stringify(patch));
    for (const patch of [{count:2},{lastTimestamp:first.timestamp},{timestamp:last.timestamp},{host:'other'}])
      await check(false,rows.map(e=>e.id===failure.id ? {...e,...patch} : e),keys,JSON.stringify(patch));
  });

  await t.test('grouped failures and completions add the latest pair together or neither',async()=>{
    await isolated(async()=>{
      const latestFailure={...failure,id:randomUUID(),timestamp:at('42:45')};
      const middle={...first,id:randomUUID(),timestamp:at('41:05')};
      await db('events').insert([latestFailure,middle]);
      const examples=await read();
      assert.equal(examples.find(e=>e.id===first.id)?.count,3);
      assert.equal(examples.find(e=>e.id===failure.id)?.count,2);
      const ids=new Set([...keys,...Array.from({length:22},()=>randomUUID())]);
      const initial=[...ids];
      await addSummaryCompletions(db,window,examples,ids);
      assert.deepEqual([...ids],[...initial,latestFailure.id,last.id]);
      await check(false,examples,[...initial,randomUUID()]);
      // Same text on an unrelated template cannot corroborate the old group.
      await db('events').where({id:latestFailure.id}).update({template_id:randomUUID()});
      await check(false,examples);
    });
  });

  await t.test('one bounded query serves four units, with no partial result beyond either limit',async()=>{
    await isolated(async()=>{
      const pairs=Array.from({length:4},(_,i)=>{
        const service='job'+i+'.service';
        const early=event('40:10','Finished '+service+' - Run jobs.');
        const failed=event('42:00',service+": Failed with result 'exit-code'.",'error');
        const late={...early,id:randomUUID(),timestamp:at('44:00')};
        return {early,failed,late};
      });
      await db('events').insert(pairs.flatMap(p=>[p.early,p.failed,p.late]));
      const examples=await read();
      const four=pairs.flatMap(p=>[p.early.id,p.failed.id]);
      const ids=new Set(four);
      const before=queries;
      await addSummaryCompletions(db,window,examples,ids);
      assert.deepEqual(ids,new Set([...four,...pairs.map(p=>p.late.id)]));
      await check(false,examples,[...keys,...four]);
      assert.equal(queries,before+1);
    });
    await isolated(async()=>{
      // Fill the remaining 246 of 256 SQL slots with a different unit
      // that happens to contain the target name. One more makes the read
      // incomplete, even if the visible target already has all its rows.
      const noise=event('44:30','prefix-'+unit+': Deactivated successfully.');
      await db('events').insert(Array.from({length:246},()=>({...noise,id:randomUUID()})));
      await check(true);
      await db('events').insert(noise);
      await check(false);
    });
  });

  await t.test('a changed, missing or ambiguous raw witness invalidates the addition',async()=>{
    for (const [id,patch] of [
      [last.id,{template_id:randomUUID()}], [last.id,{template_id:null}],
      [last.id,{message:'Finished '+unit+' - Process other jobs.'}],
      [last.id,{severity:'notice'}], [last.id,{program:'sudo'}],
      [last.id,{host:'elsewhere'}], [last.id,{source_ip:'192.0.2.12'}], [last.id,{log_source_id:randomUUID()}],
      [last.id,{acknowledged_at:window.to_ts}], [last.id,{scored_at:null}],
      [last.id,{timestamp:at('43:01')}], [last.id,{timestamp:window.to_ts}],
      [first.id,{timestamp:at('40:42')}], [first.id,{acknowledged_at:window.to_ts}],
      [failure.id,{log_source_id:randomUUID()}], [failure.id,{source_ip:'192.0.2.12'}],
      [failure.id,{program:'sudo'}], [failure.id,{acknowledged_at:window.to_ts}], [failure.id,{scored_at:null}],
      [failure.id,{severity:'warning'}],
      [failure.id,{message:"other.service: Failed with result 'exit-code'."}],
    ] as const) await isolated(async()=>{
      await db('events').where({id}).update(patch);
      await check(false,rows,keys,JSON.stringify(patch));
    });
    for (const patch of [{host:'-'},{source_ip:null},{log_source_id:null}]) await isolated(async()=>{
      await db('events').update(patch);
      await check(false,rows,keys,JSON.stringify(patch));
    });
  });

  await t.test('inspect unselected rows and require the later completion to follow the failure',async()=>{
    for (const extra of [
      {...first,id:randomUUID(),timestamp:at('41:00')},
      event('44:00',unit+": Failed with result 'exit-code'.",'error'),
      event('44:00',unit+': Main process exited, code=exited, status=203/EXEC','error'),
      {...start,id:randomUUID(),timestamp:at('44:00')},
      event('44:00',unit+': Unknown transition.'),
    ]) await isolated(async()=>{
      await db('events').insert(extra);
      await check(false,rows,keys,extra.message);
    });
    // Re-read so failure is genuine but no longer between the two successes.
    for(const timestamp of [first.timestamp, last.timestamp, at('44:00')]) await isolated(async()=>{
      await db('events').where({timestamp:failure.timestamp}).update({timestamp});
      await check(false,await read(),keys,timestamp);
    });
  });

  await t.test('strict order uses PostgreSQL microseconds even when model timestamps coincide',async()=>{
    for (const [timestamp,include] of [[at('43:00.654320'),true],[at('43:00.654322'),false]] as const) {
      await isolated(async()=>{
        await db('events').where({timestamp:failure.timestamp}).update({timestamp});
        const examples=await read();
        assert.equal(examples.find(r=>r.id===failure.id)?.timestamp,selected.lastTimestamp);
        await check(include,examples,keys,timestamp);
      });
    }
  });

  await t.test('recheck matching operator exemptions added after sampling, including global rules',async()=>{
    const rule={id:randomUUID(),system_id:window.system_id,enabled:true,pattern_regex:'^Finished ',
      program_pattern:'^systemd$',host_pattern:'^runner$'};
    for (const change of [{},{system_id:null},{pattern_regex:'Failed with result'}]) await isolated(async()=>{
      await db('normal_behavior_templates').insert({...rule,...change});
      await check(false);
    });
    for (const change of [{enabled:false},{system_id:randomUUID()},{program_pattern:'^sudo$'},{host_pattern:'^other$'}])
      await isolated(async()=>{
        await db('normal_behavior_templates').insert({...rule,...change});
        await check(true);
      });
  });

  await t.test('later failure after an intervening Finished remains visible for the same task',async()=>{
    await isolated(async()=>{
      const relapse={...failure,id:randomUUID(),timestamp:at('44:40')};
      const retry={...start,id:randomUUID(),timestamp:at('44:37')};
      const failedRequest=event('44:40','Failed to start '+unit+' - Run jobs.','error');
      await db('events').insert([relapse,retry,failedRequest]);
      const examples=await read();
      const baseline=structuredClone(examples);
      const ids=new Set(keys);
      await addSummaryCompletions(db,window,examples,ids);
      assert.deepEqual([...ids],[...keys,last.id,relapse.id]);
      assert.deepEqual(examples,baseline);
      // No partial pair, cross-source proof, acknowledgement or changed task.
      await check(false,examples,[...keys,...Array.from({length:23},()=>randomUUID())]);
      for(const [row,patch] of [
        [relapse,{acknowledged_at:window.to_ts}], [relapse,{template_id:randomUUID()}],
        [retry,{host:'elsewhere'}], [retry,{message:'Starting '+unit+' - Another task...'}],
        [failedRequest,{message:'Failed to start '+unit+' - Another task.'}],
      ] as const) {
        await pg.exec('SAVEPOINT invalid');
        await db('events').where({id:row.id}).update(patch);
        await check(false,examples,keys,JSON.stringify(patch));
        await pg.exec('ROLLBACK TO invalid');
      }
      await db('events').insert({...retry,id:randomUUID(),timestamp:at('44:55')});
      await check(false,examples,keys,'pending restart after the second failure');
    });
  });

  await t.test('a single intervening success does not hide a grouped recurrence',async()=>{
    await isolated(async()=>{
      await db('events').where({id:first.id}).delete();
      const failedAgain={...failure,id:randomUUID(),timestamp:at('43:00.654322')};
      await db('events').insert(failedAgain);
      const ids=new Set([failure.id,last.id]);
      await addSummaryCompletions(db,window,await read(),ids);
      assert.deepEqual([...ids],[failure.id,last.id,failedAgain.id]);
      await db('events').where({id:failedAgain.id}).update({timestamp:last.timestamp});
      await check(false,await read(),[failure.id,last.id],'contradictory outcomes at the same microsecond');
    });
  });

  await t.test('a tied start and finish after failure show the finished record without inferring a restart',async()=>{
    const move = async (stamp:string) => {
      await db('events').where({message:start.message,timestamp:at('42:58')}).update({timestamp:stamp});
    };
    for (const [stamp,include] of [[at('43:00.654320'),true],[last.timestamp,true],[at('43:00.654322'),false]] as const)
      await isolated(async()=>{
        await move(stamp);
        await check(include,await read(),keys,stamp);
      });
    // No ordering by ID or coarse JS time. Reject a failure and finish at the
    // same instant, multiple starts, or an ambiguous or untrusted emitter.
    for (const patch of [{severity:'warning'},{host:'other'},{program:'sh'},
      {log_source_id:randomUUID()},{source_ip:'192.0.2.42'},{message:'Starting '+unit+' - Other task...'},
      {acknowledged_at:window.to_ts},{scored_at:null},{template_id:null}]) await isolated(async()=>{
        await move(last.timestamp);
        await db('events').where({message:start.message,timestamp:last.timestamp}).update(patch);
        await check(false,rows,keys,JSON.stringify(patch));
      });
    await isolated(async()=>{
      await move(last.timestamp);
      await db('events').where({timestamp:failure.timestamp}).update({timestamp:last.timestamp});
      await check(false,await read());
    });
    for (const row of [start,last]) await isolated(async()=>{
      await move(last.timestamp);
      await db('events').insert({...row,id:randomUUID(),timestamp:last.timestamp});
      await check(false,await read());
    });
    await isolated(async()=>{
      await move(last.timestamp);
      await db('normal_behavior_templates').insert({id:randomUUID(),enabled:true,pattern_regex:'^Starting '});
      await check(false);
    });
  });

  await t.test('verify an earlier template separately before following the cited completion group',async()=>{
    await isolated(async()=>{
      const prefix={...first,id:randomUUID(),timestamp:at('40:20'),template_id:randomUUID()};
      await db('events').insert(prefix);
      const examples=await read();
      const old=examples.find(r=>r.id===prefix.id)!;
      assert.equal(old.count,1);
      assert.equal(examples.find(r=>r.id===first.id)?.count,2);
      await check(true,examples);
      await check(false,examples.filter(r=>r.id!==old.id));
      await check(false,examples,[prefix.id,failure.id]);
      for(const patch of [{count:2},{lastTimestamp:first.timestamp},{severity:'error'},{host:'elsewhere'},
        {program:'sudo'},{acknowledged:true}]) {
        await check(false,examples.map(e=>e.id===old.id ? {...e,...patch} : e));
      }
      for(const patch of [{host:'other'},{log_source_id:randomUUID()},{severity:'warning'},
        {template_id:null},{source_ip:'192.0.2.12'},{scored_at:null},{acknowledged_at:window.to_ts}]) {
        await pg.exec('SAVEPOINT altered');
        await db('events').where({id:prefix.id}).update(patch);
        await check(false,examples);
        await pg.exec('ROLLBACK TO altered');
      }
      // An unrelated group may not supply the first or last timestamp.
      for (const stamp of [first.timestamp,at('41:00'),at('42:30'),at('44:00')]) {
        await db('events').where({id:prefix.id}).update({timestamp:stamp});
        await check(false,await read(),keys,stamp);
      }
    });
  });

  await t.test('a different task name or a reused event identifier cannot corroborate completion',async()=>{
    for (const [id,patch] of [
      [start.id,{message:'Starting '+unit+' - Changed job...'}],
      [last.id,{id:first.id}],
    ] as const) await isolated(async()=>{
      await db('events').where({id}).update(patch);
      await check(false,rows,keys,JSON.stringify(patch));
    });
    await isolated(async()=>{
      await db('events').where({message:'Failed to start '+unit+' - Run jobs.'})
        .update({message:'Failed to start '+unit+' - Other job.'});
      await check(false);
    });
  });
});
