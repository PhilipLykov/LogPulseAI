// Run against a built dashboard (VITE_API_URL='') with Playwright and CHROME_BIN.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const server = require('./fixture.cjs');

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--disable-background-networking', '--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  try {
    await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const api = url + 'api/v1/';

    const context = await browser.newContext({locale:'en-GB',serviceWorkers:'block',viewport:{width:1366,height:900}});
    const p = await context.newPage();
    p.setDefaultTimeout(5000);

    const errors = [], reads = [], logouts = [];
    const gates = [];
    function hold() {
      let release;
      const wait = new Promise(resolve => { release = resolve; });
      gates.push(release);
      return { wait, release };
    }
    const alice = hold(), bob = hold();
    let delayedLogout;
    p.on('pageerror', e => errors.push(e.message));
    await p.route('**/*', async r => {
      const req = r.request();
      if (!req.url().startsWith(url)) return r.abort();
      if (!req.url().startsWith(api)) return r.continue();
      const key = req.url().slice(api.length), actor = req.headers().authorization?.slice(7);
      if (key === 'auth/login') {
        const username = req.postDataJSON().username;
        const { user } = await (await r.fetch()).json();
        return r.fulfill({ json: { token: username, user: { ...user, id: username, username, display_name:username } } });
      }
      if (key === 'auth/logout') {
        logouts.push(actor);
        if (delayedLogout) {
          await delayedLogout.wait;
          return r.fulfill({status:actor === 'dave' ? 200 : 503, json:{}});
        }
      }
      if (key === 'dashboard/systems') {
        reads.push(actor);
        const n = reads.filter(x => x === actor).length;
        if (actor === 'bob' && n === 1) {
          return r.fulfill({status:503,json:{error:'Dashboard temporarily unavailable'}});
        }
        if (actor === 'bob' && n === 3) {
          await bob.wait;
          return r.fulfill({status:401,json:{error:'Authentication expired'}});
        }
        const [system] = await (await r.fetch()).json();
        if (actor === 'alice' && n === 2) await alice.wait;
        return r.fulfill({json:[{...system, name:actor + ' system ' + n}]});
      }
      if (key === 'discovery/suggestions/count') return r.fulfill({json:{count:actor === 'alice' ? 17 : 0}});
      return r.continue();
    });
    const click = name => p.getByRole('button', {name,exact:true}).click();
    const login = async user => {
      await p.locator('input[type=password]').waitFor();
      await p.locator('input:not([type=password])').first().fill(user);
      await p.locator('input[type=password]').fill('isolated');
      await p.locator('button[type=submit]').click();
    };
    const refresh = async () => {
      const requested = p.waitForRequest(api+'dashboard/systems');
      await click('Refresh dashboard data');
      await requested;
    };
    const settle = () => p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    try {
      await p.goto(url);
      await login('alice');
      await p.getByText('alice system 1',{exact:true}).first().waitFor();
      assert.match(await p.locator('.discovery-banner').innerText(), /17 new systems to review/);
      await refresh();
      await click('Logout');
      await p.locator('input[type=password]').waitFor();
      assert.equal(await p.evaluate(() => localStorage.getItem('sessionToken')), null);
      assert.equal(await p.evaluate(() => localStorage.getItem('currentUser')), null);

      // A's response arrives while the login form is open, before B starts a new read.
      const late = p.waitForResponse(api+'dashboard/systems');
      alice.release();
      await late;
      await settle();
      await login('bob');
      await p.getByText('Dashboard temporarily unavailable',{exact:true}).first().waitFor();
      assert.equal(await p.locator('.system-grid [role=listitem]').count(),0);
      assert.equal(await p.getByText(/alice system/).count(),0);
      assert.equal(await p.locator('.discovery-banner').count(),0);
      assert.equal(await p.getByRole('button',{name:'Run AI report'}).count(),0);
      await click('Refresh dashboard data');
      await p.getByText('bob system 2',{exact:true}).first().waitFor();

      // A login in another tab invalidates this screen. Bob's late 401 must
      // never send a logout under the replacement user's credentials.
      await refresh();
      const other = await context.newPage();
      await other.route('**/*',r => r.request().url() === url ? r.fulfill({contentType:'text/html',body:'<p>Test session</p>'}) : r.abort());
      await other.goto(url);
      await other.evaluate(() => {
        localStorage.setItem('sessionToken','carol');
        localStorage.setItem('currentUser',JSON.stringify({id:'carol',username:'carol'}));
      });
      await p.locator('input[type=password]').waitFor();
      const unauthorized = p.waitForResponse(api+'dashboard/systems');
      bob.release();
      await unauthorized;
      await settle();
      assert.equal(await p.getByText(/bob system/).count(),0);
      assert.equal(await other.evaluate(() => localStorage.getItem('sessionToken')), 'carol');
      assert.deepEqual(reads,['alice','alice','bob','bob','bob']);
      assert.deepEqual(logouts,['alice']);

      // Logout was sent for the previous session. Its completion must not
      // remove another tab's new token, even for the same user or a failed POST.
      for (const [leaving, replacement] of [['dave','ellen'], ['frank','frank']]) {
        await login(leaving);
        await p.getByText(leaving+' system 1',{exact:true}).first().waitFor();
        delayedLogout = hold();
        const sent = p.waitForRequest(api+'auth/logout');
        await click('Logout');
        await sent;
        await p.getByText('Signing out…').waitFor();
        await other.evaluate(user => {
          localStorage.setItem('sessionToken','new-'+user);
          localStorage.setItem('currentUser',JSON.stringify({id:user,username:user}));
        },replacement);
        delayedLogout.release();
        await p.locator('input[type=password]').waitFor();
        assert.equal(await other.evaluate(() => localStorage.getItem('sessionToken')), 'new-'+replacement);
        assert.equal(await other.evaluate(() => JSON.parse(localStorage.getItem('currentUser')).id), replacement);
      }
      assert.deepEqual(logouts,['alice','dave','frank']);
      assert.deepEqual(errors,[]);
      console.log('PASS dashboard and discovery reset, stale 401, delayed logout success and failure across logins.');
    } finally {
      for (const release of gates) release();
    }
  } finally {
    await browser.close();
    server.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
