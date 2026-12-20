import assert from 'node:assert/strict';
import test from 'node:test';
import type { Knex } from 'knex';
import { PGlite } from '@electric-sql/pglite';
import { closeDb, getDb } from '../../db/index.js';
import { registerFeaturesRoutes } from '../features/routes.js';
import {
  invalidateAiConfigCache, invalidateCriterionGuidelinesCache,
  resolveAiConfig, resolveCriterionGuidelines, resolveCustomPrompts, resolveTaskModels,
} from './aiConfig.js';

test('prompt PUT, GET, reset and historical JSONB storage preserve exact text', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { invalidateAiConfigCache(); await closeDb(); await pg.close(); });
  db.client.acquireConnection = async () => ({
    query({text, values}: {text:string; values:unknown[]}, cb:(err:unknown, result?:unknown)=>void) {
      pg.query(text, values).then(r => cb(null, {
        ...r, command:text.trim().split(/\s/)[0].toUpperCase(), rowCount:r.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY, value jsonb NOT NULL);
    CREATE TABLE audit_log(id uuid, actor text, action text, resource_type text,
      resource_id text, details jsonb, ip text, user_id text, session_id text);
  `);
  // Same encoding used by the original prompt and guideline handlers.
  for (const [key, value] of [
    ['scoring_system_prompt','Original scoring instructions'],
    ['criterion_guide_anomaly','Original criterion'],
    ['openai_model','789'],
    ['openai_reasoning_effort',JSON.stringify('low')],
    ['openai_api_key','local-fixture'],
    ['openai_base_url','https://fixture.invalid/v1/'],
    ['task_model_config',JSON.stringify({meta_model:'legacy-task'})],
  ]) await pg.query('INSERT INTO app_config VALUES ($1, $2::jsonb)', [key,JSON.stringify(value)]);
  assert.equal((await resolveCustomPrompts(db)).scoringSystemPrompt,'Original scoring instructions');
  assert.equal((await resolveCriterionGuidelines(db)).anomaly,'Original criterion');
  assert.equal((await resolveAiConfig(db)).model,'789');
  assert.equal((await resolveAiConfig(db)).reasoningEffort,'low');
  assert.equal((await resolveTaskModels(db)).meta_model,'legacy-task');

  const handlers = new Map<string, any>();
  await registerFeaturesRoutes({
    get(path:string, _:unknown, handler:unknown) { handlers.set('GET '+path, handler); },
    put(path:string, _:unknown, handler:unknown) { handlers.set('PUT '+path, handler); },
    post() {}, delete() {}, log:{info() {}},
  } as any);
  const request = (suffix:string, body?:Record<string,string|null>) =>
    handlers.get((body ? 'PUT ' : 'GET ')+'/api/v1/ai-prompts'+suffix)(
      {body,currentUser:{username:'fixture'}}, {send:(value:unknown)=>value});
  const texts = {
    scoring_system_prompt:'  {"rule":"Проверить потерю связи","weight":0.9}\n',
    meta_system_prompt:'["one","two"]',
    rag_system_prompt:'"Keep the quotes"',
  };
  const guides = {it_security:'{"action":"report"}', operational_risk:'null', anomaly:'true'};
  const saved = await request('',texts);
  const changed = await request('/criterion-guidelines',guides);
  invalidateAiConfigCache();
  const loaded = await request('');
  for (const [field, text] of Object.entries(texts)) {
    assert.equal(saved[field],text);
    assert.equal(loaded[field],text);
  }
  assert.deepEqual(await resolveCustomPrompts(db), {
    scoringSystemPrompt:texts.scoring_system_prompt, metaSystemPrompt:texts.meta_system_prompt,
    ragSystemPrompt:texts.rag_system_prompt,
  });
  const reloaded = await request('/criterion-guidelines');
  for (const [slug, text] of Object.entries(guides)) {
    assert.equal(changed.guidelines[slug].current,text);
    assert.equal(reloaded.guidelines[slug].current,text);
    assert.equal(reloaded.guidelines[slug].is_custom,true);
  }
  const reset = await request('',{scoring_system_prompt:null,meta_system_prompt:'  '});
  assert.equal(reset.scoring_is_custom,false);
  assert.equal(reset.meta_is_custom,false);
  assert.equal(reset.rag_system_prompt,texts.rag_system_prompt);
  const partial = await request('/criterion-guidelines',{anomaly:null});
  assert.equal(partial.guidelines.anomaly.is_custom,false);
  assert.ok(partial.assembled_prompt_preview.includes(guides.it_security));
  assert.deepEqual(await resolveCriterionGuidelines(db),
    {it_security:guides.it_security,operational_risk:guides.operational_risk});
});

// Hold a completed SELECT across two separate invalidations. No timers or
// external DB are needed to force an older answer to arrive last.
function deferredDb() {
  type Row = { key:string; value:unknown };
  const pending: {resolve:(rows:Row[])=>void; reject:(err:Error)=>void}[] = [];
  const select = () => new Promise<Row[]>((resolve,reject) => pending.push({resolve,reject}));
  const db = (() => ({
    whereIn: () => ({select}),
    where: () => ({first: async () => (await select())[0]}),
  })) as unknown as Knex;
  return {db, pending};
}

for (const [key, read, clear] of [
  ['openai_model',async (db:Knex) => (await resolveAiConfig(db)).model,invalidateAiConfigCache],
  ['task_model_config',async (db:Knex) => (await resolveTaskModels(db)).meta_model,invalidateAiConfigCache],
  ['meta_system_prompt',async (db:Knex) => (await resolveCustomPrompts(db)).metaSystemPrompt,invalidateAiConfigCache],
  ['criterion_guide_anomaly',async (db:Knex) => (await resolveCriterionGuidelines(db)).anomaly,invalidateCriterionGuidelinesCache],
] as const) {
  test(key+' ignores stale values and errors and shares the current read', async () => {
    const {db,pending} = deferredDb();
    const stale = read(db);
    clear();
    const failed = read(db);
    invalidateAiConfigCache();
    const current = read(db);
    const concurrent = read(db);
    assert.equal(pending.length,3);
    const row = (value:string) => [{key,value:key==='task_model_config' ? {meta_model:value} : value}];
    pending[2].resolve(row('new'));
    assert.equal(await current,'new');
    pending[1].reject(new Error('old read failed'));
    pending[0].resolve(row('old'));
    assert.deepEqual(await Promise.all([stale,failed,concurrent,read(db)]),['new','new','new','new']);
    assert.equal(pending.length,3);
  });
}

test('an invalidated prompt read retries after reset even without a new caller',async () => {
  const {db,pending} = deferredDb();
  const original = resolveCustomPrompts(db);
  invalidateAiConfigCache();
  pending[0].resolve([{key:'meta_system_prompt',value:'obsolete'}]);
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(pending.length,2);
  pending[1].resolve([]);
  assert.deepEqual(await original,{});
  assert.deepEqual(await resolveCustomPrompts(db),{});
});

test('a failed live read is not cached or shared with another connection',async () => {
  const a = deferredDb(), b = deferredDb();
  const read = resolveCustomPrompts(a.db);
  a.pending[0].reject(new Error('temporary failure'));
  await assert.rejects(read,/temporary failure/);
  const retry = resolveCustomPrompts(a.db);
  const separate = resolveCustomPrompts(b.db);
  a.pending[1].resolve([{key:'rag_system_prompt',value:'A'}]);
  b.pending[0].resolve([{key:'rag_system_prompt',value:'B'}]);
  assert.equal((await retry).ragSystemPrompt,'A');
  assert.equal((await separate).ragSystemPrompt,'B');
});

test('a transient task configuration failure does not cache fallback models',async () => {
  const {db,pending} = deferredDb();
  const failed = resolveTaskModels(db);
  pending[0].reject(new Error('temporary failure'));
  assert.equal((await failed).meta_model,'');
  const retry = resolveTaskModels(db);
  assert.equal(pending.length,2);
  pending[1].resolve([{key:'task_model_config',value:{meta_model:'new-task'}}]);
  assert.equal((await retry).meta_model,'new-task');
});

test('a slow read cannot overwrite a refresh after the 30-second TTL',async t => {
  const {db,pending} = deferredDb();
  let now=100_000;
  t.mock.method(Date,'now',()=>now);
  const first = resolveCustomPrompts(db);
  now += 29_999;
  const waiting = resolveCustomPrompts(db);
  assert.equal(pending.length,1);
  now += 1;
  const fresh = resolveCustomPrompts(db);
  assert.equal(pending.length,2);
  pending[1].resolve([{key:'meta_system_prompt',value:'refreshed'}]);
  const expected = {metaSystemPrompt:'refreshed'};
  assert.deepEqual(await fresh,expected);
  pending[0].resolve([]);
  assert.deepEqual(await first,expected);
  assert.deepEqual(await waiting,expected);
  assert.deepEqual(await resolveCustomPrompts(db),expected);
  assert.equal(pending.length,2);
});
