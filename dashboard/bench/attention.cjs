// Build the same-origin dashboard, then run from backend using
// node --import tsx ../dashboard/bench/attention.cjs with Playwright and CHROME_BIN.
// No outside network. The incident endpoints use the real Fastify plugin and PGlite.
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { chromium } = require('playwright');
const local = require('node:module').createRequire(require('node:path').resolve(__dirname, '../../backend/package.json'));
const fixture = require('./fixture.cjs');
const { PGlite } = local('@electric-sql/pglite');
const { getDb, closeDb } = local('./src/db/index.ts');
const { up } = local('./src/db/migrations/042_attention.ts');
const { attentionRoutes } = local('./src/modules/attention/routes.ts');
const fastify = local('fastify');
const A = 'aa222222-2222-4222-a222-222222222222', B = randomUUID(), C = randomUUID();
const sibling = randomUUID(), rule = randomUUID(), parent = randomUUID(), child = randomUUID();
const now = new Date().toISOString();
const systems = [
  { id: A, name: 'Billing', description: '📘'.repeat(120) + ' Depends on db [a]. <img src=x> Cachex is separate.' },
  { id: B, name: 'DB [A]', description: 'Billing is a client. Does not depend on Cache.' },
  { id: C, name: 'Cache', description: '' },
].map(row => ({...row,event_source:'postgresql',retention_days:30}));
const button = (node, name) => node.getByRole('button',{name,exact:typeof name==='string'});
const tab = (node, name) => node.getByRole('tab',{name,exact:true});
const wait = (page,value) => page.getByText(value,{exact:true}).first().waitFor();
const rights = ['dashboard:view','events:view','events:acknowledge','systems:view','systems:manage'];

(async () => {
  const db=getDb(), pg=new PGlite(), app=fastify();
  db.client.pool.min=0;
  db.client.pool.max=1;
  db.client.acquireRawConnection=async()=>({query({text,values},cb){
    pg.query(text,values).then(r=>cb(null,{...r,command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:r.affectedRows}),cb);
  }});
  db.client.destroyRawConnection=async()=>{};
  const browser = await chromium.launch({ executablePath:process.env.CHROME_BIN, headless:true });
  try {
    await pg.exec(`
      CREATE TABLE users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),username text,role text,is_active boolean DEFAULT true);
      CREATE TABLE sessions(id uuid DEFAULT gen_random_uuid(), user_id uuid,token_hash text,expires_at timestamptz);
      CREATE TABLE role_permissions(role_name text,permission text);
      INSERT INTO users(username,role) VALUES ('owner','owner');
      CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text DEFAULT 'postgresql');
      CREATE TABLE app_config(key text PRIMARY KEY,value jsonb NOT NULL);
      CREATE TABLE events(system_id uuid,program text,message text,timestamp timestamptz,received_at timestamptz,id uuid DEFAULT gen_random_uuid());
      INSERT INTO events VALUES
        ('${A}','billing','{"queue":"exports","job_id":"private-job","target":"private-target","status":"retrying"}',now(),now()),
        ('${A}','billing','Normal operation',now(),now()),
        ('${B}','systemd','Started storage.service.',now(),now());
      INSERT INTO monitored_systems(id) VALUES ('${A}'), ('${B}'), ('${C}');
      CREATE TABLE normal_behavior_templates(id uuid PRIMARY KEY,system_id uuid,enabled boolean,pattern_regex text);
      INSERT INTO normal_behavior_templates VALUES ('${rule}','${A}',false,'^Expected$');
      CREATE TABLE windows(id uuid PRIMARY KEY);
      CREATE TABLE audit_log(id uuid PRIMARY KEY,actor text,action text,resource_type text,resource_id text,details jsonb,ip text,user_id uuid,session_id uuid);
    `);
    await db('sessions').insert({user_id:(await db('users').first()).id, token_hash:createHash('sha256').update('isolated').digest('hex'), expires_at:new Date(Date.now()+3600000)});
    await db('role_permissions').insert(rights.map(permission=>({role_name:'owner',permission})));
    await db.transaction(up);
    const stream=randomUUID();
    await pg.exec(`
      CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid,label text);
      ALTER TABLE events ADD log_source_id uuid, ADD host text, ADD service text, ADD source_ip text,
        ADD connector_id uuid, ADD scored_at timestamptz, ADD acknowledged_at timestamptz;
      ALTER TABLE normal_behavior_templates ADD host_pattern text, ADD program_pattern text;
      CREATE TABLE event_scores(event_id text,score real,score_type text,criterion_id int,reason_codes jsonb,created_at timestamptz);
    `);
    await app.register(attentionRoutes,{prefix:'/api/attention'});
    await db('attention_incidents').insert({
      id:parent, system_id:B, incident_key:'outage',resource:'storage',kind:'failure',level:'action',state:'open',
      data:JSON.stringify({observedHost:'archive-7.example'}),title:'Write failure', detail:'Cannot persist reports',count:9,evidence:JSON.stringify(['evt']),
    });
    await db('attention_incidents').insert([
      { id:sibling, system_id:B, incident_key:'second',resource:'reports',kind:'failure',level:'action',state:'open',
        title:'Secondary interruption',detail:'Separate symptom',count:3,parent_id:parent },
      { id:child, system_id:A, incident_key:'timeout',resource:'service',kind:'failure',level:'review',state:'open',
        title:'Worker timeout',detail:'Downstream retry',parent_id:parent },
      { id:randomUUID(),system_id:A,incident_key:'resolved',resource:'service',kind:'failure',level:'action',state:'resolved',
        title:'Earlier interruption',detail:'Recovered',resolved_at:now },
    ]);
    await new Promise(r=>fixture.listen(0,'127.0.0.1',r));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const writes=[], errors=[];
    let mismatch=true;
    async function login(permissions, legacy=false) {
      const page=await browser.newPage({ serviceWorkers:'block', viewport:{width:390,height:830} });
      page.on('pageerror',e=>errors.push(e.message));
      page.setDefaultTimeout(7000);
      await page.route('**/*',async route=>{
        const r=route.request(), url=new URL(r.url());
        if (url.origin!==origin) return route.abort();
        const path=url.pathname;
        if (/\/auth\/(login|me)$/.test(path)) {
          const d=await (await route.fetch()).json();
          return route.fulfill({json:{...d,user:{...d.user,permissions,role:'operator'}}});
        }
        if (path.startsWith('/api/attention/')) {
          if (legacy) return route.fulfill({status:404,json:{error:'Missing'}});
          if (r.method()!=='GET') writes.push(path);
          const res=await app.inject({method:r.method(),url:path+url.search,payload:r.postDataJSON()||undefined,headers:{authorization:r.headers().authorization}});
          if(path.includes('/custom')) assert.equal(res.statusCode,200,path);
          return route.fulfill({status:res.statusCode,json:res.json()});
        }
        if (path==='/api/v1/events/by-ids') {
          assert.deepEqual(r.postDataJSON(),{system_id:B,ids:['evt']});
          return route.fulfill({json:{events:[{ id:'evt', system_id:mismatch?A:B,message:mismatch?'cross-owner leak':'verified failure',timestamp:now }]}});
        }
        if (path==='/api/v1/normal-behavior-templates') {
          const data=(await db('normal_behavior_templates')).map(row=>({...row,pattern:row.pattern_regex,created_at:now,original_message:'Expected'}));
          return route.fulfill({json:data});
        }
        if (path==='/api/v1/systems') return route.fulfill({json:systems});
        if (path==='/api/v1/dashboard/systems') {
          const data=await (await route.fetch()).json();
          return route.fulfill({json:systems.map(s=>({...data[0],...s}))});
        }
        return route.continue();
      });
      await page.goto(origin);
      await page.locator('input:not([type=password])').first().fill('lab');
      await page.locator('input[type=password]').fill('isolated');
      await page.locator('button[type=submit]').click();
      await page.locator('.system-grid').waitFor();
      return page;
    }
    const page=await login(rights);
    const region=page.getByRole('region',{name:'Incidents'});
    await button(region,/Show related signals/).waitFor();
    assert.match(await region.innerText(),/Host · archive-7.example/);
    assert.match(await region.innerText(),/2 related signals · 12 events on one sender/);
    assert.equal(await button(region,/Secondary interruption/).count(),0);
    await button(region,'Show related signals').click();
    await button(region,/Secondary interruption/).first().waitFor();
    await button(region,'Hide related signals').click();
    await button(region,/Write failure/).click();
    assert.doesNotMatch(await region.innerText(),/Linked systems · Billing/);
    await button(region,/Show events/).click();
    await wait(page,'Could not verify event evidence. Try again.');
    assert.doesNotMatch(await region.innerText(),/cross-owner leak/);
    mismatch=false;
    await button(region,/Show events/).click();
    await wait(page,'verified failure');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
    await db('attention_incidents').where({id:parent}).update({count:10});
    await button(region,'Acknowledge incident').click();
    await wait(page,'This incident changed. Review its latest state before acknowledging.');
    await region.getByText(/10 events/).waitFor();
    await button(region,'Acknowledge incident').click();
    await wait(page,'Incident acknowledged. Linked event scores are unchanged.');
    assert.equal((await db('attention_incidents').where({id:child}).first()).state,'open');
    await button(region,/Review 1/).click();
    assert.doesNotMatch(await region.innerText(),/Related to DB \[A\]/);
    await button(region,/History 1/).click();
    await button(region,/Earlier interruption/).click();
    assert.equal(await button(region,'Acknowledge incident').count(),0);
    await button(region,/Needs action 2/).click();
    await button(region,/^DB \[A\] Write failure/).click();
    const close = button(region,'Close incident');
    page.once('dialog',d=>d.dismiss());
    await close.click();
    assert.equal(writes.some(path=>path.endsWith('/resolve')),false);
    await db('attention_incidents').where({id:parent}).update({count:11});
    page.once('dialog',d=>d.accept());
    await close.click();
    await wait(page,'This incident changed. Review its latest state before closing.');
    await region.getByText(/11 events/).waitFor();
    page.once('dialog',d=>d.accept());
    await close.click();
    await wait(page,'Incident closed. Future observations can open a new episode.');
    assert.equal((await db('attention_incidents').where({id:parent}).first()).state,'resolved');
    for (const id of [child,sibling]) {
      const linked = await db('attention_incidents').where({id}).first();
      assert.equal(linked.state,'open');
      assert.equal(linked.parent_id,null);
    }
    await button(region,/History 2/).click();
    await button(region,/Write failure/).click();
    await wait(page,'Operator closed this incident. New evidence can open another episode.');
    console.log('PASS group folding, isolated evidence, ACK and close conflict, independent linked systems and history at 390px');
    await tab(page,'Settings').click();
    await page.locator('.settings-system-item').first().click();
    const modules=page.getByRole('region',{name:'Analysis modules'});
    await button(modules,'Review suggestions').click();
    await modules.getByText(/1 match in 2 sampled events/).waitFor();
    assert.equal(await modules.locator('[data-state=suggested]').count(),1);
    assert.doesNotMatch(await modules.innerText(),/private-job|private-target/);
    assert.equal(await db('app_config').where({key:'analysis_modules:'+A}).first(),undefined);
    await button(modules,'Assign Custom job delivery').click();
    await wait(page,'Custom job delivery assigned for Billing.');
    assert.deepEqual((await db('app_config').where({key:'analysis_modules:'+A}).first()).value,
      {version:1,enabled:['job_delivery'],dismissed:[]});
    assert.equal(await db('app_config').where({key:'analysis_modules:'+B}).first(),undefined);
    assert.equal(await modules.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
    console.log('PASS scoped module suggestion, assignment and readback with the authenticated API and PGlite');
    // Exercise the deployed UI protocol through Fastify, auth and SQL.
    await db('log_sources').insert({id:stream,system_id:A,label:'Billing queue'});
    for(const [state,seconds] of [['blocked',60],['available',30]]) {
      const at=new Date(Date.now()-1000*seconds);
      await db('events').insert({system_id:A,host:'agent',program:'queue',message:'Queue x '+state,
        log_source_id:stream,timestamp:at,received_at:at,scored_at:at});
    }
    const custom=page.getByRole('region',{name:'Custom modules'});
    await button(custom,/^Custom modules/).click();
    await button(custom,'New module').click();
    const find=custom.getByRole('searchbox',{name:'Search messages'});
    for(const [state,side] of [['blocked','problem'],['available','recovery']]) {
      await find.fill(state);
      await button(custom,'Find events').click();
      await button(custom,'Use as '+side).click();
    }
    await custom.getByRole('textbox',{name:'Module name'}).fill('Queue state');
    await button(custom,'Preview last 7 days').click();
    await button(custom,'Save and enable').click();
    await wait(page,'Module enabled for Billing.');
    assert.equal((await db('app_config').where({key:'custom_modules:'+A}).first()).value.rules[0].source_id,stream);
    await button(custom,'Disable').click();
    await button(custom,'Confirm disable').click();
    await wait(page,'Module disabled for Billing.');
    assert.equal((await db('app_config').where({key:'custom_modules:'+A}).first()).value.rules[0].enabled,false);
    console.log('PASS custom search, paired preview, activation, disable and readback through Fastify and PGlite');
    const dependencies=page.getByRole('region',{name:'System dependencies'});
    await button(dependencies,'DB [A]').click();
    assert.equal(await dependencies.locator('q').textContent(), '…' + '📘'.repeat(60) + ' Depends on db [a]. <img src=x> Cachex is separate.');
    assert.equal(await dependencies.locator('q mark').textContent(), 'db [a]');
    assert.equal(await dependencies.locator('img').count(), 0);
    assert.equal(await dependencies.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
    assert.equal(await button(dependencies,'Cache').count(),0);
    assert.equal(await db('system_dependencies').first(),undefined);
    await button(dependencies,'Add dependency').click();
    await wait(page,'Dependency added.');
    await page.locator('.settings-system-item').nth(1).click();
    await wait(page,'Used by Billing');
    assert.deepEqual(await dependencies.locator('q mark').allTextContents(), ['Billing','Cache']);
    assert.match(await dependencies.locator('q').last().textContent(),/Does not depend on Cache/);
    await page.getByLabel('Depends on',{exact:true}).selectOption(A);
    assert.ok(await button(dependencies,'Add dependency').isDisabled());
    await page.setViewportSize({width:1280,height:1000});
    await tab(page,'Normal Behavior').click();
    const modeButton=()=>button(page,new RegExp('Change handling for '+rule.slice(0,8)));
    await modeButton().click();
    await page.locator('.attention-edit select').selectOption('repeat');
    await page.getByLabel('Occurrences',{exact:true}).fill('5');
    await page.getByLabel('Within (seconds)',{exact:true}).fill('900');
    await button(page,'Save handling').click();
    await wait(page,'Saved incident handling for rule '+rule.slice(0,8)+'.');
    assert.deepEqual(await db('attention_policies').first(),{rule_id:rule,mode:'repeat',grace_seconds:120,repeat_count:5,repeat_seconds:900});
    assert.equal((await db('system_dependencies').first()).depends_on,B);
    await modeButton().click();
    await page.locator('.attention-edit select').selectOption('ignore');
    assert.ok(await button(page,'Save handling').isDisabled());
    await page.locator('.attention-edit select').selectOption('transient');
    await page.getByLabel('Grace period (seconds)').fill('45');
    await page.getByText(/Three separate outages on the same resource within 10 minutes/).waitFor();
    await page.getByText(/Review alone does not send a notification/).waitFor();
    await db('normal_behavior_templates').where({id:rule}).update({pattern_regex:'^Changed$'});
    await button(page,'Save handling').click();
    await button(page,'Reload incident settings').waitFor();
    assert.equal((await db('attention_policies').first()).mode,'repeat');
    await button(page,'Reload incident settings').click();
    await modeButton().click();
    assert.equal(await page.locator('.attention-edit code').innerText(),'^Changed$');
    await page.locator('.attention-edit select').selectOption('transient');
    await page.getByLabel('Grace period (seconds)').fill('45');
    await button(page,'Save handling').click();
    await modeButton().waitFor();
    assert.equal((await db('attention_policies').first()).grace_seconds,45);
    await tab(page,'Systems & Sources').click();
    await page.locator('.settings-system-item').first().click();
    page.once('dialog', dialog=>dialog.accept());
    await button(dependencies,'Remove dependency on DB [A]').click();
    await wait(page,'Dependency removed.');
    assert.equal(await db('system_dependencies').first(),undefined);
    assert.equal((await db('attention_policies').first()).mode,'transient');
    await page.close();
    console.log('PASS dependency confirmation and cycle, independent policy update, stale rule, explicit suppression confirmation');
    const previous=writes.length;
    const reader=await login(['dashboard:view','events:view']);
    await button(reader,/Secondary interruption/).click();
    assert.equal(await button(reader,'Acknowledge incident').count(),0);
    await reader.close();
    const older=await login(rights,true);
    await tab(older,'Settings').click();
    await tab(older,'Normal Behavior').click();
    await older.locator('.nb-table').waitFor();
    assert.equal(await older.locator('.attention-mode').count(),0);
    await older.close();
    assert.equal(writes.length,previous);
    assert.deepEqual(errors,[]);
    console.log('PASS read-only role and old server fallback');
  } finally {
    fixture.close();
    await browser.close();
    await app.close();
    await closeDb();
    await pg.close();
  }
})().catch(err=>{ console.error(err);process.exitCode=1; });
