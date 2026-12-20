// Run on the same-origin dashboard build against the local fixture only.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');

async function check(browser, origin, permissions, tab) {
  const page = await browser.newPage({serviceWorkers:'block'});
  const writes = [], errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.setDefaultTimeout(4500);
  try {
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (/\/auth\/(login|me)$/.test(url.pathname)) {
        const data = await (await route.fetch()).json();
        return route.fulfill({json:{...data, user:{...data.user,role:'operator',permissions}}});
      }
      if (request.method() !== 'GET') {
        writes.push(url.pathname);
        return route.abort();
      }
      return route.continue();
    });
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('lab');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    await page.locator('.nav-tab').first().waitFor();
    const settings = page.getByRole('tab',{name:'Settings',exact:true});
    assert.equal(await settings.count(), tab ? 1 : 0, 'Settings visibility for '+permissions);
    if (tab) {
      await settings.click();
      const selected = page.locator('.settings-tabs .settings-tab[aria-selected=true]');
      await selected.waitFor();
      assert.equal((await selected.innerText()).trim(), tab);
      assert.equal(await page.locator('.settings-tab').count(), tab==='Systems & Sources'?2:1);
      if (tab==='Notifications') {
        await page.getByRole('tab',{name:'Channels',exact:true}).click();
        await page.getByText('Notification Channels',{exact:true}).first().waitFor();
      }
    }
    assert.deepEqual(errors,[]);
    assert.deepEqual(writes,[]);
    console.log('PASS',permissions.join(',') || 'none',tab||'hidden');
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  try {
    await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
    const origin='http://127.0.0.1:'+fixture.address().port;
    for (const [permissions,tab] of [
      [[],null], [['dashboard:view'],null], [['notifications:manage'],null],
      [['notifications:view'],'Notifications'], [['privacy:view'],'Privacy'],
      [['database:view'],'Database'], [['elasticsearch:view'],'Elasticsearch'],
      [['roles:manage'],'Roles'], [['systems:view'],'Systems & Sources'],
      [['dashboard:view','events:view','events:acknowledge'],'Normal Behavior']
    ]) await check(browser,origin,permissions,tab);
  } finally {
    fixture.close();
    await browser.close();
  }
})().catch(err=>{console.error(err);process.exitCode=1});
