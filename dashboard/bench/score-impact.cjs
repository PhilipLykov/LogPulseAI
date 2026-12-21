const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');

const latest = {
  version: 1, kind: 'operation', base: .45, floor: .70, failures: 12, successes: 0,
  subjects: 7, instants: 11, span_seconds: 97, rate: null,
  reason: 'Repeated failures on distinct items. Overall traffic and availability are unknown.',
};
const peak = {...latest, base: .55, floor: .80, failures: 28, successes: 42, rate: .40,
  subjects: 8, instants: 22, span_seconds: 265,
  reason:'Sustained failures across distinct items with a high observed failure fraction.'};
const fleet = {...latest, kind:'fleet', subjects: 4, reason:'Same elevated pattern across independent emitters.'};

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  try {
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    for (const width of [1370,390]) {
      const page=await browser.newPage({viewport:{width,height:900},serviceWorkers:'block'});
      const errors=[];
      page.setDefaultTimeout(6000);
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*', async route => {
        const url=new URL(route.request().url());
        if(url.origin!==origin) return route.abort();
        if(url.pathname!=='/api/v1/dashboard/systems') return route.continue();
        const [system]=await (await route.fetch()).json();
        const withImpact=(name,current,high)=>({
          ...system, name, score_display_window_days:7,
          scores:{...system.scores,operational_risk:{effective:.70,max_event:.45,meta:.45,impact:current}},
          peak_scores:{operational_risk:{...system.peak_scores.operational_risk,meta:.6,max_event:.45,impact:high}},
        });
        const active=withImpact('Operation',latest,peak);
        const absent={...system,id:'bb111111-1111-4111-a111-111111111111',name:'No adjustment'};
        const generic={...withImpact('Fleet',fleet,undefined),id:'cc111111-1111-4111-a111-111111111111'};
        const stale={...withImpact('Stale',{...latest,floor:.65},{...peak,version:2}),
          id:'dd111111-1111-4111-a111-111111111111'};
        return route.fulfill({json:[active,absent,generic,stale]});
      });
      await page.goto(origin+'/');
      await page.locator('input:not([type=password])').first().fill('operator');
      await page.locator('input[type=password]').fill('isolated');
      await page.locator('button[type=submit]').click();
      const card=name=>page.locator('.system-card').filter({has:page.getByRole('heading',{name,exact:true})});
      const notes=card('Operation').locator('.impact-note');
      await notes.first().waitFor();
      assert.equal(await notes.count(),2);
      assert.match(await notes.first().innerText(),/45% → 70%/);
      assert.match(await notes.last().innerText(),/28 failures · 8 items/);
      for(const name of ['Stale','No adjustment']) {
        await card(name).waitFor();
        assert.equal(await card(name).locator('.impact-note').count(),0);
      }
      assert.match(await card('Fleet').innerText(),/12 elevated events · 4 senders/);
      const fit=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
      await fit();
      assert.ok(await card('Operation').locator('.score-label').evaluateAll(labels =>
        labels.every(label => label.scrollWidth <= label.clientWidth + 1)));
      await card('Operation').click();
      const panel=page.locator('.drill-down-scores');
      await panel.getByText('Operational Risk',{exact:true}).first().click();
      const detail=page.getByRole('region',{name:'Operational risk adjustment'});
      await detail.waitFor();
      assert.match(await detail.innerText(),/12 failures · 7 items · 11 distinct times over 1 min 37 s/);
      assert.match(await detail.innerText(),/Failure rate unavailable/);
      assert.doesNotMatch(await detail.innerText(),/100%/);
      await fit();
      const select=page.getByLabel('Scored event period');
      await select.selectOption('peak');
      await detail.getByText(/40% of observed outcomes/).waitFor();
      assert.match(await detail.innerText(),/55% → 80%/);
      assert.doesNotMatch(await detail.innerText(),/Failure rate unavailable/);
      await fit();
      await select.selectOption('history');
      await detail.waitFor({state:'detached'});
      await select.selectOption('latest');
      await detail.getByText(/Failure rate unavailable/).waitFor();
      await panel.locator('.score-peaks summary').click();
      assert.match(await panel.locator('.score-peaks').innerText(),/28 failures · 8 items/);
      await panel.getByText('IT Security',{exact:true}).first().click();
      await detail.waitFor({state:'detached'});
      assert.deepEqual(errors,[]);
      await page.close();
      console.log('PASS latest and peak evidence, unknown rate, independent scopes, hidden stale evidence at',width);
    }
  } finally {await browser.close();fixture.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
