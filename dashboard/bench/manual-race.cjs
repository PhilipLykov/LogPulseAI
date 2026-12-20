// Run against a dashboard built with VITE_API_URL='' and an isolated loopback fixture.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const server = require('./fixture.cjs');
const A = 'Gateway · Lab', B = 'Backup · Lab';
const id = 'aa222222-2222-4222-a222-222222222222';
const gate = () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return { wait, release };
};

async function scenario(browser, url, name, run) {
  const p = await browser.newPage({ viewport: { width: 1340, height: 900 } });
  const errors = [], gates = [];
  const hold = () => { const g = gate(); gates.push(g); return g; };
  const click = label => p.getByRole('button', { name: label, exact: true }).click();
  const text = s => p.getByText(s, { exact: true }).first();
  const open = async system => {
    await text(system).click();
    await p.getByRole('heading', { name: system, exact: true }).waitFor();
  };
  const back = () => click('Back to systems overview');
  const login = async (user = 'alice') => {
    await p.locator('input:not([type=password])').first().fill(user);
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    await open(A);
  };
  const state = { status: 'ready', restricted: name === 'operator periods' };
  p.setDefaultTimeout(2600);
  p.on('pageerror', e => errors.push(e.message));
  p.on('dialog', d => d.accept());
  try {
    await p.route('**/*', r => r.request().url().startsWith(url) ? r.continue() : r.abort());
    await p.route(url + 'api/v1/auth/login', async r => {
      const user = r.request().postDataJSON().username;
      const res = await (await r.fetch()).json();
      if (state.restricted) Object.assign(res.user, { role: 'monitoring_agent',
        permissions: ['dashboard:view','events:view','events:acknowledge'] });
      await r.fulfill({ json: { user: { ...res.user, id: user, username: user }, token: user } });
    });
    await p.route(url + 'api/v1/dashboard/systems*', async r => {
      const [a] = await (await r.fetch()).json();
      if (state.restricted) Object.assign(a, { score_display_window_days: 30, reeval_window_days: 2 });
      const b = { ...a, id: 'bb222222-2222-4222-a222-222222222222', name: B };
      if (state.status !== 'ready') Object.assign(a, { score_status: state.status, scores: {} });
      await r.fulfill({ json: [a, b] });
    });
    if (state.restricted) await p.route(url + 'api/v1/dashboard-config', r => r.fulfill({status:403,json:{error:'Forbidden'}}));
    await p.goto(url);
    await login();
    await run({ p, url, login, open, back, click, text, hold, state });
    assert.deepEqual(errors, []);
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name, err.message);
    process.exitCode = 1;
  } finally {
    for (const g of gates) g.release();
    await p.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  try {
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    await scenario(browser, url, 'operator periods', async ({ p, click, text }) => {
      await text('Operational Risk').click();
      assert.equal(await p.locator('option[value=history]').first().textContent(), 'Last 30 days');
      await click('Run AI report');
      await p.getByText('Last 2 days · Excludes acknowledged events.').waitFor();
      await p.route(url + 'api/v1/systems/*/re-evaluate', r =>
        r.fulfill({status:409,json:{error:'The report period changed. Refresh the system.'}}));
      const posted = p.waitForRequest('**/re-evaluate');
      await click('Start report');
      assert.equal((await posted).postDataJSON().expected_days, 2);
      await p.getByText(/The report period changed/).waitFor();
      await p.getByRole('button',{name:'Run AI report'}).waitFor();
    });
    await scenario(browser, url, 'one POST across A → B → A and isolated owners', async ({ p, login, open, back, click, hold }) => {
      const start = hold(), firstPoll = hold(), posts = [], polls = [];
      await p.route(url + 'api/v1/systems/*/re-evaluate', async r => {
        posts.push(r.request().headers().authorization);
        await start.wait;
        await r.fulfill({ json: { status: 'processing', jobId: 'alice-job' } });
      });
      await p.route(url + 'api/v1/systems/*/re-evaluate-status/*', async r => {
        const n = polls.push([r.request().headers().authorization, r.request().url()]);
        if (n === 1) await firstPoll.wait;
        await r.fulfill({ json: { status: 'done', window_id: 'report-a', message: n === 1 ? 'Obsolete result' : 'Alice result' } });
      });
      const posted = p.waitForRequest('**/re-evaluate');
      await click('Run AI report'); await click('Start report'); await posted;
      await back(); await open(B);
      assert.equal(await p.getByRole('button', { name: 'Run AI report' }).isEnabled(), true);
      await back(); await open(A);
      assert.equal(await p.getByRole('button', { name: 'Run AI report' }).count(), 0, 'a second paid request is offered');
      const polling = p.waitForRequest('**/re-evaluate-status/alice-job');
      start.release(); await polling;
      await click('Logout'); await login('bob');
      const old = p.waitForResponse('**/re-evaluate-status/alice-job');
      firstPoll.release(); await old;
      assert.equal(await p.getByRole('button', { name: 'Run AI report' }).isEnabled(), true);
      assert.equal(await p.getByText('Obsolete result').count(), 0);
      await click('Logout'); await login();
      await p.getByText('Alice result').waitFor();
      assert.deepEqual(posts, ['Bearer alice']);
      const expected = ['Bearer alice', url + 'api/v1/systems/' + id + '/re-evaluate-status/alice-job'];
      assert.deepEqual(polls, [expected, expected]);
    });

    await scenario(browser, url, 'reload before receipt only looks up the accepted request', async ({ p, click, open, hold }) => {
      const blocked = hold(), requests = [], polls = [];
      await p.route(url + 'api/v1/auth/me', async r => {
        const res = await (await r.fetch()).json();
        await r.fulfill({ json: { user: { ...res.user, id: 'alice', username: 'alice' } } });
      });
      await p.route(url + 'api/v1/systems/*/re-evaluate', async r => {
        requests.push(r.request().postDataJSON()?.request_id);
        await blocked.wait;
        await r.abort().catch(() => {});
      });
      await p.route(url + 'api/v1/systems/*/re-evaluate-status/*', async r => {
        polls.push(r.request().url().split('/').pop());
        await r.fulfill({ json: { status: 'done', window_id: 'report-1', summary: 'Known result', message: 'Request recovered' } });
      });
      const posted = p.waitForRequest('**/re-evaluate');
      await click('Run AI report'); await click('Start report'); await posted;
      await p.reload(); await open(A);
      await p.getByText('Request recovered').waitFor();
      assert.equal(requests.length, 1);
      assert.match(requests[0], /^[0-9a-f]{32}$/);
      assert.deepEqual(polls, ['request-' + requests[0]]);
    });

    await scenario(browser, url, 'lost acknowledgement is recovered with a GET, never an automatic POST', async ({ p, click }) => {
      const attempts = [], polls = [];
      await p.route(url + 'api/v1/systems/*/re-evaluate', async r => {
        attempts.push(r.request().postDataJSON()?.request_id);
        await r.abort();
      });
      await p.route(url + 'api/v1/systems/*/re-evaluate-status/*', async r => {
        polls.push(r.request().url().split('/').pop());
        await r.fulfill({json:{status:'done',window_id:'original',summary:'Complete',message:'Receipt found'}});
      });
      await click('Run AI report'); await click('Start report');
      await p.getByText('Receipt found').waitFor();
      assert.equal(attempts.length,1);
      assert.deepEqual(polls,['request-'+attempts[0]]);
    });

    await scenario(browser, url, 'stalled POST and status GET recover by receipt without a second charge', async ({ p, click, hold }) => {
      const start = hold(), lookup = hold(), attempts = [], polls = [];
      await p.clock.install();
      await p.route(url + 'api/v1/systems/*/re-evaluate', async r => {
        attempts.push(r.request().postDataJSON().request_id);
        await start.wait;
        await r.fulfill({json:{status:'processing',jobId:'late-job'}}).catch(() => {});
      });
      await p.route(url + 'api/v1/systems/*/re-evaluate-status/*', async r => {
        polls.push(r.request().url().split('/').pop());
        if (polls.length === 1) {
          await lookup.wait;
          await r.fulfill({json:{status:'error',error:'Stale response'}}).catch(() => {});
          return;
        }
        await r.fulfill({json:{status:'done',window_id:'accepted',summary:'Complete',message:'Report recovered'}});
      });
      const posted = p.waitForRequest('**/re-evaluate');
      await click('Run AI report'); await click('Start report'); await posted;
      await p.getByText('Starting manual report…').waitFor();
      const firstLookup = p.waitForRequest('**/re-evaluate-status/request-*');
      await p.clock.fastForward(30_000);
      await firstLookup;
      assert.ok(await p.getByRole('button',{name:'Manage events'}).isDisabled());
      await p.clock.fastForward(30_000);
      await p.getByText(/Connection interrupted/).waitFor();
      await p.clock.fastForward(3_500);
      await p.getByText('Report recovered').waitFor();
      start.release(); lookup.release();
      await p.clock.fastForward(5_000);
      assert.ok(await p.getByRole('button',{name:'Manage events'}).isEnabled());
      assert.equal(attempts.length,1);
      assert.deepEqual(polls,['request-'+attempts[0], 'request-'+attempts[0]]);
      assert.equal(await p.getByText(/Stale response/).count(),0);
      assert.ok(await p.getByText('Report recovered').isVisible());
    });

    await scenario(browser, url, 'rejected starts surface their reason without polling', async ({ p, click }) => {
      const polls = [];
      await p.route(url + 'api/v1/systems/*/re-evaluate', r =>
        r.fulfill({status:409,json:{error:'A report is already running for this system.'}}));
      await p.route(url + 'api/v1/systems/*/re-evaluate-status/*', async r => {
        polls.push(r.request().url());
        await r.abort();
      });
      await click('Run AI report'); await click('Start report');
      await p.getByText('Error: A report is already running for this system.', {exact:true}).waitFor();
      assert.deepEqual(polls,[]);
    });

    for (const denied of [401, 403]) {
      await scenario(browser, url, 'first POST rejected ' + denied + ' releases controls on login', async ({ p, click, login, open }) => {
        const posts = [], polls = [];
        await p.route(url + 'api/v1/auth/me', async r => {
          const res = await (await r.fetch()).json();
          await r.fulfill({ json: { user: { ...res.user, id: 'alice', username: 'alice' } } });
        });
        await p.route(url + 'api/v1/systems/*/re-evaluate', async r => {
          posts.push(r.request().postDataJSON().request_id);
          await r.fulfill({status:denied,json:{error:'Permission denied'}});
        });
        await p.route(url + 'api/v1/systems/*/re-evaluate-status/*', async r => {
          polls.push(r.request().url());
          await r.fulfill({status:404,json:{error:'Job not found'}});
        });
        await click('Run AI report'); await click('Start report');
        if (denied === 403) {
          await p.getByText(/Report access denied\. Refresh/).waitFor();
          await click('Logout');
        }
        await login();
        for (const reload of [false,true]) {
          if (reload) { await p.reload(); await open(A); }
          assert.equal(await p.evaluate(k => sessionStorage.getItem(k),'logpulse.report.alice.' + id), null);
          for (const name of ['Manage events','Recalculate scores']) {
            assert.ok(await p.getByRole('button',{name,exact:true}).isEnabled());
          }
        }
        assert.equal(posts.length,1);
        assert.deepEqual(polls,[]);
      });
    }
    await scenario(browser, url, 'rejected retry preserves a lost report across login and denied status', async ({ p, click, login }) => {
      const ids = [], checks = [];
      await p.route(url + 'api/v1/systems/*/re-evaluate', async r => {
        ids.push(r.request().postDataJSON().request_id);
        if (ids.length === 1) return r.abort();
        await r.fulfill({status:403,json:{error:'Access denied'}});
      });
      await p.route(url + 'api/v1/systems/*/re-evaluate-status/*', async r => {
        checks.push(r.request().url().split('/').pop());
        if (checks.length <= 3) return r.fulfill({status:404,json:{error:'Job not found'}});
        if (checks.length === 4) return r.fulfill({status:401,json:{error:'Authentication expired'}});
        await r.fulfill({json:{status:'done',window_id:'issued',message:'Report returned after re-login'}});
      });
      await click('Run AI report'); await click('Start report');
      await p.getByText(/retry the same request/i).waitFor({timeout:5000});
      await click('Run AI report'); await click('Start report');
      await p.getByText(/Report access denied\. Refresh/).waitFor();
      await click('Logout'); await login(); await login();
      await p.getByText('Report returned after re-login').waitFor();
      assert.deepEqual(ids,[ids[0],ids[0]]);
      assert.deepEqual(checks,Array(5).fill('request-' + ids[0]));
      assert.ok(await p.getByRole('button',{name:'Manage events'}).isEnabled());
    });

    await scenario(browser, url, 'explicit retry after lost response reuses its receipt until completion', async ({ p, click }) => {
      const attempts = [];
      await p.route(url + 'api/v1/systems/*/re-evaluate', async r => {
        attempts.push(r.request().postDataJSON()?.request_id);
        if (attempts.length === 1) return r.abort();
        await r.fulfill({ json: { status: 'processing', jobId: 'job-' + attempts.length } });
      });
      await p.route(url + 'api/v1/systems/*/re-evaluate-status/*', async r => {
        const name = r.request().url().split('/').pop();
        if (name.startsWith('request-')) return r.fulfill({status:404,json:{error:'Job not found or expired.'}});
        await r.fulfill({ json: { status: 'done', window_id: name, summary: 'Content', message: 'Finished ' + name } });
      });
      await click('Run AI report'); await click('Start report');
      await p.getByText(/retry the same request/i).waitFor();
      assert.equal(attempts.length, 1);
      for (const i of [2, 3]) {
        await click('Run AI report'); await click('Start report');
        await p.getByText('Finished job-' + i).waitFor();
      }
      assert.match(attempts[0], /^[0-9a-f]{32}$/);
      assert.equal(attempts[0], attempts[1]);
      assert.notEqual(attempts[0], attempts[2]);
    });

    await scenario(browser, url, 'late start failure cannot log out a new user', async ({ p, click, login, hold }) => {
      const start = hold();
      await p.route(url + 'api/v1/systems/*/re-evaluate', async r => {
        await start.wait;
        await r.fulfill({ status: 401, json: { error: 'Authentication expired' } });
      });
      const posted = p.waitForRequest('**/re-evaluate');
      await click('Run AI report'); await click('Start report'); await posted;
      await click('Logout'); await login('bob');
      const late = p.waitForResponse('**/re-evaluate');
      start.release(); await late;
      await click('Run AI report'); await click('Cancel');
      assert.equal(await p.getByText('Authentication expired').count(), 0);
    });

    await scenario(browser, url, 'targeted reopen after final acknowledgement', async ({ p, click, open, back, text, state }) => {
      const changes = [];
      await p.route(url + 'api/v1/events/*', async r => {
        const ack = r.request().url().endsWith('/acknowledge-group');
        changes.push([r.request().url().split('/').pop(), r.request().postDataJSON()]);
        state.status = ack ? 'no_data' : 'ready';
        await r.continue();
      });
      await text('Operational Risk').click(); await click('Ack');
      await text('No data').waitFor();
      await back(); await open(A);
      await p.getByLabel('Review acknowledged events').selectOption('operational_risk');
      await click('Reopen group');
      await text('Latest scores').waitFor();
      const body = { system_id: id, group_key: 'g1' };
      assert.deepEqual(changes, [['acknowledge-group', body], ['unacknowledge-group', body]]);
    });

    await scenario(browser, url, 'delayed scoring and out-of-order refresh in unchanged window', async ({ p, click, text, state, hold }) => {
      const stale = hold();
      let phase = 'initial';
      await p.route(url + 'api/v1/events/unacknowledge', async r => {
        phase = 'pending';
        await r.fulfill({ json: { unacknowledged: 1, recalc_status: 'pending_scoring', pending_scoring: 1, message: 'Awaiting scores' } });
      });
      await p.route(url + 'api/v1/systems/*/event-scores/grouped?*', async r => {
        const snapshot = phase;
        if (snapshot === 'stale') await stale.wait;
        const now = new Date().toISOString();
        await r.fulfill({ json: snapshot === 'pending' ? [] : [{ group_key: 'g2', hosts: [], source_ips: [],
          message: snapshot + ' event', severity: 'error', score: 0.45, occurrence_count: 1, first_seen: now, last_seen: now }] });
      });
      await text('Operational Risk').click(); await text('initial event').waitFor();
      await click('Manage events'); await click('Reopen events');
      await p.getByText('No scored events match').waitFor();
      phase = 'stale';
      const requested = p.waitForRequest('**/event-scores/grouped?*');
      await click('Refresh dashboard data'); await requested;
      phase = 'fresh'; state.status = 'ready';
      await click('Refresh dashboard data'); await text('fresh event').waitFor();
      const late = p.waitForResponse('**/event-scores/grouped?*');
      stale.release(); await late;
      await p.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      assert.equal(await text('stale event').count(), 0);
      assert.equal(await text('fresh event').count(), 1);
    });
  } finally {
    await browser.close();
    server.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
