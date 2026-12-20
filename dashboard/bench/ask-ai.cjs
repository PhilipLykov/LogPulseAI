// Run from dashboard: node bench/ask-ai.cjs. Local data only, no AI or network services.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fixture = require('./fixture.cjs');
const system = 'aa222222-2222-4222-a222-222222222222';
const gate = () => { let release; const wait = new Promise(ok => {release=ok;}); return {wait,release}; };
const row = (question,answer,opts={}) => ({
  id:'history-'+question,question,answer,system_id:null,system_name:null,
  from_filter:null,to_filter:null,created_at:'2026-01-01T05:10:00.000Z',context_used:2,...opts,
});

(async()=>{
  const browser = await chromium.launch({
    executablePath:process.env.CHROME_BIN,headless:true,
    args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  const read=gate(), firstAnswer=gate(), resubmit=gate(), deletion=gate(), stale=gate(), skew=gate();
  try{
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const url='http://127.0.0.1:'+fixture.address().port;
    const p=await browser.newPage({serviceWorkers:'block',locale:'en-GB',timezoneId:'UTC'});
    p.setDefaultTimeout(4000);
    const posts=[],reads=[],errors=[],clears=[];
    const earlier=row('Earlier','Saved answer',{context_used:0});
    const saved=row('Recovery?','New answer');
    // Both server timestamps predate the browser's clock. One POST has
    // a matching saved row. The other has an identical but unrelated row.
    const keyed=row('Matching ID?','Local result',{
      id:'c2222222-2222-4222-a222-222222222221',context_used:0,created_at:'2020-03-12T04:10:00Z',
    });
    const distinct=row('Different ID?','Repeated answer',{
      id:'c2222222-2222-4222-a222-222222222222',created_at:'2020-03-12T04:11:00Z',
    });
    p.on('pageerror',err=>errors.push(err.message));
    p.on('dialog',d=>d.accept());
    await p.route('**/*',async route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin!==url)return route.abort();
      if(u.pathname==='/api/v1/ask/history'){
        if(req.method()==='DELETE'){
          clears.push(Object.fromEntries(u.searchParams));
          if(clears.length===1) await deletion.wait;
          return route.fulfill({json:{deleted:1}});
        }
        const n=reads.push(Object.fromEntries(u.searchParams));
        if(n===1){await read.wait;return route.fulfill({json:[earlier]});}
        if(n===2)return route.fulfill({status:503,json:{error:'Temporary outage'}});
        if(n===4){
          await skew.wait;
          return route.fulfill({json:[{...distinct,id:'c2222222-2222-4222-a222-222222222223'},keyed,earlier]});
        }
        if(u.searchParams.has('system_id'))return route.fulfill({json:[row('Earlier?','Scoped answer',{system_id:system,system_name:'Gateway · Lab'})]});
        return route.fulfill({json:[{...saved,created_at:new Date(Date.now()+1000).toISOString()},earlier]});
      }
      if(u.pathname==='/api/v1/ask'){
        const body=req.postDataJSON();posts.push(body);
        if(body.question==='Today?')await firstAnswer.wait;
        if(body.question==='Recovery?')await resubmit.wait;
        const result=[keyed,distinct].find(entry=>entry.question===body.question);
        if(result)return route.fulfill({json:{answer:result.answer,context_used:result.context_used,
          history_id:result.id,created_at:result.created_at}});
        if(body.question==='Old session?'){await stale.wait;return route.fulfill({status:401,json:{error:'Expired'}});}
        const none=body.question==='Empty?';
        return route.fulfill({json:{answer:none?'No matching data':'New answer',context_used:none?0:2}});
      }
      return route.continue();
    });
    const panel=p.locator('.ask-ai-panel');
    const toggle=()=>panel.locator('.ask-ai-toggle').click();
    const input=panel.locator('textarea');
    const ask=()=>panel.locator('.ask-ai-submit').click();
    const click=name=>panel.getByRole('button',{name,exact:true}).click();
    const txt=name=>panel.getByText(name,{exact:true});
    const waitRender=()=>p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    const start=async()=>{
      await p.goto(url);
      await p.locator('input:not([type=password])').first().fill('lab');
      await p.locator('input[type=password]').fill('synthetic');
      await p.locator('button[type=submit]').click();
    };
    await start();
    const get=p.waitForRequest('**/ask/history?*');
    await toggle();await get;
    await input.fill('Today?');
    const started=p.waitForRequest('**/v1/ask');
    await input.press('Control+Enter');await started;
    await p.keyboard.press('Control+Enter');
    await waitRender();
    const physical=posts.length;
    await input.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,repeat:true})));
    await waitRender();
    const dispatched=posts.length;
    await input.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true})));
    await waitRender();
    const raced=posts.length;
    firstAnswer.release();
    await txt('New answer').first().waitFor();
    const late=p.waitForResponse('**/ask/history?*');
    read.release();await(await late).finished();
    await txt('Saved answer').waitFor();
    const retained=await txt('New answer').count();
    console.log('Ctrl+Enter physical',physical,'with repeat keydown',dispatched,'retained after delayed GET',retained);

    const filters=panel.locator('.ask-ai-filters select');
    await filters.nth(1).selectOption('custom');
    const from=panel.locator('.ask-ai-filters input').first(),to=panel.locator('.ask-ai-filters input').last();
    const old=posts.length;
    for(const [a,b] of [['',''],['bad',''],['31-02-2026 13:20',''],['01-01-2026 25:00',''],['','31-11-2026 12:00'],
      ['20-12-2026 06:00','bad'],['20-12-2026 06:00','20-12-2026 05:00'],['20-12-2026 05:00','20-12-2026 05:00']]){
      await from.fill(a);await to.fill(b);await input.fill('Invalid?');await ask();
      await p.waitForFunction(()=>!document.querySelector('.ask-ai-textarea')?.disabled);await waitRender();
    }
    console.log('invalid POSTs',posts.length-old);
    const invalid=posts.length-old;
    if(!invalid){
      assert.equal(await input.inputValue(),'Invalid?');
      assert.match(await panel.getByRole('alert').innerText(),/earlier/);
    }
    await from.fill('29-02-2024 13:20');await to.fill('');
    await filters.first().selectOption(system);
    await input.fill('Empty?');await ask();
    await txt('No matching data').waitFor();
    assert.deepEqual(posts.at(-1),{question:'Empty?',system_id:system,from:'2024-02-29T13:20:00.000Z'});
    const local=await panel.getByText(/Answered locally/i).count();
    console.log('Local answer label',local);

    const retryRead=p.waitForResponse('**/ask/history?*');
    await p.reload();await toggle();await retryRead;await waitRender();
    const retries=await panel.getByRole('button',{name:'Retry history'}).count();
    console.log('Retry on history failure',retries);
    assert.equal(retained,1,'late history must not replace the new answer');
    assert.equal(physical,1);assert.equal(dispatched,1);assert.equal(raced,1);
    assert.equal(invalid,0);assert.equal(local,1);assert.equal(retries,1);
    assert.equal(posts.length,2);

    // Retry GET must preserve the pending answer, reconcile one persisted
    // match and never post a second paid question.
    await input.fill('Recovery?');
    const recovery=p.waitForRequest('**/v1/ask');
    await input.press('Meta+Enter');await recovery;
    assert.ok(await panel.getByRole('button',{name:'Retry history'}).isDisabled());
    resubmit.release();await txt('New answer').waitFor();
    await click('Retry history');await txt('Saved answer').waitFor();
    assert.equal(await txt('New answer').count(),1);
    assert.equal(posts.length,3);
    assert.equal(await panel.getByRole('button',{name:'Retry history'}).count(),0);
    await input.fill('Keep this draft');
    const clearing=p.waitForRequest(req=>req.method()==='DELETE');
    await click('Clear History');await clearing;
    assert.ok(await input.isDisabled());
    deletion.release();
    await panel.locator('.ask-ai-history').waitFor({state:'detached'});
    assert.deepEqual(clears,[{}]);assert.equal(await input.inputValue(),'Keep this draft');

    // A new API returns authoritative IDs and dates. A saved zero-context
    // answer keeps its local label, without relabelling older history.
    await p.reload();
    const startedSkew=p.waitForRequest('**/ask/history?*');
    await toggle();await startedSkew;
    await input.fill(keyed.question);await ask();await txt(keyed.answer).waitFor();
    await input.fill(distinct.question);await ask();await txt(distinct.answer).waitFor();
    skew.release();await txt('Saved answer').waitFor();
    assert.equal(await txt(keyed.answer).count(),1,'same ID must reconcile despite clock skew');
    assert.equal(await txt(distinct.answer).count(),2,'different IDs must both survive');
    const meta=panel.locator('.ask-ai-entry').filter({hasText:keyed.question}).locator('.ask-ai-entry-meta');
    assert.match(await meta.innerText(),/Answered locally.*12-03-2020 04:10:00/);
    assert.equal(await panel.getByText(/Answered locally/).count(),1);
    console.log('Server IDs, clock skew, independent repeats and local label passed');

    // Drill-down owns a separate, scoped history even when the dashboard
    // previously queried all systems. An obsolete 401 cannot log out a new user.
    await p.getByRole('listitem',{name:'View details for Gateway · Lab'}).click();
    await toggle();await txt('Scoped answer').waitFor();
    assert.equal(reads.at(-1).system_id,system);
    await input.fill('Scoped?');await ask();await txt('New answer').waitFor();
    assert.deepEqual(posts.at(-1),{question:'Scoped?',system_id:system});
    await click('Clear History');
    await panel.locator('.ask-ai-history').waitFor({state:'detached'});
    assert.deepEqual(clears,[{},{system_id:system}]);
    await input.fill('Old session?');
    const initial=p.waitForRequest('**/v1/ask');
    await ask();await initial;
    await p.evaluate(()=>localStorage.setItem('sessionToken','replacement'));
    stale.release();await panel.getByText(/Session changed/).waitFor();
    assert.equal(await p.evaluate(()=>localStorage.getItem('sessionToken')),'replacement');
    assert.equal(posts.length,7);
    console.log('Retry, scoped history, clear and stale login passed');
    assert.deepEqual(errors,[]);
  }finally{
    firstAnswer.release();read.release();resubmit.release();deletion.release();stale.release();skew.release();
    await browser.close();fixture.close();
  }
})().catch(err=>{console.error(err.stack);process.exitCode=1;});
