import assert from 'node:assert/strict';
import test from 'node:test';
import knex from 'knex';
import { PGlite } from '@electric-sql/pglite';
import { activateModelProfile, DEFAULT_MODEL, QUESTION_MODEL, ProfileError } from './modelProfiles.js';
import { invalidateAiConfigCache, resolveAiConfig, resolveTaskModels } from './aiConfig.js';
import { OpenAiAdapter } from './adapter.js';
import { completeChatText } from './chatText.js';
import { buildChatCompletionBody } from './reasoning.js';
import { estimateCost } from './pricing.js';
import { askQuestion } from '../features/rag.js';
import { generateSystemDescription } from '../discovery/routes.js';
import { invalidatePrivacyFilterCache } from './llmPrivacyFilter.js';
import { CRITERIA_SLUGS } from '../../types/index.js';

test('standard prices apply per request and aggregate reads do not trigger the long tier', () => {
  assert.equal(estimateCost(1e6,1e6,'gpt-6-luna'),0.6);
  assert.equal(estimateCost(1e6,1e6,'openai/gpt-6.1-terra-2026-12-01'),6);
  assert.equal(estimateCost(1e6,0,'gpt-6.2-sol',1e6),0.10);
  assert.equal(estimateCost(1e6,0,'gpt-6.3-astra',1e6),0.40);
  assert.equal(estimateCost(272000,0,DEFAULT_MODEL,0,true),0.0272);
  assert.equal(estimateCost(300000,10000,DEFAULT_MODEL,100000,true),0.0495);
  assert.equal(estimateCost(1e6,0,'constructor'),null);
  assert.equal(estimateCost(1e6,0,'gpt-5.6-luna'),0.20);
});

test('effort respects model capabilities and incomplete or refused text never succeeds', () => {
  const body = (model:string,reasoningEffort:'none'|'low'|'minimal') =>
    buildChatCompletionBody({model, reasoningEffort,temperature:1,maxTokens:100,messages:[]});
  for(const name of [DEFAULT_MODEL, QUESTION_MODEL,'gpt-6.1-terra','gpt-6.3-astra']){
    assert.equal(body(name,'minimal').reasoning_effort,undefined);
    assert.equal(body(name,'low').reasoning_effort,'low');
    assert.equal(body(name,'low').temperature,undefined);
    assert.equal(body(name,'low').max_completion_tokens,100);
  }
  assert.equal(body('gpt-6.2-sol','none').reasoning_effort,undefined);
  assert.equal(body('openai/gpt-6.3-astra-latest','none').reasoning_effort,undefined);
  assert.equal(body(DEFAULT_MODEL,'none').reasoning_effort,'none');
  for (const choice of [{finish_reason:'length',message:{content:'{}'}},
    {finish_reason:'content_filter',message:{content:'{}'}},{message:{refusal:'refusal',content:'{}'}},
    {message:{content:'   '}},{message:{content:['unexpected']}}]) {
    assert.throws(()=>completeChatText({choices:[choice]}), /complete text/);
  }
  assert.equal(completeChatText({choices:[{message:{content:'ok'}}]}),'ok');
});

test('activation across global, per-task, adapter, discovery and question paths', async t => {
  const pg = new PGlite();
  const db = knex({client:'pg',connection:{},pool:{min:0,max:1}});
  db.client.acquireRawConnection = async () => ({
    query({text,values}: {text:string;values:unknown[]}, cb:(err:unknown,result?:unknown)=>void) {
      pg.query(text,values).then(r=>cb(null,{...r,rowCount:r.affectedRows,
        command:text.trim().split(/\s/)[0].toUpperCase()}),cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  const saved = {...process.env};
  for(const key of ['OPENAI_API_KEY','OPENAI_BASE_URL','OPENAI_MODEL','OPENAI_REASONING_EFFORT']) delete process.env[key];
  t.after(async()=>{
    process.env = saved;
    invalidatePrivacyFilterCache();
    invalidateAiConfigCache();
    await db.destroy();
    await pg.close();
  });
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE audit_log(id uuid PRIMARY KEY,actor text,action text,resource_type text,details jsonb,
      ip text,user_id uuid,session_id uuid);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,description text,updated_at timestamptz);
    INSERT INTO monitored_systems VALUES ('10000000-0000-4000-8000-000000000001','local','','2025-01-01');
    CREATE TABLE findings(id uuid,meta_result_id uuid,system_id uuid,text text,severity text,status text,criterion_slug text,created_at timestamptz,
      last_seen_at timestamptz,acknowledged_at timestamptz,occurrence_count int,reopen_count int,is_flapping boolean,resolution_evidence text,resolved_at timestamptz);
    CREATE TABLE windows(id uuid,system_id uuid,from_ts timestamptz,to_ts timestamptz,trigger text);
    CREATE TABLE meta_results(id uuid,window_id uuid,summary text,findings jsonb,recommended_action text,created_at timestamptz);
    CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,effective_value float);
    INSERT INTO windows SELECT gen_random_uuid(),id,'2025-01-01','2025-01-02','time' FROM monitored_systems;
    INSERT INTO meta_results SELECT gen_random_uuid(),id,'test summary','[]',null,to_ts FROM windows;
    CREATE TABLE llm_usage(id uuid,system_id text,run_type text,model text,token_input int,token_output int,
      request_count int,cost_estimate float8);
  `);
  const settings=()=>db('app_config').orderBy('key');
  assert.equal((await resolveAiConfig(db)).model,DEFAULT_MODEL);
  assert.equal((await resolveTaskModels(db)).rag_model,QUESTION_MODEL);
  process.env.OPENAI_BASE_URL='https://gateway.invalid/v1';
  invalidateAiConfigCache();
  assert.equal((await resolveAiConfig(db)).model,'gpt-4o-mini');
  assert.equal((await resolveTaskModels(db)).rag_model,'');
  await db('app_config').insert(Object.entries({
    openai_base_url:'https://custom.invalid/proxy/v1/',openai_model:'gpt-5.6-luna',
    openai_api_key:'unit-test-only',openai_reasoning_effort:'minimal',
    task_model_config:{scoring_model:'gpt-5.6-luna',other_flag:true},
  }).map(([key,value])=>({key,value:JSON.stringify(value)})));
  invalidateAiConfigCache();
  assert.equal((await resolveAiConfig(db)).model,'gpt-5.6-luna');
  const original=await settings();
  const scores=Object.fromEntries(CRITERIA_SLUGS.map(k=>[k,0.25]));
  let mode='missing';
  const requests: any[]=[];
  const outputs=[JSON.stringify({scores:[{event_id:1,...scores}]}),
    JSON.stringify({meta_scores:scores,summary:'local test',new_findings:[]}),
    'A brief description','test answer'];
  t.mock.method(globalThis,'fetch',async(input:unknown, init:RequestInit)=>{
    assert.equal((init.headers as any).Authorization,'Bearer unit-test-only');
    if(String(input).endsWith('/models')){
      assert.equal(String(input),'https://custom.invalid/proxy/v1/models');
      assert.equal(init.redirect,'error');
      assert.equal(init.body,undefined);
      if(mode==='refused')return new Response('do not expose this provider detail',{status:403});
      if(mode==='race')await db('app_config').where({key:'openai_model'}).update({value:JSON.stringify('changed')});
      const ids=mode==='missing'?[DEFAULT_MODEL]:[DEFAULT_MODEL,QUESTION_MODEL];
      return Response.json({data:ids.map(id=>({id}))});
    }
    assert.equal(String(input),'https://custom.invalid/proxy/v1/chat/completions');
    requests.push(JSON.parse(String(init.body)));
    return Response.json({choices:[{finish_reason:mode==='incomplete'?'length':'stop',message:{content:outputs.shift()??'{}'}}],
      usage:{prompt_tokens:100,completion_tokens:20,prompt_tokens_details:{cached_tokens:50}}});
  });
  const activate=()=>activateModelProfile(db,'compact',{actor:'tester'});
  await assert.rejects(activateModelProfile(db,'other',{}),ProfileError);
  await assert.rejects(activate(),/did not list/);
  mode='refused';
  await assert.rejects(activate(),(e:Error)=>e.message.includes('403')&&!e.message.includes('provider detail'));
  assert.deepEqual(await settings(),original);
  mode='race';
  await assert.rejects(activate(),/changed during verification/);
  await assert.rejects(activateModelProfile(db,'compact',{},{onlyLegacy:true}),/custom models/);
  await db('app_config').where({key:'openai_model'}).update({value:JSON.stringify('gpt-5.6-luna')});
  mode='ok';
  await activateModelProfile(db,'compact',{},{checkOnly:true,onlyLegacy:true});
  assert.deepEqual(await settings(),original);
  await pg.exec("ALTER TABLE audit_log ADD CONSTRAINT reject_write CHECK (actor <> 'tester')");
  await assert.rejects(activate(),/reject_write/);
  assert.deepEqual(await settings(),original);
  await pg.exec('ALTER TABLE audit_log DROP CONSTRAINT reject_write');
  await activate();
  invalidateAiConfigCache();
  const ai=await resolveAiConfig(db),tasks=await resolveTaskModels(db);
  assert.equal(ai.model,DEFAULT_MODEL);
  assert.equal(ai.reasoningEffort,'auto');
  assert.equal(ai.baseUrl,'https://custom.invalid/proxy/v1');
  assert.equal(tasks.scoring_model,'');
  assert.equal(tasks.meta_model,'');
  assert.equal(tasks.rag_model,QUESTION_MODEL);
  assert.equal((await db('app_config').where({key:'task_model_config'}).first()).value.other_flag,true);
  const audit=await db('audit_log');
  assert.equal(audit.length,1);
  assert.ok(!JSON.stringify(audit).includes('unit-test-only'));
  const adapter=new OpenAiAdapter(ai);
  const event=await adapter.scoreEvents([{message:'local'}],'',[]);
  assert.equal(event.usage.token_cached,50);
  assert.equal(event.scores[0].it_security,0.25);
  assert.equal((await adapter.metaAnalyze([{message:'local'}],'',[])).result.meta_scores.anomaly,0.25);
  await db('app_config').insert({key:'privacy_config',value:JSON.stringify({llm_filter_enabled:true})});
  invalidatePrivacyFilterCache();
  const sample = "New client connected from 192.0.2.1:40800 as device-A (p4, c1, k60, u'exampleLogin" + 'x'.repeat(320) + "').";
  await generateSystemDescription(db,'10000000-0000-4000-8000-000000000001',{programs:['worker'],sampleMessages:[sample]});
  assert.equal((await db('monitored_systems').first()).description,'A brief description');
  await db('meta_results').where({summary:'test summary'}).update({summary:sample});
  const answer = await askQuestion(db,'Status?',{from:'2025-01-01'});
  assert.equal(answer.context_used,1);
  assert.equal(answer.answer,'test answer');
  assert.deepEqual(requests.map(b=>b.model),[DEFAULT_MODEL,DEFAULT_MODEL,DEFAULT_MODEL,QUESTION_MODEL]);
  for (const item of requests.slice(2)) {
    const wire=JSON.stringify(item);
    assert.ok(wire.includes('device-A') && wire.includes('USERNAME'));
    assert.ok(!wire.includes('exampleLogin') && !wire.includes('192.0.2.1'));
  }
  assert.ok(requests.every(b=>b.reasoning_effort===undefined && b.temperature===undefined));
  const usage=await db('llm_usage').where({run_type:'rag'}).first();
  assert.equal(usage.model,'gpt-6.2-sol');
  assert.equal(usage.cost_estimate,0.000305);
  const discovery=await db('llm_usage').where({run_type:'discovery'}).first();
  assert.equal(discovery.model,'gpt-6-luna');
  assert.equal(discovery.cost_estimate,0.0000155);
  mode='incomplete';
  await assert.rejects(adapter.scoreEvents([{message:'local'}],'',[]),/complete text/);
});
