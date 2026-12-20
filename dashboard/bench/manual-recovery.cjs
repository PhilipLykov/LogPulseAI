// From dashboard: node bench/manual-recovery.cjs. Requires a local build
// with VITE_API_URL='', Playwright, and CHROME_BIN if Chromium is not bundled.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');

async function scenario(browser, origin, name, run) {
  const p = await browser.newPage({ viewport: { width: 1340, height: 900 }, serviceWorkers: 'block' });
  const api = origin + 'api/v1/';
  const errors = [], writes = [];
  const role = { viewer: false };
  const button = name => p.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const open = async () => {
    await p.getByText('Gateway · Lab', { exact: true }).first().click();
    await p.getByRole('heading', { name: 'Gateway · Lab', exact: true }).waitFor();
  };
  const login = async () => {
    await p.locator('input:not([type=password])').first().fill('alice');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    await open();
  };
  const start = async () => { await click('Run AI report'); await click('Start report'); };
  const settle = () => p.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  p.setDefaultTimeout(4500);
  p.on('pageerror', err => errors.push(err.message));
  p.on('request', req => {
    if (req.method() === 'POST' && req.url().startsWith(api) && !req.url().startsWith(api + 'auth/')) {
      writes.push(req.url().split('/').pop());
    }
  });
  try {
    await p.route('**/*', r => r.request().url().startsWith(origin) ? r.continue() : r.abort());
    await p.route(api + 'auth/login', async r => {
      const { user } = await (await r.fetch()).json();
      if (role.viewer) Object.assign(user, { role:'viewer', permissions:['dashboard:view','events:view'] });
      await r.fulfill({ json: { user, token: role.viewer ? 'readonly' : 'manager' } });
    });
    await p.goto(origin);
    await login();
    await run({ p, api, button, click, start, open, login, role, settle, writes });
    assert.deepEqual(errors, []);
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name, err.message);
    process.exitCode = 1;
  } finally {
    await p.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath:process.env.CHROME_BIN, headless:true,
    args:['--disable-background-networking','--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  try {
    await new Promise((resolve,reject) => fixture.once('error',reject).listen(0,'127.0.0.1',resolve));
    const origin = 'http://127.0.0.1:' + fixture.address().port + '/';

    await scenario(browser, origin, 'POST timeout and early receipt 404 keep ACK blocked until completion',
      async ({ p, api, start, button, settle, writes }) => {
        await p.clock.install();
        const lookups = [];
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        await p.route(api + 'systems/*/re-evaluate', async r => {
          await gate;
          await r.fulfill({ json:{status:'processing',jobId:'late-post'} }).catch(() => {});
        });
        await p.route(api + 'systems/*/re-evaluate-status/*', async r => {
          lookups.push(r.request().url().split('/').pop());
          if (lookups.length === 1) return r.fulfill({status:404,json:{error:'Job not found or expired.'}});
          if (lookups.length === 2) return r.fulfill({json:{status:'processing',elapsed_seconds:8}});
          await r.fulfill({json:{status:'done',window_id:'completed',summary:'Recovered snapshot',message:'Ready'}});
        });
        try {
          const posted = p.waitForRequest('**/re-evaluate');
          await start();
          const requestId = (await posted).postDataJSON().request_id;
          assert.match(requestId, /^[0-9a-f]{32}$/);
          const receipt = 'request-' + requestId;
          const first = p.waitForResponse('**/re-evaluate-status/' + receipt);
          await p.clock.fastForward(16_000);
          await (await first).finished();
          await settle();
          assert.ok(await button('Manage events').isDisabled(), 'First 404 unlocked event updates');
          assert.ok(await button('Recalculate scores').isDisabled(), 'First 404 unlocked score updates');
          release();
          await p.clock.fastForward(10_000);
          await p.getByText(/Preparing manual report/).waitFor();
          assert.ok(await button('Manage events').isDisabled());
          await p.clock.fastForward(4_000);
          await p.getByText('Recovered snapshot', {exact:true}).waitFor();
          assert.ok(await button('Manage events').isEnabled());
          assert.deepEqual(lookups, [receipt, receipt, receipt]);
          assert.deepEqual(writes, ['re-evaluate']);
        } finally { release(); }
      });

    await scenario(browser, origin, 'Cancel and Escape send nothing, rejected 409 retains the previous report',
      async ({ p, api, start, click, open, writes }) => {
        let attempts = 0;
        await p.route(api + 'systems/*/re-evaluate', r => ++attempts === 1
          ? r.fulfill({json:{status:'processing',jobId:'job'}})
          : r.fulfill({status:409,json:{error:'Reporting period changed.'}}));
        await p.route(api + 'systems/*/re-evaluate-status/*', r =>
          r.fulfill({json:{status:'done',window_id:'job',summary:'Paid snapshot',message:'Delivered'}}));
        const snapshot = p.getByText('Paid snapshot', {exact:true});
        await start(); await snapshot.waitFor();
        await click('Run AI report'); await click('Cancel'); await snapshot.waitFor();
        await click('Run AI report'); await p.keyboard.press('Escape'); await snapshot.waitFor();
        assert.deepEqual(writes, ['re-evaluate']);
        await start(); await p.getByText(/Reporting period changed/).waitFor();
        assert.ok(await snapshot.isVisible(), 'The rejected start discarded the last completed report');
        assert.match(await p.locator('.drill-down').innerText(), /\bprevious\b/i);
        await click('Back to systems overview'); await open();
        await snapshot.waitFor();
        assert.deepEqual(writes, ['re-evaluate','re-evaluate']);
      });

    for (const readOnly of [false, true]) {
      await scenario(browser, origin, readOnly ? 'Same user, read-only login skips pending receipt' :
        '403 stops polling without a network retry',
        async ({ p, api, start, click, button, login, role, settle, writes }) => {
          await p.clock.install();
          let refused = 0;
          await p.route(api + 'systems/*/re-evaluate', r =>
            r.fulfill({json:{status:'processing',jobId:'held'}}));
          await p.route(api + 'systems/*/re-evaluate-status/*', r => {
            if (readOnly && !role.viewer) return r.fulfill({json:{status:'processing',elapsed_seconds:2}});
            refused++;
            return r.fulfill({status:403,json:{error:'Insufficient permissions'}});
          });
          if (readOnly) {
            await start(); await p.getByText(/Preparing manual report/).waitFor();
            await click('Logout'); role.viewer = true;
            await login();
            assert.equal(await button('Run AI report').count(), 0);
          } else {
            const denied = p.waitForResponse('**/re-evaluate-status/held');
            await start(); await (await denied).finished();
          }
          await settle();
          for (const ms of [4_000, 8_000, 12_000]) {
            await p.clock.fastForward(ms); await settle();
          }
          assert.equal(refused, readOnly ? 0 : 1, 'Unexpected status requests after losing permissions');
          assert.equal(await button('Check status').count(), 0);
          assert.equal(await p.getByText(/Connection interrupted/).count(), 0);
          assert.deepEqual(writes, ['re-evaluate']);
        });
    }
  } finally {
    await browser.close();
    fixture.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
