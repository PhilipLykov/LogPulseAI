// Isolated UI regression suite. Requests are limited to the loopback fixture.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const help = [
  'Run from dashboard with Playwright available and CHROME_BIN set if needed.',
  'Use a build with an empty VITE_API_URL so API requests stay on the fixture.',
  '  node bench/source-race.cjs                    (defaults to dashboard/dist)',
  '  node bench/source-race.cjs <build-directory>  (custom Vite output)',
].join('\n');
if (['--help', '-h'].includes(process.argv[2])) {
  console.log(help);
  process.exit(0);
}
const root = path.resolve(process.argv[2] ?? path.join(__dirname, '..', 'dist'));
if (!fs.existsSync(path.join(root, 'index.html'))) {
  console.error('Missing dashboard build at ' + root + '\n' + help);
  process.exit(1);
}
const { chromium } = require('playwright');
const server = http.createServer((req, res) => {
  const file = req.url === '/' ? 'index.html' : req.url.slice(1);
  if (!/^(index\.html|assets\/[\w.-]+\.(js|css))$/.test(file)) return res.writeHead(404).end();
  const types = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
  res.setHeader('Content-Type', types[file.split('.').pop()] + '; charset=utf-8');
  res.end(fs.readFileSync(path.join(root, file)));
});

async function check(browser, origin, name, run) {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1280, height: 840 } });
  const errors = [], writes = [], release = [];
  const systems = ['A', 'B'].map(id => ({ id, name: 'System ' + id, event_source: 'postgresql', retention_days: 30 }));
  const sources = ['first', 'second'].map((id, priority) => ({
    id, priority, system_id: 'A', label: 'Rule ' + id, selector: { host: '^' + id + '$' }, parse_profile: null,
  }));
  const gate = () => {
    let open;
    const wait = new Promise(resolve => { open = resolve; });
    release.push(open);
    return { wait, open };
  };
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const settings = async () => {
    await page.getByRole('tab', { name: 'Settings' }).click();
    await page.getByRole('option', { name: 'System A' }).click();
    await page.getByText('Rule first', { exact: true }).waitFor();
  };
  const edit = label => page.getByRole('row').filter({ hasText: label }).getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog');
  const pattern = page.getByLabel('Pattern for group 1 rule 1');
  const label = page.locator('#source-label');
  const controls = {};
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(3500);
  try {
    await page.route('**/*', async r => {
      const req = r.request(), u = new URL(req.url());
      if (u.origin !== origin) return r.abort();
      if (!u.pathname.startsWith('/api/v1/')) return r.continue();
      const k = u.pathname.slice(8);
      const send = (json, status = 200) => r.fulfill({ json, status });
      if (k === 'auth/login' || k === 'auth/me') return send({
        token: 'test', user: { id: 'admin', username: 'admin', role: 'administrator', permissions: [] },
      });
      if (k === 'systems') return send(systems);
      if (k === 'sources' && req.method() === 'GET') return send(sources.filter(s => s.system_id === u.searchParams.get('system_id')).map(s => ({version:'v1', ...s})));
      if (k === 'elasticsearch/connections') return send([{ id: 'lab', name: 'Lab', url: 'http://example.invalid' }]);
      if (k === 'discovery/suggestions/count') return send({ count: 0 });
      if (['POST', 'PUT'].includes(req.method())) {
        const body = req.postDataJSON();
        writes.push({ key: k, body });
        if (controls.delay) await controls.delay.wait;
        if (controls.conflict) return send({ error: 'This system has local log sources. Keep PostgreSQL and create a separate system for Elasticsearch.' }, 409);
        if (k === 'sources') {
          const source = { ...body, id: controls.createdId ?? 'new', version:'v1' };
          sources.push(source);
          return send(source, 201);
        }
        const [type, id] = k.split('/');
        const row = (type === 'systems' ? systems : sources).find(x => x.id === id);
        if (type === 'sources' && row) {
          assert.equal(body.expected_version,row.version ?? 'v1');
          row.version = 'v' + (writes.length + 1);
        }
        return row ? send(Object.assign(row, body)) : send({ error: 'Record not found' }, 404);
      }
      return send([]);
    });
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('admin');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    await settings();
    await run({ page, click, dialog, edit, settings, label, pattern, writes, controls, gate, sources, systems });
    assert.deepEqual(errors, []);
    console.log('PASS', name);
  } catch (e) {
    console.error('FAIL', name, e.message);
    process.exitCode = 1;
  } finally {
    release.forEach(open => open());
    await page.close();
  }
}

// Only real keyboard events. If a background control becomes focusable,
// exercise the original failure by activating it before saving the draft.
async function tryBackgroundAction(page, selector) {
  for (let n = 0; n < 14; n++) {
    await page.keyboard.press('Shift+Tab');
    if (await page.locator(selector + ':focus').count()) {
      await page.keyboard.press('Enter');
      return true;
    }
  }
  return false;
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  try {
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
    const origin = 'http://127.0.0.1:' + server.address().port;
    await check(browser, origin, 'global priority and UUID order survive creation, editing and reload',
      async ({ page, click, edit, settings, dialog, label, pattern, sources, controls }) => {
        const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
        const rule = (n, label, priority, host) => ({ id: uuid(n), system_id: 'A', label, priority, selector: { host } });
        // Deliberately reverse both the API's tie order and the alphabetical order.
        sources.splice(0, sources.length,
          rule(3, 'Alpha', 50, '^router$'), rule(1, 'Zulu', 50, '.*'),
          rule(9, 'Rule first', 5, '^firewall$'), rule(0, 'Fallback', 100, '.*'));
        const table = page.getByRole('table', { name: 'Log sources' });
        const order = async expected => assert.deepEqual(await table.locator('tbody td:first-child').allTextContents(), expected);
        await page.reload(); await settings();
        await order(['Rule first', 'Zulu', 'Alpha', 'Fallback']);
        await page.getByText(/across all PostgreSQL systems/i).first().waitFor();
        await page.getByText(/ties.*source ID/i).first().waitFor();
        await page.getByText('How selectors work').click();
        await page.getByText(/catch-all.*priority 0/i).first().waitFor();
        controls.createdId = uuid(2);
        await click('+ Add Source');
        await label.fill('Middle'); await pattern.fill('storage');
        await page.locator('#source-priority').fill('50');
        await click('Save'); await dialog.waitFor({ state: 'detached' });
        await order(['Rule first', 'Zulu', 'Middle', 'Alpha', 'Fallback']);
        await edit('Alpha'); await label.fill('Aardvark');
        await click('Save'); await dialog.waitFor({ state: 'detached' });
        const expected = ['Rule first', 'Zulu', 'Middle', 'Aardvark', 'Fallback'];
        await order(expected);
        await page.reload(); await settings();
        await order(expected);
      });
    await check(browser, origin, 'editing the first rule never submits its selector to the second rule',
      async ({ page, click, edit, label, writes, sources, dialog }) => {
        await edit('Rule first');
        await label.fill('Edited first');
        const escaped = await tryBackgroundAction(page, 'tbody tr:last-child button:first-child');
        await click('Save');
        await dialog.waitFor({ state: 'detached' });
        assert.equal(writes[0].body.label, 'Edited first');
        assert.equal(writes[0].body.selector.host, '^first$');
        assert.deepEqual(writes.map(w => w.key), ['sources/first']);
        assert.equal(escaped, false);
        assert.equal(sources[1].selector.host, '^second$');
        await page.reload();
        await page.getByRole('tab', { name: 'Settings' }).click();
        await page.getByRole('option', { name: 'System A' }).click();
        await edit('Edited first');
        assert.equal(await label.inputValue(), 'Edited first');
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
      });
    await check(browser, origin, 'editing system A never applies its configuration to B',
      async ({ page, click, dialog, writes }) => {
        await page.locator('.settings-system-actions button').first().click();
        await page.locator('#system-name').fill('Edited A');
        const escaped = await tryBackgroundAction(page, '.settings-system-list li:last-child');
        if (escaped) {
          await page.keyboard.press('Tab');
          assert.equal(await page.locator('.settings-system-actions button:first-child:focus').count(), 1);
          await page.keyboard.press('Enter');
        }
        await click('Save'); await dialog.waitFor({ state: 'detached' });
        assert.equal(writes[0].body.name, 'Edited A');
        assert.deepEqual(writes.map(w => w.key), ['systems/A']);
        assert.equal(escaped, false);
      });
    await check(browser, origin, 'slow create preserves one submitted draft across reload',
      async ({ page, click, dialog, gate, controls, label, pattern, writes, settings, edit }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await click('+ Add Source');
        assert.equal(await dialog.evaluate(el => el.getBoundingClientRect().width <= innerWidth), true);
        const description = dialog.locator('#source-description');
        const context = 'Port 24 serves the whole site. '.padEnd(1999, 'x') + '🔌';
        await description.fill(context + 'y');
        await label.fill('Router');
        await page.getByLabel('Field for group 1 rule 1').selectOption('source_ip');
        await pattern.fill('192.0.2.7');
        await click('Save');
        await dialog.getByRole('alert').filter({ hasText: '2000 characters' }).waitFor();
        assert.equal(await description.inputValue(), context + 'y');
        assert.equal(writes.length, 0);
        assert.equal(await dialog.locator('.modal-content').evaluate(el => el.scrollWidth <= el.clientWidth), true);
        await description.fill(context);
        controls.delay = gate();
        const sent = page.waitForRequest('**/api/v1/sources');
        await click('Save'); await sent;
        assert.equal(await description.isEditable(), false);
        const editable = await pattern.isEditable();
        if (editable) await pattern.fill('192.0.2.8');
        await page.keyboard.press('Escape');
        assert.equal(await dialog.isVisible(), true);
        controls.delay.open();
        await dialog.waitFor({ state: 'detached' });
        assert.equal(writes.length, 1);
        assert.equal(writes[0].body.description, context);
        await page.reload(); await settings(); await edit('Router');
        assert.equal(await description.inputValue(), context);
        assert.equal(await pattern.inputValue(), '^192\\.0\\.2\\.7$');
        assert.equal(editable, false, 'address edits accepted after Save were silently discarded');
      });
    await check(browser, origin, 'late parse profiles and a deleted source cannot redirect a draft',
      async ({ page, gate, edit, click, label, dialog, sources, writes }) => {
        const old = gate(), url = origin + '/api/v1/parse-profiles';
        let attempts = 0;
        await page.route(url, async r => {
          const id = ++attempts === 1 ? 'old' : 'active';
          if (id === 'old') await old.wait;
          await r.fulfill({ json: [{ id, label: id, category: 'network', description: id,
            extracted_fields: [], under_the_hood: [], result_changes: [], multiline_mode: 'none' }] });
        });
        const request = page.waitForRequest(url);
        await edit('Rule first');
        const previous = await request;
        await click('Cancel');
        await edit('Rule second');
        await page.locator('#source-parse-profile').selectOption('active');
        old.open();
        await (await previous.response()).finished();
        await label.fill('Keep my edit');
        sources.pop(); // concurrent deletion on the isolated fixture
        await click('Save');
        await dialog.getByRole('alert').filter({ hasText: 'Record not found' }).waitFor();
        assert.equal(await label.inputValue(), 'Keep my edit');
        assert.equal(await label.isEditable(), true);
        assert.deepEqual(writes.map(w => [w.key, w.body.parse_profile]), [['sources/second', 'active']]);
        await click('Cancel');
      });
    await check(browser, origin, 'a late connection catalog cannot replace the current selection',
      async ({ page, gate, click, dialog, writes }) => {
        const old = gate(), url = origin + '/api/v1/elasticsearch/connections';
        let attempt = 0;
        await page.route(url, async r => {
          const id = ++attempt === 1 ? 'old' : 'fresh';
          if (id === 'old') await old.wait;
          await r.fulfill({ json: [{ id, name: id, url: 'http://example.invalid' }] });
        });
        await page.getByRole('option', { name: 'System B' }).click();
        await page.getByText('No log sources configured for this system.').waitFor();
        await page.locator('.settings-system-actions button').first().click();
        const starting = page.waitForRequest(url);
        await page.getByRole('radio', { name: /Elasticsearch/ }).check();
        const previous = await starting;
        await page.getByRole('radio', { name: /PostgreSQL/ }).check();
        await page.getByRole('radio', { name: /Elasticsearch/ }).check();
        await page.locator('#es-connection').selectOption('fresh');
        await page.locator('#es-index-pattern').fill('test-*');
        old.open();
        await (await previous.response()).finished();
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
        const visible = await page.locator('#es-connection').inputValue();
        await click('Save'); await dialog.waitFor({ state: 'detached' });
        assert.equal(writes[0].body.es_connection_id, 'fresh');
        assert.equal(visible, writes[0].body.es_connection_id, 'the visible connection differs from what was submitted');
      });
    await check(browser, origin, 'a denied catalog keeps the saved connection visible and intact',
      async ({ page, systems, click, dialog, settings, writes }) => {
        Object.assign(systems[1], { event_source: 'elasticsearch', es_connection_id: 'saved',
          es_config: { index_pattern: 'lab-*' } });
        await page.route(origin + '/api/v1/elasticsearch/connections',
          r => r.fulfill({ status: 403, json: { error: 'Missing catalog permission' } }));
        await page.reload(); await settings();
        await page.getByRole('option', { name: 'System B' }).click();
        await page.locator('.settings-system-actions button').first().click();
        await dialog.getByText('Saving keeps the existing connection (saved).', { exact: false }).waitFor();
        await page.locator('#system-description').fill('Updated description');
        await click('Save'); await dialog.waitFor({ state: 'detached' });
        assert.equal(writes[0].body.es_connection_id, 'saved');
        assert.equal(writes[0].body.es_config.index_pattern, 'lab-*');
      });
    await check(browser, origin, '409 keeps the draft and allows correction without duplicate saves',
      async ({ page, click, dialog, controls, writes }) => {
        await page.getByRole('option', { name: 'System B' }).click();
        await page.getByText('No log sources configured for this system.').waitFor();
        await page.locator('.settings-system-actions button').first().click();
        await page.locator('#system-description').fill('Keep draft');
        await page.getByRole('radio', { name: /Elasticsearch/ }).check();
        await page.locator('#es-connection').selectOption('lab');
        await page.locator('#es-index-pattern').fill('test-*');
        controls.conflict = true;
        await click('Save'); await dialog.getByRole('alert').waitFor();
        assert.equal(await page.locator('#system-description').inputValue(), 'Keep draft');
        controls.conflict = false;
        await page.getByRole('radio', { name: /PostgreSQL/ }).check();
        await click('Save'); await dialog.waitFor({ state: 'detached' });
        assert.deepEqual(writes.map(w => [w.key, w.body.event_source]), [['systems/B', 'elasticsearch'], ['systems/B', 'postgresql']]);
      });
  } finally {
    await browser.close();
    server.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
