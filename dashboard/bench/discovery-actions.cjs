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

    const p=await browser.newPage({locale:'en-GB',serviceWorkers:'block',viewport:{width:1366,height:900}});
    p.setDefaultTimeout(5000);
    const errors=[], writes=[], prompts=[];
    const systemId='aa222222-2222-4222-a222-222222222222';
    const config={enabled:true,group_by_host:true,group_by_ip:true,split_by_program:false,
      min_events_threshold:5,min_rate_per_hour:1,buffer_ttl_hours:24,auto_accept:false,ignore_patterns:[]};
    let viewer=false, allow=true, failOn=Infinity, release;
    let pending=[1,2,3].map(n=>({id:'lab-'+n,status:'pending',suggested_name:'Host '+n,
      host_pattern:'lab-'+n,ip_pattern:'192.0.2.'+n,program_patterns:['daemon'],sample_messages:['Synthetic sample'],
      event_count:10,first_seen_at:new Date().toISOString(),last_seen_at:new Date().toISOString()}));
    pending[0].program_patterns=Array.from({length:25},(_,i)=>'service-example-'+i);
    pending[0].event_count=322686;
    p.on('pageerror',e=>errors.push(e.message));
    p.on('dialog',d=>{prompts.push(d.message());return allow?d.accept():d.dismiss()});
    await p.route('**/*',async r=>{
      const req=r.request();
      if(!req.url().startsWith(url))return r.abort();
      if(!req.url().startsWith(api))return r.continue();
      const k=req.url().slice(api.length);
      if(viewer && (k==='auth/login'||k==='auth/me')){
        const {user}=await(await r.fetch()).json();
        return r.fulfill({json:{token:'read-only',user:{...user,id:'observer',role:'viewer',permissions:['dashboard:view','systems:view']}}});
      }
      if(k==='discovery/config'&&req.method()==='GET')return r.fulfill({json:config});
      if(k.startsWith('discovery/suggestions?'))return r.fulfill({json:pending});
      if(k.startsWith('discovery/')&&req.method()!=='GET'){
        writes.push({k,body:req.postDataJSON()});
        if(viewer)return r.fulfill({status:403,json:{error:'Read only'}});
        if(writes.length===failOn){
          await new Promise(resolve=>{release=resolve});
          return r.fulfill({status:503,json:{error:'Gateway unavailable'}});
        }
        pending=pending.filter(s=>!k.includes('/'+s.id+'/'));
        return r.fulfill({json:{ok:true,system_id:systemId,name:req.postDataJSON().name}});
      }
      return r.continue();
    });
    const panel=p.locator('.discovery-panel');
    const btn=name=>panel.getByRole('button',{name,exact:true});
    const enter=async()=>{
      await p.locator('input:not([type=password])').first().fill(viewer?'observer':'lab');
      await p.locator('input[type=password]').fill('isolated');
      await p.locator('button[type=submit]').click();
      await p.getByText('Gateway · Lab',{exact:true}).first().waitFor();
      await p.getByRole('tab',{name:'Settings'}).click();
      await p.getByRole('tab',{name:'Discovery',exact:true}).click();
      await panel.locator('.discovery-card').first().waitFor();
    };
    await p.goto(url);await enter();
    const names=panel.getByLabel('Suggested system name');
    const first=panel.locator('.discovery-card').first();
    const fits=async()=>{
      const metrics=await first.evaluate(card=>{
        const box=sel=>card.querySelector(sel).getBoundingClientRect();
        const name=box('.discovery-name-input'), count=box('.discovery-card-event-count');
        const label=Array.from(card.querySelectorAll('.discovery-meta-label')).at(-1);
        const bounds=card.getBoundingClientRect();
        return {
          documentFits:document.body.scrollWidth<=innerWidth,
          separate:name.right<=count.left || name.bottom<=count.top,
          labelFits:label.getClientRects().length===1,
          controlsFit:[...card.querySelectorAll('input,select,button')].every(el=>{
            const b=el.getBoundingClientRect();
            return b.left>=bounds.left && b.right<=bounds.right;
          }),
        };
      });
      assert.deepEqual(metrics,{documentFits:true,separate:true,labelFits:true,controlsFit:true});
    };
    await p.setViewportSize({width:390,height:844});
    await fits();
    await first.locator('.discovery-card-checkbox').check();
    const mobileTarget=first.getByLabel('Merge into system');
    await mobileTarget.selectOption(systemId);
    await fits();
    await mobileTarget.selectOption('');
    await first.locator('.discovery-card-checkbox').uncheck();
    for (const width of [768,1024,1366]) {
      await p.setViewportSize({width,height:900});
      await fits();
    }
    const draft='Проверка 01';
    await names.first().fill(draft);
    await btn('All').click();await first.waitFor();
    const displayed=await first.locator('.discovery-name-input, .discovery-card-title')
      .evaluate(e=>e instanceof HTMLInputElement?e.value:e.textContent);
    await btn('Accept').first().click();
    await panel.getByRole('status').waitFor();
    console.log('Name shown under All:',displayed,'submitted:',writes[0].body.name);
    assert.equal(displayed,draft);
    assert.equal(writes[0].body.name,displayed);
    await panel.locator('.discovery-card').nth(2).waitFor({state:'detached'});
    await btn('Pending').click();await names.first().waitFor();
    await panel.locator('.discovery-select-all-hint input').click();
    const batch=btn('Accept 2');
    await names.first().fill('   ');assert.ok(await batch.isDisabled());
    await names.first().fill('Lab host 2');
    const target=panel.getByLabel('Merge into system').first();
    await target.selectOption(systemId);
    assert.ok(await batch.isDisabled());assert.ok(await btn('Accept').first().isDisabled());
    assert.ok(await btn('Merge').isEnabled());
    await target.selectOption('');
    allow=false;
    await batch.click();
    assert.match(prompts.at(-1),/2 new systems/);assert.match(prompts.at(-1),/Lab host 2/);
    await panel.getByLabel('Dismiss selected suggestions').selectOption('7d');
    assert.match(prompts.at(-1),/2 suggestions.*7 days/);
    assert.match(prompts.at(-1),/Lab host 2/);
    await first.getByLabel('Dismiss suggestion').selectOption('forever');
    assert.match(prompts.at(-1),/3,650 days/);
    assert.equal(writes.length,1);
    allow=true;failOn=2;
    const request=p.waitForRequest('**/lab-2/accept');
    await batch.click();await request;
    assert.ok(await names.first().isDisabled());assert.ok(await btn('Refresh').isDisabled());
    assert.ok(await btn('All').isDisabled());assert.ok(await btn('Accept').first().isDisabled());
    release();
    const alert=panel.getByRole('alert');
    await alert.waitFor();assert.match(await alert.innerText(),/1 not attempted/i);
    assert.equal(writes.length,2);assert.ok(await batch.isDisabled());
    assert.equal(await panel.getByRole('status').count(),0);
    await btn('Refresh').click();await names.first().waitFor();
    assert.equal(await names.first().inputValue(),'Lab host 2');
    await panel.locator('.discovery-select-all-hint input').click();
    await panel.getByLabel('Dismiss selected suggestions').selectOption('7d');
    await panel.getByRole('status').waitFor();
    assert.match(await panel.getByRole('status').innerText(),/2 suggestions dismissed/);
    assert.deepEqual(writes.slice(2).map(w=>w.body),[{duration:'7d'},{duration:'7d'}]);
    console.log('PASS: names, targets, batch validation, confirmation, 503 stop, refresh and dismissal');
    viewer=true;pending=[{id:'observer-test',suggested_name:'Lab',event_count:1,status:'pending',sample_messages:['Synthetic sample']}];
    await p.getByRole('button',{name:'Logout',exact:true}).click();await enter();
    assert.ok(await panel.getByLabel('Enable Auto-Discovery').isDisabled());
    assert.equal(await panel.locator('.discovery-card-actions :enabled, .discovery-card-checkbox:enabled, .discovery-name-input:enabled').count(),0);
    await btn('All').click();await first.waitFor();
    await first.locator('button').first().click();await panel.getByText('Synthetic sample',{exact:true}).waitFor();
    assert.equal(writes.length,4);assert.deepEqual(errors,[]);
    console.log('PASS: read-only Discovery permits navigation and sample inspection only');
  } finally {await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
