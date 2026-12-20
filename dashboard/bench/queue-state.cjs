// Run against a built dashboard (VITE_API_URL='') with Playwright and CHROME_BIN.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const server = require('./fixture.cjs');

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--disable-background-networking', '--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  try {
    await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const api = url + 'api/v1/';
    const endpoint = 'ai-prompts/criterion-guidelines';
    const p = await browser.newPage({ serviceWorkers:'block', locale:'en-GB', timezoneId:'UTC' });
    p.setDefaultTimeout(4000);
    const errors = [];
    p.on('pageerror', e => errors.push(e.message));
    p.on('dialog', d => d.accept());
    const responses = {
      'ai-config': { model:'local', base_url:'', api_key_set:true,provider_health:{state:"ok",pause_until:null} },
      'ai-prompts': { default_scoring_system_prompt:'Score', default_meta_system_prompt:'Assess', default_rag_system_prompt:'Answer' },
      'events/ack-config': {mode:'context_only',prompt:'Context'},
      'task-model-config': {config:{}},
      'token-optimization': {config:{}},
      'meta-analysis-config': {config:{},stats:{total_open_findings:0}},
      'pipeline-config': {queue:{ready:0,deferred:0,leased:0,legacy_held:0,failed:0}},
    };
    const slugs = ['it_security','performance_degradation','failure_prediction','anomaly','compliance_audit','operational_risk'];
    const defaults = Object.fromEntries(slugs.map(s => [s,'Default '+s]));
    const defaultsConfig = {
      pipeline_min_interval_minutes:15,pipeline_max_interval_minutes:120,window_minutes:5,scoring_chunk_size:5000,
      effective_score_meta_weight:0.7,effective_score_mode:'blend',multiline_reassembly:true,
      max_future_drift_seconds:300,max_event_message_length:8192,normalize_sql_statements:false,
    };
    const iso = seconds => new Date(Date.now()+seconds*1000).toISOString();
    const pipe = responses['pipeline-config'];
    pipe.config={...defaultsConfig};
    pipe.defaults=defaultsConfig;
    pipe.forced_mode=null;
    const q=pipe.queue;
    q.oldest_window_end=null;
    q.diagnostics={
      observed_at:iso(0),period_start:iso(-3600),
      scoring_retries:{templates:0,systems:0,next_at:null},
      provider_pause:null,
      postgres:{systems:1,input:'events_in_period',latest_event_at:iso(-2),oldest_pending_event_at:iso(-151),
        oldest_pending_event_age_seconds:151,sample:{newest_per_system_limit:100,events:30,latest_received_at:iso(-1),
        latest_scored_at:iso(-155),latest_score_age_seconds:155}},
      progress:{scanned_until:iso(-178),last_claim_at:iso(-177),last_template_score_at:iso(-155),
        last_meta_at:iso(-152),last_meta_window_end:iso(-178)},
    };
    responses[endpoint]={guidelines:Object.fromEntries(slugs.map(s=>[s,{current:defaults[s],
      default_value:defaults[s],is_custom:false}])),assembled_prompt_preview:Object.values(defaults).join('\n')};

    let version=1, resumes=0, reads=0, healthReads=0, unavailable=false, denied=false, staleRead, newPause;
    const privateText='PRIVATE-INDEX-ERROR';
    const writes=[];
    const tag=()=>String(version).padStart(64,'0');
    pipe.config_version=tag();
    function change(patch){
      Object.assign(pipe.config,patch);
      version++;
      if(pipe.config_version)pipe.config_version=tag();
    }
    await p.route('**/*',async route=>{
      const req=route.request();
      if(!req.url().startsWith(url))return route.abort();
      if(!req.url().startsWith(api))return route.continue();
      const key=req.url().slice(api.length);
      if(key==='ai-config')healthReads++;
      if(key==='ai-config/resume-provider'){
        resumes++;
        if(newPause) {
          q.diagnostics.provider_pause=newPause;
          return route.fulfill({json:{provider_health:{state:'paused',reason:newPause.reason,pause_until:newPause.until},cleared_templates:0}});
        }
        q.diagnostics.provider_pause=null;
        return route.fulfill({json:{provider_health:{state:'ok'},cleared_templates:0}});
      }
      if(key==='pipeline-config'){
        if(req.method()==='PUT'){
          const body=req.postDataJSON();
          writes.push(body);
          const {config_version,...patch}=body;
          if(config_version!==pipe.config_version)
            return route.fulfill({status:409,json:{error:'Settings conflict.'}});
          change(patch);
          return route.fulfill({json:{config:pipe.config,defaults:pipe.defaults}});
        }
        reads++;
        if(denied)return route.fulfill({status:403,json:{error:privateText}});
        if(unavailable)return route.fulfill({status:503,json:{error:privateText}});
        if(staleRead) {
          const deferred=staleRead;
          staleRead=undefined;
          const snapshot=structuredClone(pipe);
          await deferred;
          return route.fulfill({json:snapshot});
        }
      }
      if(Object.hasOwn(responses,key))return route.fulfill({json:responses[key]});
      return route.continue();
    });
    await p.goto(url);
    await p.locator('input:not([type=password])').first().fill('lab');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    await p.getByText('Gateway · Lab',{exact:true}).first().waitFor();
    await p.getByRole('tab',{name:'Settings'}).click();
    await p.getByRole('tab',{name:'AI Model'}).click();

    const btn=name=>p.getByRole('button',{name,exact:true});
    const queue=p.locator('.analysis-queue');
    const vector=queue.locator('.vector-index-status');
    const banner=p.locator('.ai-provider-health');
    const refresh=async()=>{
      const read=p.waitForResponse(r=>r.url()===api+'pipeline-config' && r.request().method()==='GET');
      await btn('Refresh queue').click();
      await read;
      await btn('Refresh queue').waitFor();
    };
    const open=()=>p.getByRole('button',{name:/Pipeline Configuration/}).click();
    const field=name=>p.locator('.tok-opt-row').filter({hasText:name}).locator('input');
    const min=field('Min interval (active)');
    const win=field('Analysis window (minutes)');
    const root=win.locator('../../..');
    const save=root.getByRole('button',{name:'Save Settings',exact:true});
    const edit=async (field,n)=>{await field.fill(String(n));await field.blur();};
    const saved=()=>p.getByText(/Pipeline settings saved/).waitFor();
    await queue.waitFor();
    assert.match(await queue.innerText(),/No active windows/);
    assert.match(await queue.innerText(),/151s old at snapshot/);
    assert.match(await queue.innerText(),/Last template score/);
    await open();
    await edit(min,10);
    // An index incident may coexist with no queued windows and a healthy
    // provider. Age comes from the snapshot, not the browser's current clock.
    assert.equal(await vector.count(),0);
    const snapshot=Date.parse(q.diagnostics.observed_at)-3600_000;
    q.diagnostics.observed_at=new Date(snapshot).toISOString();
    const ago=seconds=>new Date(snapshot-seconds*1000).toISOString();
    const local=iso=>iso.slice(0,10).split('-').reverse().join('-')+' '+iso.slice(11,19);
    const initial={state:'starting',failures:0,since:ago(3),last_success_at:null,recovered_at:null,reason:null};
    const stalled={...initial,state:'stalled',reason:'encoding',since:ago(28*60),
      failures:14,last_success_at:ago(31*60),recovered_at:ago(3600)};
    const checkIndex=async data=>{
      const count=reads;
      q.diagnostics.vector_index=data;
      await refresh();
      assert.equal(reads,count+1);
      assert.equal(await min.inputValue(),'10');
      return vector.innerText();
    };
    assert.ok((await checkIndex(initial)).includes('starting since '+local(initial.since)));
    const indexing=await checkIndex({...initial,state:'indexing',since:null,last_success_at:ago(15)});
    assert.match(indexing,/indexing/);
    assert.ok(indexing.includes('Last success at '+local(ago(15))));
    const retrying=await checkIndex({...initial,state:'retrying',failures:1,reason:'timeout'});
    assert.match(retrying,/retrying.*1 failure · timeout/);
    assert.doesNotMatch(retrying,/unavailable|Recovered/);
    const failed=await checkIndex(stalled);
    assert.ok(failed.includes('stalled since '+local(stalled.since)));
    assert.match(failed,/28 min at snapshot.*14 failures.*text encoding/);
    assert.match(failed,/Vector search is unavailable.*falls back to standard search.*analysis queue and Telegram run independently/);
    assert.doesNotMatch(failed,/Recovered/);
    assert.match(await queue.innerText(),/No active windows/);
    assert.equal(await banner.count(),0);
    assert.equal(writes.length,0);
    denied=true;
    await refresh();
    await p.getByText(/Access denied/).waitFor();
    assert.equal(await vector.count(),0);
    assert.equal(await queue.locator('.queue-counts').count(),0);
    assert.equal(await save.isEnabled(),false);
    assert.ok(!(await p.locator('body').innerText()).includes(privateText));
    denied=false;
    const recovered=await checkIndex({...initial,state:'idle',since:null,last_success_at:ago(2),recovered_at:ago(5)});
    assert.ok(recovered.includes('idle · Recovered at '+local(ago(5))));
    assert.ok(recovered.includes('Last success at '+local(ago(2))));
    assert.doesNotMatch(recovered,/failure|encoding|unavailable|stalled/);
    assert.match(await checkIndex({...stalled,reason:'database'}),/database/);
    const redacted=await checkIndex({...stalled,reason:privateText,since:privateText,last_success_at:privateText});
    assert.match(redacted,/stalled/);
    assert.ok(!redacted.includes(privateText));
    assert.match(await checkIndex({...initial,state:'unknown'}),/status unknown/);
    assert.match(await checkIndex({...initial,state:privateText}),/status unknown/);
    q.diagnostics.vector_index={...initial,state:'disabled'};
    await refresh();
    assert.equal(await vector.count(),0);
    q.diagnostics.vector_index=stalled;
    change({window_minutes:30,effective_score_mode:'guarded'});
    q.diagnostics.provider_pause={reason:'quota',until:iso(1200)};
    await refresh();
    await banner.waitFor();
    assert.match(await banner.innerText(),/quota/);
    assert.match(await queue.innerText(),/provider paused/);
    assert.match(await vector.innerText(),/stalled/);
    assert.equal(await min.inputValue(),'10');
    assert.equal(await win.inputValue(),'30');
    assert.equal(await p.locator('#score-mode').inputValue(),'guarded');
    const first=tag(), before=reads;
    await save.click();
    await saved();
    assert.equal(reads,before+1);
    assert.deepEqual(writes,[{pipeline_min_interval_minutes:10,config_version:first}]);

    // The operator cannot clear a recovered provider's healthy cache with a stale button.
    q.diagnostics.provider_pause=null;
    await btn('Resume now').click();
    await banner.waitFor({state:'detached'});
    await p.getByText(/No active provider pause/).waitFor();
    assert.equal(resumes,0);
    q.diagnostics.provider_pause={reason:'auth',until:iso(900)};
    await refresh();
    newPause={reason:'quota',until:iso(2400)};
    await btn('Resume now').click();
    await p.getByText(/The provider is still paused/).waitFor();
    assert.match(await banner.innerText(),/quota/);
    newPause=undefined;
    await btn('Resume now').click();
    await banner.waitFor({state:'detached'});
    assert.equal(resumes,2);
    assert.doesNotMatch(await queue.innerText(),/provider paused/);

    // Concurrent edits to the same field. No automatic write after a 409 or a second refresh.
    await edit(win,9);
    const stale=tag();
    change({window_minutes:12});
    await save.click();
    await p.getByText(/Settings changed elsewhere/).waitFor();
    assert.deepEqual(writes[1],{config_version:stale,window_minutes:9});
    assert.equal(await win.inputValue(),'9');
    await refresh();
    assert.equal(await save.isEnabled(),false);
    await btn('Keep my edits').click();
    assert.equal(writes.length,2);
    const reviewed=tag();
    await save.click();
    await saved();
    assert.deepEqual(writes[2],{config_version:reviewed,window_minutes:9});

    // Another open draft conflicts on refresh, while a disjoint draft survives accepting the saved value.
    await edit(win,15);
    await edit(min,18);
    change({window_minutes:7});
    await refresh();
    await btn('Use saved values').click();
    assert.equal(await win.inputValue(),'7');
    assert.equal(await min.inputValue(),'18');
    unavailable=true;
    const previous=tag();
    await save.click();
    await p.getByText(/Settings saved. Could not refresh/).waitFor();
    assert.deepEqual(writes[3],{config_version:previous,pipeline_min_interval_minutes:18});
    assert.equal(await save.isEnabled(),false);
    assert.equal(await queue.locator('.queue-counts').count(),0);
    assert.equal(await vector.count(),0);
    assert.ok(!(await p.locator('body').innerText()).includes(privateText));
    unavailable=false;
    await refresh();
    assert.match(await vector.innerText(),/stalled/);
    const resetTag=tag();
    await root.getByRole('button',{name:'Reset to Defaults',exact:true}).click();
    await p.getByText(/^Settings reset to defaults\./).waitFor();
    assert.deepEqual(writes[4],{config_version:resetTag,pipeline_min_interval_minutes:15,window_minutes:5,effective_score_mode:'blend'});

    // Ignore a late quota response after closing the tab. Legacy deployments have neither version nor progress.
    q.diagnostics.provider_pause={reason:'quota',until:iso(1800)};
    let release;
    staleRead=new Promise(resolve=>{release=resolve;});
    const started=p.waitForRequest(api+'pipeline-config');
    await btn('Refresh queue').click();
    await started;
    await p.getByRole('tab',{name:'Systems & Sources'}).click();
    delete pipe.config_version;
    delete q.diagnostics;
    change({window_minutes:14});
    await p.getByRole('tab',{name:'AI Model'}).click();
    await queue.waitFor();
    await open();
    const done=p.waitForResponse(api+'pipeline-config');
    release();
    await done;
    await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(await win.inputValue(),'14');
    assert.equal(await banner.count(),0);
    assert.match(await queue.innerText(),/diagnostics unavailable/);
    assert.equal(await vector.count(),0);
    await edit(min,11);
    await save.click();
    await saved();
    assert.equal(writes.length,6);
    assert.deepEqual(writes[5],{pipeline_min_interval_minutes:11});

    // A stale preflight must not carry the old operator's action into a replacement session.
    q.diagnostics={vector_index:stalled};
    responses['ai-config'].provider_health={state:'paused',reason:'auth',pause_until:iso(900)};
    await refresh();
    await banner.waitFor();
    assert.match(await vector.innerText(),/stalled/);
    const beforeSwitch=healthReads;
    staleRead=new Promise(resolve=>{release=resolve;});
    const checking=p.waitForRequest(api+'pipeline-config');
    await btn('Resume now').click();
    await checking;
    await p.evaluate(()=>localStorage.setItem('sessionToken','replacement-synthetic-session'));
    const checked=p.waitForResponse(api+'pipeline-config');
    release();
    await checked;
    await btn('Resume now').waitFor();
    assert.equal(await vector.count(),0);
    assert.equal(healthReads,beforeSwitch);
    assert.equal(resumes,2);
    assert.deepEqual(errors,[]);
    console.log('PASS vector index incident and recovery, permission loss, pending PG, pause and resume, refresh, version conflicts, failed post-save GET, reset, stale read, legacy settings, session switch.');
  }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
