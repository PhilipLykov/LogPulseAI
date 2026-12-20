// Run with Playwright and CHROME_BIN against a same-origin dashboard build.
// DASHBOARD_DIST optionally points at a separate build instead of dashboard/dist.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fixture = require('./fixture.cjs');

(async () => {
  const browser = await chromium.launch({
    executablePath:process.env.CHROME_BIN, headless:true,
    args:['--disable-background-networking','--disable-component-update'],
  });
  try {
    await new Promise((resolve,reject)=>fixture.once('error',reject).listen(0,'127.0.0.1',resolve));
    const url = 'http://127.0.0.1:'+fixture.address().port+'/';
    const api = url+'api/v1/';
    const p = await browser.newPage({serviceWorkers:'block',locale:'en-GB'});
    p.setDefaultTimeout(4500);
    const errors = [];
    p.on('pageerror',e=>errors.push(e.message));
    const [{id:system_id}] = (await (await p.request.get(api+'trial')).json()).systems;
    const cisco = {id:'cisco_ios',label:'Cisco IOS / IOS-XE',category:'network',description:'Extracts Cisco triples.',
      multiline_mode:'none',under_the_hood:[],result_changes:[],extracted_fields:[]};
    const other = {...cisco,id:'mikrotik',label:'MikroTik',description:'Router messages.'};
    let source = {id:'f412defe-8813-4dde-8f43-edb1111d4adc',system_id,label:'Access switch',priority:0,
      selector:{host:'^sw1$'},parse_profile:cisco.id,version:'v0'};
    const writes = [];
    const unavailable = {status:503,json:{error:'Profile catalog unavailable'}};
    const ready = {json:[cisco,other]};
    const missing = {json:[other]};
    let catalog = ready;
    const delay = response => {
      let release;
      const gate = new Promise(resolve=>{release=resolve;});
      catalog = gate.then(()=>response);
      return release;
    };
    await p.route('**/*',async route=>{
      const req = route.request(), target = req.url();
      if (!target.startsWith(url)) return route.abort();
      const asset = target.slice(url.length) || 'index.html';
      if (process.env.DASHBOARD_DIST && /^(?:index\.html|assets\/[\w-]+\.(?:css|js))$/.test(asset)) {
        return route.fulfill({path:path.join(process.env.DASHBOARD_DIST,asset)});
      }
      if (target===api+'parse-profiles') return route.fulfill(await catalog);
      if (target===api+'sources?system_id='+system_id) return route.fulfill({json:[source]});
      if (target===api+'sources/'+source.id && req.method()==='PUT') {
        const {expected_version,...body} = req.postDataJSON();
        assert.equal(expected_version,source.version);
        writes.push(body);
        source = {...source,...body,version:'v'+writes.length};
        return route.fulfill({json:source});
      }
      if (target===api+'sources' && req.method()==='POST') writes.push(req.postDataJSON());
      return route.continue();
    });

    await p.goto(url);
    await p.locator('input:not([type=password])').first().fill('lab');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    await p.getByText('Gateway · Lab',{exact:true}).first().waitFor();
    await p.getByRole('tab',{name:'Settings'}).click();
    await p.getByRole('option',{name:'Gateway · Lab'}).click();
    const modal = p.getByRole('dialog');
    const chooser = modal.getByLabel('Parse Profile',{exact:true});
    const selected = () => chooser.locator('option:checked').textContent();
    const edit = () => p.getByRole('row').filter({hasText:source.label}).getByRole('button',{name:'Edit'}).click();
    const add = () => p.getByRole('button',{name:'+ Add Source',exact:true}).click();
    const click = name => modal.getByRole('button',{name,exact:true}).click();
    const label = modal.locator('#source-label');
    const host = modal.getByLabel('Pattern for group 1 rule 1');
    const warning = text => modal.getByRole('alert').filter({hasText:text}).waitFor();
    const loaded = () => modal.getByText(cisco.description,{exact:true}).waitFor();
    const save = async () => {
      const before = writes.length;
      await click('Save');
      await modal.waitFor({state:'hidden'});
      assert.equal(writes.length,before+1);
      return writes.at(-1);
    };

    // Rendering a missing option as None would lie about the submitted ID.
    const releaseError = delay(unavailable);
    await edit();
    try {
      await modal.getByText('Loading parse profiles...').waitFor();
      assert.equal(await chooser.isDisabled(),true);
      assert.equal(await chooser.inputValue(),cisco.id);
      assert.match(await selected(),/cisco_ios/);
    } finally { releaseError(); }
    await warning('Could not load parse profiles');
    assert.equal(await chooser.inputValue(),cisco.id);
    assert.equal(await modal.getByText(/Use generic parsing/).count(),0);
    await label.fill('Access switch renamed');
    assert.deepEqual(await save(),{label:'Access switch renamed',selector:source.selector,priority:0});
    assert.equal(source.parse_profile,cisco.id);

    // A successful response can also omit a previously configured ID.
    catalog=missing;
    await edit();
    await warning('missing from the current list');
    assert.equal(await chooser.inputValue(),cisco.id);
    assert.equal(await chooser.locator('option[value="mikrotik"]').count(),1);
    assert.equal(Object.hasOwn(await save(),'parse_profile'),false);
    await edit();
    await warning('missing from the current list');
    await label.fill('Saved on retry');
    await host.fill('sw2');
    const releaseRetry = delay(ready);
    await click('Retry');
    try {
      await modal.getByText('Loading parse profiles...').waitFor();
      assert.equal(await chooser.inputValue(),cisco.id);
    } finally { releaseRetry(); }
    await loaded();
    assert.equal(await selected(),cisco.label);
    assert.equal(await modal.getByRole('alert').count(),0);
    assert.equal(await label.inputValue(),'Saved on retry');
    assert.deepEqual(await save(),{label:'Saved on retry',selector:{host:'^sw2$'},priority:0});

    // Explicitly clearing is distinct from leaving a generic source untouched.
    catalog=unavailable;
    await edit();
    await warning('Could not load parse profiles');
    await chooser.selectOption('');
    catalog=ready;
    await click('Retry');
    await chooser.locator('option[value="mikrotik"]').waitFor({state:'attached'});
    assert.equal(await chooser.inputValue(),'');
    assert.equal((await save()).parse_profile,null);
    await edit();
    await chooser.locator('option[value="mikrotik"]').waitFor({state:'attached'});
    assert.equal(Object.hasOwn(await save(),'parse_profile'),false);
    await edit();
    await chooser.selectOption(other.id);
    assert.equal((await save()).parse_profile,other.id);
    catalog=unavailable;
    await edit();
    await warning('Could not load parse profiles');
    assert.equal(await chooser.inputValue(),other.id);
    await chooser.selectOption('');
    assert.equal((await save()).parse_profile,null);

    // A request owned by a cancelled dialog must not replace the next catalog.
    const releaseOld = delay(unavailable);
    const oldRequest = p.waitForRequest(api+'parse-profiles');
    await edit();
    const old = await oldRequest;
    try {
      await click('Cancel');
      catalog=ready;
      await add();
      await chooser.selectOption(cisco.id);
      await loaded();
      await label.fill('New switch');
      await host.fill('sw3');
    } finally { releaseOld(); }
    await (await old.response()).finished();
    await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(await selected(),cisco.label);
    assert.equal(await modal.getByRole('alert').count(),0);
    assert.equal((await save()).parse_profile,cisco.id);

    // New sources can still opt for generic parsing during an outage.
    catalog=unavailable;
    await add();
    await warning('Could not load parse profiles');
    assert.equal(await chooser.inputValue(),'');
    await label.fill('Generic lab source');
    await host.fill('sw4');
    const {request_id,...generic} = await save();
    assert.match(request_id,/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
    assert.notEqual(request_id,writes.at(-2).request_id);
    assert.deepEqual(generic,{system_id,label:'Generic lab source',priority:0,
      selector:{host:'^sw4$'},parse_profile:null});
    assert.deepEqual(errors,[]);
    console.log('Source profiles OK: 503, missing ID, delayed retry, unchanged PUT, explicit reset, late response and creation.');
  } finally {
    await browser.close();
    fixture.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
