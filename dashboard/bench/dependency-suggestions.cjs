// Run with Playwright and CHROME_BIN after a same-origin build. No production calls.
const assert=require('node:assert/strict');
const { randomUUID }=require('node:crypto');
const { chromium }=require('playwright');
const fixture=require('./fixture.cjs');
const A='aa222222-2222-4222-a222-222222222222', B=randomUUID(), C=randomUUID();
const systems=['Order service','Stock service','Log relay'].map((name,i)=>({
  name,id:[A,B,C][i],description:'',retention_days:30,event_source:'postgresql',
}));
const since=mins=>new Date(Date.now()-mins*60000).toISOString();
const period={first_seen:since(52),last_seen:since(4)};
const suggestion={depends_on:B,basis:'target',observations:14,...period,client_refs:[randomUUID(),randomUUID(),randomUUID()],provider_refs:[randomUUID(),randomUUID(),randomUUID()]};
const shared={system_id:C,observations:32,...period};
const original={system_id:A,from:since(60),as_of:since(2),status:'ready',suggestions:[suggestion],shared:[shared]};
const button=(node,name)=>node.getByRole('button',{name,exact:true});
const owner=['dashboard:view','events:view','systems:view','systems:manage','events:acknowledge'];

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  try {
    await new Promise((ok,bad)=>fixture.once('error',bad).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const errors=[];
    async function open(width,permissions=owner){
      const page=await browser.newPage({viewport:{width,height:975},serviceWorkers:'block'});
      page.setDefaultTimeout(6000);
      page.on('pageerror',e=>errors.push(e.message));
      const config={version:'a'.repeat(64),policies:[],dependencies:[]};
      const state={reads:[],writes:[],checks:[],mismatch:false,conflict:false,feed:original};
      await page.route('**/*',async route=>{
        const r=route.request(),url=new URL(r.url()),path=url.pathname;
        if(url.origin!==origin)return route.abort();
        if(/\/auth\/(login|me)$/.test(path)){
          const old=await (await route.fetch()).json();
          return route.fulfill({json:{...old,user:{...old.user,permissions,role:'operator'}}});
        }
        if(path==='/api/v1/dashboard/systems'){
          const [item]=await (await route.fetch()).json();
          return route.fulfill({json:systems.map(s=>({...item,...s}))});
        }
        if(path==='/api/v1/systems')return route.fulfill({json:systems});
        if(path==='/api/attention/config'){
          if(r.method()==='PUT'){
            const body=r.postDataJSON();
            state.writes.push(body);
            if(state.conflict)return route.fulfill({status:409,json:{error:'Stale version'}});
            config.dependencies=body.dependencies;
            config.version='b'.repeat(64);
          }
          return route.fulfill({json:config});
        }
        if(path==='/api/attention/dependency-suggestions'){
          const id=url.searchParams.get('system_id');
          state.checks.push(id);
          if(state.delay)await state.delay;
          if(state.status)return route.fulfill({status:state.status,json:{error:'Missing'}});
          return route.fulfill({json:id===A ? state.feed : {...original,system_id:id,
            suggestions:[{...suggestion,depends_on:A}],shared:[]}});
        }
        if(path==='/api/v1/events/by-ids'){
          const {ids,system_id}=r.postDataJSON();
          state.reads.push({ids,system_id});
          const leak=state.mismatch&&system_id===B;
          const message=leak?'foreign data':system_id===A?'Order lookup failed':'Stock check <img src=x>';
          return route.fulfill({json:{events:ids.map((id,i)=>({
            id,system_id:leak?C:system_id,timestamp:[period.first_seen,since(29),period.last_seen][i],
            host:system_id===A||state.feed.suggestions[0].basis==='host'&&!state.otherHost?'orders':'warehouse',program:system_id===A?'checkout':'inventory',message,
          }))}});
        }
        if(path.startsWith('/api/attention/'))return route.fulfill({status:404,json:{error:'No fixture'}});
        return route.continue();
      });
      await page.goto(origin);
      await page.locator('input:not([type=password])').first().fill('lab');
      await page.locator('input[type=password]').fill('isolated');
      await page.locator('button[type=submit]').click();
      await page.getByRole('tab',{name:'Settings',exact:true}).click();
      const list=page.locator('.settings-system-item');
      await list.first().click();
      const panel=page.getByRole('region',{name:'System dependencies'});
      return {page,panel,state,list,review:button(panel,'Review evidence'),add:button(panel,'Add dependency'),
        pick:button(panel,'Select provider'),refresh:button(panel,'Refresh dependency suggestions')};
    }
    for(const width of [1370,390]){
      const {page,panel,state,list,review,add,pick}=await open(width);
      await review.waitFor();
      assert.deepEqual(state.checks,[A]);
      assert.deepEqual(state.reads,[]);
      assert.equal(await review.count(),1);
      assert.equal(await panel.locator('.dep-shared button').count(),0);
      assert.match(await panel.innerText(),/Shared observations/);
      assert.ok(await add.isDisabled());
      state.mismatch=true;
      await review.click();
      await panel.getByText(/Could not verify both sources/).waitFor();
      assert.doesNotMatch(await panel.innerText(),/foreign data|Order lookup failed/);
      assert.equal(await pick.count(),0);
      assert.deepEqual(state.reads.find(x=>x.system_id===A).ids,suggestion.client_refs);
      assert.deepEqual(state.reads.find(x=>x.system_id===B).ids,suggestion.provider_refs);
      state.mismatch=false;
      await button(panel,'Hide evidence').click();
      await review.click();await pick.waitFor();
      assert.deepEqual(state.checks,[A]);
      assert.equal(await panel.locator('img').count(),0);
      assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      assert.match(await panel.innerText(),/Stock check <img src=x>/);
      if(process.env.DEPENDENCY_PREFIX)await panel.screenshot({path:process.env.DEPENDENCY_PREFIX+width+'.png'});
      await pick.click();
      assert.equal(await panel.locator('select').inputValue(),B);
      assert.equal(state.writes.length,0);
      await add.click();
      await panel.getByText('Dependency added.').waitFor();
      assert.deepEqual(state.writes,[{expected_version:'a'.repeat(64),policies:[],dependencies:[{system_id:A,depends_on:B}]}]);
      await list.nth(1).click();
      await panel.getByText('Used by Order service').waitFor();
      await panel.getByText('No new links to review.').waitFor();
      assert.equal(await review.count(),0);
      await panel.locator('select').selectOption(A);
      assert.ok(await add.isDisabled());
      await list.first().click();
      await button(panel,'Remove dependency on Stock service').waitFor();
      assert.equal(state.writes.length,1);
      await page.close();
      console.log('PASS scoped evidence, shared logs, explicit add, saved direction and cycle guard at '+width);
    }

    const reader=await open(390,['dashboard:view','events:view','systems:view']);
    await reader.review.click();
    await reader.panel.getByText('Order lookup failed',{exact:true}).first().waitFor();
    assert.equal(await reader.pick.count(),0);
    assert.equal(await reader.add.count(),0);
    await reader.page.close();
    const denied=await open(390,owner.filter(p=>p!=='events:view'));
    await denied.page.locator('.settings-system-id').waitFor();
    assert.equal(await denied.panel.count(),0);
    assert.deepEqual(denied.state.checks,[]);
    await denied.page.close();

    const {page,panel,state,review,add,pick,refresh,list}=await open(1030);
    await review.waitFor();
    for(const feed of [{...original,status:'partial'},{...original,status:'unavailable'},
      {...original,system_id:C},{...original,suggestions:[{...suggestion,client_refs:suggestion.provider_refs}]},
      {...original,shared:[{...shared,system_id:B}]},
      {...original,suggestions:[{...suggestion,observations:1}]},
      {...original,suggestions:[{...suggestion,client_refs:suggestion.client_refs.slice(1)}]}]){
      state.feed=feed;
      await refresh.click();
      await panel.getByText(/incomplete|Could not verify recent activity/).waitFor();
      assert.equal(await review.count(),0);
      assert.equal(await panel.locator('select').isEnabled(),true);
    }
    state.feed={...original,suggestions:[{...suggestion,basis:'host',provider_refs:suggestion.provider_refs.slice(0,2)}]};
    await refresh.click();await panel.getByText('Possible host').waitFor();
    await panel.getByText(/14 active minutes/).waitFor();
    state.otherHost=true;
    await review.click();
    await panel.getByText(/Could not verify both sources/).waitFor();
    assert.equal(await pick.count(),0);
    state.otherHost=false;
    await button(panel,'Hide evidence').click();
    await review.click();await pick.click();
    state.conflict=true;
    await add.click();
    await button(panel,'Reload incident settings').waitFor();
    assert.ok(await add.isDisabled());
    await button(panel,'Reload incident settings').click();
    await review.waitFor();
    assert.equal(await panel.locator('select').inputValue(),'');
    state.feed={...original,suggestions:[{...suggestion,basis:'trace'}]};
    await refresh.click();await panel.getByText('Matched traces').waitFor();
    let release;
    state.delay=new Promise(resolve=>{release=resolve});
    await Promise.all([page.waitForRequest(req=>req.url().includes('dependency-suggestions')),refresh.click()]);
    await list.nth(1).click();
    await panel.getByText('Checking logs…').waitFor();
    release();
    await panel.getByText('Repeated calls').waitFor();
    assert.doesNotMatch(await panel.innerText(),/Shared observations|Matched traces/);
    state.status=404;
    await refresh.click();
    await refresh.waitFor({state:'hidden'});
    assert.ok(await panel.locator('select').isEnabled());
    assert.equal(state.writes.length,1);
    await page.close();
    assert.deepEqual(errors,[]);
    console.log('PASS reader, denied, partial, malformed, stale edit, system switch and absent API');
  } finally {
    fixture.close();
    await browser.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
