// Usage from dashboard after a local build: node bench/search.cjs
// Playwright supplies Chrome via CHROME_BIN. Only the loopback fixture is reachable.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fixture = require('./fixture.cjs');

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--disable-background-networking', '--disable-component-update'],
  });
  try {
    await new Promise((resolve, reject) => fixture.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + fixture.address().port;
    const page = await browser.newPage({ serviceWorkers: 'block', locale: 'en-GB', timezoneId: 'UTC' });
    page.setDefaultTimeout(5000);
    const errors = [], calls = [];
    const cutoff = '2026-12-20T12:34:56.000Z';
    const since = '2026-11-20T12:34:56.000Z';
    const system = 'aa222222-2222-4222-a222-222222222222';
    const total = 205;
    let release;
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/v1/events/facets') return route.fulfill({ json: {
        systems: [{ id: system, name: 'Gateway' }], severities: ['error'],
        hosts: ['edge'], source_ips: ['192.0.2.1'], programs: ['worker'],
      } });
      if (url.pathname !== '/api/v1/events/search') return route.continue();
      const q = Object.fromEntries(url.searchParams);
      const serial = calls.push(q);
      const n = Number(q.page), limit = Number(q.limit), offset = (n - 1) * limit;
      const json = {
        page: n, limit, has_more: offset + limit < total,
        total: q.include_total === 'true' || q.q === 'legacy' ? total : null,
        events: Array.from({ length: Math.min(limit, total - offset) }, (_, i) => ({
          id: String(i + offset), system_id: system, system_name: 'Gateway',
          timestamp: '2026-12-20T12:00:00Z', host: 'edge', program: 'worker', severity: 'error',
          message: 'Response [' + serial + '] event ' + (offset + i + 1) + ' ' + (q.q ?? 'all'),
        })),
      };
      if (q.q !== 'legacy') json.received_through = q.received_through ?? cutoff;
      if (q.q_mode === 'contains' && !q.from && !q.to) json.applied_from = since;
      if (q.q === 'delayed') {
        // The client may abort before this reply is delivered.
        release = () => route.fulfill({ json }).catch(() => {});
        return;
      }
      return route.fulfill({ json });
    });

    const button = name => page.getByRole('button', { name, exact: true });
    const input = page.getByLabel('Search events');
    const mode = page.getByLabel('Search mode');
    const number = page.getByLabel('Page number');
    const frames = () => page.evaluate(() => new Promise(done =>
      requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const once = async (action, expected) => {
      const serial = calls.length + 1;
      await action();
      await page.locator('tr.event-row').first().filter({ hasText: 'Response [' + serial + ']' }).waitFor();
      await frames();
      assert.equal(calls.length, serial, 'A single action must issue exactly one search');
      const sent = calls.at(-1);
      for (const [key, value] of Object.entries({ limit: '100', include_total: 'false', ...expected })) {
        assert.equal(sent[key], value, 'Unexpected ' + key + ' in request ' + serial);
      }
    };
    const invalid = async message => {
      const before = calls.length;
      await button('Search').click();
      await page.getByRole('alert').filter({ hasText: message }).waitFor();
      await frames();
      assert.equal(calls.length, before, 'Invalid draft was sent');
    };
    const reset = { received_through: undefined, page: '1', sort_by: 'timestamp', sort_dir: 'desc', q: undefined, q_mode: undefined,
      system_id: undefined, from: undefined, to: undefined, host: undefined };
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('lab');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    await once(() => page.getByRole('tab', { name: 'Events', exact: true }).click(), reset);
    assert.equal(await number.count(), 0);
    assert.equal(await button('Previous').isDisabled(), true);
    await once(() => button('Next').click(), { page: '2' });
    await once(() => button('Previous').click(), { ...reset, received_through: cutoff });

    await mode.selectOption('contains');
    await input.fill('xx');
    assert.equal(await button('Next').isDisabled(), true);
    assert.equal(await button('Get exact count').isDisabled(), true);
    await invalid('at least 3');
    await input.fill('SSH');
    await once(() => input.press('Enter'), { page: '1', q: 'SSH', q_mode: 'contains', from: undefined });
    await page.getByText(/20-11-2026 12:34:56.*30-day default/).waitFor();
    const pinned = { received_through: cutoff, q: 'SSH', q_mode: 'contains', from: since };
    await once(() => button('Next').click(), { ...pinned, page: '2' });
    await once(() => button('Get exact count').click(), { ...pinned, include_total: 'true', page: '2' });
    assert.equal(await number.inputValue(), '2');
    assert.equal(await number.getAttribute('max'), '3');
    await number.fill('3');
    await once(() => number.press('Enter'), { ...pinned, page: '3' });
    assert.equal(await number.inputValue(), '3');
    assert.equal(await button('Next').isDisabled(), true);
    assert.equal(await page.locator('tr.event-row').count(), 5);
    await number.fill('1');
    await once(() => button('Go').click(), { ...pinned, page: '1' });
    await input.fill('changed');
    assert.equal(await number.isDisabled(), true);
    await button('Undo changes').click();
    assert.equal(await input.inputValue(), 'SSH');
    await once(() => page.getByTitle('Sort by host', { exact: true }).click(), { ...pinned, sort_by: 'host', page: '1' });
    await once(() => button('Clear').click(), reset);
    assert.equal(await input.inputValue(), '');
    assert.equal(await mode.inputValue(), 'fulltext');
    assert.equal(await number.count(), 0);
    assert.equal(await page.getByText(/30-day default/).count(), 0);

    await button('Filters').click();
    const from = page.getByLabel('From', { exact: true });
    const to = page.getByLabel('To', { exact: true });
    await from.fill('31-02-2026 12:00');
    await invalid('valid From');
    await from.fill('20-12-2026 12:00');
    await to.fill('19-12-2026 12:00');
    await invalid('later than');
    await to.fill('20-12-2026 13:00');
    await page.getByLabel('System', { exact: true }).selectOption(system);
    await once(() => button('Search').click(), {
      system_id: system, from: '2026-12-20T12:00:00.000Z', to: '2026-12-20T13:00:00.000Z',
    });
    await once(() => page.getByText('edge', { exact: true }).first().click(), { host: 'edge', system_id: system });
    await once(() => button('Clear').click(), reset);

    await input.fill('legacy');
    await once(() => button('Search').click(), { page: '1', q: 'legacy' });
    assert.equal(await number.getAttribute('max'), '3');
    assert.equal(await button('Get exact count').count(), 0);

    const before = calls.length;
    await input.fill('delayed');
    const pending = page.waitForRequest(r => new URL(r.url()).searchParams.get('q') === 'delayed');
    await input.press('Enter');
    await pending;
    await input.press('Enter');
    await frames();
    assert.equal(calls.length, before + 1);
    await once(() => button('Clear').click(), reset);
    await release();
    await frames();
    assert.equal(await page.getByText(/event 1 delayed/).count(), 0);
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.deepEqual(errors, []);
    console.log('Event search passed', { searches: calls.length, exactCounts: calls.filter(c => c.include_total === 'true').length });
  } finally {
    await browser.close();
    fixture.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
