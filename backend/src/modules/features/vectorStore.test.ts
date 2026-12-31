import { test } from 'node:test';
import assert from 'node:assert/strict';
import knex from 'knex';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { invalidatePrivacyFilterCache, loadPrivacyFilterConfig } from '../llm/llmPrivacyFilter.js';
import { LOG_VECTOR_MODEL, logVector } from './logVector.js';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const owner = id(1), other = id(2);
const from = '2025-03-01T00:05:00.000500Z', until = '2025-03-01T00:10:00.000500Z';
const disk = 'Не хватает места на диске', evidence = 'No space left on device';
const templates = 'logpulse_template_vectors', summaries = 'logpulse_summary_vectors';

test('SQL_ASCII byte cuts preserve valid vector evidence without joining UTF-8 fragments',async()=>{
  const {decodeVectorPrefix}=await import('./vectorStore.js');
  for(const limit of [500,1200,2048]){
    for(const glyph of ['Я','…','🔒']){
      const size=Buffer.byteLength(glyph);
      for(let i=1;i<size;i++){
        const head='x'.repeat(limit-i);
        const cut=Buffer.from(head+glyph+' end').subarray(0,limit);
        assert.equal(decodeVectorPrefix(cut,limit),head);
        assert.equal(decodeVectorPrefix(cut,limit+5),null);
      }
      const source='x'.repeat(limit-size)+glyph;
      assert.equal(decodeVectorPrefix(Buffer.from(source),limit),source);
    }
    assert.equal(decodeVectorPrefix(null,limit),null);
    assert.equal(decodeVectorPrefix(Buffer.from([0xe2,0x41]),limit),null);
    const utf='я'.repeat(limit);
    assert.equal(decodeVectorPrefix(Buffer.from(utf),limit),utf);
  }
});

test('optional pgvector store indexes local evidence and returns only current scoped windows', async t => {
  const pg = new PGlite({ extensions: { vector } });
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  let busyLock = false;
  let inspect: ((text:string, values:unknown[])=>void) | undefined;
  // Keep all statements, including DDL, transactions and cascade deletes,
  // on the same in-memory PostgreSQL connection. No external PG or provider.
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (err: unknown, res?: unknown) => void) {
      inspect?.(text,values);
      // The in-memory fixture has one session: emulate only a competing lock.
      if (busyLock && text.includes('pg_try_advisory_xact_lock')) {
        cb(null,{command:'SELECT',rows:[{ok:false}],rowCount:1});
        return;
      }
      const query = values?.length ? pg.query(text, values) : pg.exec(text).then(results => results.at(-1)!);
      query.then(r => cb(null, { ...r, command: text.trim().split(/\s/)[0].toUpperCase(),
        rowCount: r.affectedRows }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  invalidatePrivacyFilterCache();
  t.after(async () => {
    invalidatePrivacyFilterCache();
    await db.destroy();
    await pg.close();
  });
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY, value jsonb);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, name text);
    CREATE TABLE windows(id uuid PRIMARY KEY, system_id uuid REFERENCES monitored_systems,
      from_ts timestamptz, to_ts timestamptz, trigger text, created_at timestamptz DEFAULT now());
    CREATE TABLE meta_results(id uuid PRIMARY KEY, window_id uuid REFERENCES windows ON DELETE CASCADE,
      created_at timestamptz DEFAULT now(), summary text, key_event_ids jsonb, findings jsonb DEFAULT '[]', recommended_action text);
    CREATE TABLE events(id uuid, system_id uuid, template_id uuid, timestamp timestamptz, acknowledged_at timestamptz, PRIMARY KEY(id,timestamp));
    CREATE INDEX ON meta_results(window_id);
    CREATE INDEX idx_meta_results_created_at ON meta_results(created_at DESC);
    CREATE TABLE message_templates(id uuid PRIMARY KEY, system_id uuid REFERENCES monitored_systems,
      template_text text, pattern_hash text UNIQUE, first_seen_at timestamptz DEFAULT now(),
      last_seen_at timestamptz DEFAULT now(), created_at timestamptz DEFAULT now());
  `);
  await db('monitored_systems').insert([{ id: owner, name: 'inside' }, { id: other, name: 'outside' }]);
  await db('message_templates').insert([
    { id: id(11), system_id: owner, template_text: evidence, pattern_hash: 'one' },
    { id: id(12), system_id: owner, template_text: 'routine 123', pattern_hash: 'two' },
  ]);
  // Identical relevance for the matching window and stronger-looking decoys.
  // Sources and windows must have different IDs. Publication is later than the
  // event-time bounds, including for re-analysis of an older window.
  const docs = [
    { summary: evidence },
    { summary: evidence, system_id: other },
    { summary: evidence, trigger: 'manual' },
    { summary: evidence, from_ts: '2025-03-01T00:05:00.000499Z' },
    { summary: evidence, to_ts: '2025-03-01T00:10:00.000501Z' },
    { summary: 'routine 123' },
    { summary: 'No space left on device, resolved' },
    { summary: 'Out of memory' },
  ];
  await db('windows').insert(docs.map(({ summary, ...extra }, n) => ({
    id: id(100+n), system_id: owner, trigger: 'time', from_ts: from, to_ts: until, ...extra,
  })));
  await db('meta_results').insert(docs.map(({ summary }, n) => ({
    id: id(200+n), window_id: id(100+n), summary, created_at: '2025-04-01T00:00:00Z',
  })));
  const privacy = await loadPrivacyFilterConfig(db);
  const { installVectorStore, indexVectorPage, queueVector, vectorHits } = await import('./vectorStore.js');
  const hits = (q = disk, ids = [owner]) => vectorHits(db, q, ids, from, until, privacy);
  const entry = (table: string, source: number) => db(table).where({ source_id: id(source) })
    .first('model', 'system_id', 'content_hash', db.raw('embedding::text AS embedding'));

  await t.test('read and background indexing are harmless without installation', async () => {
    assert.deepEqual(await hits(), []);
    await indexVectorPage(db);
    assert.equal(await db.schema.hasTable(summaries), false);
    assert.equal(await db.schema.hasTable(templates), false);
  });

  await assert.rejects(installVectorStore(db), /Enable pgvector/);
  await pg.exec('CREATE SCHEMA logpulse_vec; CREATE EXTENSION vector WITH SCHEMA logpulse_vec;');
  await installVectorStore(db);
  await t.test('real sparsevec installation, bounded backfill and idempotent reinstall', async () => {
    const ext = await db('pg_extension as e').join('pg_namespace as n', 'n.oid', 'e.extnamespace')
      .where('e.extname', 'vector').first('n.nspname');
    assert.equal(ext.nspname, 'logpulse_vec');
    assert.equal(await db.schema.hasTable('logpulse_vector_progress'), true);
    // Same publication timestamp across several pages must not skip rows.
    for (let i = 0; i < 6; i++) await indexVectorPage(db, 3);
    const before = await entry(summaries, 200);
    assert.ok(before.model.startsWith(LOG_VECTOR_MODEL + "/"));
    assert.equal(before.system_id, owner);
    assert.ok(before.content_hash);
    assert.equal(before.embedding, logVector(evidence));
    assert.equal((await entry(templates, 11)).embedding, logVector(evidence));
    assert.equal(await entry(templates, 12), undefined);
    assert.equal(await entry(summaries, 205), undefined);
    assert.equal((await entry(summaries, 201)).system_id, other);
    await installVectorStore(db);
    assert.deepEqual(await entry(summaries, 200), before);
    await indexVectorPage(db);
    assert.deepEqual(await entry(summaries, 200), before);
    assert.equal((await db(templates)).length, 1);
  });

  await t.test('one bounded template range excludes overlapping hints from cursor advancement', async () => {
    const progress = () => db('logpulse_vector_progress').where({kind:'template'});
    const calls:string[]=[];
    inspect = sql => { if (sql.includes('message_templates')) calls.push(sql); };
    try {
      await progress().update({cursor:null,next_sweep:null});
      queueVector('template',id(11)); // overlap
      queueVector('template',id(12)); // beyond page
      assert.deepEqual((await indexVectorPage(db,1))?.template,{examined:2,written:0});
      assert.equal(calls.length,1);
      assert.equal((await progress().first()).cursor,id(11));
      queueVector('template',id(11)); // behind cursor
      assert.equal((await indexVectorPage(db,1))?.template.examined,2);
      assert.equal((await progress().first()).cursor,id(12));
      queueVector('template',id(11));
      assert.equal((await indexVectorPage(db,1))?.template.examined,1);
      const exhausted = await progress().first();
      assert.equal(exhausted.cursor,null);
      assert.ok(exhausted.next_sweep);
      assert.equal(calls.length,3);
    } finally { inspect=undefined; }
  });

  await t.test('unchanged vectors and manual summaries stay out of the worker payload', async () => {
    const payload: unknown[] = [];
    const capture = (result: {rows?: unknown[]}) => {
      if (result?.rows) payload.push(...result.rows);
    };
    db.on('query-response', capture);
    try {
      queueVector('template', id(11));
      queueVector('summary', id(200));
      queueVector('summary', id(202)); // manual
      const result = await indexVectorPage(db);
      assert.deepEqual(result?.template, {examined:1, written:0});
      assert.deepEqual(result?.summary, {examined:2, written:0});
    } finally {
      db.off('query-response', capture);
    }
    const wire = JSON.stringify(payload);
    assert.ok(wire.includes(id(11)) && wire.includes(id(200)) && wire.includes(id(202)));
    assert.ok(!wire.includes(evidence));
    assert.equal(await entry(summaries, 202), undefined);
  });

  await t.test('fresh hints survive a worker rollback, duplicates and promotions without starving refreshes', async () => {
    const rows = Array.from({length:72}, (_,n) => ({
      id:id(3000+n), system_id:owner, template_text:evidence, pattern_hash:'priority-' + n,
    }));
    await db('message_templates').insert(rows);
    for (const row of rows) queueVector('template', row.id);
    for (const row of rows.slice(8)) {
      queueVector('template', row.id, true);
      queueVector('template', row.id);
    }
    await pg.exec(`ALTER TABLE logpulse_template_vectors ADD CONSTRAINT refuse_fresh CHECK (source_id <> '${id(3008)}')`);
    await assert.rejects(indexVectorPage(db), /refuse_fresh/);
    await pg.exec('ALTER TABLE logpulse_template_vectors DROP CONSTRAINT refuse_fresh');
    const indexed = () => db(templates).whereBetween('source_id',[id(3000),id(3071)]).pluck('source_id');
    assert.equal((await indexed()).length, 0);
    assert.equal((await indexVectorPage(db))?.template.written, 64);
    const first = await indexed();
    assert.equal(first.filter(row => row < id(3008)).length, 8);
    assert.equal((await indexVectorPage(db))?.template.written, 8);
    assert.equal((await indexed()).length, 72);
    assert.equal((await indexVectorPage(db))?.template.examined, 0);
    await db('message_templates').whereIn('id', rows.map(row => row.id)).delete();
  });

  await t.test('a refresh promoted while the worker queries PostgreSQL remains pending after commit', async () => {
    queueVector('template', id(11));
    // The worker has already copied its pending IDs when the first query runs.
    db.once('query-response', () => queueVector('template', id(11), true));
    assert.deepEqual((await indexVectorPage(db))?.template, {examined:1, written:0});
    assert.deepEqual((await indexVectorPage(db))?.template, {examined:1, written:0});
    assert.equal((await indexVectorPage(db))?.template.examined, 0);
  });

  await t.test('RU to EN relevance, exact event-time boundaries, no manual or foreign evidence', async () => {
    const matches = await hits();
    assert.deepEqual(matches.map(x => [x.id, x.system_id]), [[id(100), owner]]);
    assert.ok(Number.isFinite(matches[0].similarity) && matches[0].similarity >= 0.5);
    assert.deepEqual((await hits(disk, [other])).map(x => x.id), [id(101)]);
    assert.deepEqual(await hits(disk, []), []);
    assert.deepEqual(await hits('Что произошло вчера?'), []);
    const history = await vectorHits(db, disk, [owner], undefined, until, privacy);
    assert.deepEqual(history.map(x => x.id).sort(), [id(100), id(103)]);
  });

  await t.test('only template citations from the same owner, scope and still active event boost a publication', async () => {
    await db('events').insert({id:id(800),system_id:owner,template_id:id(11),timestamp:from});
    await db('meta_results').where({id:id(205)}).update({key_event_ids:JSON.stringify([id(800),'bad'])});
    const cited = async () => (await vectorHits(db,disk,[owner],from,until,privacy,[id(105)])).map(r=>r.id);
    assert.ok((await cited()).includes(id(105)));
    // UUIDs are not globally unique in the partitioned table. Check the
    // ambiguity before discarding ACKed rows or filtering by template.
    await db('events').insert({id:id(800),system_id:owner,template_id:id(12),timestamp:'2025-03-01T00:05:00.000501Z',acknowledged_at:until});
    assert.ok(!(await cited()).includes(id(105)));
    await db('events').where({template_id:id(12)}).delete();
    for(const fields of [{system_id:other},{timestamp:until},{acknowledged_at:until}]) {
      await db('events').where({id:id(800)}).update({system_id:owner,timestamp:from,acknowledged_at:null,...fields});
      assert.ok(!(await cited()).includes(id(105)));
    }
    assert.deepEqual(await hits('Ошибка 503 на диске'),[]);
  });

  await t.test('superseded results cannot bury the only current hit beyond a page of 64',async()=>{
    const stale = Array.from({length:65},(_,i)=>({
      id:id(500+i),window_id:id(105),created_at:'2025-03-02T00:00:00Z',summary:'Disk full'
    }));
    await db('meta_results').insert(stale);
    for (const r of stale) queueVector('summary',r.id);
    await indexVectorPage(db);
    await indexVectorPage(db);
    assert.deepEqual((await hits()).map(x=>x.id), [id(100)]);
    await db('meta_results').whereIn('id',stale.map(x=>x.id)).delete();
  });

  await t.test('an obsolete model is invisible and queued reindexing repairs it', async () => {
    await db(summaries).where({ source_id: id(200) }).update({ model: 'old-v0' });
    assert.deepEqual(await hits(), []);
    queueVector('summary', id(200));
    await indexVectorPage(db);
    assert.ok((await entry(summaries, 200)).model.startsWith(LOG_VECTOR_MODEL + "/"));
    assert.deepEqual((await hits()).map(x => x.id), [id(100)]);
  });

  await t.test('in-place edits invalidate old vectors before duplicate queue notifications are consumed', async () => {
    const before = await entry(summaries, 200);
    const replacement = 'Permission denied';
    await db('meta_results').where({ id: id(200) }).update({ summary: replacement });
    await db('message_templates').where({ id: id(11) }).update({ template_text: replacement });
    assert.deepEqual(await hits(), []);
    for (let i = 0; i < 2; i++) {
      queueVector('template', id(11));
      queueVector('summary', id(200));
    }
    await indexVectorPage(db);
    assert.notEqual((await entry(summaries, 200)).content_hash, before.content_hash);
    assert.equal((await entry(templates, 11)).embedding, logVector(replacement));
    assert.deepEqual(await hits(), []);
    assert.deepEqual((await hits('Отказано в доступе')).map(x => x.id), [id(100)]);
  });

  await t.test('a more recent result hides the old one even while its own indexing is pending', async () => {
    await db('meta_results').insert({ id: id(300), window_id: id(100),
      summary: 'routine 456', created_at: '2025-04-02T00:00:00Z' });
    assert.deepEqual(await hits('Отказано в доступе'), []);
    queueVector('summary', id(300));
    await indexVectorPage(db);
    assert.deepEqual(await hits('Отказано в доступе'), []);
    assert.equal(await entry(summaries, 300), undefined);
  });

  await t.test('deletion cascades immediately and stale queue entries cannot recreate rows', async () => {
    queueVector('summary', id(201));
    queueVector('template', id(11));
    await db('windows').where({ id: id(101) }).del();
    await db('message_templates').where({ id: id(11) }).del();
    assert.equal(await entry(summaries, 201), undefined);
    assert.equal(await entry(templates, 11), undefined);
    await indexVectorPage(db);
    assert.deepEqual(await hits(disk, [other]), []);
    assert.equal(await entry(summaries, 201), undefined);
    assert.equal(await entry(templates, 11), undefined);
    assert.equal((await entry(summaries, 207)).system_id, owner);
  });

  await t.test('five direct matches keep the focused budget even when template concepts match more partial words',async()=>{
    const {buildRagContext} = await import('./ragContext.js');
    await pg.exec(`
      CREATE TABLE findings(id uuid PRIMARY KEY,system_id uuid,meta_result_id uuid,criterion_slug text,
        status text,severity text,created_at timestamptz,last_seen_at timestamptz,acknowledged_at timestamptz,
        resolved_at timestamptz,text text,resolution_evidence text,occurrence_count int,reopen_count int,is_flapping boolean);
      CREATE TABLE effective_scores(window_id uuid, system_id uuid, criterion_id int, effective_value real);
    `);
    const windows=Array.from({length:32},(_,i)=>({
      id:id(1000+i), system_id:owner, trigger:'time', from_ts:new Date(Date.UTC(2025,3,1,i)),
      to_ts:new Date(Date.UTC(2025,3,1,i,5)),
    }));
    const reports=windows.map((w,i)=>({id:id(1100+i),window_id:w.id,
      summary: i<5?'disk direct':i===5?'storage on disks':'routine task'}));
    await db('windows').insert(windows);
    await db('meta_results').insert(reports);
    const question='disk';
    const scope={systemId:owner,from:'2025-04-01',to:'2025-04-04'};
    const before=await buildRagContext(db,question,scope);
    for (const r of reports) queueVector('summary',r.id);
    await indexVectorPage(db);
    const after=await buildRagContext(db,question,scope);
    assert.equal(before.count,20);
    assert.equal(after.count,before.count);
  });

  await t.test('a sleeping worker repairs missing publications once after restart alongside all 64 live hints',async()=>{
    const progress='logpulse_vector_progress';
    const current=await db(progress).where({kind:'summary'}).first();
    assert.ok(current.next_sweep);
    // Use distinct Knex identities over the same in-memory store to reproduce
    // loss of volatile hints across a restart, without touching the UUID sweep.
    const cold=db.withUserParams({boot:'replacement'});
    const windows=Array.from({length:103},(_,i)=>({
      id:id(7000+i),system_id:owner,trigger:i===100?'manual':'time',from_ts:from,to_ts:until,
    }));
    await db('windows').insert(windows);
    const docs=windows.map((w,i)=>({
      id:id(8000+i),window_id:w.id,summary:evidence,
      created_at:db.raw(i===101?"now()-interval '2 hours'":i===102?"now()+interval '1 day'":"now()"),
    }));
    await db('meta_results').insert(docs);
    // A superseded revision of the newest publication must not take a slot.
    await db('meta_results').insert({id:id(8199),window_id:windows[99].id,summary:evidence,
      created_at:db.raw("now()-interval '1 minute'")});
    await pg.exec(`
      INSERT INTO meta_results(id,window_id,summary,created_at)
      SELECT md5('archive-'||i)::uuid,'${id(100)}','archive',now()-interval '2 days'
      FROM generate_series(1,4096) i;
      ANALYZE meta_results;
    `);
    const live=docs.slice(0,64);
    for(const doc of live) queueVector('summary',doc.id);
    const commands:string[]=[];
    const probes:{sql:string;args:unknown[]}[]=[];
    inspect=(sql,args)=>{
      commands.push(sql);
      if (sql.includes('WITH recent AS MATERIALIZED')) probes.push({sql,args});
    };
    try {
      await db(progress).where({kind:'summary'}).update({enabled:false});
      assert.equal(await indexVectorPage(cold),null);
      await db(progress).where({kind:'summary'}).update({enabled:true});
      busyLock=true;
      assert.equal(await indexVectorPage(cold),undefined);
      busyLock=false;
      assert.equal(probes.length,0);

      await pg.exec(`ALTER TABLE logpulse_summary_vectors ADD CONSTRAINT refuse_repair CHECK (source_id <> '${id(8083)}')`);
      await assert.rejects(indexVectorPage(cold),/refuse_repair/);
      assert.equal(probes.length,1);
      await pg.exec('ALTER TABLE logpulse_summary_vectors DROP CONSTRAINT refuse_repair');
      assert.equal((await db(summaries).whereIn('source_id',docs.map(r=>r.id))).length,0);

      assert.deepEqual((await indexVectorPage(cold))?.summary,{examined:96,written:96});
      const found=await db(summaries).whereIn('source_id',docs.map(r=>r.id)).orderBy('source_id').pluck('source_id');
      assert.deepEqual(found,[...live,...docs.slice(68,100)].map(r=>r.id));
      assert.equal(await entry(summaries,8199),undefined);
      assert.deepEqual((await indexVectorPage(cold))?.summary,{examined:0,written:0});
      assert.equal(probes.length,2);
      assert.ok(!commands.some(sql=>sql.includes('message_templates')));
      const next=await db(progress).where({kind:'summary'}).first();
      assert.deepEqual(next.next_sweep,current.next_sweep);
      assert.equal(next.cursor,current.cursor);
    } finally {
      busyLock=false;
      inspect=undefined;
    }
    const {sql,args}=probes[0];
    const plan=await pg.query('EXPLAIN '+sql,args);
    assert.match(JSON.stringify(plan.rows),/idx_meta_results_created_at/);
    // Only four eligible recent IDs are still missing. The other 96 already
    // have vectors, while manual, superseded, future and old rows stay out.
    assert.deepEqual((await indexVectorPage(db.withUserParams({boot:'again'})))?.summary,
      {examined:4,written:4});
    await db('windows').whereIn('id',windows.map(w=>w.id)).del();
  });

  await t.test('empty-feature startup probes cannot signal recovery or postpone the next sweep',async()=>{
    await db('windows').insert({id:id(9000),system_id:owner,trigger:'time',from_ts:from,to_ts:until});
    await db('meta_results').insert({id:id(9100),window_id:id(9000),summary:'routine 123'});
    const before=await db('logpulse_vector_progress').where({kind:'summary'}).first();
    const result=await indexVectorPage(db.withUserParams({boot:'empty'}));
    assert.deepEqual(result?.summary,{examined:0,written:0});
    assert.equal(await entry(summaries,9100),undefined);
    assert.deepEqual(await db('logpulse_vector_progress').where({kind:'summary'}).first(),before);
  });

  await t.test('one lost summary is recovered behind newer empty publications, with no template sweep',async()=>{
    const { ZERO_SCORE_WINDOW_SUMMARY }=await import('../llm/llmCircuit.js');
    const windows=Array.from({length:23},(_,i)=>({
      id:id(9200+i),system_id:owner,trigger:'time',from_ts:from,to_ts:until,
    }));
    await db('windows').insert(windows);
    await db('meta_results').insert(windows.map((w,i)=>({
      id:id(9300+i),window_id:w.id,
      summary:i===0?evidence:i%2?ZERO_SCORE_WINDOW_SUMMARY:
        'No eligible events in this window. No risk assessment available.',
      created_at:db.raw(i===0?"now()-interval '20 minutes'":"now()"),
    })));
    await db('message_templates').insert({id:id(9400),system_id:owner,template_text:evidence,pattern_hash:'cold'});
    const cold=db.withUserParams({boot:'missing'});
    const result=await indexVectorPage(cold);
    assert.deepEqual(result?.summary,{examined:1,written:1});
    assert.deepEqual(result?.template,{examined:0,written:0});
    assert.equal((await entry(summaries,9300)).embedding,logVector(evidence));
    assert.equal(await entry(templates,9400),undefined);
    assert.equal((await indexVectorPage(cold))?.summary.examined,0);
  });
});
