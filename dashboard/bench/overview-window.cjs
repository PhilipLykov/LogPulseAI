// Run from backend with node ../dashboard/bench/overview-window.cjs after a same-origin build.
const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require('playwright');
const server=require('./fixture.cjs');
const id='aa222222-2222-4222-a222-222222222222';
const axes=['it_security','performance_degradation','failure_prediction','anomaly','compliance_audit','operational_risk'];
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    await new Promise(done=>server.listen(0,'127.0.0.1',done));
    const origin='http://127.0.0.1:'+server.address().port;
    for (const width of [1440,390]) {
      const page=await browser.newPage({viewport:{width,height:960},serviceWorkers:'block'});
      const errors=[];
      page.on('pageerror',error=>errors.push(error.message));
      page.setDefaultTimeout(6000);
      const t=new Date().toISOString(),prev=new Date(Date.now()-86400000).toISOString();
      const system={id,name:'Gateway · Lab',event_source:'postgresql',event_count:21117,source_count:1,
        score_status:'ready',score_display_window_days:7,latest_window:{id:'latest',from:prev,to:t},peak_scores:{},
        scores:Object.fromEntries(axes.map(x=>[x,{effective:0,meta:0,max_event:0}])),
        active_findings:{total:191,high:65,critical:0,medium:87,low:39,info:0,opened_in_window:0}};
      const cards=[system,{...system,id:'pending',name:'Pending',score_status:'pending',scores:{}},
        {...system,id:'small',name:'Small value',scores:{it_security:{effective:0.003,meta:0.003,max_event:0.003}},
          active_findings:{...system.active_findings,opened_in_window:1}}];
      let lastSearch;
      await page.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if (url.origin!==origin) return route.abort();
        if (url.pathname.endsWith('/dashboard/systems')) return route.fulfill({json:cards});
        if (url.pathname.includes('/attention/')) return route.fulfill({json:{incidents:[]}});
        if (url.pathname.endsWith('/findings')) return route.fulfill({json:[{id:'sample',system_id:id,status:'open',
          text:'Pending review',severity:'high',opened_window_id:'earlier',opened_window_end:prev,created_at:t}]});
        if (url.pathname.endsWith('/events/facets')) return route.fulfill({json:{systems:[system],severities:[],programs:[],source_ips:[],hosts:[]}});
        if (url.pathname.endsWith('/events/search')) {
          lastSearch=url.searchParams.get('system_id');
          return route.fulfill({json:{events:[],page:1,total:0,limit:100,has_more:false}});
        }
        return route.continue();
      });
      const button=name=>page.getByRole('button',{name,exact:true});
      const shot=async name=>{ if (process.env.HISTORY_SHOT) await page.screenshot({path:path.join(process.env.HISTORY_SHOT,name+'-'+width+'.png')}); };
      await page.goto(origin);
      await page.locator('input:not([type=password])').first().fill('lab');
      await page.locator('input[type=password]').fill('isolated');
      await page.locator('button[type=submit]').click();
      const first=page.locator('.system-card').first();
      await first.waitFor();
      assert.match(await first.innerText(),/191 open findings/);
      assert.match(await first.innerText(),/0 new in latest window/);
      assert.equal(await first.getByRole('progressbar').count(),6);
      assert.equal(await page.locator('.system-card').nth(1).getByRole('progressbar').count(),0);
      assert.match(await page.locator('.system-card').last().innerText(),/<1%/);
      assert.doesNotMatch(await page.locator('body').innerText(),/active issues/i);
      assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
      await shot('cards');
      await first.locator('.active-findings-badge').press('Enter');
      await page.locator('.findings-panel:focus').waitFor();
      assert.match(await page.locator('.findings-panel').innerText(),/First window ended/);
      await button('Event history').first().click();
      await page.getByText('No events found').waitFor();
      assert.equal(lastSearch,id);
      await button('Find tools').click();
      await page.getByLabel('Search tools').fill('периодичность');
      assert.equal(await page.locator('.finder-list button').count(),1);
      await page.getByLabel('Search tools').fill('');
      await shot('tools');
      await page.getByLabel('Search tools').fill('discovery');
      await page.getByLabel('Search tools').press('Enter');
      await page.locator('.discovery-panel').waitFor();
      assert.deepEqual(errors,[]);
      console.log('PASS',width,'backlog vs zero/pending/small scores, keyboard focus, system history, tool search');
      await page.close();
    }
  } finally { await browser.close(); server.close(); }
})().catch(error=>{console.error(error);process.exitCode=1});
