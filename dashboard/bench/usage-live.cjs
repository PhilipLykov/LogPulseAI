'use strict';
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const fixture = require('./fixture.cjs');

function usage(label, price) {
  const records = ['per_event','meta','rag'].map((run_type,i) => ({
    id:label+i, run_type, model:label, created_at:'2026-12-22T11:00:00Z',
    event_count:[73,891,0][i], token_input:20, token_output:10, request_count:1,
    cost_estimate:i ? 0 : price, window_id:null, system_name:'Gateway · Lab',
  }));
  return {json:{records, current_model:label, pricing:null,
    totals:{total_input:60, total_output:30, total_requests:3, total_runs:3, total_cost:price}}};
}

(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,
    args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try {
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const page=await browser.newPage({serviceWorkers:'block',viewport:{width:1360,height:920}});
    page.setDefaultTimeout(5000);
    const requests=[],errors=[];
    const longSystem='Backup tenant · outbound monitor · North data center · local reporting and measurement server';
    let response=usage('Initial',7);
    let logouts=0;
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',async r=>{
      const req=r.request(),url=new URL(req.url());
      if(url.origin!==origin)return r.abort();
      if(url.pathname.endsWith('/auth/logout'))logouts++;
      if(url.pathname==='/api/v1/systems')return r.fulfill({json:[
        {id:'aa222222-2222-4222-a222-222222222222',name:'Gateway · Lab'},
        {id:'aa333333-3333-4333-a333-333333333333',name:longSystem},
      ]});
      if(url.pathname!=='/api/v1/llm-usage')return r.continue();
      if(req.method()!=='GET'||req.headers().authorization!=='Bearer isolated')errors.push('unexpected request');
      requests.push(r);
      if(response!=='hold')return r.fulfill(response);
    });
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('lab');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    await page.getByRole('tab',{name:'AI Usage'}).click();
    const usagePanel=page.locator('.usage-view');
    const range=usagePanel.getByLabel('Time range filter');
    const system=usagePanel.getByLabel('System filter');
    const refresh=usagePanel.getByRole('button',{name:'Refresh usage data'});
    const price=usagePanel.locator('.usage-summary-cost .usage-summary-value');
    const seen=async text=>usagePanel.locator('.usage-model-badge').getByText(text,{exact:true}).waitFor();
    const settle=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    const hold=async action=>{
      response='hold';
      const sent=page.waitForRequest(req=>new URL(req.url()).pathname==='/api/v1/llm-usage');
      await action();
      const req=await sent;
      await settle();
      const route=requests.find(r=>r.request()===req);
      assert.ok(route);
      return route;
    };
    const finish=async (route,reply)=>{
      const sent=page.waitForResponse(r=>r.request()===route.request());
      await route.fulfill(reply);
      await (await sent).finished();
      await settle();
    };
    await seen('Initial');
    const stale=await hold(()=>range.selectOption('30d'));
    const waiting=await usagePanel.innerText();
    response=usage('Current',19);
    await system.selectOption({label:'Gateway · Lab'});
    await seen('Current');
    assert.ok(new URL(requests.at(-1).request().url()).searchParams.has('system_id'));
    await finish(stale,usage('Obsolete',91));
    const latest=await price.innerText();
    response={status:503,json:{error:'Unavailable'}};
    await range.selectOption('24h');
    await usagePanel.getByRole('alert').waitFor();
    const failed=await usagePanel.innerText();
    const issues=[];
    if(latest!=='$19.00')issues.push('old response replaced latest price');
    if(waiting.includes('$7.00'))issues.push('old period shown while loading');
    if(failed.includes('$')||await usagePanel.locator('table,.usage-empty,.usage-model-badge').count())issues.push('old or empty figures shown after failure');
    assert.deepEqual(issues,[]);

    response=usage('Retry',5);
    await refresh.click();
    await seen('Retry');
    assert.equal(await price.innerText(),'$5.00');
    const table=usagePanel.getByRole('table');
    await table.getByRole('columnheader',{name:'Source events'}).waitFor();
    assert.deepEqual(await table.locator('tbody tr td:nth-child(5)').allTextContents(),['73','891','—']);
    assert.match(await usagePanel.innerText(),/Retries can count the same event again/);

    // Even an unselected long option can set the intrinsic width of a select.
    const checkWidth=async (width,what)=>{
      await page.setViewportSize({width,height:860});
      await settle();
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width,what);
      for (const control of [range,system,refresh]) {
        const rect=await control.boundingBox();
        assert.ok(rect && rect.x>=0 && rect.x+rect.width<=width,what);
      }
    };
    await system.getByText(longSystem,{exact:true}).waitFor({state:'attached'});
    await checkWidth(390,'unselected long option');
    const model='custom/'+('a'.repeat(108));
    response=usage(model,5);
    await system.selectOption({label:longSystem});
    await seen(model);
    assert.equal(await system.inputValue(),'aa333333-3333-4333-a333-333333333333');
    for (const width of [390,768,1360]) {
      await checkWidth(width,'long system and model');
      const note=usagePanel.locator('#usage-events-note');
      const left=(await note.boundingBox()).x;
      await usagePanel.locator('.table-responsive').evaluate(el=>{el.scrollLeft=el.scrollWidth;});
      assert.equal((await note.boundingBox()).x,left);
      assert.ok(await table.locator('.usage-model').first().evaluate(el=>el.clientWidth>=140));
    }
    assert.equal(await price.innerText(),'$5.00');

    const rejected=await hold(()=>refresh.click());
    assert.equal(await usagePanel.locator('table,.usage-summary').count(),0);
    response=usage('New range',8);
    await range.selectOption('all');
    await seen('New range');
    await finish(rejected,{status:401,json:{error:'Authentication failed'}});
    assert.equal(logouts,0);
    assert.equal(await price.innerText(),'$8.00');
    response={status:500,json:{error:'Unexpected record 401'}};
    await refresh.click();
    await usagePanel.getByRole('alert').waitFor();
    assert.equal(logouts,0);
    response={json:{records:[],current_model:'No results',pricing:null,
      totals:{total_input:0,total_output:0,total_requests:0,total_runs:0,total_cost:0}}};
    await refresh.click();
    await usagePanel.locator('.usage-empty').waitFor();
    assert.equal(await price.innerText(),'$0.00');
    assert.equal(await usagePanel.getByRole('alert').count(),0);
    response={status:401,json:{error:'Session expired'}};
    await refresh.click();
    await page.locator('input[type=password]').waitFor();
    assert.equal(logouts,1);
    assert.deepEqual(errors,[]);
    console.log('PASS AI usage · filter races, refresh, current and stale 401, error vs empty, source event counts, long system and model names');
  } finally {
    await browser.close();
    fixture.close();
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
