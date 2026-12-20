// From backend: node --import tsx ../dashboard/bench/source-recovery.cjs
// Chrome and Playwright, same-origin build, isolated PostgreSQL and loopback only.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const local=require('node:module').createRequire(require('node:path').resolve(__dirname,'../../backend/package.json'));
const {PGlite}=local('@electric-sql/pglite');
const {getDb,closeDb}=local('./src/db/index.ts');
const {matchSource}=local('./src/modules/ingest/sourceMatch.ts');
const {registerSourceRoutes}=local('./src/modules/sources/routes.ts');
const fixture=require('./fixture.cjs');
const owner='aa222222-2222-4222-a222-222222222222';

(async()=>{
  const pg=new PGlite(),db=getDb();
  db.client.acquireConnection=async()=>({query({text,values},cb){
    pg.query(text,values).then(r=>cb(null,{...r,command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:r.affectedRows}),cb);
  }});
  db.client.releaseConnection=async()=>{};
  let browser;
  try {
    await pg.exec("CREATE TABLE monitored_systems(id text PRIMARY KEY,name text,event_source text);"+
      "INSERT INTO monitored_systems VALUES ('"+owner+"','Gateway · Lab','postgresql');"+
      "CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id text,label text,selector jsonb,priority int,parse_profile text,created_at timestamptz,updated_at timestamptz);"+
      "CREATE TABLE audit_log(id text PRIMARY KEY,actor text,action text,resource_type text,resource_id text,details jsonb,ip text,user_id text,session_id text);");
    const handlers=new Map(),reg=method=>(url,_opts,handler)=>handlers.set(method+' '+url,handler);
    await registerSourceRoutes({post:reg('POST'),get:reg('GET'),put:reg('PUT'),delete:reg('DELETE'),
      log:{info(){},warn(){},error(){}}});
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,
      args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const p=await browser.newPage({serviceWorkers:'block',viewport:{width:1350,height:920}});
    p.setDefaultTimeout(4200);
    const click=name=>p.getByRole('button',{name,exact:true}).click();
    const notices=[],writes=[],errors=[];
    let reads=0,offline=false;
    p.on('pageerror',e=>errors.push(e.message));
    await p.route('**/*',async route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin!==origin)return route.abort();
      if(!/^\/api\/v1\/sources(?:\/[^/]+)?$/.test(u.pathname))return route.continue();
      const method=req.method(),url=u.pathname.replace(/\/sources\/.+/,'/sources/:id');
      const query=Object.fromEntries(u.searchParams);
      if(method==='GET'){
        assert.equal(query.system_id,owner);
        reads++;
        if(offline)return route.fulfill({status:503,json:{error:'Read interrupted'}});
      }
      let status=200;
      const json=await handlers.get(method+' '+url)({params:{id:u.pathname.split('/').at(-1)},query,
        body:req.postDataJSON(),ip:'127.0.0.1',currentUser:{id:'user-lab',username:'lab'}},
      {code(value){status=value;return this;},send(v){return v;}});
      if(method==='GET')return route.fulfill({status,json});
      writes.push([method,status]);
      // The actual transaction has committed, including routing-cache invalidation.
      if(method==='PUT')return route.abort('connectionreset');
      if(method==='DELETE')offline=true;
      return route.fulfill({status:503,json:{error:'Reply interrupted'}});
    });
    await p.goto(origin);
    await p.locator('input:not([type=password])').first().fill('operator');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    const settings=async()=>{
      await p.getByRole('tab',{name:'Settings'}).click();
      await p.getByRole('option',{name:/Gateway/}).click();
      await p.getByRole('button',{name:'+ Add Source',exact:true}).waitFor();
    };
    await settings();
    const label=p.locator('#source-label'),pattern=p.getByLabel('Pattern for group 1 rule 1');
    const dialog=p.getByRole('dialog'),section=p.locator('.settings-sources-section');
    const table=section.getByRole('table',{name:'Log sources'});
    const sourceAt=n=>matchSource(db,{host:'lab',program:'smtp',source_ip:'192.0.2.'+n});
    const reconcile=async(method,prior,expected)=>{
      await dialog.waitFor({state:'detached'});
      await section.getByText('Loading sources…').waitFor({state:'hidden'});
      const observed=await section.innerText();
      const ok=reads===prior+1 && expected.test(observed);
      notices.push({method,newReads:reads-prior,visible:await section.locator('.source-label-cell').allTextContents(),ok});
      // Keep the three failure modes independent on a pre-fix build.
      if(!ok && method!=='DELETE'){
        await p.getByLabel('Main navigation').getByRole('tab',{name:'Dashboard'}).click();
        await settings();
      }
    };
    let prior=reads;
    await click('+ Add Source');
    await label.fill('First rule');await p.getByLabel('Field for group 1 rule 1').selectOption('source_ip');
    await pattern.fill('192.0.2.10');await click('Save');
    await dialog.getByText(/Reply interrupted/).first().waitFor();
    assert.equal(await label.inputValue(),'First rule');
    assert.equal((await sourceAt(10)).system_id,owner);
    await click('Cancel');await reconcile('POST',prior,/First rule/);
    prior=reads;
    await table.getByRole('button',{name:'Edit'}).click();
    await label.fill('New address');await pattern.fill('192.0.2.11');await click('Save');
    await dialog.getByText(/Network error/).first().waitFor();
    assert.equal(await label.inputValue(),'New address');
    assert.ok(!await sourceAt(10));assert.equal((await sourceAt(11)).system_id,owner);
    await p.keyboard.press('Escape');await reconcile('PUT',prior,/New address/);
    prior=reads;
    await table.getByRole('button',{name:'Delete'}).click();
    await click('Delete Source');await reconcile('DELETE',prior,/Read interrupted/);
    assert.ok(!await sourceAt(11));
    console.log(JSON.stringify({writes,notices}));
    assert.deepEqual(writes,[['POST',201],['PUT',200],['DELETE',204]]);
    assert.ok(notices.every(v=>v.ok),'A lost response must not leave an obsolete source list');
    assert.equal(await table.count(),0);
    assert.equal(await p.getByRole('button',{name:'+ Add Source',exact:true}).count(),0);
    offline=false;
    await section.getByRole('button',{name:'Retry'}).click();
    await section.getByText('No log sources configured for this system.').waitFor();
    assert.equal(writes.length,3);
    assert.deepEqual(errors,[]);
    console.log('PASS uncertain POST and PUT on close, lost DELETE, failed refresh and read-only retry');
  } finally {
    if(browser)await browser.close();
    fixture.close();await closeDb();await pg.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
