// Run from dashboard with a same-origin build (VITE_API_URL=''), Playwright
// and CHROME_BIN. Each case gets a fresh browser context and synthetic data.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');
const system = 'aa222222-2222-4222-a222-222222222222';
const groups = ['first', 'second'].map((key, i) => ({
  group_key: key, event_id: 'event-' + key, message: key + ' sample', hosts: [key + '-host'],
  program: key + '-agent', severity: 'error', source_ips: [], score: 0.5 - i * 0.1, occurrence_count: 1,
  first_seen: new Date().toISOString(), last_seen: new Date().toISOString(), acknowledged: false,
}));

async function check(browser, origin, name, run, multi = false, permissions, severity) {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1300, height: 900 } });
  const writes = [], errors = [];
  const api = origin + '/api/v1/normal-behavior-templates';
  const preview = api + '/preview';
  const dialog = page.locator('.mark-ok-modal');
  const cancel = dialog.getByRole('button', { name: /^(Cancel|Close)$/i });
  const pattern = page.locator('#mark-ok-pattern-input');
  const host = page.locator('#mark-ok-host-input');
  const program = page.locator('#mark-ok-program-input');
  const mark = i => page.getByRole('row').filter({ hasText: groups[i].message })
    .getByRole('button', { name: 'Mark OK', exact: true });
  const open = async i => {
    await mark(i).click();
    await dialog.getByText(groups[i].message, { exact: true }).waitFor();
  };
  const draft = async () => Promise.all([pattern, host, program].map(field => field.inputValue()));
  const save = async () => {
    const received = page.waitForResponse(r => r.url() === api && r.request().method() === 'POST');
    await dialog.getByRole('button', { name: /Confirm.*Mark as Normal/i }).click();
    await received;
    await page.waitForFunction(() => !document.querySelector('.mark-ok-modal') ||
      document.querySelector('.mark-ok-modal .success-msg'));
  };
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const controls = { holdFirst: false, holdWrite: false, stale: false, release,
    rules: [], ruleReads: 0, systemReads: 0, edits: [], deletes: [], checks: [] };
  page.setDefaultTimeout(3500);
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.route('**/*', async r => {
      const req = r.request(), u = new URL(req.url());
      if (u.origin !== origin) return r.abort();
      if (u.pathname === '/api/attention/config' && controls.policy) {
        if (controls.policy === 'invalid') return r.fulfill({ json: { policies: [] } });
        return r.fulfill({ json: { version: 'a'.repeat(64), policies: [], dependencies: [] } });
      }
      if (permissions && /\/auth\/(?:login|me)$/.test(u.pathname)) {
        const data = await (await r.fetch()).json();
        return r.fulfill({ json: { ...data, user: { ...data.user, role: 'operator', permissions } } });
      }
      if (u.pathname === '/api/v1/systems') controls.systemReads++;
      if (req.url().split('?')[0] === api && req.method() === 'GET') {
        controls.ruleReads++;
        return r.fulfill({ json: controls.rules });
      }
      if (req.url().startsWith(api + '/') && req.method() === 'DELETE') {
        controls.deletes.push({ params: Object.fromEntries(u.searchParams), body: req.postData() });
        if (controls.staleDelete) return r.fulfill({status:409,json:{code:'stale_version',error:'Stale'}});
        return r.fulfill({status:204});
      }
      if (req.url().startsWith(api + '/') && req.method() === 'PUT') {
        const row = controls.rules.find(rule => req.url() === api + '/' + rule.id);
        if (!row) return r.fulfill({ status: 404, json: { error: 'Unknown rule' } });
        const changes = req.postDataJSON();
        controls.edits.push(changes);
        if (controls.holdWrite) await delayed;
        if (controls.unavailable) return r.fulfill({status:503,json:{error:'Unavailable'}});
        if (changes.expected_version !== row.version) return r.fulfill({status:409,json:{code:'stale_version',error:'Stale'}});
        if (controls.checkMismatch && !changes.confirm_sample_mismatch)
          return r.fulfill({status:409,json:{code:'sample_mismatch',error:'Sample mismatch'}});
        if (controls.duplicate) return r.fulfill({status:409,json:{code:'duplicate_rule',error:'Rule conflict'}});
        Object.assign(row, changes, { version: row.version ? 'next+' + controls.edits.length + '&test' : undefined });
        return r.fulfill({ json: row });
      }
      if (u.pathname.endsWith('/event-scores/grouped')) return r.fulfill({ json: multi
        ? [{ ...groups[0], criterion_slug:'operational_risk', hosts:['alpha','zulu'], occurrence_count:2 },groups[1]]
        : severity ? [{ ...groups[0], severity }, groups[1]] : groups });
      if (u.pathname.endsWith('/event-scores/grouped/first/events')) {
        return r.fulfill({ json: [{ ...groups[0], host:'zulu',
          event_id:controls.stale ? 'changed' : groups[0].event_id }] });
      }
      if (req.url() === api + '/impact') {
        controls.checks.push(req.postDataJSON());
        const t = Date.now();
        return r.fulfill({ json: { from:new Date(t-86400000).toISOString(),to:new Date(t).toISOString(),
          examined:12,matched:4,error_plus:2,systems:1,truncated:false,external:false } });
      }
      if (req.url() === preview) {
        const body = req.postDataJSON();
        const g = groups.find(x => x.message === body.message || x.event_id === body.event_id);
        if (!g) return r.fulfill({ status: 400, json: { error: 'Unexpected event' } });
        if (g === groups[0] && controls.holdFirst) await delayed;
        return r.fulfill({ json: {
          original_message: g.message, host: body.host, program: g.program,
          suggested_pattern: '^' + g.message + '$', suggested_host_pattern: '^' + body.host + '$',
          suggested_program_pattern: '^' + g.program + '$',
        } });
      }
      if (req.url() === api && req.method() === 'POST') {
        const body = req.postDataJSON();
        writes.push(body);
        if (controls.lost) return r.abort('failed');
        if (controls.duplicate) return r.fulfill({status:409,json:{code:'duplicate_rule',error:'Rule conflict'}});
        if (controls.holdWrite) await delayed;
        return r.fulfill({ status: 201, json: { ...body, id: 'ef987654-2222-4222-a222-222222222222',
          attention_mode: controls.policy === 'missing' ? null : body.attention_policy?.mode ?? null,
          enabled: true, pattern_regex: body.pattern } });
      }
      return r.continue();
    });
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('lab');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    await page.getByText('Gateway · Lab', { exact: true }).first().click();
    await page.getByText('Operational Risk', { exact: true }).first().click();
    if (!permissions || permissions.includes('events:view')) await mark(1).waitFor();
    else await page.getByRole('row').filter({ hasText: groups[1].message }).waitFor();
    await run({ page, dialog, cancel, mark, open, pattern, host, program, draft, save, writes, preview, controls });
    assert.deepEqual(errors, []);
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name, err.message);
    process.exitCode = 1;
  } finally {
    release();
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  try {
    await new Promise((ok, fail) => fixture.once('error', fail).listen(0, '127.0.0.1', ok));
    const origin = 'http://127.0.0.1:' + fixture.address().port;
    await check(browser, origin, 'atomic rule creation defaults to scored events and validates repeat thresholds',
      async ({ open, dialog, writes, controls }) => {
        controls.policy = 'current';
        await open(0);
        const mode = dialog.locator('.attention-edit select');
        assert.equal(await mode.inputValue(), 'expected');
        await mode.selectOption('ignore');
        assert.ok(await dialog.getByRole('button', { name: 'Confirm exclusion' }).isDisabled());
        await mode.selectOption('repeat');
        const count = dialog.getByLabel('Occurrences', { exact: true });
        const create = dialog.getByRole('button', { name: 'Create rule' });
        await count.fill('1');
        assert.ok(await create.isDisabled());
        await count.fill('5');
        await dialog.getByLabel('Within (seconds)').fill('900');
        await create.click();
        await dialog.locator('.success-msg').waitFor();
        assert.deepEqual(writes.map(w => w.attention_policy), [{ mode: 'repeat', repeat_count: 5, repeat_seconds: 900 }]);
      });
    await check(browser, origin, 'full exclusion remains an explicit choice on mobile',
      async ({ page, open, dialog, writes, controls }) => {
        controls.policy = 'current';
        await open(0);
        const mode = dialog.locator('.attention-edit select');
        await mode.selectOption('ignore');
        await page.setViewportSize({ width: 390, height: 700 });
        await dialog.getByLabel(/matching critical events may be skipped/i).check();
        assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await dialog.getByRole('button', { name: 'Confirm exclusion' }).click();
        await dialog.locator('.success-msg').waitFor();
        assert.equal(writes.length, 1);
        assert.equal(Object.hasOwn(writes[0], 'attention_policy'), false);
      });
    await check(browser, origin, 'unconfirmed mode prevents silent fallback and duplicate retry',
      async ({ open, dialog, writes, controls }) => {
        controls.policy = 'missing';
        await open(0);
        const mode = dialog.locator('.attention-edit select');
        await mode.selectOption('transient');
        await dialog.getByLabel('Grace period (seconds)').fill('45');
        const create = dialog.getByRole('button', { name: 'Create rule' });
        await create.click();
        await dialog.getByText(/selected handling mode was not confirmed/i).waitFor();
        assert.equal(await dialog.locator('.success-msg').count(), 0);
        assert.ok(await create.isDisabled());
        assert.deepEqual(writes.map(w => w.attention_policy), [{ mode: 'transient', grace_seconds: 45 }]);
      });
    await check(browser, origin, 'malformed handling config blocks creation instead of assuming legacy support',
      async ({ open, dialog, writes, controls }) => {
        controls.policy = 'invalid';
        await open(0);
        await dialog.getByText(/could not preview this event or verify incident handling/i).waitFor();
        assert.equal(await dialog.locator('.attention-edit').count(), 0);
        assert.equal(writes.length, 0);
      });
    await check(browser, origin, 'exact suggestion, broad manual pattern, severity and rule ID',
      async ({ open, dialog, pattern, save, writes }) => {
        await open(0);
        await pattern.waitFor();
        const scope = await dialog.locator('#mark-ok-scope').innerText();
        assert.match(scope, /Gateway · Lab/);
        assert.match(scope, /severity/);
        assert.match(scope, /will not score events already skipped/);
        const hint = dialog.locator('#mark-ok-match');
        assert.match(await hint.innerText(), /Exact message/);
        await pattern.fill('^first .*$');
        assert.match(await hint.innerText(), /may match other messages/);
        await save();
        assert.match(await dialog.locator('.success-msg').innerText(), /ef987654/);
        assert.deepEqual(writes.map(w => w.pattern), ['^first .*$']);
        assert.equal(writes[0].pattern_format, 'regex');
        assert.equal(writes[0].attention_policy, undefined);
        assert.equal(await dialog.locator('.attention-edit').count(), 0);
      });
    await check(browser, origin, 'critical example requires explicit confirmation even without a history check',
      async ({ page, dialog, open, pattern, save, writes, controls }) => {
        const warnings = [];
        let allow = false;
        page.on('dialog', async d => {
          warnings.push(d.message());
          if (allow) await d.accept(); else await d.dismiss();
        });
        await open(0);
        await pattern.waitFor();
        await dialog.getByText('critical', { exact:true }).waitFor();
        await dialog.getByRole('button', {name:/Confirm.*Mark as Normal/i}).click();
        assert.equal(warnings.length,1);
        assert.match(warnings[0],/Gateway · Lab/);
        assert.match(warnings[0],/selected event is critical/);
        assert.deepEqual(writes,[]);
        assert.equal(await pattern.inputValue(),'^first sample$');
        allow = true;
        await save();
        assert.equal(warnings.length,2);
        assert.equal(writes.length,1);
        assert.deepEqual(controls.checks,[]);
      }, false, undefined, 'critical');
    await check(browser, origin, 'history warning follows the visible draft and does not follow a filter change',
      async ({ page, dialog, open, pattern, host, save, writes, controls }) => {
        const warnings = [];
        page.on('dialog', async d => { warnings.push(d.message()); await d.dismiss(); });
        await open(0);
        await pattern.waitFor();
        await dialog.getByRole('button',{name:'Check history'}).click();
        await dialog.getByText('4 of 12 matched').waitFor();
        await dialog.getByRole('button',{name:/Confirm.*Mark as Normal/i}).click();
        assert.equal(warnings.length,1);
        assert.match(warnings[0],/2 events at error severity/);
        assert.deepEqual(writes,[]);
        await host.fill('');
        assert.equal(await dialog.getByText('4 of 12 matched').count(),0);
        await save();
        assert.equal(warnings.length,1);
        assert.equal(writes.length,1);
        assert.equal(writes[0].host_pattern,null);
        assert.equal(controls.checks.length,1);
      });
    await check(browser, origin, 'history risk on a saved rule protects activation and edits, not deactivation',
      async ({ page, controls }) => {
        controls.rules = [{ id: '31245678-2222-4222-a222-222222222222', version:'v1', enabled:false, system_id:null,
          pattern:'^ok$', pattern_regex:'^ok$', original_message:'ok', host_pattern:null, program_pattern:null,
          created_at:new Date().toISOString(), created_by:'lab' }];
        const warnings = [];
        let allow = false;
        page.on('dialog', async d => {
          warnings.push(d.message());
          if (allow) await d.accept(); else await d.dismiss();
        });
        await page.getByRole('tab', { name:'Settings', exact:true }).click();
        await page.getByRole('tab', { name:'Normal Behavior' }).click();
        const row = page.getByRole('row').filter({ hasText: '31245678' });
        const toggle = row.getByRole('checkbox');
        const button = name => row.getByRole('button',{name,exact:true});
        const inspect = async () => {
          await button('Check history').click();
          await row.getByText('4 of 12 matched').waitFor();
        };
        await inspect();
        await toggle.click();
        assert.equal(warnings.length,1);
        assert.match(warnings[0],/all systems/);
        assert.match(warnings[0],/2 events at error severity/);
        assert.deepEqual(controls.edits,[]);
        assert.equal(await toggle.isChecked(),false);
        allow = true;
        await toggle.click();
        await button('Edit').click();
        assert.equal(warnings.length,2);
        assert.deepEqual(controls.edits,[{enabled:true,expected_version:'v1'}]);
        await row.getByLabel('Message pattern').fill('^ok.*$');
        await inspect();
        allow = false;
        await button('Save').click();
        assert.equal(warnings.length,3);
        assert.equal(controls.edits.length,1);
        await button('Cancel').click();
        await inspect();
        await toggle.click();
        await row.getByText('4 of 12 matched').waitFor({state:'detached'});
        await button('Check history').waitFor();
        assert.equal(warnings.length,3);
        assert.deepEqual(controls.edits[1],{enabled:false,expected_version:'next+1&test'});
      });
    await check(browser, origin, 'empty alternatives cannot cover all messages, hosts or programs',
      async ({ page, dialog, open, pattern, host, program, writes, controls, cancel }) => {
        await open(0);
        await pattern.waitFor();
        const confirm = dialog.getByRole('button', { name: /Confirm.*Mark as Normal/i });
        const hint = dialog.locator('#mark-ok-match');
        for (const field of [pattern, host, program]) {
          const initial = await field.inputValue();
          for (const value of ['^', '$', '^other$|', '|other', 'a||b', '^|x', 'x|$', '^literal\\||']) {
            await field.fill(value);
            assert.match(await hint.innerText(), /empty alternative/);
            assert.ok(await confirm.isDisabled());
          }
          await field.fill(initial);
        }
        assert.deepEqual(writes, []);
        for (const value of ['^first sample$|^test\\|$', '^first sample$|^[|]$', '^first(?: sample|)$', '^$|^first sample$']) {
          await pattern.fill(value);
          await hint.getByText(/Matches this example/).waitFor();
          assert.ok(await confirm.isEnabled());
        }
        await cancel.click();
        controls.rules = [{ id: 'ad912023-2222-4222-a222-222222222222', version: 'v1', enabled: true, system_id: null,
          pattern: '^ok$', pattern_regex: '^ok$', original_message: 'ok', host_pattern: null, program_pattern: null,
          created_at: new Date().toISOString(), created_by: 'lab' }];
        await page.getByRole('tab', { name: 'Settings', exact: true }).click();
        await page.getByRole('tab', { name: 'Normal Behavior' }).click();
        const row = page.getByRole('row').filter({ hasText: 'ad912023' });
        await row.getByRole('button', { name: 'Edit' }).click();
        await row.getByLabel('Message pattern').fill('^ok$|');
        await row.getByText(/empty alternative/).waitFor();
        assert.ok(await row.getByRole('button', { name: 'Save', exact: true }).isDisabled());
        assert.deepEqual(controls.edits, []);
        await row.getByLabel('Message pattern').fill('^ok$|^valid$');
        await row.getByRole('button', { name: 'Save', exact: true }).click();
        await row.getByRole('button', { name: 'Edit' }).waitFor();
        assert.equal(controls.edits.length, 1);
      });
    await check(browser, origin, 'validate drafts, lost creation and explicit duplicate without guessing success',
      async ({ open, dialog, pattern, host, writes, controls }) => {
        await open(0);
        await pattern.waitFor();
        const confirm = dialog.getByRole('button', { name: /Confirm.*Mark as Normal/i });
        await pattern.fill('^other$');
        const hint = dialog.locator('#mark-ok-match');
        assert.match(await hint.innerText(), /does not match/);
        assert.doesNotMatch(await hint.innerText(), /Exact message/);
        assert.equal(await confirm.isDisabled(), true);
        await pattern.fill('[');
        await hint.getByText(/invalid/).waitFor();
        assert.equal(await confirm.isDisabled(), true);
        await pattern.fill('first .*');
        await host.fill('^other$');
        assert.equal(await confirm.isDisabled(), true);
        await host.fill('^first-host$');
        controls.lost = true;
        await confirm.click();
        await dialog.getByText(/Could not confirm/).waitFor();
        controls.lost = false;
        controls.duplicate = true;
        await confirm.click();
        await dialog.getByText(/active rule already exists/).waitFor();
        assert.equal(await dialog.locator('.success-msg').count(), 0);
        assert.equal(await pattern.inputValue(), 'first .*');
        assert.deepEqual(writes.map(w => w.pattern_format), ['regex', 'regex']);
      });
    await check(browser, origin, 'edit mismatch requires a second explicit action on the same draft',
      async ({ page, controls }) => {
        controls.checkMismatch = true;
        controls.rules = [{ id: 'ae218023-2222-4222-a222-222222222222', version: 'v1', enabled: true, system_id: system,
          pattern: '^ok$', pattern_regex: '^ok$', original_message: 'ok', host_pattern: null, program_pattern: null,
          created_at: new Date().toISOString(), created_by: 'lab' }];
        await page.getByRole('tab', { name: 'Settings', exact: true }).click();
        await page.getByRole('tab', { name: 'Normal Behavior' }).click();
        const row = page.getByRole('row').filter({ hasText: 'ae218023' });
        const button = name => row.getByRole('button', { name, exact: true });
        await button('Edit').click();
        await row.getByLabel('Message pattern').fill('^other$');
        await button('Save').click();
        await button('Save despite mismatch').waitFor();
        assert.deepEqual(controls.edits, [{ pattern: '^other$', pattern_format: 'regex', expected_version: 'v1' }]);
        await row.getByLabel('Message pattern').fill('^different$');
        assert.equal(await button('Save despite mismatch').count(), 0);
        await button('Save').click();
        await button('Save despite mismatch').click();
        await button('Edit').waitFor();
        assert.equal(controls.edits.length, 3);
        assert.equal(controls.edits[1].confirm_sample_mismatch, undefined);
        assert.deepEqual(controls.edits[2], { ...controls.edits[1], confirm_sample_mismatch: true });
      });
    await check(browser, origin, 'legacy broad masks can be inspected and disabled, never silently changed',
      async ({ page, controls }) => {
        controls.rules = [{ id: 'ad112234-2222-4222-a222-222222222222', version:'v1', enabled:true, system_id:null,
          pattern:'^ok$', pattern_regex:'^ok$', original_message:'ok', host_pattern:'^gateway$|', program_pattern:null,
          created_at:new Date().toISOString(), created_by:'lab' }];
        await page.getByRole('tab', { name:'Settings', exact:true }).click();
        await page.getByRole('tab', { name:'Normal Behavior' }).click();
        const row = page.getByRole('row').filter({ hasText:'ad112234' });
        const toggle = row.getByRole('checkbox');
        await row.getByText(/Host pattern has an empty alternative/).waitFor();
        assert.equal(await toggle.isChecked(), true);
        assert.deepEqual(controls.edits, []);
        await toggle.click();
        await row.getByText(/Edit before enabling/).waitFor();
        assert.equal(await toggle.isDisabled(), true);
        await row.getByRole('button', {name:'Edit'}).click();
        await row.getByLabel('Host pattern').fill('^gateway$');
        await row.getByRole('button', {name:'Save', exact:true}).click();
        await row.getByRole('button', {name:'Edit'}).waitFor();
        assert.equal(await toggle.isEnabled(), true);
        assert.equal(await toggle.isChecked(), false);
        assert.deepEqual(controls.edits, [
          {enabled:false, expected_version:'v1'},
          {host_pattern:'^gateway$', expected_version:'next+1&test'},
        ]);
      });
    await check(browser, origin, 'global activation, conflict confirmation and versioned deletion',
      async ({ page, controls }) => {
        controls.rules = [{ id: 'fd112234-2222-4222-a222-222222222222', version:'v1', enabled:false, system_id:null,
          pattern:'^new$', pattern_regex:'^new$', original_message:'old', host_pattern:null, program_pattern:null,
          created_at:new Date().toISOString(), created_by:'lab' }];
        controls.checkMismatch = true;
        await page.getByRole('tab', { name:'Settings', exact:true }).click();
        await page.getByRole('tab', { name:'Normal Behavior' }).click();
        const row = page.getByRole('row').filter({ hasText:'fd112234' });
        const button = name => row.getByRole('button', { name, exact:true });
        await row.getByText(/Global · can hide critical/).waitFor();
        await row.getByRole('checkbox').click();
        await button('Enable despite mismatch').click();
        await button('Delete').waitFor();
        assert.deepEqual(controls.edits, [
          { enabled:true, expected_version:'v1' },
          { enabled:true, expected_version:'v1', confirm_sample_mismatch:true },
        ]);
        controls.staleDelete = true;
        await button('Delete').click();
        await row.getByText(/Delete fd112234 for All systems/).waitFor();
        await button('Yes').click();
        await page.getByRole('button',{ name:'Reload rules' }).waitFor();
        assert.deepEqual(controls.deletes,[{params:{expected_version:'next+2&test'},body:null}]);
        assert.equal(await button('Yes').isDisabled(), true);
        controls.staleDelete = false;
        await page.getByRole('button',{ name:'Reload rules' }).click();
        await button('Delete').click();
        await button('Yes').click();
        await row.waitFor({state:'detached'});
        assert.equal(controls.deletes.length,2);
      });
    await check(browser, origin, 'significant spaces, duplicate, version change before confirmation and unknown result',
      async ({page, controls}) => {
        controls.rules = [{ id:'aabd5602-2222-4222-a222-222222222222', version:'v1', enabled:true, system_id:system,
          pattern:'^ok$', pattern_regex:'^ok$', original_message:'ok', host_pattern:null, program_pattern:null,
          created_at:new Date().toISOString(), created_by:'lab' }];
        await page.getByRole('tab', { name:'Settings', exact:true }).click();
        await page.getByRole('tab', { name:'Normal Behavior' }).click();
        const row = page.getByRole('row').filter({ hasText:'aabd5602' });
        const button = name => row.getByRole('button', { name, exact:true });
        await button('Edit').click();
        const pattern = row.getByLabel('Message pattern');
        await pattern.fill(' other .* ');
        await row.getByLabel('Host pattern').fill(' gateway ');
        controls.duplicate = true;
        await button('Save').click();
        await page.getByText(/active rule already exists/).waitFor();
        assert.deepEqual(controls.edits[0],{pattern:' other .* ',pattern_format:'regex',host_pattern:' gateway ',expected_version:'v1'});
        controls.duplicate = false;
        controls.checkMismatch = true;
        await button('Save').click();
        await button('Save despite mismatch').waitFor();
        controls.rules[0].version = 'v2';
        await button('Save despite mismatch').click();
        const reload = page.getByRole('button',{name:'Discard draft and reload rules'});
        await reload.waitFor();
        assert.equal(controls.edits[2].expected_version,'v1');
        assert.equal(await pattern.inputValue(),' other .* ');
        assert.equal(await button('Save').isDisabled(),true);
        await reload.click();
        await button('Edit').click();
        await row.getByLabel('Rule notes').fill('note to keep');
        controls.unavailable = true;
        await button('Save').click();
        await page.getByText(/change could not be confirmed/).waitFor();
        assert.deepEqual(controls.edits[3],{notes:'note to keep',expected_version:'v2'});
        assert.equal(await row.getByLabel('Rule notes').inputValue(),'note to keep');
        assert.equal(controls.edits.length,4);
      });
    await check(browser, origin, 'late update cannot populate a replacement session',
      async ({ page, controls }) => {
        controls.holdWrite = true;
        controls.rules = [{ id:'bb123456-2222-4222-a222-222222222222', version:'v1', enabled:true,
          pattern:'^ok$', pattern_regex:'^ok$', original_message:'ok', host_pattern:null, program_pattern:null,
          system_id:system, created_at:new Date().toISOString(), created_by:'lab' }];
        await page.getByRole('tab', { name:'Settings', exact:true }).click();
        await page.getByRole('tab', { name:'Normal Behavior' }).click();
        const row = page.getByRole('row').filter({ hasText:'bb123456' });
        await row.getByRole('button',{name:'Edit'}).click();
        await row.getByLabel('Rule notes').fill('previous login');
        const request = page.waitForRequest(r => r.method() === 'PUT');
        await row.getByRole('button',{name:'Save'}).click();
        const pending = await request;
        await page.evaluate(() => localStorage.setItem('sessionToken','different-login'));
        controls.release();
        await (await pending.response()).finished();
        await page.getByText(/Session changed. Reload to review rules/).waitFor();
        assert.equal(await row.count(),0);
        assert.equal(controls.edits.length,1);
      });
    await check(browser, origin, 'rule scope and edit safety without access to system settings',
      async ({ page, controls }) => {
        const base = { enabled: true, host_pattern: null, program_pattern: null,
          original_message: 'Backup: 0 failed files', created_by: 'operator', created_at: new Date().toISOString() };
        const exact = '^Backup: 0 failed files$', wide = '^Backup: [0-9]+ failed files$';
        controls.rules = [
          { ...base, id: 'bc765430-2222-4222-a222-222222222222', system_id: system, pattern: exact, pattern_regex: exact },
          { ...base, id: 'de432100-2222-4222-a222-222222222222', system_id: null, pattern: wide, pattern_regex: wide,
            host_pattern: ' ^gateway$ ' },
        ];
        await page.getByRole('tab', { name: 'Settings', exact: true }).click();
        await page.getByRole('tab', { name: 'Normal Behavior' }).click();
        const panel = page.getByRole('table', { name: 'Normal behavior templates' });
        const local = panel.getByRole('row').filter({ hasText: 'bc765430' });
        const global = panel.getByRole('row').filter({ hasText: 'de432100' });
        assert.match(await local.innerText(), /Gateway · Lab/);
        assert.match(await local.innerText(), /Exact message/);
        assert.match(await global.innerText(), /All systems/);
        assert.match(await global.innerText(), /may match other messages/);
        assert.equal(controls.systemReads, 0, 'No systems:view permission');
        await global.getByRole('button', { name: 'Edit' }).click();
        await global.getByLabel('Rule notes').fill('reviewed');
        await global.getByRole('button', { name: 'Save' }).click();
        await global.getByText('reviewed', { exact: true }).waitFor();
        assert.deepEqual(controls.edits, [{ notes: 'reviewed' }]);
      }, false, ['dashboard:view', 'events:view', 'events:acknowledge']);
    await check(browser, origin, 'ACK without event access cannot read examples or open Mark OK',
      async ({ page, controls }) => {
        assert.equal(await page.getByRole('button', { name: 'Mark OK' }).count(), 0);
        await page.getByRole('tab', { name: 'Settings', exact: true }).click();
        await page.getByRole('tab', { name: 'Systems & Sources' }).waitFor();
        assert.equal(await page.getByRole('tab', { name: 'Normal Behavior' }).count(), 0);
        assert.equal(controls.ruleReads, 0);
      }, false, ['dashboard:view', 'systems:view', 'events:acknowledge']);
    await check(browser, origin, 'cancel preview A and edit B before A returns',
      async ({ page, dialog, cancel, mark, open, pattern, host, program, draft, writes, preview, controls }) => {
        controls.holdFirst = true;
        const waiting = page.waitForRequest(preview);
        await open(0);
        const first = await waiting;
        if (await cancel.isEnabled()) await cancel.click();
        else await page.keyboard.press('Escape');
        const closed = !await dialog.isVisible();
        if (closed) await open(1);
        else {
          // Original overlay disabled Cancel but left the next row reachable
          // via Tab. Exercise that real keyboard path to expose the late write.
          console.log('Pending preview cannot be dismissed. Checking keyboard access to the next row.');
          for (let i = 0; i < 14 && !await mark(1).evaluate(el => document.activeElement === el); i++) {
            await page.keyboard.press('Tab');
          }
          assert.ok(await mark(1).evaluate(el => document.activeElement === el), 'Cancel unavailable while preview is loading');
          await page.keyboard.press('Enter');
          await dialog.getByText(groups[1].message, { exact: true }).waitFor();
        }
        await pattern.fill('^edited second$'); await host.fill('^chosen-host$'); await program.fill('^chosen-agent$');
        const edited = await draft();
        controls.release();
        const response = await first.response();
        if (response) await response.finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        assert.deepEqual(await draft(), edited, 'Late preview A replaced the draft for B');
        assert.equal(closed, true, 'Cancel must dismiss a pending preview');
        assert.equal(writes.length, 0);
      });
    await check(browser, origin, 'clearing both filters posts null for the selected system',
      async ({ open, draft, host, program, save, writes }) => {
        await open(0);
        assert.deepEqual(await draft(), ['^first sample$', '^first-host$', '^first-agent$']);
        await host.fill(''); await program.fill('  ');
        await save();
        assert.equal(writes.length, 1);
        assert.equal(writes[0].system_id, system);
        assert.equal(writes[0].pattern, '^first sample$');
        assert.equal(writes[0].host_pattern, null);
        assert.equal(writes[0].program_pattern, null);
      });
    await check(browser, origin, 'multi-host scope follows the displayed event and refuses a replacement',
      async ({ page, open, draft, dialog, controls, writes }) => {
        await open(0);
        assert.deepEqual(await draft(), ['^first sample$', '^zulu$', '^first-agent$']);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state:'detached' });
        controls.stale = true;
        await open(0);
        await dialog.getByText(/This group changed/).waitFor();
        assert.equal(await dialog.getByRole('button',{name:/Confirm.*Mark as Normal/i}).isDisabled(),true);
        assert.equal(writes.length,0);
      }, true);
    await check(browser, origin, 'a pending save remains modal on a small screen and posts just once',
      async ({ page, open, dialog, pattern, cancel, controls, writes }) => {
        await page.setViewportSize({width:390,height:844});
        await open(0);
        await pattern.waitFor();
        controls.holdWrite = true;
        const confirm = dialog.getByRole('button',{name:/Confirm.*Mark as Normal/i});
        const sending = page.waitForRequest(req=>req.method()==='POST' && req.url().endsWith('/normal-behavior-templates'));
        await confirm.click();
        await sending;
        await page.keyboard.press('Escape');
        assert.equal(await dialog.isVisible(),true);
        assert.equal(await cancel.isDisabled(),true);
        assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
        assert.equal(await dialog.evaluate(el=>el.closest('dialog').matches(':modal')),true);
        controls.release();
        await dialog.locator('.success-msg').waitFor();
        assert.equal(writes.length,1);
      });
    await check(browser, origin, 'success timer A never closes a new draft for B',
      async ({ page, dialog, open, cancel, save, pattern, draft, writes }) => {
        await open(0); await save();
        if (await dialog.isVisible()) await cancel.click();
        await open(1);
        await pattern.fill('^keep draft B$');
        const edited = await draft();
        // The original success handler closes its dialog after 2500 ms.
        await page.waitForTimeout(2800);
        assert.equal(await dialog.isVisible(), true, 'The old success timer dismissed B');
        assert.deepEqual(await draft(), edited);
        assert.equal(writes.length, 1);
      });
  } finally {
    await browser.close();
    fixture.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
