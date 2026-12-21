// Run on the completed same-origin build with Playwright and CHROME_BIN.
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {chromium} = require('playwright');
const fixture = require('./fixture.cjs');
const systems = ['Billing','Warehouse'].map(name=>({id:randomUUID(),name,event_source:'postgresql'}));
const [a,b] = systems;
const permissions = ['dashboard:view','systems:view','events:view','systems:manage','events:acknowledge','rag:use'];
const source = {id:randomUUID(),name:'Task workers'};
const samples = ['Agent wk-3 stopped','Agent wk-3 resumed','Unexpected <img src=x>'].map((message,i)=>({
  id:randomUUID(),message,program:'supervisor',log_source_id:source.id,system_id:a.id,
  timestamp:new Date(Date.now()-60000*(4-i)).toISOString(),
}));
const draft = {name:'Worker status',axis:6,program:'supervisor',source_id:source.id,
  opening:'Agent {key} stopped',closing:'Agent {key} resumed'};
const snapshots = new Map(systems.map(s=>[s.id,{system_id:s.id,version:0,rules:[],sources:[source]}]));
const writes=[], previews=[], calls=[], errors=[];
const button = (scope,name)=>scope.getByRole('button',{name,exact:typeof name==='string'});
const section = page=>page.getByRole('region',{name:'Custom modules'});
const select = (page,index)=>page.locator('.settings-system-item').nth(index).click();
const show = page=>button(section(page),/^Custom modules/).click();
const checkWidth = async panel=>assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1 &&
  el.getBoundingClientRect().right<=innerWidth && [...el.querySelectorAll('textarea, input, select, button')]
  .every(e=>e.getBoundingClientRect().right<=innerWidth+1)));
const screenshot = async (panel,name)=>{
  if (process.env.MODULE_SHOTS) await panel.screenshot({path:process.env.MODULE_SHOTS+'/'+name+'.png'});
};

(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN});
  try {
    await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
    const origin='http://127.0.0.1:'+fixture.address().port;
    let stale=false,wrong=false,conflict=false,delay,missing=false;
    async function login(rights=permissions) {
      const page=await browser.newPage({viewport:{width:1366,height:900},serviceWorkers:'block'});
      page.setDefaultTimeout(6000);
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',async route=>{
        const req=route.request(), url=new URL(req.url()), path=url.pathname;
        if (url.origin!==origin) return route.abort();
        const ok=json=>route.fulfill({json});
        if (/\/auth\/(login|me)$/.test(path)) {
          const data=await (await route.fetch()).json();
          return ok({...data,user:{...data.user,role:'operator',permissions:rights}});
        }
        if (path==='/api/v1/systems') return ok(systems);
        if (path==='/api/attention/config') return ok({version:'one',policies:[],dependencies:[]});
        if (path==='/api/attention/incidents') return ok({incidents:[]});
        const system_id=url.searchParams.get('system_id');
        if (path==='/api/attention/modules') return ok({system_id,version:0,sampled_at:samples[0].timestamp,modules:[]});
        if (!path.startsWith('/api/attention/custom')) return route.continue();
        assert.equal(req.headers().authorization,'Bearer isolated');
        if (req.method()==='GET') {
          if (path.endsWith('/examples')) {
            assert.equal(system_id,a.id);
            if (url.searchParams.get('query')==='resumed') {
              assert.equal(url.searchParams.get('source_id'),source.id);
              assert.equal(url.searchParams.get('program'),draft.program);
              return ok({system_id,events:[samples[1]]});
            }
            return ok({system_id,events:samples});
          }
          const result=structuredClone(snapshots.get(system_id));
          if (wrong) {wrong=false;result.system_id=b.id;}
          if (delay) {const wait=delay;delay=undefined;await wait();}
          return ok(result);
        }
        const data=req.postDataJSON();
        assert.equal(data.system_id,a.id);
        if (path.endsWith('/draft')) {
          calls.push(data);
          return ok({system_id:a.id,draft});
        }
        if (path.endsWith('/preview')) {
          previews.push(data);
          return ok({system_id:a.id,examined:4096,openings:6,returns:5,matched:4,unresolved:1,
            unmatched_returns:1,conflicts:Number(conflict),truncated:true,token:'token'+previews.length,
            examples:samples.slice(0,2).map((s,i)=>({...s,kind:i?'return':'opening'}))});
        }
        assert.equal(path,'/api/attention/custom');
        writes.push(data);
        const state=snapshots.get(a.id);
        assert.equal(data.version,state.version);
        if (stale) {stale=false;return route.fulfill({status:409,json:{error:'Changed'}});}
        if (missing) missing=false;
        else if (data.action==='save') {
          assert.equal(data.token,'token'+previews.length);
          assert.deepEqual(data.draft,previews.at(-1).draft);
          state.rules=[{...data.draft,id:data.id??randomUUID(),enabled:true}];
        } else if (data.action==='disable') state.rules[0].enabled=false;
        else if (data.action==='delete') state.rules=[];
        return ok({ok:true,version:++state.version});
      });
      await page.goto(origin);
      await page.locator('input:not([type=password])').first().fill('test');
      await page.locator('input[type=password]').fill('isolated');
      await page.locator('button[type=submit]').click();
      await page.getByRole('tab',{name:'Settings',exact:true}).click();
      await select(page,0);
      return page;
    }
    const page=await login(), panel=section(page);
    const click=name=>button(panel,name).click();
    const wait=text=>panel.getByText(text).first().waitFor();
    const field=name=>panel.getByRole(name==='Search messages'?'searchbox':'textbox',{name,exact:true});
    await show(page);
    await click('New module');
    await click('Find events');
    await button(panel,'Use as problem').first().click();
    assert.equal(await panel.locator('img').count(),0);
    assert.equal(await field('Program').inputValue(),draft.program);
    await field('Search messages').fill('resumed');
    await field('Search messages').press('Enter');
    await button(panel,'Use as recovery').click();
    await wait(/redacted samples/);
    assert.equal(calls.length,0);
    await field('Notes for AI (optional)').fill('Track a single agent');
    await click('Draft with AI');
    await wait(/AI suggestion/);
    assert.deepEqual(calls,[{system_id:a.id,opening_id:samples[0].id,closing_id:samples[1].id,instructions:'Track a single agent'}]);
    assert.equal(await field('Module name').inputValue(),'');
    await click('Replace draft');
    await panel.locator('.cm-picker summary').click();
    await field('Recovery pattern').fill('Agent resumed');
    const check='Preview last 7 days',submit='Save and enable';
    assert.ok(await button(panel,check).isDisabled());
    await field('Recovery pattern').fill(draft.closing);
    conflict=true;
    await click(check);
    await wait(/conflict. Check sender/);
    assert.ok(await button(panel,submit).isDisabled());
    conflict=false;
    await click(check);
    await wait(/without a matching problem/);
    await panel.getByText(/View matching messages/).click();
    await checkWidth(panel);
    await screenshot(panel,'desktop');
    await page.setViewportSize({width:390,height:844});
    await checkWidth(panel);
    await screenshot(panel,'mobile');
    await field('Module name').fill('New label');
    assert.equal(await button(panel,submit).count(),0);
    assert.equal(writes.length,0);
    await field('Module name').fill(draft.name);
    await click(check);
    await click(submit);
    await wait('Module enabled for Billing.');
    assert.deepEqual(previews[0],{system_id:a.id,draft});
    assert.equal(writes.length,1);
    await click('Disable');
    await click('Cancel');
    await click('Disable');
    await click('Confirm disable');
    await wait('Module disabled for Billing.');
    await click('Review & enable');
    await click(check);
    await click(submit);
    await wait('Module enabled for Billing.');
    assert.equal(writes[2].id,writes[1].id);
    console.log('PASS scoped examples, opt-in AI, preview invalidation, conflict, 390px, save, disable and re-enable');
    stale=true;
    await click('Delete');
    await click('Confirm delete');
    await wait(/changed. Reload/);
    await click('Reload custom modules');
    missing=true;
    await click('Delete');
    await click('Confirm delete');
    await wait(/unconfirmed/);
    await click('Reload custom modules');
    await click('Delete');
    await click('Confirm delete');
    await wait('Module deleted for Billing.');
    wrong=true;
    await click('Reload custom modules');
    await wait(/Could not load/);
    let release,start;
    const started=new Promise(resolve=>{start=resolve;});
    const held=new Promise(resolve=>{release=resolve;});
    delay=()=>{start();return held;};
    await click('Reload custom modules');
    await started;
    await select(page,1);
    await show(page);
    await wait(/Warehouse reports/);
    release();
    await page.waitForTimeout(150);
    assert.doesNotMatch(await panel.innerText(),/Billing/);
    const count=writes.length;
    await page.evaluate(()=>localStorage.setItem('sessionToken','replacement'));
    await click('New module');
    assert.equal(await panel.locator('fieldset').count(),0);
    await page.close();
    const manual=await login(permissions.slice(0,5));
    await show(manual);
    const manualPanel=section(manual);
    await button(manualPanel,'New module').click();
    await button(manualPanel,'Find events').click();
    await button(manualPanel,'Use as problem').first().click();
    await button(manualPanel,'Use as recovery').nth(1).click();
    assert.equal(await button(manualPanel,'Draft with AI').count(),0);
    await manual.close();
    const reader=await login(permissions.slice(0,3));
    await show(reader);
    await section(reader).getByText(/Read only/).waitFor();
    assert.equal(await button(section(reader),'New module').count(),0);
    await reader.close();
    const hidden=await login(permissions.slice(0,2));
    assert.equal(await section(hidden).count(),0);
    assert.equal(writes.length,count);
    assert.deepEqual(errors,[]);
    console.log('PASS stale settings, divergent readback, deletion, owner check, delayed reply, replaced login and permissions');
  } finally {
    fixture.close();
    await browser.close();
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
