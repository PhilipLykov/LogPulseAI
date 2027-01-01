import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import { getDb, closeDb } from '../../db/index.js';
import { DeliveryBatch, IngestLedger, ingestLedger, newSourceFlow } from './ingestFlow.js';
import { computeNormalizedHash, deliveryRemainder, discardRemainder, normalizeEntry } from './normalize.js';
import { loadPrecisionBoundary, PRECISION_BOUNDARY_KEY, PROBE_BOUNDARY_KEY } from './deliveryPrecision.js';
import { redactEvent } from './redact.js';
import { reassembleMultilineEntries } from './multiline.js';
import { registerIngestRoutes } from './routes.js';

const base = { message:'authentication failure', timestamp:'2026-04-16T10:00:05Z',
  host:'example-host', source_ip:'192.0.2.1', program:'sshd', pid:'123', pri:'11', collector:'fluent-bit' };

test('syslog identifiers distinguish otherwise identical rows and never use the ephemeral source port', () => {
  const key = (more: Record<string,unknown>) => computeNormalizedHash(normalizeEntry({...base,...more})!);
  for (const v of [{pid:'321'},{seq:1},{msgid:'msg-1'}]) assert.notEqual(key(v),key({}));
  assert.equal(key({pid:123,msgid:'-'}),key({source_ip:'udp://192.0.2.1:42551'}));
  assert.equal(key({pid:'-'}),key({pid:undefined}));
  assert.equal(key({pid:'0',seq:'0'}),key({pid:0,seq:0}));
});

test('delivery precision survives normalization and redaction without extending the stored event', () => {
  const at = (tail:string) => '2026-04-16T10:00:05.671'+tail+'Z';
  const asEvent = (timestamp:string, more = {}) => redactEvent(normalizeEntry({...base,timestamp,...more})!);
  const key = (timestamp:string, more = {}) => computeNormalizedHash(asEvent(timestamp, more));
  const first = asEvent(at('425'));
  const second = asEvent(at('426'));
  assert.equal(first.timestamp,at(''));
  assert.equal(second.timestamp,first.timestamp);
  assert.equal(deliveryRemainder(first),425000);
  assert.equal(JSON.stringify(first),JSON.stringify(second));
  assert.notEqual(key(at('425')),key(at('426')));
  assert.notEqual(key(at('426001')),key(at('426002')));
  assert.equal(key(at('426')),key(at('426000')));
  assert.equal(key(at('426')),key('2026-04-16T12:00:05.671426+02:00'));
  assert.equal(key(at('426')),key(at(''),{timestamp:Date.parse(at(''))*1000+426}));
  assert.equal(key(at('')),key(at('000000'),{sub_ms:1,'sub-ms-ns':1}));
  assert.equal(key(at('')),computeNormalizedHash(first,undefined,false,true));
  const stable = {connector_id:'adapter',external_id:'record'};
  assert.equal(key(at('425'),stable),key(at('426'),stable));
  assert.notEqual(key(at('425'),{connector_id:'adapter'}),key(at('426'),{connector_id:'adapter'}));
  discardRemainder(first);
  assert.equal(key(at('')),computeNormalizedHash(first));
});

test('independent processes cannot absorb each other’s trace fragments', () => {
  const tail={...base, message:'    at handler.ts:28'};
  assert.equal(reassembleMultilineEntries([base,tail],[],false).length,1);
  assert.equal(reassembleMultilineEntries([base,{...tail,pid:'45'}],[],false).length,2);
  assert.equal(reassembleMultilineEntries([tail],[],false).length,1);
});

test('flow totals survive minute eviction and snapshots are isolated', () => {
  const flow = new IngestLedger();
  for (let n=0;n<22;n++) flow.record({ raw:31, inserted:3 },60000*n);
  const data=flow.snapshot();
  assert.equal(data.minutes.length,15);
  assert.equal(data.totals.raw,22*31);
  data.totals.raw=0;
  assert.equal(flow.snapshot().totals.raw,22*31);
});

test('envelope diagnostics count the union once and retain neither identifiers nor delivery keys', () => {
  const batch = new DeliveryBatch();
  const ledger = new IngestLedger();
  const original = {timestamp:base.timestamp,message:'private-payload',request_id:'private-id'};
  const deliver = (extra:Record<string,unknown>) =>
    batch.take('b','private-key',base,undefined,{...original,...extra});
  assert.equal(deliver({}),true);
  assert.equal(deliver({request_id:'other-id'}),false);
  assert.equal(deliver({timestamp:'other-clock',message:'other-message'}),false);
  assert.equal(deliver({}),false);
  ledger.record(ledger.recordSources(batch));
  const result = ledger.snapshot();
  for (const row of [result.sources[0],result.totals,result.minutes[0]]) {
    assert.equal(row.different_id,1);
    assert.equal(row.different_envelope_time,1);
    assert.equal(row.different_payload,1);
    assert.equal(row.different_envelope,2);
    assert.equal(row.batch_keys_4,1);
  }
  assert.doesNotMatch(JSON.stringify(result),/private-|other-|authentication failure/);
});

test('real HTTP handler with embedded PostgreSQL counts inserts, rejects and both types of conflict', async t => {
  const pg=new PGlite();
  const db=getDb();
  db.client.acquireRawConnection=async()=>({
    query({text,values}:any,cb:any) {
      pg.query(text,values).then(res=>cb(null,{...res,command:text.trim().split(/\s/)[0].toUpperCase(),
        rowCount:res.affectedRows}),cb);
    }
  });
  db.client.destroyRawConnection=async()=>{};
  t.after(async()=>{await closeDb();await pg.close();});
  await pg.exec(`
    CREATE TABLE app_config (key text PRIMARY KEY,value jsonb);
    INSERT INTO app_config VALUES ('discovery_config','{"enabled":false}');
    CREATE TABLE monitored_systems (id text,tz_offset_minutes int,tz_name text,event_source text DEFAULT 'postgresql');
    INSERT INTO monitored_systems(id) VALUES ('b'),('u'),('w');
    CREATE TABLE log_sources (id text,system_id text,priority int,selector jsonb,parse_profile text);
    INSERT INTO log_sources VALUES ('a','b',0,'{"host":"example-host"}',NULL);
    CREATE TABLE events(id uuid PRIMARY KEY,system_id text,log_source_id text,connector_id text,
        received_at timestamptz,timestamp timestamptz,message text,severity text,host text,
        source_ip text,service text,facility text,program text,trace_id text,span_id text,raw jsonb,
        normalized_hash text,external_id text,UNIQUE(normalized_hash,timestamp));
  `);
  const future=new Date(Date.now()+20_000).toISOString();
  await db('events').insert({id:'00000000-0000-0000-0000-000000000001',timestamp:future,normalized_hash:'future'});
  let handle: any;
  const hooks: Array<()=>void>=[];
  await registerIngestRoutes({
    post(_route:string,_opts:unknown,h:any){ handle=h; },
    addHook(_event:string,h:()=>void){ hooks.push(h); },
    log:{warn(){},debug(){},error(){}},
  } as unknown as FastifyInstance);
  t.after(async()=>{for(const h of hooks) await h();});
  assert.equal((await loadPrecisionBoundary(db)).through,future);
  await db('events').where({normalized_hash:'future'}).del();
  await t.test('generic configuration cannot change the delivery cutover',async()=>{
    const {registerFeaturesRoutes}=await import('../features/routes.js');
    let put:any;
    await registerFeaturesRoutes({
      post(){},get(){},delete(){},
      put(path:string,_opts:unknown,fn:unknown){ if(path==='/api/v1/config') put=fn; },
    } as unknown as FastifyInstance);
    let status=0;
    for (const key of [PRECISION_BOUNDARY_KEY, PROBE_BOUNDARY_KEY, 'continuity_state_v1']) {
      status=0;
      await put({body:{key,value:{}}},{
        code(n:number){ status=n;return this; },send(){},
      });
      assert.equal(status,400);
    }
    assert.equal((await loadPrecisionBoundary(db)).through,future);
  });
  const request = async(body:unknown, authorizedFeed=false, replay=false) => {
    let status=0;
    const res=await handle({body,routeOptions:{url:replay?'/api/v1/ingest/replay':'/api/v1/ingest'},ip:'192.0.2.1',apiKey:authorizedFeed ? {id:'test'} : null},{
      code(n:number){status=n;return this;},send(v:unknown){return v;},
    });
    return {status,...res};
  };
  const first=await request([base, base, {...base,pid:'124'},null,{message:' '},{...base,host:'another'}]);
  assert.equal(first.status,200);
  assert.equal(first.inserted,2);
  assert.equal(first.duplicates,1);
  assert.equal(first.rejected,3);
  const retry = await request([base,{...base,pid:'124'}]);
  assert.equal(retry.status,200);
  assert.equal(retry.inserted,0);
  assert.equal(retry.duplicates,2);
  const tail=await request([{...base,message:'  at worker.ts:48'}]);
  assert.equal(tail.status,200);
  assert.equal(tail.inserted,1);
  assert.equal((await request([{}])).status,400);
  const x=ingestLedger.snapshot().totals;
  assert.equal(x.raw-x.merged+x.expanded,x.accepted+x.invalid+x.blank+x.unmatched);
  assert.equal(x.accepted,x.inserted+x.within_batch+x.previously_seen);
  assert.equal(x.previously_seen,2);
  assert.equal(x.within_batch,1);
  assert.equal(x.separated,2);
  assert.equal(x.unsuccessful,1);
  assert.equal(x.partial,1);
  assert.equal((await db('events').select('*')).length,3);
  assert.ok(!JSON.stringify(x).includes('authentication'));
  const stats=ingestLedger.snapshot().sources;
  assert.deepEqual(stats,[{...newSourceFlow(),system_id:'b',accepted:6,within_batch:1,previously_seen:2,
    separated:2,batch_keys_1:4,batch_keys_2:1}]);
  const otlp={host:base.host,collector:'fluent-bit',timestamp:'2026-12-19T18:01:15.662362Z',
    log:'fixture-grpc',__internal__:{log_metadata:{otlp:{severity_number:17,severity_text:'ERROR'}}}};
  assert.equal((await request(otlp)).inserted,1);
  const otelBatch=await request([otlp,{...otlp,log:'fixture-http'}]);
  assert.equal(otelBatch.inserted,1);
  assert.equal(otelBatch.duplicates,1);
  assert.equal((await db('events').where('severity','error').whereLike('message','fixture-%')).length,2);

  const burst = Array.from({length:1001},(_,i)=>({...base,message:'burst '+i}));
  assert.equal((await request(burst.map(e=>({...e,collector:'other'})))).status,400);
  assert.equal((await request(Array(8193).fill(base))).status,400);
  let expectedReplay=3;
  for(const size of [1001,1340,1587,8192]) {
    const events=Array.from({length:size},(_,i)=>({...base,message:'burst '+size+' '+i}));
    const start=performance.now();
    const sent=await request(events);
    const wrote=performance.now();
    assert.equal(sent.inserted,size);
    assert.equal(sent.rejected,0);
    const replay=await request(events);
    assert.equal(replay.duplicates,size);
    assert.equal(replay.inserted,0);
    t.diagnostic('PGlite '+size+' unique '+Math.round(wrote-start)+' ms, replay '+Math.round(performance.now()-wrote)+' ms');
    expectedReplay+=size;
  }
  const totals=ingestLedger.snapshot();
  const source=totals.sources[0];
  assert.equal(source.previously_seen,expectedReplay);
  assert.equal(source.accepted-source.previously_seen-source.within_batch,totals.totals.inserted);

  await t.test('large key-authenticated collector flushes stay atomic and idempotent', async t => {
    const repeated=Array(8193).fill(base);
    assert.equal((await request([...repeated,{...base,collector:'other'}],true)).status,400);
    assert.equal((await request(Array(65_537).fill(base),true)).status,400);
    const items=Array.from({length:9100},(_,i)=>({...base,message:'large delivery '+i}));
    const events=[...items,items[0],{...base,message:'large delivery end\0marker'}];
    const before=ingestLedger.snapshot().totals;
    await pg.exec("ALTER TABLE events ADD CONSTRAINT reject_end CHECK (message NOT LIKE 'large delivery end%')");
    assert.equal((await request(events,true)).status,500);
    assert.equal((await db('events').whereLike('message','large delivery%').first()),undefined);
    await pg.exec('ALTER TABLE events DROP CONSTRAINT reject_end');
    const start=performance.now();
    const sent=await request(events,true);
    const wrote=performance.now();
    assert.deepEqual(sent,{status:200,accepted:9102,inserted:9101,duplicates:1,rejected:0,unicode_repaired:1});
    const retry=await request(events,true);
    assert.equal(retry.inserted,0);
    assert.equal(retry.duplicates,9102);
    t.diagnostic('PGlite 9102 collector records '+Math.round(wrote-start)+' ms, replay '+Math.round(performance.now()-wrote)+' ms');
    const end=await db('events').where({message:'large delivery end␀marker'}).first();
    assert.ok(end);
    const after=ingestLedger.snapshot().totals;
    assert.equal(after.large_flushes-before.large_flushes,2);
    assert.equal(after.aborted-before.aborted,9102);
    assert.equal(after.within_batch-before.within_batch,2);
    assert.equal(after.previously_seen-before.previously_seen,9101);
    // Start both requests before their first asynchronous configuration query.
    const active=[request(repeated,true),request(repeated,true)];
    assert.equal((await request(repeated,true)).status,503);
    assert.equal((await request([base])).status,200);
    assert.deepEqual((await Promise.all(active)).map(r=>r.status),[200,200]);
    assert.equal((await request(repeated,true)).status,200);
    assert.equal(ingestLedger.snapshot().totals.large_deferred-before.large_deferred,1);
  });

  await t.test('original Docker clocks and request IDs survive in counts only, before JSON expansion',async t=>{
    const { invalidateSourceCache } = await import('./sourceMatch.js');
    await db('log_sources').insert({id:'diag',system_id:'u',priority:1,selector:{host:'^diag-host$'}});
    invalidateSourceCache();
    t.after(async()=>{
      await db('log_sources').where({id:'diag'}).delete();
      invalidateSourceCache();
    });
    const docker = (clock:string,id:string) => ({
      host:base.host,program:'app',source_ip:'127.0.0.1',facility:'daemon',severity:'error',collector:'fluent-bit',
      timestamp:'2026-04-16T10:00:05.521'+clock+'Z',
      message:JSON.stringify({time:'2026-04-16T10:00:05.521Z',level:'error',message:'Order rejected',
        method:'POST',path:'/orders',request_id:'private-req-'+id}),
    });
    const one = docker('211','A');
    const two = {...one,host:'diag-host'};
    const rows = [one,one,docker('212','A'),docker('211','B'),docker('213','C'),one,
      ...[1,2,3].flatMap(n=>Array(n).fill({...base,message:'histogram '+n})),
      two,two,two,{...two,timestamp:docker('213','A').timestamp}];
    for (const replay of [false,true]) {
      const before = ingestLedger.snapshot();
      const result = await request(rows);
      assert.deepEqual(result,{status:200,accepted:16,inserted:replay?0:5,duplicates:replay?16:11,rejected:0});
      const after = ingestLedger.snapshot();
      const check = (system:string|undefined, expected:Partial<ReturnType<typeof newSourceFlow>>) => {
        const values = (data:typeof before) => system ?
          data.sources.find(row=>row.system_id===system) ?? newSourceFlow() : data.totals;
        const a = values(after), b = values(before);
        for (const k of Object.keys(expected) as (keyof typeof expected)[]) {
          assert.equal(a[k]-b[k],expected[k],(system??'total')+' '+k);
        }
      };
      check('b',{accepted:12,within_batch:8,different_text:2,different_timestamp:0,
        different_envelope_time:2,different_payload:2,different_id:2,different_envelope:3,
        batch_keys_1:1,batch_keys_2:1,batch_keys_3:1,batch_keys_4:0,batch_keys_5plus:1});
      check('u',{accepted:4,within_batch:3,different_text:0,different_timestamp:0,
        different_envelope_time:1,different_payload:0,different_id:0,different_envelope:1,
        batch_keys_1:0,batch_keys_2:0,batch_keys_3:0,batch_keys_4:1,batch_keys_5plus:0});
      check(undefined,{accepted:16,within_batch:11,previously_seen:replay?5:0,
        different_text:2,different_timestamp:0,different_envelope_time:3,different_payload:2,
        different_id:2,different_envelope:4,
        batch_keys_1:1,batch_keys_2:1,batch_keys_3:1,batch_keys_4:1,batch_keys_5plus:1});
      assert.doesNotMatch(JSON.stringify(after),/private-req|orders|521211|[0-9a-f]{64}/);
    }
    const stored = await db('events').where({program:'app'}).select('*');
    assert.equal(stored.length,2);
    assert.doesNotMatch(JSON.stringify(stored),/private-req|request_id|originalIndex|521211/);

    // Two lines in one original envelope share its clock and payload.
    const before = ingestLedger.snapshot().totals;
    const split = await request({...one,message:one.message+'\n'+docker('211','D').message});
    assert.equal(split.duplicates,2);
    const after = ingestLedger.snapshot().totals;
    assert.equal(after.expanded-before.expanded,1);
    assert.equal(after.different_envelope_time-before.different_envelope_time,0);
    assert.equal(after.different_payload-before.different_payload,0);
    assert.equal(after.different_id-before.different_id,1);
    assert.equal(after.different_envelope-before.different_envelope,1);
  });
  await t.test('a merged stack retains the original head when comparing duplicate payloads',async()=>{
    const head = {...base,message:'stack failure'};
    const tail = {...base,message:'    at handler.ts:28'};
    const before = ingestLedger.snapshot().totals;
    const result = await request([head,tail,{...head,message:head.message+'\n'+tail.message}]);
    assert.equal(result.inserted,1);
    assert.equal(result.duplicates,1);
    const after = ingestLedger.snapshot().totals;
    assert.equal(after.merged-before.merged,1);
    assert.equal(after.different_text-before.different_text,0);
    assert.equal(after.different_payload-before.different_payload,1);
  });

  await t.test('sub-ms observations stay separate, identical instants and retries remain idempotent',async()=>{
    const boundary=await loadPrecisionBoundary(db);
    const ms=new Date(Date.parse(boundary.through)+1000).toISOString().slice(0,-1);
    const row=(tail:string)=>({...base,message:'clock test',timestamp:ms+tail+'Z'});
    const sample=[row('123'),row('124'),row(''),row('123000')];
    const sent=await request(sample);
    assert.equal(sent.inserted,3);
    assert.equal(sent.duplicates,1);
    const counters=ingestLedger.snapshot().totals;
    assert.equal(counters.precise_records-totals.totals.precise_records,3);
    assert.equal(counters.precision_splits-totals.totals.precision_splits,2);
    assert.equal((await request([...sample].reverse())).duplicates,4);
    assert.equal((await request(row('125'))).inserted,1);
    assert.equal((await request(row('125000'))).inserted,0);
    assert.equal((await db('events').where({message:'clock test'})).length,4);
  });

  await t.test('one migration marker protects replays of pre-upgrade rows and permits later delayed traffic',async()=>{
    const boundary=await loadPrecisionBoundary(db);
    const event={...base,timestamp:'2026-04-16T10:00:05.001123Z',message:'old transfer'};
    const normalized=redactEvent(normalizeEntry(event)!);
    const route={system_id:'b',log_source_id:'a'};
    const legacy=computeNormalizedHash(normalized,route,false,true);
    await db('events').insert({id:'1b234567-1234-1234-1234-123456789abc',...route,
      timestamp:normalized.timestamp,received_at:new Date(Date.parse(boundary.at)-2000).toISOString(),
      normalized_hash:legacy,message:event.message});
    const retry=await request([event,{...event,pid:'500'}]);
    assert.equal(retry.inserted,1);
    assert.equal(retry.duplicates,1);
    assert.equal(ingestLedger.snapshot().totals.legacy_replays,1);
    const late={...event,message:'new delayed transfer'};
    assert.equal((await request({...late,timestamp:normalized.timestamp})).inserted,1);
    assert.deepEqual(await loadPrecisionBoundary(db),boundary);
    assert.equal((await request(late)).inserted,1);
    assert.equal((await request(late)).inserted,0);
    assert.equal(ingestLedger.snapshot().totals.legacy_replays,1);
    const current=ingestLedger.snapshot().totals;
    assert.equal(current.accepted,current.inserted+current.within_batch+current.previously_seen);
  });
  await t.test('mixed syslog keeps routing, evidence and clock precision across transport replays', async () => {
    const { invalidateSourceCache } = await import('./sourceMatch.js');
    const { observedOutcome } = await import('../pipeline/outcomePolicy.js');
    const { syslogHeader, adaptSyslog } = await import('./syslogWire.js');
    const legacy = {id:'bsd',system_id:'u',priority:1,selector:{host:'^fixture-svc$',program:'^123$'}};
    const fallback = {id:'fallback',system_id:'b',priority:99,selector:{host:'.*'}};
    await db('log_sources').insert([legacy, fallback]);
    invalidateSourceCache();
    const at = '2026-04-16T10:00:05.123456Z';
    const message = JSON.stringify({event:'service_health_transition',service:'sample',
      summary:'Sample: Needs attention: daemon failure (exit-code)',message:'FAULT: daemon failure (exit-code)'});
    const frame = { ...base, syslog_mixed:'1', syslog_time:'2026-04-16T12:00:05.521215+02:00',
      timestamp:at, program:'fixture-svc',host:'real-device',msgid:'-',extradata:'-',
      source_ip:'tcp://172.20.0.5:30123',message };
    // Clock and filtering tests below use the same collector receipt timestamp
    // on every HTTP delivery, before the local wall clock advances.
    const first = await request([frame, {...frame,syslog_time:'2026-04-16T10:00:05.521216Z'},
      {...frame,syslog_time:'2026-04-16T10:00:05.521215Z',source_ip:'tcp://172.20.0.5:42000'}]);
    assert.equal(first.inserted,2);
    assert.equal(first.duplicates,1);
    const selected=await db('events').where('program','fixture-svc').select('*');
    assert.equal(selected.length,2);
    for(const e of selected) {
      assert.equal(e.system_id,'u');
      assert.equal(e.log_source_id,'bsd');
      assert.equal(e.host,'real-device');
      assert.equal(e.source_ip,'172.20.0.5');
      assert.equal(e.severity,'error');
      assert.equal(e.timestamp.toISOString(),'2026-04-16T10:00:05.521Z');
      assert.equal(observedOutcome(e.message)?.operational_risk,0.65);
      assert.doesNotMatch(JSON.stringify(e.raw),/syslog_time|syslog_mixed/);
    }
    assert.equal((await request(frame)).duplicates,1);
    const precise={...frame,syslog_mixed:undefined,message:'dedicated listener'};
    assert.equal((await request(precise)).inserted,1);
    assert.equal((await db('events').where('message',precise.message).first()).log_source_id,'fallback');
    await db('log_sources').insert({id:'specific',system_id:'w',priority:2,selector:{host:'^real-device$'}});
    invalidateSourceCache();
    const exact={...frame,message:'true new header'};
    assert.equal((await request(exact)).inserted,1);
    assert.equal((await db('events').where('message',exact.message).first()).system_id,'w');
    const different={...frame,message:'123',host:'192.0.2.7',pid:'sensor-A',extradata:'[x a="controlled-private"]'};
    const mixed=[different,{...different,pid:'sensor-B'},{...different,extradata:'[x a="controlled-private2"]'},
      {...different,pri:'999',host:'a'.repeat(256),syslog_invalid:'1'},
      {...different,message:'syslog.empty_message'}];
    assert.equal((await request(mixed)).inserted,5);
    assert.equal((await request(mixed)).duplicates,5);
    const stored=await db('events').whereIn('message',['123','Invalid RFC 5424 header','Syslog record without MSG']);
    assert.equal(stored.length,5);
    for(const e of stored) {
      assert.equal(e.source_ip,'172.20.0.5');
      assert.doesNotMatch(JSON.stringify(e),/controlled-private|sensor-[AB]/);
    }
    assert.equal(stored.find(e=>e.message==='Invalid RFC 5424 header').host,'172.20.0.5');
    for(const syslog_time of ['-', '2039-12-31T23:59:59Z','9999-01-01T12:10:20Z','2026-02-29T14:15:16Z','broken']) {
      const value={...frame,syslog_time,message:'clock '+syslog_time};
      const entry=adaptSyslog(value,300);
      assert.equal(syslogHeader(entry)?.fallbackClock,syslog_time!=='-');
      assert.equal((entry as {timestamp:string}).timestamp,at);
      assert.equal((await request(value)).inserted,1);
      assert.equal((await request(value)).duplicates,1);
    }
    const nano={...frame,message:'precise nanos',syslog_time:'2026-04-16T10:00:05.123456789Z'};
    assert.equal((await request([nano,{...nano,syslog_time:'2026-04-16T10:00:05.123456788Z'}])).inserted,2);
    const metrics=ingestLedger.snapshot().totals;
    assert.equal(metrics.syslog_invalid,2);
    assert.equal(metrics.syslog_compat,4);
    assert.equal(metrics.syslog_clock_fallback,8);
    const blank={collector:'fluent-bit',source_ip:'udp://172.20.0.5:30123',timestamp:at,pri:'30',
      syslog_invalid:'1',message:'syslog.invalid_header',
      extradata:'2026-04-16T10:00:05.123456Z real-device fixture-svc 123 - - '};
    assert.equal((await request(blank)).inserted,1);
    const real={...frame,source_ip:blank.source_ip,pri:'30',syslog_time:'2026-04-16T10:00:05.123456Z',
      message:'syslog.empty_message'};
    assert.equal((await request(real)).duplicates,1);
    assert.equal(ingestLedger.snapshot().totals.syslog_empty_recovered,1);
    assert.equal(ingestLedger.snapshot().totals.syslog_invalid,2);
    await db('log_sources').whereIn('id',['specific','bsd','fallback']).delete();
    invalidateSourceCache();
  });
  await t.test('an acknowledged BuildKit warning survives the severity cutover without merging later observations',async()=>{
    const boundary=await loadPrecisionBoundary(db);
    const event={...base,program:'dockerd',pri:'14',timestamp:'2026-04-16T10:00:05.021123Z',
      message:'time="2026-04-16T10:00:05.021123Z" level=warning msg="healthcheck failed" '+
        'actualDuration="32µs" error="Unavailable: connection error: transport is closed" timeout=15s'};
    const normalized=redactEvent(normalizeEntry(event)!);
    assert.equal(normalized.severity,'warning');
    const route={system_id:'b',log_source_id:'a'};
    const old=computeNormalizedHash({...normalized,severity:'error'},route);
    const id='1b234567-1234-1234-1234-123456789acd';
    const received_at=new Date(Date.parse(boundary.at)-2000).toISOString();
    await db('events').insert({id,...route,timestamp:normalized.timestamp,received_at,severity:'error',
      normalized_hash:old,message:event.message,raw:JSON.stringify({logpulse_severity:{pri:'info',selected:'error'}})});
    const prior=await db('events').where({id}).first();
    const retry=await request(event);
    assert.equal(retry.inserted,0);
    assert.equal(retry.duplicates,1);
    assert.deepEqual(await db('events').where({id}).first(),prior);
    const rounded={...event,pid:'550'};
    const older=redactEvent(normalizeEntry(rounded)!);
    await db('events').insert({id:'1b234567-1234-1234-1234-123456789ace',...route,
      timestamp:older.timestamp,received_at,severity:'error',message:event.message,
      normalized_hash:computeNormalizedHash({...older,severity:'error'},route,false,true)});
    assert.equal((await request(rounded)).duplicates,1);
    const late={...event,pid:'600'};
    // An error from a stronger PRI that arrived after the upgrade must
    // remain distinct even for an old timestamp.
    assert.equal((await request({...late,pri:'11'})).inserted,1);
    const distinct=[late,{...event,timestamp:'2026-04-16T10:00:05.021124Z'}];
    assert.equal((await request(distinct)).inserted,2);
    assert.equal((await request([event,...distinct])).duplicates,3);
    assert.deepEqual(await loadPrecisionBoundary(db),boundary);
  });
  await t.test('numbered PG statements retain one SQL per record, severity boundaries and replay keys',async()=>{
    const p='2026-04-16 13:00:05.630 EEST [123] worker@lab ';
    const part=(m:number,s:string,pri='12')=>({...base,program:'postgres',pri,message:'[884-'+m+'] '+s});
    const error=part(1,p+'ERROR: request failed','11');
    const a=[part(2,p+'STATEMENT:'),part(3,'#011SELECT 1'),part(4,'#011FROM example')];
    const b=[part(2,p+'STATEMENT:  '),part(3,'#011SELECT 1'),part(4,'#011FROM example')];
    const before=ingestLedger.snapshot().totals;
    const response=await request([error,...a,error,...b]);
    assert.equal(response.status,200);
    assert.equal(response.inserted,3);
    assert.equal(response.duplicates,1);
    const stored=await db('events').where({program:'postgres'}).select('severity','message');
    assert.equal(stored.length,3);
    assert.equal(stored.filter(e=>e.severity==='error' && !e.message.includes('STATEMENT:')).length,1);
    for (const e of stored.filter(e=>e.severity==='warning')) {
      assert.equal(e.message.split('\n').length,3);
      assert.equal(e.message.split('STATEMENT:').length,2);
    }
    assert.equal(stored.filter(e=>e.severity==='warning').length,2);
    const after=ingestLedger.snapshot().totals;
    assert.equal(after.nm_repeated_groups-before.nm_repeated_groups,1);
    assert.equal(after.nm_sequences-before.nm_sequences,2);
    assert.equal(after.merged-before.merged,4);
    for (const batch of [[error],a,b,[error,...a,...a]]) {
      const retry=await request(batch);
      assert.equal(retry.status,200);
      assert.equal(retry.inserted,0);
    }
    assert.equal((await db('events').where({program:'postgres'})).length,3);
  });
  await t.test('collector recovery holds partial flushes, recovers lost replies and rolls receipts back', async()=>{
    await pg.exec('CREATE TABLE audit_log(id uuid PRIMARY KEY,actor text,action text,resource_type text,resource_id text,details jsonb)');
    const row = {...base,timestamp:'2026-04-16T10:00:05.123456Z',message:'dlq first'};
    const replay = (rows:unknown[]) => request(structuredClone(rows),true,true);
    assert.equal((await request([row],false,true)).status,403);
    for (const bad of [{host:'no-match'},{timestamp:'bad'},{timestamp:'2099-01-01T00:00:00.000000Z'},
      {message:' '},{collector:'other'},{timestamp:'2026-02-31T00:00:00.000000Z'}]) {
      assert.equal((await replay([row,{...row,...bad}])).status,422);
    }
    assert.equal(await db('events').where({message:row.message}).first(),undefined);
    assert.equal((await request([{...row}],true)).inserted,1);
    // Keep a pre-upgrade key on the event that will be delivered again.
    const legacyId='f6810c3e-d778-4216-b7f7-b64a11204218';
    await db('events').where({message:row.message}).update({id:legacyId});
    const batch=[row,...Array.from({length:128},(_,i)=>({...row,message:'dlq item '+i})),row];
    await pg.exec("ALTER TABLE events ADD CONSTRAINT fail_dlq CHECK (message <> 'dlq item 127')");
    assert.equal((await replay(batch)).status,500);
    assert.equal(await db('audit_log').first(),undefined);
    assert.equal(await db('events').whereLike('message','dlq item%').first(),undefined);
    await pg.exec("ALTER TABLE events DROP CONSTRAINT fail_dlq");
    const sent=await replay(batch);
    assert.deepEqual([sent.status,sent.inserted,sent.duplicates,sent.records],[200,128,2,130]);
    const again=await replay(batch);
    assert.deepEqual([again.already_committed,again.inserted,again.receipt],[true,0,sent.receipt]);
    assert.equal((await db('audit_log').select('*')).length,1);
    const recovered=await db('events').whereLike('message','dlq item %').select('id','timestamp');
    assert.equal(recovered.length,128);
    assert.equal(new Set(recovered.map(e=>e.id)).size,128);
    for (const e of recovered) {
      assert.match(e.id,/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.equal(new Date(e.timestamp).getTime(),Date.parse(row.timestamp));
    }
    assert.deepEqual(await db('events').where({message:row.message}).select('id'),[{id:legacyId}]);
  });
  await t.test('a source deleted after routing cannot create an orphan or commit a partial batch',async()=>{
    const other={...base,host:'second-host',message:'other system'};
    await db('log_sources').insert({id:'second',system_id:'u',priority:1,selector:{host:'^second-host$'}});
    const { invalidateSourceCache }=await import('./sourceMatch.js');
    invalidateSourceCache();
    const before=(await db('events')).length;
    // Simulate a concurrent deletion from another connection after selection.
    const {matchSource}=await import('./sourceMatch.js');
    assert.equal((await matchSource(db,normalizeEntry(base)!))?.system_id,'b');
    await db('log_sources').where({id:'a'}).delete();
    const batch=[other,{...base,message:'route changed'}];
    const beforeAbort=ingestLedger.snapshot();
    assert.equal((await request(batch)).status,503);
    assert.equal((await db('events')).length,before);
    assert.deepEqual(ingestLedger.snapshot().sources,beforeAbort.sources);
    assert.equal(ingestLedger.snapshot().totals.batch_keys_1,beforeAbort.totals.batch_keys_1);
    await db('log_sources').insert({id:'new',system_id:'w',priority:1,selector:{host:'^example-host$'}});
    assert.equal((await request(batch)).inserted,2);
    assert.equal((await db('events').where({message:'route changed'}).first()).system_id,'w');
    assert.equal((await request(batch)).duplicates,2);
    invalidateSourceCache();
  });
});
