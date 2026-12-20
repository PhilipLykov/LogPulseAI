import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { EsEventSource } from '../../services/EsEventSource.js';
import { registerScoresRoutes } from './routes.js';

test('grouped score drilldown uses one matching set and an attributable representative', async t => {
  const pg = new PGlite();
  const db = getDb();
  let last = {text:'',values:[] as unknown[]};
  t.after(async () => { await closeDb(); await pg.close(); });
  db.client.acquireConnection = async () => ({
    query({text,values}:any, cb:any) {
      if (text.includes('WITH candidates')) last = {text,values};
      pg.query(text,values).then(result => cb(null, {
        ...result, command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:result.affectedRows,
      }),cb);
    },
  });
  db.client.releaseConnection = async () => {};
  const key='00000000-0000-0000-0000-000000000001';
  const single='00000000-0000-0000-0000-000000000002';
  const other='00000000-0000-0000-0000-000000000003';
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    INSERT INTO app_config VALUES ('dashboard_config','{"score_display_window_days":2}');
    CREATE TABLE monitored_systems(id text PRIMARY KEY,event_source text,es_connection_id text,es_config jsonb);
    INSERT INTO monitored_systems VALUES ('a','postgresql',NULL,NULL),('b','postgresql',NULL,NULL),
      ('es','elasticsearch','local','{"index_pattern":"test"}');
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id text,trigger text,from_ts timestamptz,to_ts timestamptz);
    CREATE TABLE criteria(id int PRIMARY KEY,slug text,name text);
    INSERT INTO criteria VALUES (1,'it_security','Security'),(2,'performance_degradation','Performance');
    CREATE TABLE normal_behavior_templates(id text,system_id text,enabled bool,pattern text,pattern_regex text,
      host_pattern text,program_pattern text);
    INSERT INTO normal_behavior_templates VALUES ('rule','a',true,'.*','^routine$','^lab$','^agent$');
    CREATE TABLE events(id uuid,template_id uuid,system_id text,timestamp timestamptz,acknowledged_at timestamptz,
      message text,severity text,program text,host text,source_ip varchar(45),PRIMARY KEY(id,timestamp)) PARTITION BY RANGE(timestamp);
    CREATE TABLE event_leaf PARTITION OF events DEFAULT;
    CREATE INDEX ON events(system_id,timestamp);
    CREATE INDEX ON events(template_id) WHERE template_id IS NOT NULL;
    CREATE INDEX ON events((id::text));
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text,severity_label text,reason_codes jsonb,
      PRIMARY KEY(event_id,criterion_id,score_type));
    CREATE INDEX score_id ON event_scores(criterion_id);
    CREATE TABLE es_event_metadata(system_id text,es_event_id text,template_id uuid,event_timestamp timestamptz,
      acknowledged_at timestamptz);
    INSERT INTO events SELECT md5(n::text)::uuid,'${key}',
      CASE WHEN n=5 THEN 'b' ELSE 'a' END,now()-(CASE n WHEN 6 THEN 72 WHEN 7 THEN -3 ELSE n END)*interval '1 hour',
      CASE WHEN n=2 THEN now() END,
      CASE WHEN n IN (3,4) THEN 'routine' ELSE 'message '||n END,
      CASE WHEN n=2 THEN 'error' ELSE 'warning' END,
      CASE WHEN n=2 THEN 'worker' ELSE 'agent' END,
      CASE WHEN n=3 THEN 'lab' ELSE 'main' END,'192.0.2.1'
      FROM generate_series(1,8) n;
    INSERT INTO events VALUES ('${single}',NULL,'a',now()-interval '1 hour',now(),'one','warning','agent',NULL,NULL),
      ('${key}','${other}','a',now()-interval '1 hour',NULL,'belongs elsewhere','info','agent','main',NULL);
    INSERT INTO event_scores
      SELECT md5(n::text)::uuid::text,1,(ARRAY[0.4,0.9,1,0.5,1,1,1,0.1])[n],'event','label '||n,jsonb_build_array(n)
      FROM generate_series(1,8) n;
    INSERT INTO event_scores VALUES ('${single}',1,0.8,'event',NULL,NULL),('${key}',1,0.2,'event',NULL,NULL),
      (md5('1')::uuid::text,2,1,'event',NULL,NULL),(md5('1')::uuid::text,1,1,'meta',NULL,NULL);
  `);
  const routes = new Map<string,any>();
  await registerScoresRoutes({get(path:string,_auth:any,handler:any) { routes.set(path,handler); }} as any);
  const base='/api/v1/systems/:systemId/event-scores/grouped';
  await t.test('private exclusion proofs never appear in individual score responses', async () => {
    const eventId='opaque/key:01';
    const get=()=>routes.get('/api/v1/events/:eventId/scores')({params:{eventId}},
      {send:(v:unknown)=>v,code:(n:number)=>({send:()=>n})});
    await db('event_scores').insert({event_id:eventId,criterion_id:1,score_type:'normal_skip_v1',
      score:0,reason_codes:'["es","private-owner"]'});
    assert.equal(await get(),404);
    await db('event_scores').insert({event_id:eventId,criterion_id:1,score_type:'event',score:0.42});
    const visible=await get();
    assert.deepEqual(visible.map((r:any)=>[r.score_type,r.score]),[['event',0.42]]);
    assert.equal(JSON.stringify(visible).includes('private-owner'),false);
    await db('event_scores').where({event_id:eventId}).del();
  });
  const query = {criterion_id:'1',min_score:'0.3'};
  const ungrouped = () => routes.get('/api/v1/systems/:systemId/event-scores')(
    {params:{systemId:'a'},query},{send:(v:any)=>v});
  await t.test('legacy PG scores apply ACK, the compiled pattern and nullable host and program', async () => {
    // Unlike grouped scores this endpoint includes events outside the display range.
    const messages = async () => (await ungrouped()).map((e:any)=>e.message).sort();
    assert.deepEqual(await messages(),['message 1','message 6','message 7','routine']);
    await pg.exec(`UPDATE events SET acknowledged_at=NULL WHERE id='${single}';
      INSERT INTO normal_behavior_templates VALUES ('any',NULL,true,'ignore','^ONE$','^$','^agent$')`);
    assert.deepEqual(await messages(),['message 1','message 6','message 7','routine']);
    await pg.exec(`UPDATE events SET acknowledged_at=now() WHERE id='${single}';
      DELETE FROM normal_behavior_templates WHERE id='any'`);
  });
  const visible = {...query,show_acknowledged:'true'};
  const call = (q:object,groupKey?:string,systemId='a') => routes.get(base+(groupKey?'/:groupKey/events':''))(
    {params:{systemId,groupKey},query:q},
    {send:(v:any)=>v,code:(n:number)=>({send:()=>n})});
  const period = '11111111-1111-4111-8111-111111111111';
  await pg.exec(`INSERT INTO windows SELECT '${period}', 'a', 'time', min(timestamp),max(timestamp)
    FROM events WHERE message IN ('message 1','message 2')`);
  const scoped = {...visible,window_id:period};
  const rowsInWindow = await call(scoped);
  assert.equal(rowsInWindow.length,1);
  assert.equal(rowsInWindow[0].occurrence_count,1);
  assert.equal(rowsInWindow[0].message,'message 2');
  assert.equal((await call(scoped,key)).length,1);
  assert.equal(await call(scoped,undefined,'b'),404);
  assert.equal(await call({...query,window_id:'broken'}),400);
  await pg.exec(`UPDATE windows SET trigger='manual'`);
  assert.equal(await call(scoped),404);
  const hidden=await call(query);
  assert.equal(hidden.length,1);
  assert.equal(hidden[0].occurrence_count,2);
  assert.equal(hidden[0].message,'routine');
  assert.equal(hidden[0].acknowledged_count,0);
  assert.equal((await call(query,key)).length,2);
  assert.equal((await call(query,single)).length,0);
  const [mixed,one]=await call(visible);
  assert.equal(mixed.group_key,key);
  assert.equal(mixed.acknowledged_count,1);
  assert.equal(mixed.acknowledged,false);
  assert.equal(mixed.occurrence_count,3);
  assert.equal(mixed.message,'message 2');
  assert.equal(mixed.program,'worker');
  assert.equal(mixed.severity,'error');
  assert.equal(mixed.severity_label,'label 2');
  assert.deepEqual(mixed.reason_codes,[2]);
  assert.deepEqual(mixed.hosts,['main']);
  assert.deepEqual(mixed.source_ips,['192.0.2.1']);
  assert.equal(one.acknowledged,true);
  assert.equal(one.acknowledged_count,1);
  assert.deepEqual(one.hosts,[]);
  assert.equal((await call(visible,single))[0].message,'one');
  const details=await call(visible,key);
  assert.deepEqual(details.map((d:any)=>d.message),['message 2','routine','message 1']);
  assert.equal(details[0].event_id,mixed.event_id);
  assert.equal((await call({...visible,limit:'1'},key))[0].event_id,mixed.event_id);
  assert.equal((await call({...visible,min_score:'0'},key)).length,4);
  assert.equal((await call({...visible,criterion_id:'2'},key)).length,1);
  assert.equal(await call({...visible,criterion_id:'0'}),400);
  assert.equal(await call({...visible,min_score:'NaN'}),400);
  assert.equal(await call(visible,'bad key'),400);
  assert.equal(await call(visible,'invalid'),400);
  assert.equal(await call(visible,key,'unknown'),404);

  await t.test('detail pages cover 500+ events once in PG score, microsecond and UUID order',async t=>{
    await pg.exec('BEGIN');
    t.after(async()=>{await pg.exec('ROLLBACK');});
    const group='22222222-2222-4222-8222-222222222222';
    const window='33333333-3333-4333-8333-333333333333';
    // All timestamps fit inside one JS millisecond. Three events tie at
    // every microsecond, with close float scores and mixed ACK/normal rows.
    await pg.exec(`
      INSERT INTO windows SELECT '${window}','a','time',date_trunc('hour',now())-interval '1 hour'+interval '1 microsecond',
        date_trunc('hour',now())-interval '1 hour'+interval '309 microseconds';
      INSERT INTO events
      SELECT md5('page'||i)::uuid,'${group}',CASE WHEN i%29=0 THEN 'b' ELSE 'a' END,
        date_trunc('hour',now())-interval '1 hour'+(i/3)*interval '1 microsecond',
        CASE WHEN i%11=0 THEN now() END, CASE WHEN i%17=0 THEN 'routine' ELSE 'private message '||i END,
        'info','agent','lab','192.0.2.1' FROM generate_series(0,929) i;
      INSERT INTO event_scores
      SELECT md5('page'||i)::uuid::text,1,
        CASE WHEN i%13=0 THEN 0.1 WHEN (i/3)%2=0 THEN 0.7234531 ELSE 0.7234532 END,
        'event',NULL,NULL FROM generate_series(0,929) i;
      INSERT INTO event_scores SELECT md5('page'||i)::uuid::text,2,1,'event',NULL,NULL FROM generate_series(0,929) i;
    `);
    const expected=(await pg.query<{id:string}>(`
      SELECT e.id FROM events e JOIN event_scores s ON s.event_id=e.id::text
      JOIN windows w ON w.id='${window}' AND w.system_id=e.system_id
      WHERE e.template_id='${group}' AND s.score_type='event' AND s.criterion_id=1 AND s.score>=0.3
        AND e.timestamp>=w.from_ts AND e.timestamp<w.to_ts AND e.message<>'routine' AND e.acknowledged_at IS NULL
      ORDER BY s.score DESC,e.timestamp DESC,e.id DESC`)).rows.map(r=>r.id);
    assert.ok(expected.length>500);
    const scope={...query,window_id:window,limit:'100'};
    const [summary]=await call(scope);
    assert.equal(summary.occurrence_count,expected.length);
    assert.ok(!('page_cursor' in summary));
    const seen:string[]=[];
    let after:string|undefined;
    for(let i=0;i<expected.length;i+=100){
      const page=await call({...scope,after},group);
      assert.ok(Array.isArray(page),'HTTP '+page);
      assert.equal(page.length,Math.min(100,expected.length-i));
      for (const event of page) {
        assert.match(event.page_cursor,/^[\w-]+$/);
        assert.ok(!('page_stamp' in event));
        assert.ok(!Buffer.from(event.page_cursor,'base64url').includes('private message'));
        assert.equal(event.criterion_id,1);
        assert.equal(event.acknowledged_at,null);
        seen.push(event.event_id);
      }
      after=page.at(-1).page_cursor;
    }
    assert.deepEqual(seen,expected);
    assert.deepEqual(await call({...scope,after},group),[]);
    assert.doesNotMatch(last.text,/\bOFFSET\b/i);
    assert.equal((await call({...scope,limit:'999'},group)).length,500);
    const [first,second]=await call(scope,group);
    const next={...scope,after:first.page_cursor};
    assert.equal((await call(next,group))[0].event_id,second.event_id);
    assert.equal(await call({...scope,after:first.page_cursor},other),409);
    assert.equal(await call({...query,after:first.page_cursor},group,'b'),409);
    assert.equal(await call({...next,window_id:undefined},group),409);
    assert.equal(await call({...next,criterion_id:'2'},group),409);
    assert.equal(await call({...next,min_score:'0'},group),409);
    assert.equal(await call({...next,show_acknowledged:'true'},group),409);
    assert.equal(await call({...next,limit:'500'},group),409);
    assert.equal(await call(next),400);
    assert.equal(await call({...next,criterion_id:undefined},group),400);
    assert.ok(!('page_cursor' in (await call({limit:'1'},group))[0]));
    for (const bad of ['', 'x'.repeat(4000), "' OR 1=1 --", [first.page_cursor], null]) {
      assert.equal(await call({...scope,after:bad},group),400);
    }
    const tampered=(first.page_cursor[0]==='A'?'B':'A')+first.page_cursor.slice(1);
    assert.equal(await call({...scope,after:tampered},group),409);
    const asUser=routes.get(base+'/:groupKey/events');
    assert.equal(await asUser({params:{systemId:'a',groupKey:group},query:next,currentUser:{id:'another'}},
      {send:(v:any)=>v,code:(n:number)=>({send:()=>n})}),409);
    for (const sql of [
      "UPDATE windows SET from_ts=from_ts+interval '1 microsecond' WHERE id='"+window+"'",
      "UPDATE windows SET trigger='manual' WHERE id='"+window+"'",
      "UPDATE events SET acknowledged_at=now() WHERE id='"+first.event_id+"'",
      "UPDATE events SET message='routine' WHERE id='"+first.event_id+"'",
      "UPDATE event_scores SET score=0.4 WHERE event_id='"+first.event_id+"' AND criterion_id=1",
      "DELETE FROM events WHERE id='"+first.event_id+"'",
    ]){
      await pg.exec('SAVEPOINT anchor; '+sql);
      assert.equal(await call(next,group),409,sql);
      await pg.exec('ROLLBACK TO anchor; RELEASE SAVEPOINT anchor');
    }
  });

  await t.test('rolling pages keep their initial interval, reject a changed period and expire',async t=>{
    await pg.exec('BEGIN');
    t.after(async()=>{await pg.exec('ROLLBACK');});
    const scope={...query,limit:'1'};
    const now=Date.now();
    let clock=now;
    t.mock.method(Date,'now',()=>clock);
    const [first]=await call(scope,key);
    const next={...scope,after:first.page_cursor};
    await pg.exec(`INSERT INTO events VALUES(md5('later')::uuid,'${key}','a',now()+interval '2 seconds',NULL,
      'later','info','worker','main',NULL);
      INSERT INTO event_scores VALUES(md5('later')::uuid::text,1,0.49,'event',NULL,NULL)`);
    clock+=10_000;
    assert.equal((await call(next,key))[0].message,'message 1');
    assert.equal((await call({...query,limit:'2'},key))[1].message,'later');
    await pg.exec(`UPDATE app_config SET value='{"score_display_window_days":3}' WHERE key='dashboard_config'`);
    assert.equal(await call(next,key),409);
    await pg.exec(`UPDATE app_config SET value='{"score_display_window_days":2}' WHERE key='dashboard_config'`);
    clock=now+16*60_000;
    assert.equal(await call(next,key),409);
  });

  await t.test('repeated text is not aggregated, and the plan retains only a bounded winner set',async t => {
    await pg.exec(`
      INSERT INTO events SELECT md5('x'||n)::uuid,'${key}','a',now()-interval '1 minute',NULL,
        repeat('test',180),'info','worker','main','192.0.2.1' FROM generate_series(1,10000) n;
      INSERT INTO event_scores SELECT md5('x'||n)::uuid::text,1,0.45,'event','legacy','[]'
        FROM generate_series(1,10000) n;
      ANALYZE events; ANALYZE event_scores;
    `);
    const rows=await call(visible);
    assert.equal(rows[0].occurrence_count,10003);
    assert.equal(rows[0].message,'message 2');
    assert.doesNotMatch(last.text,/array_agg\s*\(\s*\w+\.(message|reason_codes)/i);
    // Compare the two aggregation strategies on identical criteria, host,
    // severity, program and group. Timings are diagnostic, never a CI gate.
    await pg.exec("DELETE FROM events WHERE message NOT LIKE 'test%'; DELETE FROM normal_behavior_templates; ANALYZE events");
    const legacy = `
      SELECT coalesce(e.template_id::text,e.id::text) AS group_key,
        (array_agg(e.message ORDER BY e.timestamp DESC))[1] AS message,e.severity,e.program,
        c.slug,c.name,max(s.score),(array_agg(s.severity_label ORDER BY s.score DESC))[1],
        (array_agg(s.reason_codes ORDER BY s.score DESC))[1],count(*), min(e.timestamp), max(e.timestamp),
        array_agg(DISTINCT e.host),array_agg(DISTINCT e.source_ip),bool_or(e.acknowledged_at IS NOT NULL)
      FROM event_scores s JOIN events e ON s.event_id=e.id::text JOIN criteria c ON c.id=s.criterion_id
      WHERE s.score_type='event' AND e.system_id='a' AND e.timestamp>=now()-interval '2 days'
        AND s.criterion_id=1 AND NOT EXISTS (SELECT FROM normal_behavior_templates n WHERE n.enabled
          AND (n.system_id IS NULL OR n.system_id=e.system_id) AND e.message ~* n.pattern
          AND (n.host_pattern IS NULL OR e.host ~* n.host_pattern)
          AND (n.program_pattern IS NULL OR e.program ~* n.program_pattern))
      GROUP BY group_key,e.severity,e.program,c.slug,c.name HAVING max(s.score)>=0.3 ORDER BY max(s.score) DESC LIMIT 30`;
    for (const candidate of [false,true,true,false]) {
      const plan=await pg.query<any>('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+(candidate?last.text:legacy),
        candidate?last.values:[]);
      const stats=plan.rows[0]['QUERY PLAN'][0];
      t.diagnostic(JSON.stringify({candidate,ms:stats['Execution Time'],hits:stats.Plan['Shared Hit Blocks'],
        temp:stats.Plan['Temp Written Blocks']}));
      assert.equal(stats.Plan['Actual Rows'],1);
    }
  });
  await t.test('external groups use the same contract and never read PG events for a missing ES ID',async t => {
    await pg.exec(`
      INSERT INTO es_event_metadata VALUES ('es','remote','${key}',now()-interval '1 hour',now());
      INSERT INTO event_scores VALUES ('remote',1,0.9,'event','alert','["high"]');
    `);
    let available=true;
    t.mock.method(EsEventSource.prototype,'getSystemEvents',async()=>available ?
      [{id:'remote',system_id:'es',host:'ext',message:'external',severity:'error',program:'agent'}] : []);
    const [group]=await call(visible,undefined,'es');
    assert.equal(group.message,'external');
    assert.equal(group.acknowledged,true);
    assert.equal((await call(visible,key,'es'))[0].event_id,'remote');
    assert.deepEqual(await call(query,key,'es'),[]);
    available=false;
    assert.equal(await call(visible,key,'es'),503);
  });
  await t.test('external pages bind text IDs, use microsecond metadata and recheck ACK and normal rules',async t=>{
    const group='44444444-4444-4444-8444-444444444444';
    const window='55555555-5555-4555-8555-555555555555';
    const lo='2025-01-02T03:04:05.123001Z', hi='2025-01-02T03:04:05.123007Z';
    await db('windows').insert({id:window,system_id:'es',trigger:'time',from_ts:lo,to_ts:hi});
    await pg.exec(`INSERT INTO normal_behavior_templates VALUES
      ('es-rule','es',true,'ignore','^ignored$','^ext$','^app$')`);
    const anchor="external-id-'?; DROP TABLE events --";
    const docs=['low','second',anchor,'ignored','hidden','too-small','upper'];
    for(const [i,id] of docs.entries()){
      await db('es_event_metadata').insert({system_id:'es',template_id:group,es_event_id:id,
        event_timestamp:'2025-01-02T03:04:05.12300'+(i+1)+'Z',acknowledged_at:id==='hidden'?hi:null});
      await db('event_scores').insert({event_id:id,criterion_id:1,score:id==='too-small'?0.1:0.8,score_type:'event'});
    }
    let requests=0;
    t.mock.method(EsEventSource.prototype,'getSystemEvents',async(systemId:string,filters:any)=>{
      assert.equal(systemId,'es');
      assert.equal(filters.from,lo);
      assert.equal(filters.to,hi);
      assert.ok(!filters.event_ids.includes('upper') && !filters.event_ids.includes('too-small'));
      requests++;
      return filters.event_ids.map((id:string)=>({id,system_id:systemId,message:id,host:'ext',program:'app'}));
    });
    const scope={...query,limit:'1',window_id:window};
    const [first]=await call(scope,group,'es');
    assert.equal(first.event_id,anchor);
    assert.ok(!Buffer.from(first.page_cursor,'base64url').includes('external-id'));
    const next={...scope,after:first.page_cursor};
    assert.equal(await call({...next,show_acknowledged:'true'},group,'es'),409);
    assert.equal(requests,1);
    const [second]=await call(next,group,'es');
    assert.equal(second.event_id,'second');
    assert.ok(!last.text.includes(anchor));
    assert.ok(last.values.includes(anchor));
    const [low]=await call({...scope,after:second.page_cursor},group,'es');
    assert.equal(low.event_id,'low');
    assert.deepEqual(await call({...scope,after:low.page_cursor},group,'es'),[]);
    assert.equal((await call({...scope,show_acknowledged:'true'},group,'es'))[0].event_id,'hidden');
    await db('normal_behavior_templates').where({id:'es-rule'}).update({pattern_regex:'^external-id'});
    assert.equal(await call(next,group,'es'),409);
    await db('es_event_metadata').where({es_event_id:anchor}).update({acknowledged_at:hi});
    assert.equal(await call(next,group,'es'),409);
  });
  await t.test('ES fetches only the requested page unless normal rules require more candidates',async t=>{
    const group='66666666-6666-4666-8666-666666666666';
    await pg.exec(`
      INSERT INTO es_event_metadata SELECT 'es','bulk-'||n,'${group}',
        now()-interval '1 hour'+n*interval '1 microsecond',NULL FROM generate_series(1,630) n;
      INSERT INTO event_scores SELECT 'bulk-'||n,1,0.5,'event',NULL,NULL FROM generate_series(1,630) n;
      UPDATE normal_behavior_templates SET pattern_regex='^ignored$' WHERE id='es-rule';
    `);
    const requests:number[]=[];
    t.mock.method(EsEventSource.prototype,'getSystemEvents',async(systemId:string,filters:any)=>{
      const ids:string[]=filters.event_ids;
      requests.push(ids.length);
      // External retrieval order is unrelated to score order.
      return [...ids].reverse().map(id=>({id,system_id:systemId,message:id==='bulk-410'?'ignored':id,
        host:'ext',program:'app'}));
    });
    const scope={...query,limit:'100'};
    const first=await call(scope,group,'es');
    const second=await call({...scope,after:first[99].page_cursor},group,'es');
    assert.deepEqual(requests,[100,101]);
    const third=await call({...scope,after:second[99].page_cursor},group,'es');
    assert.deepEqual([...first,...second,...third].map(row=>row.event_id),
      Array.from({length:301},(_,i)=>'bulk-'+(630-i)).filter(id=>id!=='bulk-410'));
    assert.deepEqual(requests,[100,101,101,330]);
  });
});
