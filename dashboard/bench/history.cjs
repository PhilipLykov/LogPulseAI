// Build with VITE_API_URL='', then run from backend with Playwright and CHROME_BIN:
// node --import tsx ../dashboard/bench/history.cjs
// Exercises the authenticated history route with an in-memory PostgreSQL instance.
const assert = require('node:assert/strict');
const {createHash,randomUUID}=require('node:crypto');
const path=require('node:path');
const {chromium}=require('playwright');
const local=require('node:module').createRequire(path.resolve(__dirname,'../../backend/package.json'));
const fixture=require('./fixture.cjs');
const {PGlite}=local('@electric-sql/pglite');
const {getDb,closeDb}=local('./src/db/index.ts');
const {invalidateRoleCache}=local('./src/middleware/permissions.ts');
const {historyRoutes}=local('./src/modules/history/routes.ts');
const fastify=local('fastify');

(async()=>{
  const db=getDb(),pg=new PGlite(),app=fastify();
  db.client.pool.min=0;
  db.client.pool.max=1;
  db.client.acquireRawConnection=async()=>({query({text,values},cb){
    pg.query(text,values).then(r=>cb(null,{...r,command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:r.affectedRows}),cb);
  }});
  db.client.destroyRawConnection=async()=>{};
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  const page=await browser.newPage({serviceWorkers:'block',viewport:{width:1366,height:900},timezoneId:'UTC'});
  const queries=[],errors=[];
  const shot=async name=>{if(process.env.HISTORY_SHOT) await page.screenshot({path:path.join(process.env.HISTORY_SHOT,'history-'+name+'.png')});};
  try {
    await pg.exec(`
      CREATE TABLE users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), username text, role text, is_active boolean DEFAULT true);
      CREATE TABLE sessions(id uuid DEFAULT gen_random_uuid(), user_id uuid, token_hash text, expires_at timestamptz);
      CREATE TABLE role_permissions(role_name text, permission text);
      INSERT INTO users(username,role) VALUES ('reader','reader');
      INSERT INTO role_permissions VALUES ('reader','events:view');
      CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
      CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,event_source text DEFAULT 'postgresql',retention_days int);
      CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid,label text);
      CREATE TABLE events(
        id uuid NOT NULL,system_id uuid NOT NULL,log_source_id uuid NOT NULL,connector_id uuid,
        timestamp timestamptz NOT NULL, received_at timestamptz NOT NULL,message text NOT NULL,
        host text DEFAULT 'edge',program text DEFAULT 'monitor',service text DEFAULT 'sensors',severity text DEFAULT 'info',
        PRIMARY KEY (id, timestamp)
      );
    `);
    await db('sessions').insert({user_id:(await db('users').first()).id,token_hash:createHash('sha256').update('isolated').digest('hex'),expires_at:new Date(Date.now()+3600000)});
    const A='aa222222-2222-4222-a222-222222222222',B=randomUUID(),main=randomUUID(),other=randomUUID();
    const systems=[{id:A,name:'Gateway · Lab'},{id:B,name:'Worker'}];
    await db('monitored_systems').insert(systems);
    await db('log_sources').insert([{id:main,system_id:A,label:'Access'},{id:other,system_id:B,label:'Access'}]);
    const time=Date.now(),at=h=>new Date(time-3600000*h).toISOString();
    const original='Account operator reported port 8031 is down from rack alpha <img src=x> in lab.';
    const event=(message,age,system_id=A,received=age)=>({
      id:randomUUID(),system_id,log_source_id:system_id===A?main:other,timestamp:at(age),received_at:at(received),message,
    });
    const anchor=event(original,1);
    await db('events').insert([
      anchor,event(original.replace('8031','8037').replace('down','up').replace('operator','observer'),.5),
      ...Array.from({length:23},(_,i)=>event(original,1.5+i*.8)),
      event(original,72,A,.25),event(original,16*24),event(original,200*24),event(original,2,B),event('Unrelated',2),
    ]);
    await app.register(historyRoutes);
    await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
    const origin='http://127.0.0.1:'+fixture.address().port;
    let invalid=false,revoke=false;
    page.setDefaultTimeout(7500);
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.origin!==origin)return route.abort();
      if(url.pathname.startsWith('/api/v1/attention/'))return route.fulfill({json:{incidents:[]}});
      if(url.pathname==='/api/v1/events/search')return route.fulfill({json:{events:[{...anchor,system_name:systems[0].name}],page:1,total:1,limit:50,has_more:false}});
      if(url.pathname==='/api/v1/events/facets')return route.fulfill({json:{systems,severities:[],hosts:[],source_ips:[],programs:[]}});
      if(url.pathname==='/api/v1/events/history'){
        assert.equal(req.method(),'POST');
        const body=req.postDataJSON();
        queries.push(body);
        const response=await app.inject({method:'POST',url:url.pathname,payload:body,headers:{authorization:req.headers().authorization}});
        const json=response.json();
        if(revoke && response.statusCode===200) {
          Object.assign(json,{running:true,progress:27,partial:true});
          await db('role_permissions').where({role_name:'reader',permission:'events:view'}).delete();
          invalidateRoleCache('reader');
        } else if(revoke && response.statusCode===403) revoke=false;
        else if(response.statusCode!==200)errors.push(json.error);
        else if(invalid) json.anchor.system_id=B;
        else if(queries.length===1)Object.assign(json,{running:true,progress:27,partial:true});
        return route.fulfill({status:response.statusCode,json});
      }
      return route.continue();
    });
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('lab');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    const go = name => page.getByRole('tab',{name,exact:true}).click();
    await go('Event history');
    await page.locator('.eh-pick').first().waitFor();
    await page.getByLabel('Search events').fill('operator');
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth),true);
    await shot('picker');
    await go('Events');
    assert.equal(await page.getByLabel('Search events').inputValue(),'operator');
    await page.getByLabel('Search events').fill('');
    await page.locator('.ee-when .eh-launch').first().waitFor();
    assert.equal(await page.locator('.ee-detail-row').count(),0);
    assert.equal(queries.length,0);
    await shot('events');
    await page.setViewportSize({width:1366,height:900});
    const button=name=>page.getByRole('button',{name,exact:typeof name==='string'}).first();
    const last=()=>queries.at(-1);
    const ready=async()=>{
      await page.locator('.eh-heat').waitFor();
      await page.locator('.eh-status').waitFor({state:'detached'});
    };
    const totals=()=>page.locator('.eh-range strong').allTextContents();
    const overflow=()=>page.locator('.eh-body').evaluate(el=>el.scrollWidth-el.clientWidth);
    await button('Event history').click();
    await page.getByText(/Checking stored events.*27%/).waitFor();
    await ready();
    const asOf=last().as_of;
    assert.ok(asOf);
    assert.equal(queries[0].systems,undefined);
    assert.equal(last().threshold,20);
    assert.deepEqual(await totals(),['25','26','27','28']);
    assert.equal(await page.locator('.eh-heat button').count(),168);
    assert.equal(await page.locator('.eh-bars button').count(),24);
    assert.equal(await page.locator('.eh-rows li').count(),20);
    assert.equal(await page.locator('.eh-dialog img').count(),0);
    const added=page.locator('.eh-rows > li:first-child > pre ins');
    assert.deepEqual(await added.allTextContents(),['observer','8037','up']);
    assert.ok(await overflow()<=1);
    await shot('desktop');
    await page.locator('.eh-diff-toggle input').uncheck();
    assert.equal(await added.count(),0);
    await page.locator('.eh-pages').first().getByText('Next').click();
    await ready();
    assert.equal(last().offset,20);
    assert.equal(await page.locator('.eh-diff-toggle input').isChecked(),false);
    await page.locator('.eh-diff-toggle input').check();
    await page.locator('.eh-heat button').first().press('ArrowDown');
    assert.ok(await page.locator('.eh-heat button').nth(24).evaluate(el=>el===document.activeElement));
    assert.equal(await page.locator('.eh-rows li').count(),5);
    await page.locator('.eh-heat [aria-disabled=false]').first().click();
    await ready();
    assert.ok(last().weekday>=1&&last().hour>=0);
    assert.equal(last().offset,0);
    await button('Clear time filter').click();
    await ready();
    await page.locator('.eh-bars [aria-disabled=false]').first().click();
    await ready();
    assert.ok(last().bucket);
    for(const [index,period] of [[1,'7d'],[2,'month'],[3,'year']]) {
      await page.locator('.eh-range button').nth(index).click();
      await ready();
      assert.equal(last().period,period);
    }
    await ready();
    assert.equal(last().period,'year');
    assert.equal(last().bucket,undefined);
    await button('Compare all systems').click();
    await ready();
    assert.deepEqual(last().systems,[]);
    assert.deepEqual(await totals(),['26','27','28','29']);
    await button(/Systems & sources/).click();
    await button('Choose systems').click();
    await page.getByRole('checkbox',{name:'Access Worker'}).check();
    await button('Apply scope').click();
    await ready();
    assert.deepEqual(last().sources,[other]);
    assert.deepEqual(await totals(),['1','1','1','1']);
    await page.locator('.eh-system-strip').getByRole('button',{name:/Gateway/}).click();
    await ready();
    assert.deepEqual(last().systems,[A]);
    assert.equal(last().sources,undefined);
    assert.deepEqual(await totals(),['25','26','27','28']);
    await button(/Systems & sources/).click();
    await button('This system').click();
    await button('Apply scope').click();
    await ready();
    assert.equal(last().sources,undefined);
    const select=async(field,value)=>{await page.getByLabel(field,{exact:true}).selectOption(value);await ready();};
    await select('Message match','0');
    assert.deepEqual(await totals(),['24','25','26','27']);
    await select('Group by','received');
    assert.deepEqual(await totals(),['25','25','26','27']);
    assert.match(await page.locator('.eh-late').first().textContent(),/Arrival \+71h/);
    await select('Time zone','Europe/Chisinau');
    assert.equal(last().timezone,'Europe/Chisinau');
    assert.ok(queries.slice(1).every(q=>q.as_of===asOf));
    await page.setViewportSize({width:390,height:844});
    assert.ok(await overflow()<=1);
    await page.locator('.eh-body').evaluate(el=>{el.scrollTop=0;});
    await shot('mobile');
    // Permission can disappear between two reads of the same search.
    // Do not leave the partial chart, reference or source picker visible.
    revoke=true;
    await button('Refresh').click();
    await page.locator('.eh-status').waitFor();
    await page.locator('.eh-rows').waitFor();
    await button(/Systems & sources/).click();
    await page.getByText(/cannot read the requested event history/).waitFor();
    assert.equal(await page.locator('.eh-rows,.eh-heat,.eh-original,.eh-scope').count(),0);
    assert.deepEqual(await totals(),['—','—','—','—']);
    assert.ok(await button(/Systems & sources/).isDisabled());
    await db('role_permissions').insert({role_name:'reader',permission:'events:view'});
    invalidateRoleCache('reader');
    await button('Retry').click();
    await ready();
    assert.equal(await page.locator('.eh-scope').count(),0);
    invalid=true;
    await button('Refresh').click();
    await page.getByText(/Could not verify/).waitFor();
    assert.equal(await page.locator('.eh-rows,.eh-original').count(),0);
    await page.keyboard.press('Escape');
    await page.locator('.eh-dialog').waitFor({state:'detached'});
    await button('Event history').waitFor();
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({queries:queries.length,history:true,heatmap:168,paging:true,late:true,scope:true,mobile:true,wrongOwnerBlocked:true}));
  }catch(error){
    await shot('failure');
    console.error(errors,queries.at(-1),(await page.locator('body').innerText()).slice(-750));
    throw error;
  }finally{
    await browser.close();
    fixture.close();
    await app.close();
    await closeDb();
    await pg.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
