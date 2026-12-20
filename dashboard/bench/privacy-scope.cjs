// From dashboard: node bench/privacy-scope.cjs. Set CHROME_BIN, Playwright
// and optionally DASHBOARD_DIST pointing to a same-origin Vite build.
// All deletion requests are intercepted. No external traffic or database.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');
const id='11111111-1111-4111-8111-111111111111';
const es='22222222-2222-4222-8222-222222222222';

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,
    args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  let release;
  let gate=new Promise(done=>{release=done;});
  try {
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const p=await browser.newPage({serviceWorkers:'block',locale:'en-GB',timezoneId:'Europe/Chisinau'});
    p.setDefaultTimeout(5000);
    const posts=[],errors=[];
    let mode='success';
    p.on('pageerror',error=>errors.push(error.message));
    await p.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url());
      if (url.origin!==origin) return route.abort();
      const k=url.pathname.slice(8);
      if (k==='privacy-config')return route.fulfill({json:{config:{custom_patterns:[]},defaults:{}}});
      if (k==='systems')return route.fulfill({json:[
        {id,name:'Router · Lab',event_source:'postgresql'},{id:es,name:'Search archive',event_source:'elasticsearch'},
      ]});
      if (k==='events/bulk-delete') {
        assert.equal(req.method(),'POST');
        posts.push(req.postDataJSON());
        if (mode==='hold')await gate;
        if (mode==='conflict')return route.fulfill({status:409,json:{code:'AMBIGUOUS_EVENT_OWNER',error:'History conflict. No data was deleted.'}});
        if (mode==='lost')return route.fulfill({status:503,json:{error:'Temporary outage'}});
        return route.fulfill({json:{deleted_events:1,deleted_scores:2,deleted_windows:1,message:'Synthetic outcome'}});
      }
      return route.continue();
    });
    await p.goto(origin);
    await p.locator('input:not([type=password])').first().fill('lab');
    await p.locator('input[type=password]').fill('synthetic');
    await p.locator('button[type=submit]').click();
    await p.getByRole('tab',{name:'Settings'}).click();
    const privacy=()=>p.getByRole('tab',{name:'Privacy',exact:true}).click();
    const toggle=()=>p.getByRole('button',{name:/Delete Stored Events/}).click();
    await privacy();await toggle();
    const box=p.locator('.privacy-bulk-delete');
    const from=box.locator('.privacy-delete-filters input').first(),to=box.locator('.privacy-delete-filters input').last();
    const system=box.locator('select'),yes=box.locator('#delete-confirm');
    const submit=box.locator('.btn-danger');
    const outcome=box.getByText('Synthetic outcome',{exact:true});
    const confirm=()=>yes.fill('YES');
    const set=async(a,b)=>{await from.fill(a);await to.fill(b);};
    const render=()=>p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));

    // On the old build these invalid inputs reached the mock as a different
    // date (including the skipped spring DST hour), or broadened the range.
    for (const [a,b] of [['31-02-2026 12:00',''],['','01-05-2026 25:00'],['29-03-2026 03:30',''],
      ['','01-05-2026 11:78'],['01-03-2026','28-02-2026'],['29-02-2025','01-03-2025'],['','']]) {
      await set(a,b);
      if(await yes.isEnabled())await confirm();
      if(await submit.isEnabled()){
        const sent=p.waitForResponse('**/events/bulk-delete');await submit.click();await sent;
        await render();
      }else await box.getByRole('alert').waitFor();
    }
    await set('29-02-2024','01-03-2024 04:05');await confirm();
    await system.selectOption(id);
    const stale=await yes.inputValue();
    console.log('Invalid submissions:',posts.length,'confirmation retained after system change:',!!stale);
    assert.equal(posts.length,0);assert.equal(stale,'');
    assert.ok(await system.locator('option[value="'+es+'"]').isDisabled());
    const preview=box.locator('#delete-scope');
    assert.match(await box.innerText(),/analysis windows fully inside the selected period/);
    const text=await preview.innerText();
    for (const part of ['Router · Lab',id,'Europe/Chisinau','29-02-2024 00:00','01-03-2024 04:05',
      '2024-02-28T22:00:00.000Z','2024-03-01T02:05:00.000Z'])assert.ok(text.includes(part),part);
    await confirm();await from.fill('29-02-2024 00:01');await from.fill('29-02-2024');
    assert.equal(await yes.inputValue(),'');
    await confirm();await to.fill('01-03-2024 04:06');assert.equal(await yes.inputValue(),'');
    await to.fill('01-03-2024 04:05');await confirm();await toggle();await toggle();
    assert.equal(await yes.inputValue(),'');
    await confirm();mode='hold';
    const sent=p.waitForRequest('**/events/bulk-delete');
    await submit.evaluate(button=>{button.click();button.click();});await sent;await render();
    assert.ok(await submit.isDisabled());
    for(const control of [from,to,system,yes])assert.ok(await control.isDisabled());
    assert.deepEqual(posts,[{confirmation:'YES',from:'2024-02-28T22:00:00.000Z',to:'2024-03-01T02:05:00.000Z',system_id:id}]);
    release();await outcome.waitFor();assert.equal(await yes.inputValue(),'');
    console.log('PASS: strict browser-local dates, visible UTC bounds, changed filters and duplicate click.');

    await set('','');await outcome.waitFor({state:'detached'});
    assert.match(await preview.innerText(),/all stored dates|all dates|all time/i);
    mode='conflict';await confirm();await submit.click();
    await box.getByRole('alert').filter({hasText:'No data was deleted'}).waitFor();
    assert.deepEqual(posts.at(-1),{confirmation:'YES',system_id:id});
    assert.equal(await yes.inputValue(),'');assert.ok(await submit.isDisabled());

    // Reopening the settings tab while the first request is still waiting
    // must not send another POST, even if YES is explicitly entered again.
    await system.selectOption('');await set('01-07-2026 01:00','');
    mode='hold';gate=new Promise(done=>{release=done;});
    const started=p.waitForRequest('**/events/bulk-delete');
    await confirm();await submit.click();await started;
    await p.getByRole('tab',{name:'Systems & Sources'}).click();
    await privacy();await toggle();await set('01-07-2026 01:00','');
    await confirm();await submit.click();
    await box.getByRole('alert').filter({hasText:/already in progress/i}).waitFor();
    assert.equal(posts.length,3);
    assert.deepEqual(posts.at(-1),{confirmation:'YES',from:'2026-06-30T22:00:00.000Z'});
    const finished=p.waitForResponse('**/events/bulk-delete');
    release();await (await finished).finished();await render();
    assert.equal(await yes.inputValue(),'');
    await set('','01-07-2026 01:00');
    assert.match(await preview.innerText(),/all .*PostgreSQL/i);
    mode='lost';await confirm();await submit.click();
    await box.getByRole('alert').filter({hasText:/confirm|unknown/i}).waitFor();
    assert.deepEqual(posts.at(-1),{confirmation:'YES',to:'2026-06-30T22:00:00.000Z'});
    assert.equal(await yes.inputValue(),'');assert.ok(await submit.isDisabled());
    await confirm();await p.evaluate(()=>localStorage.setItem('sessionToken','other'));
    await submit.click();await box.getByRole('alert').filter({hasText:/session changed/i}).waitFor();
    assert.equal(posts.length,4);assert.deepEqual(errors,[]);
    console.log('PASS: scoped all-time deletion, open bounds, tab remount, conflicts, lost response and login change.');
  }finally{release();await browser.close();fixture.close();}
})().catch(err=>{console.error(err.stack);process.exitCode=1;});
