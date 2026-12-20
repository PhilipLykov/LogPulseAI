// Run against dashboard/dist with Playwright and CHROME_BIN. The fixture and
// browser are local to this process. No requests leave its loopback origin.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--disable-background-networking', '--disable-component-update'],
  });
  try {
    await new Promise((resolve, reject) => fixture.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + fixture.address().port;
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', async dialog => { errors.push(dialog.message()); await dialog.dismiss(); });
    const other = 'bb222222-2222-4222-a222-222222222222';
    const timestamp = new Date().toISOString();
    const pending = [];
    let currentSystem, latestA = 'event-a';
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/v1/dashboard/systems') {
        const [first] = await (await route.fetch()).json();
        return route.fulfill({ json: [first, { ...first, id: other, name: 'Other lab' }] });
      }
      if (url.pathname.endsWith('/findings')) {
        currentSystem = url.pathname.split('/').at(-2);
        return route.fulfill({ json: ['A', 'B'].map(label => ({
          id: 'finding-' + label, system_id: currentSystem, meta_result_id: 'meta-1',
          status: 'open', text: 'Incident ' + label, severity: 'high', created_at: timestamp,
          key_event_ids: [label === 'A' ? latestA : 'event-b'],
        })) });
      }
      if (url.pathname === '/api/v1/events/by-ids') {
        pending.push(route);
        return;
      }
      return route.continue();
    });
    const card = name => page.locator('.finding-card').filter({ hasText: 'Incident ' + name });
    const button = (name, label) => card(name).getByRole('button', { name: label });
    const waitForRequest = async expected => {
      const deadline = Date.now() + 5000;
      while (!pending.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
      const route = pending.shift();
      assert.ok(route, 'No evidence request for ' + expected);
      assert.deepEqual(route.request().postDataJSON().ids, [expected]);
      return route;
    };
    const open = async name => {
      await button(name, /Show Events/).click();
      return waitForRequest(name === 'A' ? latestA : 'event-b');
    };
    const answer = async (route, text, extra = []) => {
      const request = route.request();
      const response = page.waitForResponse(r => r.request() === request);
      const row = { id: request.postDataJSON().ids[0], system_id: currentSystem, message: text, timestamp };
      if (text === null) await route.fulfill({ status: 500, json: { error: 'stale error' } });
      else await route.fulfill({ json: { events: [row, ...extra.map(fields => ({ ...row, ...fields }))] } });
      await (await response).finished();
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    };
    const messages = () => page.locator('.proof-event-message').allTextContents();
    const visible = (name, text) => card(name).getByText(text, { exact: true }).waitFor();
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('lab');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    await page.getByText('Gateway · Lab', { exact: true }).first().click();

    const slowA = await open('A');
    await answer(await open('B'), 'Evidence B');
    await visible('B', 'Evidence B');
    assert.equal(await card('B').locator('.finding-proof-event .severity-badge').textContent(), 'Unknown');
    await answer(slowA, 'Evidence A');
    assert.deepEqual(await messages(), ['Evidence B'], 'A replaced B after reverse completion');

    const old = await open('A');
    const newer = await open('B');
    await answer(old, null);
    await answer(newer, 'Current B', [
      { system_id: other, message: 'Wrong owner' }, { id: 'unexpected', message: 'Wrong ID' },
    ]);
    await visible('B', 'Current B');
    assert.deepEqual(await messages(), ['Current B']);
    assert.deepEqual(errors, []);

    const closed = await open('A');
    await button('A', /Hide Events/).click();
    const reopened = await open('A');
    await answer(reopened, 'New A');
    await answer(closed, 'Closed A');
    assert.deepEqual(await messages(), ['New A']);

    latestA = 'event-a2';
    await page.getByTitle('Refresh findings').click();
    await answer(await waitForRequest(latestA), 'Changed references');
    await visible('A', 'Changed references');
    assert.deepEqual(await messages(), ['Changed references']);

    const oldTab = await open('B');
    await page.locator('.findings-tab').filter({ hasText: 'Resolved' }).click();
    await answer(oldTab, 'Hidden B');
    await page.locator('.findings-tab').filter({ hasText: 'Open' }).click();
    await button('B', /Show Events/).waitFor();
    assert.deepEqual(await messages(), []);

    const leaving = await open('A');
    await page.getByRole('button', { name: 'Back to systems overview' }).click();
    await page.getByText('Other lab', { exact: true }).first().click();
    await answer(await open('B'), 'Second system');
    await answer(leaving, null);
    assert.deepEqual(await messages(), ['Second system']);
    assert.deepEqual(errors, []);
    console.log('Evidence race, close, refresh, owner, tab and system checks passed');
  } finally {
    await browser.close();
    fixture.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
