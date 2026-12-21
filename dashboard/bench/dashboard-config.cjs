// Run with the same-origin dashboard build and the loopback fixture.
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const fixture = require('./fixture.cjs');
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  try {
    await new Promise((ok,bad)=>fixture.once('error',bad).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    for (const manage of [false,true]) {
      const page=await browser.newPage({viewport:{width:manage?1370:390,height:920},serviceWorkers:'block'});
      const permissions=['systems:view','ai_config:view',...(manage?['ai_config:manage']:[])];
      const writes=[],errors=[];
      const defaults={score_display_window_days:7,reeval_window_days:7,reeval_max_events:500};
      const config={...defaults,reeval_window_days:14};
      let offline=false,lost=false,failReadback=false,conflict=false,hold;
      page.setDefaultTimeout(4000);
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',async route=>{
        const request=route.request(),url=new URL(request.url());
        if(url.origin!==origin)return route.abort();
        if(/\/auth\/(login|me)$/.test(url.pathname)){
          const data=await (await route.fetch()).json();
          return route.fulfill({json:{...data,user:{...data.user,role:'operator',permissions}}});
        }
        if(url.pathname==='/api/v1/dashboard-config'){
          if(hold && request.method()==='GET') {
            const blocker=hold;hold=null;
            blocker.hit();await blocker.wait;
          }
          if(offline)return route.fulfill({status:503,json:{error:'Temporary outage'}});
          if(request.method()==='PUT'){
            const patch=request.postDataJSON();
            if(conflict){
              writes.push(patch);
              return route.fulfill({status:409,json:{error:'Another editor committed an update'}});
            }
            writes.push(patch);Object.assign(config,patch);
            if(failReadback)offline=true;
            if(lost)return route.abort();
          }
          return route.fulfill({json:{config,defaults,...(conflict?{version:'a'.repeat(64)}:{})}});
        }
        return route.continue();
      });
      const tab=name=>page.locator('.settings-tab').filter({hasText:name}).first().click();
      await page.goto(origin);
      await page.locator('input:not([type=password])').first().fill('lab');
      await page.locator('input[type=password]').fill('isolated');
      await page.locator('button[type=submit]').click();
      await page.getByRole('tab',{name:'Settings',exact:true}).click();
      await tab('Dashboard');
      await page.getByRole('heading',{name:'Dashboard Display'}).waitFor();
      const panel=page.locator('.config-section').filter({hasText:'Dashboard Display'});
      const button=name=>panel.getByRole('button',{name,exact:true});
      const save=button('Save'),reset=button('Reset to Default');
      if(!manage){
        assert.equal(await panel.locator('input:enabled').count(),0,'Read-only user can edit dashboard settings');
        assert.equal(await save.count(),0);
        assert.equal(await reset.count(),0);
      } else {
        const days=panel.getByLabel(/Re-evaluate time window/);
        const limit=panel.getByLabel(/Max examples/);
        assert.equal(await days.inputValue(),'14');
        for(const value of ['','10oops','1.5','91','0']){
          await days.fill(value);
          await days.blur();
          assert.ok(await save.isDisabled());
          assert.equal(await days.inputValue(),value);
        }
        await days.fill('15');
        assert.ok(await save.isEnabled(),'Save must work on the first click');
        config.reeval_max_events=750;
        await save.click();
        await panel.getByText(/saved successfully/).waitFor();
        assert.deepEqual(writes,[{reeval_window_days:15}]);
        assert.equal(await limit.inputValue(),'750');
        await reset.click();
        await panel.getByText(/Save to apply/).waitFor();
        assert.equal(await panel.getByText(/saved successfully/).count(),0);
        assert.equal(await days.inputValue(),'7');
        assert.equal(writes.length,1);
        config.reeval_window_days=21;
        await save.click();
        await panel.getByText(/changed elsewhere/).waitFor();
        assert.equal(writes.length,1);
        assert.equal(await days.inputValue(),'7');
        await button('Reload saved settings').click();
        await days.waitFor();assert.equal(await days.inputValue(),'21');
        lost=true;
        await days.fill('12');
        await save.click();
        await panel.getByText(/saved successfully/).waitFor();
        assert.deepEqual(writes[1],{reeval_window_days:12});
        assert.equal(writes.length,2);
        offline=true;
        await tab('Systems');
        await tab('Dashboard');
        await button('Reload saved settings').waitFor();
        assert.equal(await panel.locator('input').count(),0);
        offline=false;
        await button('Reload saved settings').click();
        assert.equal(await days.inputValue(),'12');
        assert.equal(writes.length,2);
        // Reset includes unchanged defaults. A newly changed third field
        // must neither be overwritten nor presented as a successful reset.
        await reset.click();config.score_display_window_days=60;
        await save.click();
        await panel.getByText(/changed elsewhere/).waitFor();
        assert.equal(writes.length,2);
        await button('Reload saved settings').click();await days.waitFor();
        lost=false;failReadback=true;
        await days.fill('9');await days.press('Enter');
        await panel.getByText(/Could not verify/).waitFor();
        assert.equal(writes.length,3);assert.ok(await save.isDisabled());
        offline=false;failReadback=false;
        await button('Reload saved settings').click();await days.waitFor();
        assert.equal(await days.inputValue(),'9');
        let hit,resume;
        const seen=new Promise(ok=>{hit=ok;});
        hold={hit,wait:new Promise(ok=>{resume=ok;})};
        await days.fill('10');await save.click();await seen;
        await tab('Systems');resume();await tab('Dashboard');
        await days.waitFor();
        assert.equal(writes.length,3);
        assert.equal(await days.inputValue(),'9');
        conflict=true;
        await days.fill('22');
        await save.click();
        await panel.getByText(/changed elsewhere/).waitFor();
        assert.equal(writes.length,4);
        assert.deepEqual(writes[3],{reeval_window_days:22,expected_version:'a'.repeat(64)});
        assert.equal(await days.inputValue(),'22');
        assert.ok(await save.isDisabled());
        assert.equal(config.reeval_window_days,9);
        await button('Reload saved settings').click();await days.waitFor();
        assert.equal(await days.inputValue(),'9');
        conflict=false;
        await reset.click();
        await days.fill('9');
        await save.click();
        await panel.getByText(/saved successfully/).waitFor();
        assert.equal(writes.length,5);
        assert.equal(config.reeval_window_days,9);
        assert.equal(config.reeval_max_events,defaults.reeval_max_events);
        assert.equal(config.score_display_window_days,defaults.score_display_window_days);
      }
      assert.deepEqual(errors,[]);
      console.log('PASS dashboard settings',manage?'validation, partial edits, reset, conflict, lost response, reload':'read-only role');
      await page.close();
    }
  } finally {
    fixture.close();await browser.close();
  }
})().catch(e=>{console.error(e.stack);process.exitCode=1});
