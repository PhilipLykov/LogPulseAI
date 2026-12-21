// Uses the completed same-origin UI build and a disposable HTTP fixture.
// Run with Playwright and CHROME_BIN: node bench/modules.cjs
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {chromium} = require('playwright');
const fixture = require('./fixture.cjs');
const systems = [
  {id: randomUUID(), name: 'Billing', event_source: 'postgresql'},
  {id: randomUUID(), name: 'Gateway', event_source: 'postgresql'},
  {id: randomUUID(), name: 'External', event_source: 'elasticsearch'},
];
const [a,b] = systems;
const rights = ['dashboard:view','systems:view','events:view','systems:manage','events:acknowledge'];
const now = new Date().toISOString();
function catalog(system) {
  const common = {description:'Checks service transitions across reports.',
    inputs:'Host, service and matched states',matches:0,examined:68,last_seen:null,reason:''};
  return {system_id:system.id,version:0,sampled_at:now,modules:[
    {...common,id:'transport.v1',name:system===a?'Delivery queue':'Request activity',state:'suggested',
      matches:14,last_seen:now,reason:system===a?'Found delivery attempts. <img src=x>':'Service request outcomes found.'},
    {...common,id:'quota.v1',name:'Quota tracking',state:'available',inputs:'remaining_units, consumption_per_second, response_seconds'},
  ]};
}
const snapshots = new Map([a,b].map(system=>[system.id,catalog(system)]));
const errors = [], writes = [], reads = [];
const button = (page,name)=>page.getByRole('button',{name,exact:typeof name==='string'});
const section = page=>page.getByRole('region',{name:'Analysis modules'});
const select = (page,index)=>page.locator('.settings-system-item').nth(index).click();
const waitText = (page,text)=>section(page).getByText(text,{exact:typeof text==='string'}).first().waitFor();
const open = async page=>{
  await button(page,/^Analysis modules/).click();
  await waitText(page,/General analysis stays active/);
};
(async()=>{
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  try {
    await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
    const origin = 'http://127.0.0.1:'+fixture.address().port;
    let conflict=false, wrongOwner=false, failed=false, suppressUpdate=false, hook;
    async function login(permissions=rights) {
      const page=await browser.newPage({serviceWorkers:'block',viewport:{width:1280,height:900}});
      page.on('pageerror',err=>errors.push(err.message));
      page.setDefaultTimeout(5600);
      await page.route('**/*',async route=>{
        const r=route.request(),url=new URL(r.url()),path=url.pathname;
        if (url.origin!==origin) return route.abort();
        if (/\/auth\/(login|me)$/.test(path)) {
          const data=await (await route.fetch()).json();
          return route.fulfill({json:{...data,user:{...data.user,role:'operator',permissions}}});
        }
        if (path==='/api/v1/systems') return route.fulfill({json:systems});
        if (path==='/api/attention/incidents') return route.fulfill({json:{incidents:[]}});
        if (path==='/api/attention/config') return route.fulfill({json:{version:'one',policies:[],dependencies:[]}});
        if (path!=='/api/attention/modules') return route.continue();
        if (r.method()==='GET') {
          const id=url.searchParams.get('system_id');
          reads.push(id);
          const json=structuredClone(snapshots.get(id));
          assert.ok(json);
          if (wrongOwner) { json.system_id=b.id; wrongOwner=false; }
          if (hook) { const next=hook; hook=undefined; await next(); }
          return route.fulfill({json});
        }
        const body=r.postDataJSON(), snapshot=snapshots.get(body.system_id);
        assert.equal(r.method(),'POST');
        assert.equal(r.headers().authorization,'Bearer isolated');
        assert.equal(body.version,snapshot.version);
        writes.push(body);
        if(conflict) { conflict=false;snapshot.version++;return route.fulfill({status:409,json:{error:'Stale'}}); }
        if(failed) { failed=false;return route.fulfill({status:503,json:{error:'Unavailable'}}); }
        const row=snapshot.modules.find(m=>m.id===body.module_id);
        assert.ok(row);
        if(!suppressUpdate) row.state=body.action==='enable'?'enabled':body.action==='dismiss'?'dismissed':row.matches?'suggested':'available';
        suppressUpdate=false;
        return route.fulfill({json:{ok:true,version:++snapshot.version}});
      });
      await page.goto(origin);
      await page.locator('input:not([type=password])').first().fill('test');
      await page.locator('input[type=password]').fill('isolated');
      await page.locator('button[type=submit]').click();
      await page.getByRole('tab',{name:'Settings',exact:true}).click();
      await select(page,0);
      return page;
    }

    const page=await login();
    const panel=section(page);
    await button(panel,'Review suggestions').click();
    await waitText(page,/14 matches in 68 sampled events/);
    assert.equal(await panel.locator('img').count(),0);
    assert.equal(writes.length,0);
    assert.deepEqual(reads,[a.id]);
    await button(panel,'Assign Delivery queue').click();
    await waitText(page,'Delivery queue assigned for Billing.');
    assert.deepEqual(writes[0],{system_id:a.id,version:0,module_id:'transport.v1',action:'enable'});
    await select(page,1);
    await open(page);
    await button(panel,'Assign Request activity').waitFor();
    assert.doesNotMatch(await panel.innerText(),/Delivery queue/);
    await select(page,0);
    await open(page);
    await button(panel,'Unassign Delivery queue').click();
    await button(panel,'Cancel Delivery queue').click();
    assert.equal(writes.length,1);
    await button(panel,'Unassign Delivery queue').click();
    await button(panel,'Confirm removal Delivery queue').click();
    await waitText(page,'Delivery queue unassigned for Billing.');
    await button(panel,'Dismiss Delivery queue').click();
    await waitText(page,'Delivery queue dismissed for Billing.');
    await panel.locator('summary').click();
    await button(panel,'Restore Delivery queue').click();
    await waitText(page,'Delivery queue restored for Billing.');
    assert.deepEqual(writes.map(w=>w.action),['enable','reset','dismiss','reset']);
    assert.ok(writes.every(w=>w.system_id===a.id));
    console.log('PASS assignment, persistence, system switch, confirmed removal, dismissal, restore and escaped evidence');

    await page.setViewportSize({width:390,height:844});
    await button(panel,'Assign Quota tracking').click();
    await waitText(page,'Quota tracking assigned for Billing.');
    assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=window.innerWidth));
    assert.equal(await panel.locator('[data-state=enabled]').count(),1);
    await page.setViewportSize({width:1280,height:900});
    conflict=true;
    await button(panel,'Assign Delivery queue').click();
    await waitText(page,/changed elsewhere/);
    assert.equal(await panel.locator('article').count(),0);
    const reload=()=>button(panel,'Reload analysis modules').click();
    await reload();
    failed=true;
    await button(panel,'Assign Delivery queue').click();
    await waitText(page,/Save unconfirmed/);
    await reload();
    suppressUpdate=true;
    await button(panel,'Assign Delivery queue').click();
    await waitText(page,/Save unconfirmed/);
    wrongOwner=true;
    await reload();
    await waitText(page,/settings are unavailable/);
    assert.equal(await panel.locator('article').count(),0);
    console.log('PASS 390px, stale update, failed save, divergent readback and owner mismatch');

    let release,start;
    const started=new Promise(resolve=>{start=resolve;});
    const delayed=new Promise(resolve=>{release=resolve;});
    hook=()=>{start();return delayed;};
    await reload();
    await started;
    await select(page,1);
    await open(page);
    await button(panel,'Assign Request activity').waitFor();
    release();
    await page.waitForTimeout(200);
    assert.doesNotMatch(await panel.innerText(),/Delivery queue/);
    const before=writes.length;
    await page.evaluate(()=>localStorage.setItem('sessionToken','replacement'));
    const mutator=button(panel,'Assign Request activity');
    if (await mutator.count()) await mutator.click();
    await page.waitForTimeout(200);
    assert.equal(writes.length,before);
    await page.close();

    const read=await login(rights.slice(0,3));
    await open(read);
    await waitText(read,/Read only/);
    assert.equal(await section(read).locator('article button').count(),0);
    const size=reads.length;
    await select(read,2);
    await read.waitForTimeout(280);
    assert.equal(await section(read).count(),0);
    await read.close();
    const hidden=await login(rights.slice(0,2));
    await hidden.waitForTimeout(280);
    assert.equal(await section(hidden).count(),0);
    assert.equal(reads.length,size);
    assert.equal(writes.length,before);
    assert.deepEqual(errors,[]);
    console.log('PASS delayed responses, replacement login, read-only permissions, event visibility and external system');
  } finally {
    fixture.close();
    await browser.close();
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
