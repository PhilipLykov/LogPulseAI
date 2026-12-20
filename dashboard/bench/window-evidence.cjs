// Requires a built dashboard, CHROME_BIN and Playwright. Loopback only.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');

(async () => {
  const browser = await chromium.launch({
    executablePath:process.env.CHROME_BIN, headless:true,
    args:['--disable-background-networking','--disable-component-update'],
  });
  try {
    await new Promise((resolve,reject)=>fixture.once('error',reject).listen(0,'127.0.0.1',resolve));
    const origin = 'http://127.0.0.1:' + fixture.address().port;
    const page = await browser.newPage({serviceWorkers:'block', viewport:{width:390,height:780}});
    const errors=[];
    page.setDefaultTimeout(6500);
    page.on('pageerror',e=>errors.push(e.message));
    let n=0, delayed;
    const expected=['prior','fail','later'];
    await page.route('**/*',async route=>{
      const u=new URL(route.request().url());
      if (u.origin!==origin) return route.abort();
      if (u.pathname.endsWith('/meta')) {
        const value=await (await route.fetch()).json();
        return route.fulfill({json:{...value,key_event_ids:expected}});
      }
      if (!u.pathname.endsWith('/meta/evidence')) return route.continue();
      const system_id=u.pathname.split('/').at(-3);
      const window_id=u.searchParams.get('window_id');
      assert.equal(window_id,'period');
      assert.equal(u.searchParams.has('event_ids'),false);
      n++;
      const events=expected.map((id,i)=>({
        id,system_id,host:'lab',program:'systemd',severity:i===1?'error':'info',
        message:['Finished job.service','job.service: Failed with result','Finished job.service '+ 'x'.repeat(2000)][i],
        timestamp:'2026-12-20T03:21:00.00000'+(i+1)+'Z',
      }));
      const json={system_id,window_id,total:4,events};
      if(n===1) {delayed=()=>route.fulfill({json}).catch(()=>{});return;}
      if(n===2) json.window_id='another-window';
      if(n===3) events[0].system_id='other';
      if(n===4) events[1].id=events[0].id;
      return route.fulfill({json});
    });
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('lab');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    await page.getByText('Gateway · Lab',{exact:true}).first().click();
    const btn=label=>page.getByRole('button',{name:label,exact:true});
    const show=()=>btn('Show window evidence').click(), hide=()=>btn('Hide window evidence').click();
    await btn('Show window evidence').waitFor();
    assert.equal(n,0);
    const start=page.waitForRequest('**/meta/evidence*');
    await show(); await start;
    await page.getByText('Loading evidence…').waitFor();
    await hide(); await show();
    await page.getByText('Could not load evidence.').waitFor();
    await delayed();
    for(const count of [3,4]) {
      const request=page.waitForResponse('**/meta/evidence*');
      await btn('Retry').click();
      await request;
      await page.getByText('Could not load evidence.').waitFor();
      assert.equal(n,count);
      assert.equal(await page.locator('.window-evidence-log').count(),0);
    }
    await btn('Retry').click();
    await page.getByText(/Some events are unavailable/).waitFor();
    assert.deepEqual(await page.locator('.window-evidence time').allTextContents(),[1,2,3].map(i=>'2026-12-20 03:21:00.00000'+i));
    assert.equal(await page.locator('.window-evidence-log').count(),3);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
    await hide();
    assert.equal(await page.locator('.window-evidence-log').count(),0);
    assert.deepEqual(errors,[]);
    console.log('Window evidence passed: lazy, closed request, wrong owner and window, duplicates, retry, unavailable, microseconds and 390px.');
  } finally {
    await browser.close();
    fixture.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
