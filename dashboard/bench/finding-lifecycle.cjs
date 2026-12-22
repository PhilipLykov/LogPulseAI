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
        finding_states:{active:1,active_high:1,unconfirmed:1,archived:1,recovered:1},active_findings:{total:3,high:65,critical:0,medium:87,low:39,info:0,opened_in_window:0}};
      const cards=[system,{...system,id:'pending',name:'Pending',score_status:'pending',scores:{}},
        {...system,id:'small',name:'Small value',scores:{it_security:{effective:0.003,meta:0.003,max_event:0.003}},
          active_findings:{...system.active_findings,opened_in_window:1}}];
      const states=['active','unconfirmed','archived','recovered','archived'];
      const rows=states.map((state,i)=>({id:'sample'+i,system_id:id,status:i>=3?'resolved':'open',
        text:'Example '+i,severity:i?'low':'high',opened_window_id:'earlier',opened_window_end:prev,created_at:t,
        resolved_at:i>=3?t:null,resolution_evidence:i===4?{text:'Legacy decision',event_ids:[]}:null,
        lifecycle:{state,reason:'Evidence '+i,checked_at:t,observed_at:i===0?t:null,event_ids:[]}}));
      const writes=[];
      page.on('dialog',dialog=>dialog.accept());
      let lastSearch;
      await page.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if (url.origin!==origin) return route.abort();
        if (url.pathname.endsWith('/dashboard/systems')) return route.fulfill({json:cards});
        if (url.pathname.includes('/attention/')) return route.fulfill({json:{incidents:[]}});
        if (url.pathname.endsWith('/findings')) return route.fulfill({json:rows.filter(r=>r.status===url.searchParams.get('status'))});
        if (url.pathname.endsWith('/acknowledge')) {
          const x=rows.find(r=>url.pathname.includes('/'+r.id+'/'));
          writes.push(x.id);x.status='acknowledged';
          return route.fulfill({json:x});
        }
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
      const panel=page.locator('.findings-panel');
      const statePick=name=>panel.locator('.finding-state-filters button').filter({hasText:name}).first().click();
      const visible=state=>panel.locator('.finding-card[data-state="'+state+'"]');
      await first.locator('.active-findings-badge').click();
      await visible('active').waitFor();
      assert.equal(await panel.locator('.finding-card').count(),1);
      await statePick('Archived');
      await visible('archived').waitFor();
      assert.match(await panel.innerText(),/Archived without confirmed recovery/);
      await statePick('Unconfirmed');
      await visible('unconfirmed').waitFor();
      await statePick('Active');
      await visible('active').waitFor();
      assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
      await shot('lifecycle');
      await button('Ack shown').click();
      await page.waitForFunction(()=>!document.querySelector('.finding-card[data-state=active]'));
      assert.deepEqual(writes,['sample0']);
      await panel.locator('button.findings-tab').filter({hasText:'Closed'}).click();
      await visible('recovered').waitFor();
      await visible('archived').waitFor();
      assert.doesNotMatch(await panel.innerText(),/Legacy decision/);
      assert.equal(errors.length,0);
      console.log('PASS',width,'evidence filters, scoped ACK, capacity archival and verified recovery');
      await page.close();
    }
  }finally{await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
