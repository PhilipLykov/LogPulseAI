// From dashboard: node bench/group-pages.cjs (same-origin dist, Playwright, CHROME_BIN).
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');
const system = 'aa222222-2222-4222-a222-222222222222';
const id = i => 'ee222222-2222-4222-a222-' + String(i).padStart(12, '0');
const cursor = i => 'cursor+/=' + i;
const now = new Date().toISOString();

async function check(browser, origin, count) {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1350, height: 920 } });
  page.setDefaultTimeout(6000);
  const errors = [], writes = [], warnings = [], requests = [], previews = [];
  let mode = 'normal', delayed;
  const group = {
    group_key: 'g1', event_id: id(0), hosts: ['local'], source_ips: [], message: 'Aggregate ' + count,
    severity: 'error', program: 'service', criterion_slug: 'operational_risk', criterion_name: 'Operational Risk',
    score: .9, first_seen: now, last_seen: now, occurrence_count: count, acknowledged: false,
  };
  page.on('dialog', async d => { warnings.push(d.message()); await d.dismiss(); });
  page.on('pageerror', err => errors.push(err.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.lastCopy = text; } } });
  });
  await page.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url()), p = u.searchParams;
    if (u.origin !== origin) return route.abort();
    if (u.pathname.endsWith('/normal-behavior-templates/preview')) {
      const body = req.postDataJSON();
      previews.push(body);
      return route.fulfill({ json: { original_message: 'period-100', suggested_pattern: '^period-100$' } });
    }
    if (req.method() !== 'GET' && !u.pathname.endsWith('/auth/login')) {
      writes.push(req.method() + ' ' + u.pathname);
      return route.abort();
    }
    const tag = (p.get('window_id') ?? 'history') + (p.has('show_acknowledged') ? '-ack' : '');
    if (u.pathname.endsWith('/event-scores/grouped')) {
      return route.fulfill({ json: [{ ...group, acknowledged_count: p.has('show_acknowledged') ? 1 : 0 }] });
    }
    if (!u.pathname.endsWith('/event-scores/grouped/g1/events')) return route.continue();
    requests.push(Object.fromEntries(p));
    const after = p.get('after');
    if (after && mode === 'fail') return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    if (after && mode === 'stale') return route.fulfill({ status: 409, json: { error: 'Cursor expired' } });
    const start = after && mode !== 'repeat' ? Number(after.slice('cursor+/='.length)) + 1 : 0;
    const json = Array.from({ length: Math.min(count - start, 100) }, (_, j) => {
      const i = start + j;
      return { ...group, event_id: id(i), host: 'local', message: tag + '-' + i, timestamp: now,
        page_cursor: mode === 'legacy' ? undefined : cursor(i) };
    });
    if (after && mode === 'hold') { delayed = { route, json }; return; }
    if (after && mode === 'short') json.pop();
    return route.fulfill({ json });
  });
  const row = page.locator('.criterion-group-row').first();
  const lines = page.locator('.criterion-detail-row');
  const nav = page.locator('.criterion-detail-loading-row');
  const button = name => nav.getByRole('button', { name, exact: true });
  const next = button('Next page'), prev = button('Previous page');
  async function verify(n, tag = 'period') {
    const from = n * 100, to = Math.min(count, from + 100);
    await nav.getByText(`Page ${n + 1} · Events ${from + 1}–${to} of ${count}`, { exact: true }).waitFor();
    assert.deepEqual(await lines.locator('.criterion-message-cell').allTextContents(),
      Array.from({ length: to - from }, (_, i) => tag + '-' + (from + i)));
    assert.equal(await prev.isEnabled(), n > 0);
    assert.equal(await next.isEnabled(), to < count && mode !== 'legacy');
    assert.deepEqual(requests.at(-1), {
      ...(n ? { after: cursor(from - 1) } : {}),
      ...(!tag.startsWith('history') ? { window_id: tag.split('-')[0] } : {}),
      ...(tag.endsWith('-ack') ? { show_acknowledged: 'true' } : {}),
      min_score: '0.001', criterion_id: '6', limit: '100',
    });
  }
  try {
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('lab');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    await page.getByText('Gateway · Lab', { exact: true }).first().click();
    await page.getByText('Operational Risk', { exact: true }).first().click();
    assert.doesNotMatch(await row.getAttribute('title') ?? '', /see all/i);
    await row.click();
    await verify(0);
    const last = Math.ceil(count / 100) - 1;
    for (let n = 1; n <= last; n++) { await next.click(); await verify(n); }
    for (let n = last - 1; n >= 0; n--) { await prev.click(); await verify(n); }
    assert.equal(requests.length, 1 + 2 * last);
    if (count === 101) {
      await next.click();
      await verify(1);
      await lines.getByRole('button', { name: 'Copy', exact: true }).click();
      await page.waitForFunction(() => window.lastCopy?.includes('period-100'));
      assert.ok((await page.evaluate(() => window.lastCopy)).includes(id(100)));
      await lines.getByRole('button', { name: 'Mark OK' }).click();
      await page.locator('#mark-ok-pattern-input').waitFor();
      assert.equal(previews.length, 1);
      assert.equal(previews[0].event_id, id(100));
      assert.equal(previews[0].event_system_id, system);
      await page.locator('.mark-ok-modal').getByRole('button', { name: /^(Cancel|Close)$/ }).click();
      await verify(1);
      await row.getByRole('button', { name: 'Ack', exact: true }).click();
      await verify(1);
      const refresh = page.getByRole('button', { name: 'Refresh dashboard data' });
      const unchanged = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/event-scores/grouped'));
      const reads = requests.length;
      await refresh.click();
      await (await unchanged).finished();
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await verify(1);
      assert.equal(requests.length, reads, 'unchanged poll must keep the open page');
      group.last_seen = new Date(Date.parse(now) + 1000).toISOString();
      await refresh.click();
      await verify(0);
      mode = 'hold';
      await next.click();
      await nav.getByText(/Loading event page 2/).waitFor();
      await page.getByLabel('Scored event period').selectOption('peak');
      await lines.first().waitFor({ state: 'detached' });
      await row.click();
      await verify(0, 'peak');
      assert.ok(delayed);
      const old = page.waitForResponse(r => r.request() === delayed.route.request());
      await delayed.route.fulfill({ json: delayed.json });
      await (await old).finished();
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await verify(0, 'peak');
      mode = 'normal';
      await next.click();
      await verify(1, 'peak');
      await page.getByLabel('Include acknowledged').check();
      await lines.first().waitFor({ state: 'detached' });
      await row.click();
      await verify(0, 'peak-ack');
      await next.click();
      await verify(1, 'peak-ack');
      await row.getByRole('button', { name: 'Reopen (1)' }).click();
      await verify(1, 'peak-ack');
      assert.equal(warnings.length, 2);
      for (const warning of warnings) assert.match(warning, /all matching events.*Gateway · Lab.*all criteria[\s\S]*outside.*page.*period.*criterion/i);
      await page.getByLabel('Scored event period').selectOption('history');
      await lines.first().waitFor({ state: 'detached' });
      await row.click();
      await verify(0, 'history-ack');
      await next.click();
      await verify(1, 'history-ack');
    }
    if (count === 254) {
      await row.click();
      mode = 'legacy';
      await row.click();
      await verify(0);
      await nav.getByText(/did not provide a next page/).waitFor();
      const baseline = requests.length;
      for (const state of ['fail', 'stale', 'repeat', 'short']) {
        await row.click();
        mode = state;
        await row.click();
        await verify(0);
        await next.click();
        await nav.getByRole('alert').waitFor();
        assert.match(await nav.textContent(), state === 'fail' ? /Could not load/ : /changed or the page expired/);
        assert.equal(await lines.count(), 0);
        assert.equal(await next.count(), 0);
        mode = 'normal';
        await button('Refresh groups').click();
        await verify(0);
      }
      assert.equal(requests.length, baseline + 12);
    }
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    console.log('PASS grouped events', count, 'GETs', requests.length);
  } finally { await page.close(); }
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--disable-background-networking', '--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  try {
    await new Promise((ok, fail) => fixture.once('error', fail).listen(0, '127.0.0.1', ok));
    for (const count of [101, 254, 501]) await check(browser, 'http://127.0.0.1:' + fixture.address().port, count);
  } finally { await browser.close(); fixture.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
