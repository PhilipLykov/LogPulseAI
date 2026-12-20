// node bench/rule-impact.cjs with the same-origin dashboard build, Playwright and CHROME_BIN.
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');
const system = 'aa222222-2222-4222-a222-222222222222';
const base = '/api/v1/normal-behavior-templates';
const to = '2026-12-20T12:00:00.012Z', from = '2026-12-19T12:00:00.012Z';
const oldest = '2026-12-20T11:57:29.012Z';
const required = ['dashboard:view','events:view','events:acknowledge'];
const normal = { from, to, examined: 74, matched: 7, error_plus: 3, systems: 1, truncated: false, external: false };
const sample = 'Backup 0';
const scope = { system_id:system, pattern:'^Backup 0$', host_pattern:'^gateway$', program_pattern:'^worker$' };
const rule = { ...scope, id:'ad123678-2222-4222-a222-222222222222', version:'rule-v1', enabled:true,
  created_at:to, created_by:'lab', original_message:sample, pattern_regex:scope.pattern };
const globalRule = { ...rule, id:'be678912-2222-4222-a222-222222222222', system_id:null, enabled:false,
  pattern:'^Backup [0-9]+$', pattern_regex:'^Backup [0-9]+$', host_pattern:null, program_pattern:null };
const button = (parent,name) => parent.getByRole('button',{ name,exact:true });
const check = parent => button(parent,'Check history').click();
const tick = p => p.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
(async () => {
  const browser = await chromium.launch({ executablePath:process.env.CHROME_BIN, headless:true,
    args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  try {
    await new Promise((ok,fail) => fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin = 'http://127.0.0.1:' + fixture.address().port;
    const page = await browser.newPage({ serviceWorkers:'block', viewport:{width:1360,height:950} });
    page.setDefaultTimeout(5000);
    const errors = [], reads = [], writes = [], held = [];
    let response = {json:normal};
    page.on('pageerror',e => errors.push(e.message));
    // Simulate a transport that still delivers a stale response after abort.
    await page.addInitScript(() => {
      const send = window.fetch;
      window.fetch = (url,opts) => String(url).endsWith('/normal-behavior-templates/impact')
        ? send(url,{...opts,signal:undefined}) : send(url,opts);
    });
    await page.route('**/*', async r => {
      const req=r.request(), url=new URL(req.url()), path=url.pathname;
      if (url.origin!==origin) return r.abort();
      if (path.endsWith('/auth/login')) {
        const data=await (await r.fetch()).json();
        return r.fulfill({json:{...data,user:{...data.user,role:'operator',permissions:required}}});
      }
      if (path===base+'/impact' && req.method()==='POST') {
        if (req.headers().authorization !== 'Bearer isolated' || req.headers()['x-api-key']) errors.push('Expected session only');
        reads.push(req.postDataJSON());
        if (response==='hold') {held.push(r);return;}
        return r.fulfill(response);
      }
      if (path===base+'/preview') return r.fulfill({ json:{
        original_message:sample, host:'gateway', program:'worker',
        suggested_pattern:scope.pattern, suggested_host_pattern:scope.host_pattern, suggested_program_pattern:scope.program_pattern,
      } });
      if (path===base && req.method()==='GET') return r.fulfill({json:url.searchParams.has('system_id')?[]:[rule,globalRule]});
      if (path.endsWith('/event-scores/grouped')) return r.fulfill({json:[{
        group_key:'g', event_id:'cc222222-2222-4222-a222-222222222222', hosts:['gateway'], source_ips:[],
        criterion_slug:'operational_risk', program:'worker', message:sample, severity:'info',
        score:.8, occurrence_count:1, first_seen:to, last_seen:to, acknowledged:false,
      }]});
      if (req.method()!=='GET' && !path.endsWith('/auth/login')) {
        writes.push({path,body:req.postDataJSON()});
        if (req.method()==='PUT' && path===base+'/'+rule.id) {
          if (writes.length===1) return r.fulfill({ status:409, json:{code:'sample_mismatch',error:'Sample differs'} });
          return r.fulfill({json:{...rule, version:'rule-v2', pattern:'^Other$', pattern_regex:'^Other$'}});
        }
        return r.abort();
      }
      return r.continue();
    });
    const hold = async parent => {
      response='hold';
      const sent=page.waitForRequest(r=>r.url().endsWith('/impact'));
      await check(parent);
      await sent;
      await button(parent,'Stop check').waitFor();
    };
    const release = async reply => {
      const r=held.shift();
      assert.ok(r);
      const old = page.waitForResponse(q => q.request()===r.request());
      await r.fulfill(reply);
      await (await old).finished();
      await tick(page);
    };
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('lab');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    await page.getByText('Gateway · Lab',{exact:true}).first().click();
    await page.getByText('Operational Risk',{exact:true}).first().click();
    await button(page,'Mark OK').click();
    const dialog=page.locator('.mark-ok-modal');
    const draft=dialog.locator('#mark-ok-pattern-input');
    await draft.waitFor();
    assert.deepEqual(reads,[]);
    await draft.fill('[');
    await dialog.locator('#mark-ok-match').getByText(/invalid/).waitFor();
    assert.equal(await button(dialog,'Check history').isDisabled(),true);
    await draft.fill(scope.pattern);
    assert.equal(await button(dialog,'Check history').getAttribute('type'),'button');
    await hold(dialog);
    assert.equal(await button(dialog,'Check history').isDisabled(),true);
    assert.deepEqual(reads,[{...scope,pattern_format:'regex'}]);
    assert.ok(await dialog.getByRole('button',{name:/Confirm.*Mark as Normal/}).isEnabled());
    await dialog.locator('#mark-ok-host-input').fill('');
    await draft.fill('Backup .*');
    await button(dialog,'Stop check').waitFor({state:'detached'});
    response={json:normal};
    await check(dialog);
    await dialog.getByText('7 of 74 matched').waitFor();
    assert.deepEqual(reads[1],{...scope,pattern_format:'regex',host_pattern:null,pattern:'Backup .*'});
    await release({status:401,json:{error:'Old session'}});
    assert.equal(await dialog.getByText('7 of 74 matched').count(),1);
    assert.match(await dialog.innerText(),/3 at error severity or higher/);
    await draft.fill('^Backup 0$');
    await draft.fill('Backup .*');
    assert.equal(await dialog.getByText('7 of 74 matched').count(),0,'old result must not revive');
    await page.setViewportSize({width:390,height:840});
    response={json:{...normal,examined:2000,truncated:true,oldest,matched:0,error_plus:0,systems:0}};
    await check(dialog);
    await dialog.getByText(/Only the newest 2000/).waitFor();
    await dialog.getByText('151 seconds',{exact:true}).waitFor();
    assert.match(await dialog.innerText(),/does not prove the rule is safe/);
    assert.match(await dialog.innerText(),/0 of 2000 matched/);
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await page.setViewportSize({width:1360,height:950});
    await button(dialog,'Hide results').click();
    assert.equal(await dialog.getByText(/Only the newest 2000/).count(),0);
    await hold(dialog);
    await button(dialog,'Stop check').click();
    await release({json:normal});
    assert.equal(await dialog.getByText('7 of 74 matched').count(),0);
    for (const [status,code,expected] of [
      [422,'external_source',/Elasticsearch history/], [422,'impact_size_limit',/exceeds the size limit/],
      [403,null,/permission/], [429,'impact_limit',/Too many/], [503,'impact_timeout',/busy/],
    ]) {
      response={status,json:{code,error:'private example'}};
      await check(dialog);
      await dialog.getByText(expected).waitFor();
      assert.doesNotMatch(await dialog.innerText(),/private example/);
      if (code==='impact_size_limit') assert.doesNotMatch(await dialog.innerText(),/Elasticsearch/);
    }
    response={json:{...normal,examined:0,matched:0,error_plus:0,systems:0}};
    await check(dialog);
    await dialog.getByText(/No PostgreSQL events/).waitFor();
    assert.match(await dialog.innerText(),/does not prove the rule is safe/);
    for (const change of [
      {matched:75}, {matched:'2'}, {examined:2001}, {systems:2}, {systems:0}, {error_plus:-1}, {error_plus:8},
      {from:to}, {to:'2026-12-20T12:00:00.012'}, {to:'2026-12-21T12:00:00.012Z'},
      {from:'2026-02-30T00:00:00Z',to:'2026-03-03T00:00:00Z'}, {external:1}, {truncated:true},
      {examined:2000,truncated:true,oldest:to}, {examined:2000,truncated:true,oldest:'2025-12-19T12:00:00.000Z'},
    ]) {
      response={json:{...normal,...change}};
      await check(dialog);
      await dialog.getByText(/Invalid history counts/).waitFor();
      await button(dialog,'Hide results').click();
    }
    assert.deepEqual(writes,[]);
    await button(dialog,'Cancel').click();
    await page.getByRole('tab',{name:'Settings',exact:true}).click();
    await page.getByRole('tab',{name:'Normal Behavior'}).click();
    const local=page.getByRole('row').filter({hasText:'ad123678'});
    const global=page.getByRole('row').filter({hasText:'be678912'});
    await hold(local);
    response={json:{...normal,systems:3,external:true,truncated:true,examined:2000}};
    await check(global);
    await global.getByText('7 of 2000 matched').waitFor();
    assert.match(await global.innerText(),/Sample start unavailable/);
    assert.match(await global.innerText(),/3 systems/);
    assert.match(await global.innerText(),/Elasticsearch events are excluded/);
    assert.deepEqual(reads.at(-1),{system_id:null,pattern:globalRule.pattern,program_pattern:null,host_pattern:null,pattern_format:'regex'});
    await release({json:normal});
    assert.equal(await local.getByText('7 of 74 matched').count(),0);
    await button(local,'Edit').click();
    assert.equal(await global.getByText('7 of 2000 matched').count(),0);
    await local.getByLabel('Message pattern').fill(' Other .* ');
    await local.getByLabel('Program pattern').fill(' worker ');
    response={json:normal};
    await check(local);
    await local.getByText('7 of 74 matched').waitFor();
    assert.deepEqual(reads.at(-1),{...scope,pattern:' Other .* ',program_pattern:' worker ',pattern_format:'regex'});
    await local.getByLabel('Rule notes').fill('reviewed');
    assert.equal(await local.getByText('7 of 74 matched').count(),0);
    assert.deepEqual(writes,[]);
    await button(local,'Save').click();
    await button(local,'Save despite mismatch').waitFor();
    await check(local);
    await local.getByText('7 of 74 matched').waitFor();
    assert.equal(writes.length,1);
    await hold(local);
    await button(local,'Save despite mismatch').click();
    await button(local,'Edit').waitFor();
    await release({json:normal});
    assert.equal(await local.getByText('7 of 74 matched').count(),0);
    assert.equal(writes.length,2);
    assert.deepEqual(writes[1].body,{...writes[0].body,confirm_sample_mismatch:true});
    await hold(local);
    await page.evaluate(() => localStorage.setItem('sessionToken','replacement-session'));
    await release({json:normal});
    assert.equal(await local.getByText('7 of 74 matched').count(),0);
    const before=reads.length;
    for (const missing of required) {
      await page.evaluate(perms=>{
        const u=JSON.parse(localStorage.getItem('currentUser'));
        localStorage.setItem('currentUser',JSON.stringify({...u,permissions:perms}));
      },['systems:view',...required.filter(p=>p!==missing)]);
      await page.reload();
      await page.getByText('Gateway · Lab',{exact:true}).first().click();
      await page.getByText('Operational Risk',{exact:true}).first().click();
      await page.locator('.criterion-group-row').first().waitFor();
      assert.equal(await button(page,'Mark OK').count(),0,missing);
      await page.getByRole('tab',{name:'Settings',exact:true}).click();
      await page.getByRole('tab',{name:'Systems & Sources'}).waitFor();
      assert.equal(await page.getByRole('tab',{name:'Normal Behavior'}).count(),0,missing);
    }
    assert.equal(reads.length,before);
    assert.deepEqual(errors,[]);
    console.log('PASS impact preview, 151-second slice, validation, permissions, stale sessions and requests, mobile, 422/403/429/503, saved and draft rules');
  } finally { await browser.close(); fixture.close(); }
})().catch(err=>{console.error(err);process.exitCode=1});
