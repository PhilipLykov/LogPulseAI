// Run against a built dashboard (VITE_API_URL='') with Playwright and CHROME_BIN.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const server = require('./fixture.cjs');

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--disable-background-networking', '--disable-component-update'],
  });
  try {
    await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const api = url + 'api/v1/';
    const endpoint = 'ai-prompts/criterion-guidelines';
    const p = await browser.newPage({ serviceWorkers:'block', locale:'en-GB' });
    p.setDefaultTimeout(4000);
    const errors = [];
    p.on('pageerror', e => errors.push(e.message));
    p.on('dialog', d => d.accept());
    const responses = {
      'ai-config': { model:'local', base_url:'', api_key_set:false },
      'ai-prompts': { default_scoring_system_prompt:'Score', default_meta_system_prompt:'Assess', default_rag_system_prompt:'Answer' },
      'events/ack-config': {mode:'context_only',prompt:'Context'},
      'task-model-config': {config:{}},
      'token-optimization': {config:{}},
      'meta-analysis-config': {config:{},stats:{total_open_findings:0}},
      'pipeline-config': {config:{effective_score_meta_weight:0.8},queue:{
        ready:0,deferred:0,leased:0,legacy_held:0,failed:0,diagnostics:{
          scoring_retries:{templates:3,systems:1,next_at:'2026-12-22T12:20:00Z'},
        },
      }},
    };
    const slugs = ['it_security','performance_degradation','failure_prediction','anomaly','compliance_audit','operational_risk'];
    const defaults = Object.fromEntries(slugs.map(s => [s,'Default '+s]));
    const saved = {...defaults};
    let pending;
    await p.route('**/*', async route => {
      const request = route.request();
      if (!request.url().startsWith(url)) return route.abort();
      const key = request.url().slice(api.length);
      if (key==='ai-prompts' && request.method()==='PUT') {
        const {gate}=pending;
        await gate;
        for (const [field,value] of Object.entries(request.postDataJSON())) {
          responses[key][field]=value;
          responses[key][field.replace('_system_prompt','_is_custom')]=!!value;
        }
      }
      if (request.url().startsWith(api) && Object.hasOwn(responses,key))
        return route.fulfill({json:responses[key]});
      if (request.url() !== api+endpoint) return route.continue();
      if (request.method()==='PUT') {
        const {gate,fail} = pending;
        await gate;
        if (fail) return route.fulfill({status:400,json:{error:'Guideline rejected in lab'}});
        for (const [slug,value] of Object.entries(request.postDataJSON())) {
          saved[slug] = value?.trim() ? value : defaults[slug];
        }
      }
      const guidelines = Object.fromEntries(slugs.map(s=>[s,{
        current:saved[s], default_value:defaults[s], is_custom:saved[s]!==defaults[s],
      }]));
      await route.fulfill({json:{guidelines,assembled_prompt_preview:Object.values(saved).join('\n')}});
    });

    await p.goto(url);
    await p.locator('input:not([type=password])').first().fill('lab');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    await p.getByText('Gateway · Lab',{exact:true}).first().waitFor();
    await p.getByRole('tab',{name:'Settings'}).click();
    await p.getByRole('tab',{name:'AI Model'}).click();
    const delays=p.locator('.analysis-queue').getByRole('status');
    await delays.waitFor();
    assert.match(await delays.innerText(),/3 templates across 1 system on this worker/);
    responses['pipeline-config'].queue.diagnostics.scoring_retries={templates:0,systems:0,next_at:null};
    await p.getByRole('button',{name:'Refresh queue'}).click();
    await delays.waitFor({state:'hidden'});
    await p.getByRole('button',{name:/Scoring Guidelines per Criterion/}).click();
    const panel = p.locator('.ai-prompts-section').filter({hasText:'Criterion Scoring Guidelines'});
    const button = name => panel.getByRole('button',{name,exact:true});
    const field = async name => {
      const group = panel.locator('fieldset').filter({hasText:name});
      if (!await group.locator('textarea').count()) await group.locator('legend').click();
      return group.locator('textarea');
    };
    const edit = async (name,text) => (await field(name)).fill(text);
    // Keep going after a lost value to cover both individual and bulk operations.
    const mismatches = [];
    let step = 0;
    const expectDraft = async (name,expected) => {
      const actual = await (await field(name)).inputValue();
      if (actual!==expected) mismatches.push({step,name,expected,actual});
    };
    const put = async (name,payload,whilePending,fail=false) => {
      step++;
      let release;
      pending = {gate:new Promise(resolve=>{release=resolve;}),fail};
      try {
        const [req] = await Promise.all([
          p.waitForRequest(r=>r.url()===api+endpoint && r.method()==='PUT'),
          button(name).click(),
        ]);
        const body = req.postDataJSON();
        if (!isDeepStrictEqual(body,payload)) mismatches.push({step,name,expected:payload,actual:body});
        await button('Save All Guidelines').waitFor({state:'hidden'});
        if (whilePending) await whilePending();
      } finally { release(); }
      await button('Save All Guidelines').waitFor();
      if (fail) await panel.getByRole('alert').waitFor();
      else await panel.getByRole('status').waitFor();
    };

    const security = 'IT Security', risk = 'Operational Risk', audit = 'Compliance / Audit';
    await edit(risk,'Risk draft');
    await edit(security,'Security A');
    await put('Save',{it_security:'Security A'});
    await expectDraft(risk,'Risk draft');
    await expectDraft(security,'Security A');
    await edit(risk,'Risk before reset');
    await expectDraft(security,'Security A');
    await put('Reset to Default',{it_security:null});
    await expectDraft(risk,'Risk before reset');
    await expectDraft(security,defaults.it_security);

    await edit(security,'Security B');
    await put('Save',{it_security:'Security B'},async()=>{
      await edit(security,'Security C');
      await edit(risk,'Risk revised');
      saved.compliance_audit='Other administrator';
    });
    await expectDraft(security,'Security C');
    await expectDraft(risk,'Risk revised');
    await expectDraft(audit,'Other administrator');
    await button('Preview Assembled Prompt').click();
    assert.equal(await panel.locator('pre').textContent(),Object.values(saved).join('\n'));

    await edit(security,'Security before reset');
    await put('Reset to Default',{it_security:null},async()=>{
      await edit(security,'Temporary');
      await edit(security,'Security before reset');
      await edit(risk,'');
    });
    await expectDraft(security,'Security before reset');
    await expectDraft(risk,'');
    await edit(security,'Retry companion');
    await edit(risk,'Retry draft');
    await put('Save',{operational_risk:'Retry draft'},undefined,true);
    await expectDraft(risk,'Retry draft');
    await expectDraft(security,'Retry companion');

    const reset = Object.fromEntries(slugs.map(s=>[s,null]));
    await put('Save All Guidelines',{...reset,it_security:'Retry companion',
      operational_risk:'Retry draft',compliance_audit:'Other administrator'},()=>edit(risk,'After Save All'));
    await expectDraft(risk,'After Save All');
    await put('Reset All to Defaults',reset,()=>edit(audit,'After Reset All'));
    await expectDraft(audit,'After Reset All');
    await expectDraft(risk,defaults.operational_risk);
    await expectDraft(security,defaults.it_security);
    assert.deepEqual(saved,defaults);
    const promptPanel=p.locator('.ai-prompts-section').filter({hasText:'LLM System Prompts'});
    for(const [title,label,slug] of [
      ['Scoring System Prompt','Scoring','scoring'],['Meta-Analysis System Prompt','Meta','meta'],
      ['Ask Question (RAG) System Prompt','RAG','rag'],
    ]){
      const block=promptPanel.locator('.prompt-block').filter({hasText:title});
      await block.locator('.prompt-toggle').click();
      const textarea=block.locator('textarea');
      const key=slug+'_system_prompt';
      const draft=JSON.stringify({task:slug});
      const change=async(reset)=>{
        const action=reset?'Reset to Default':'Save '+label+' Prompt';
        step++;
        let release;
        pending={gate:new Promise(resolve=>{release=resolve;})};
        await textarea.fill(draft);
        try {
          const [req]=await Promise.all([
            p.waitForRequest(r=>r.url()===api+'ai-prompts' && r.method()==='PUT'),
            block.getByRole('button',{name:action,exact:true}).click(),
          ]);
          assert.deepEqual(req.postDataJSON(),{[key]:reset?null:draft});
          await textarea.fill('new draft');
          if (reset) await textarea.fill(draft);
        } finally {release();}
        await block.getByRole('button',{name:'Save '+label+' Prompt',exact:true}).waitFor();
        const expected=reset?draft:'new draft';
        const actual=await textarea.inputValue();
        if(actual!==expected) mismatches.push({step,slug,expected,actual});
        if(slug==='scoring' && await panel.getByText(/Guidelines are inactive/).count()!==(reset?0:1))
          mismatches.push({step,slug,warning:'wrong override state'});
      };
      await change(false);
      await change(true);
    }
    assert.deepEqual(mismatches,[]);
    assert.deepEqual(errors,[]);
    console.log('System prompt and criterion drafts OK: independent Save/Reset, in-flight edits, retry, preview, Save All and Reset All.');
  } finally {
    await browser.close();
    server.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
