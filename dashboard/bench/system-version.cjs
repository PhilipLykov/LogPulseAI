// From backend: node --import tsx ../dashboard/bench/system-version.cjs
// Set CHROME_BIN and make Playwright available. Set DASHBOARD_DIST to a
// separate Vite build with VITE_API_URL='' or use the default dashboard/dist.
// Only synthetic data, an ephemeral loopback fixture and in-memory PGlite.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const local = require('node:module').createRequire(path.resolve(__dirname, '../../backend/package.json'));
const fixture = require('./fixture.cjs');
const { PGlite } = local('@electric-sql/pglite');
const { getDb, closeDb } = local('./src/db/index.ts');
const { matchSource } = local('./src/modules/ingest/sourceMatch.ts');

(async () => {
  const pg = new PGlite(), db = getDb(), api = local('fastify')();
  db.client.acquireConnection = async () => ({
    query({text, values}, cb) {
      pg.query(text, values).then(r => cb(null, {
        ...r, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: r.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  let browser, releaseSystems;
  const pendingSystems = new Promise(resolve => { releaseSystems = resolve; });
  try {
    const connection = '10000000-0000-4000-8000-000000000001';
    await pg.exec([
      'CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,description text,retention_days int,',
      'tz_name text,tz_offset_minutes int,event_source text,es_connection_id uuid,es_config jsonb,created_at timestamptz,updated_at timestamptz);',
      'CREATE TABLE elasticsearch_connections(id uuid PRIMARY KEY);',
      'CREATE TABLE events(id uuid, system_id uuid, timestamp timestamptz DEFAULT now());',
      'CREATE TABLE es_event_metadata(system_id uuid, es_event_id text, event_timestamp timestamptz DEFAULT now());',
      'CREATE TABLE windows(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), system_id uuid);',
      'CREATE TABLE window_scan_cursors(system_id uuid PRIMARY KEY);',
      'CREATE TABLE event_scores(event_id text, score_type text DEFAULT \'event\', score real);',
      'CREATE TABLE effective_scores(system_id uuid); CREATE TABLE meta_results(window_id uuid);',
      'CREATE TABLE alert_history(system_id uuid); CREATE TABLE findings(system_id uuid);',
      'CREATE TABLE normal_behavior_templates(system_id uuid); CREATE TABLE message_templates(system_id uuid);',
      'CREATE TABLE discovery_suggestions(merge_target_id uuid);',
      'CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid,label text,selector jsonb,priority int,parse_profile text,created_at timestamptz,updated_at timestamptz);',
      'CREATE TABLE audit_log(id uuid,actor text,action text,resource_type text,resource_id text,details jsonb,ip text,user_id text,session_id text);',
    ].join(' '));
    await db('elasticsearch_connections').insert({id:connection});
    // Inject the real handlers without a network listener or real accounts.
    api.addHook('onRoute', route => {
      route.preHandler = async req => { req.currentUser = {id:req.headers['x-test-actor'] || 'lab-A'}; };
    });
    await local('./src/modules/systems/routes.ts').registerSystemRoutes(api);
    await local('./src/modules/sources/routes.ts').registerSourceRoutes(api);
    const other = async (method, key, payload, expected=200) => {
      const out = await api.inject({method, url:'/api/v1/'+key, payload, headers:{'x-test-actor':'lab-B'}});
      assert.equal(out.statusCode,expected,out.body);
      return out.json();
    };
    const original = await other('POST','systems',{name:'Router',retention_days:30,tz_name:'Europe/Chisinau'},201);
    const system = 'systems/'+original.id;
    const activation = {event_source:'elasticsearch',es_connection_id:connection,tz_name:'UTC',retention_days:0,
      es_config:{index_pattern:'unit-*',query_filter:{term:{scope:'lab'}}}};

    browser = await chromium.launch({executablePath:process.env.CHROME_BIN, headless:true,
      args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin = 'http://127.0.0.1:'+fixture.address().port;
    const p = await browser.newPage({serviceWorkers:'block',viewport:{width:1280,height:900}});
    p.setDefaultTimeout(5000);
    const errors=[], writes=[];
    let legacy = false, holdRefresh = false, failRefresh = false;
    p.on('pageerror',err=>errors.push(err.message));
    await p.route('**/*',async route=>{
      const req=route.request(), u=new URL(req.url());
      if (u.origin!==origin) return route.abort();
      const key=u.pathname.slice(8);
      if (key==='elasticsearch/connections') return route.fulfill({json:[{id:connection,name:'Local fixture'}]});
      if (!/^(?:sources|systems)(?:\/|$)/.test(key)) return route.continue();
      const method=req.method(), payload=req.postDataJSON() ?? undefined;
      const res=await api.inject({method,url:u.pathname+u.search,payload});
      if (key==='systems' && method==='GET') {
        if (failRefresh) return route.fulfill({status:503,json:{error:'Refresh unavailable'}});
        if (holdRefresh) await pendingSystems;
      }
      if (legacy && method==='GET' && (key==='systems'||key==='sources')) {
        return route.fulfill({json:res.json().map(row=>({...row,version:undefined}))});
      }
      if (method!=='GET') writes.push({key,method,payload,status:res.statusCode,version:u.searchParams.get('expected_version')});
      return route.fulfill(res.statusCode===204 ? {status:204} : {status:res.statusCode,json:res.json()});
    });
    const dialog=p.getByRole('dialog');
    const click=name=>dialog.getByRole('button',{name,exact:true}).click();
    const systemAction=name=>p.locator('.settings-system-actions').getByRole('button',{name,exact:true}).click();
    const description=p.locator('#system-description');
    const closed=()=>dialog.waitFor({state:'detached'});
    await p.goto(origin);
    await p.locator('input:not([type=password])').first().fill('lab');
    await p.locator('input[type=password]').fill('synthetic');
    await p.locator('button[type=submit]').click();
    await p.getByRole('tab',{name:'Settings'}).click();
    await p.getByRole('option',{name:'Router'}).click();
    await p.getByRole('button',{name:'+ Add Source'}).waitFor();

    // A description-only edit must not revert a concurrent switch to ES,
    // change retention from forever to 30 days, or lose hidden mapping keys.
    await systemAction('Edit');await description.fill('Keep this draft');
    const changed=await other('PUT',system,{...activation,expected_version:original.version});
    await click('Save');
    await dialog.getByRole('alert').waitFor();
    await p.waitForFunction(() => !document.querySelector('.settings-loading'));
    await dialog.locator('button[type=submit]:disabled').waitFor();
    assert.equal(await description.inputValue(),'Keep this draft');
    assert.deepEqual(writes.map(w=>w.status),[409]);
    assert.deepEqual(writes[0].payload,{expected_version:original.version,description:'Keep this draft'});
    assert.deepEqual(await other('GET',system),changed);
    await click('Cancel');await systemAction('Edit');
    await p.locator('#es-connection').waitFor();
    assert.equal(await p.locator('#es-index-pattern').inputValue(),'unit-*');
    assert.equal(await description.inputValue(),'');
    await description.fill('Reviewed');await click('Save');await closed();
    assert.deepEqual(writes[1].payload,{expected_version:changed.version,description:'Reviewed'});
    const saved=await other('GET',system);
    assert.equal(saved.retention_days,0);assert.equal(saved.tz_name,'UTC');
    assert.deepEqual(saved.es_config,activation.es_config);
    console.log('PASS: stale edit kept the draft, explicit reopen preserved ES, timezone and retention.');

    // Confirming an obsolete system must stop before any cascade.
    await systemAction('Delete');
    const replacement=await other('PUT',system,{expected_version:saved.version,name:'Reviewed router',
      event_source:'postgresql',es_connection_id:null,es_config:null});
    await click('Delete System');await closed();
    await p.getByRole('heading',{name:replacement.name,exact:true}).waitFor();
    await p.getByRole('alert').filter({hasText:/review/i}).waitFor();
    assert.equal(writes[2].version,saved.version);assert.equal(writes[2].status,409);
    assert.deepEqual(await other('GET',system),replacement);
    console.log('PASS: stale system deletion rejected and the latest system reloaded.');

    // Change a live source after the confirmation appears, then check both
    // the refreshed UI and the actual routing cache before confirming again.
    await p.getByRole('button',{name:'+ Add Source'}).click();
    await p.locator('#source-label').fill('Original address');
    await p.getByLabel('Field for group 1 rule 1').selectOption('source_ip');
    await p.getByLabel('Pattern for group 1 rule 1').fill('192.0.2.21');
    await click('Save');await closed();
    const [source]=await other('GET','sources?system_id='+original.id);
    const routed=ip=>matchSource(db,{source_ip:'192.0.2.'+ip});
    assert.equal((await routed(21)).log_source_id,source.id);
    const del=label=>p.getByRole('row').filter({hasText:label}).getByRole('button',{name:'Delete'}).click();
    await del(source.label);
    const moved=await other('PUT','sources/'+source.id,{expected_version:source.version,
      label:'New address',selector:{source_ip:'^192[.]0[.]2[.]22$'}});
    await click('Delete Source');await closed();
    await p.getByText(moved.label,{exact:true}).waitFor();
    await p.getByRole('alert').filter({hasText:/review/i}).waitFor();
    assert.equal(writes[4].version,source.version);assert.equal(writes[4].status,409);
    assert.equal(await routed(21),null);assert.equal((await routed(22)).log_source_id,moved.id);
    await del(moved.label);await click('Delete Source');await closed();
    assert.equal(writes[5].version,moved.version);assert.equal(await routed(22),null);
    assert.deepEqual(writes.map(w=>w.status),[409,200,409,201,409,204]);
    console.log('PASS: updated source kept routing after stale DELETE. New confirmation used the latest version.');

    // A legacy server cannot compare versions under lock. A changed list
    // fetched immediately before submitting must still stop the write.
    legacy = true;
    const old=await other('POST','sources',{label:'Legacy source',system_id:original.id,selector:{host:'^old$'}},201);
    await p.reload();
    await p.getByRole('tab',{name:'Settings'}).click();
    await p.getByRole('option',{name:replacement.name}).click();
    await del(old.label);
    await other('PUT','sources/'+old.id,{label:'Legacy renamed'});
    await click('Delete Source');await closed();
    await p.getByText('Legacy renamed',{exact:true}).waitFor();
    await systemAction('Edit');await description.fill('Unsaved');
    await other('PUT',system,{retention_days:180});
    await click('Save');await dialog.getByRole('alert').waitFor();
    assert.equal(await description.inputValue(),'Unsaved');
    assert.equal(writes.length,6);
    assert.equal((await other('GET',system)).retention_days,180);
    console.log('PASS: legacy reads stopped both stale writes before submission.');
    await click('Cancel');
    legacy = false;

    // History can survive removal of the last rule. A conflict should let
    // the operator keep the original store and save the rest of the draft.
    const pgArchive=await other('POST','systems',{name:'Local archive'},201);
    const esArchive=await other('POST','systems',{name:'Search archive',...activation},201);
    const windowsOnly=await other('POST','systems',{name:'Window archive'},201);
    const newRule=await other('POST','systems',{name:'Incoming rule'},201);
    const shared='cf111111-1111-4111-8111-111111111111';
    await db('events').insert({system_id:pgArchive.id,id:shared});
    await db('es_event_metadata').insert({system_id:esArchive.id,es_event_id:shared});
    await db('event_scores').insert({event_id:shared,score:0.9});
    await db('windows').insert({system_id:windowsOnly.id});
    await p.reload();
    await p.getByRole('tab',{name:'Settings'}).click();
    const choose=async row=>{
      await p.getByRole('option',{name:new RegExp('^'+row.name)}).click();
      await p.getByRole('heading',{name:row.name,exact:true}).waitFor();
      await p.waitForFunction(()=>!document.querySelector('.settings-loading'));
    };
    for (const row of [pgArchive,esArchive,windowsOnly,newRule]) {
      const key='systems/'+row.id;
      const external=row.event_source==='elasticsearch';
      const originalName=external?'Elasticsearch':'PostgreSQL';
      const originalRadio=dialog.getByRole('radio',{name:new RegExp(originalName)});
      const note='Keep edits to '+row.name;
      const before=writes.length;
      await choose(row);await systemAction('Edit');await description.fill(note);
      if (external) {
        await p.locator('#es-connection').waitFor();
        await dialog.getByRole('radio',{name:/PostgreSQL/}).check();
      } else {
        await dialog.getByRole('radio',{name:/Elasticsearch/}).check();
        await p.locator('#es-connection').selectOption(connection);
        await p.locator('#es-index-pattern').fill('draft-*');
      }
      if (row===newRule) await other('POST','sources',{system_id:row.id,label:'Added meanwhile',selector:{host:'^new$'}},201);
      // A slow list refresh after the rejected switch must neither block
      // other edits nor roll them back after a successful versioned save.
      holdRefresh=row===pgArchive;
      const staleRead=holdRefresh && p.waitForRequest(r=>r.method()==='GET' && r.url().endsWith('/systems'));
      const response=p.waitForResponse(r=>r.request().method()==='PUT' && r.url().endsWith('/'+key));
      await click('Save');
      const rejected=await response;
      assert.equal(rejected.status(),409);
      const reason=await rejected.json();
      if (row===newRule) assert.match(reason.error,/local log sources/i);
      else assert.equal(reason.code,'SYSTEM_HAS_HISTORY');
      const warning=dialog.getByRole('alert');
      await warning.waitFor();
      const message=await warning.innerText();
      assert.ok(message.includes(reason.error));
      assert.match(message,/\+ Add.*Monitored Systems/);
      assert.doesNotMatch(message,/cancel and reopen/i);
      assert.equal(await description.inputValue(),note);
      assert.ok(await dialog.getByRole('button',{name:'Save',exact:true}).isDisabled());
      if (!external) assert.equal(await p.locator('#es-index-pattern').inputValue(),'draft-*');
      assert.deepEqual(await other('GET',key),row);
      await click('Keep '+originalName);
      assert.ok(await originalRadio.isChecked());
      if (external) assert.equal(await p.locator('#es-index-pattern').inputValue(),activation.es_config.index_pattern);
      assert.equal(await description.inputValue(),note);
      assert.equal(writes.length,before+1,'Keep must not send a request');
      await click('Save');await closed();
      if (staleRead) {
        const request=await staleRead;
        releaseSystems();holdRefresh=false;
        await (await request.response()).finished();
        await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
        assert.equal(await p.locator('.settings-system-header-desc').innerText(),note);
      }
      assert.deepEqual(writes.slice(before).map(w=>w.status),[409,200]);
      assert.deepEqual(writes.at(-1).payload,{description:note,expected_version:row.version});
      const after=await other('GET',key);
      assert.equal(after.description,note);
      assert.equal(after.event_source,row.event_source);
      assert.deepEqual(after.es_config,row.es_config);
      assert.equal(after.es_connection_id,row.es_connection_id);
    }
    console.log('PASS: PG, Elasticsearch and window history plus concurrent local rules preserve drafts and other edits.');

    // A newer system version takes precedence over a source-type conflict.
    await choose(esArchive);await systemAction('Edit');
    await description.fill('Stale switch draft');
    await dialog.getByRole('radio',{name:/PostgreSQL/}).check();
    await other('PUT','systems/'+esArchive.id,{description:'Changed elsewhere'});
    await click('Save');
    await dialog.getByRole('alert').filter({hasText:/cancel and reopen/i}).waitFor();
    assert.equal(await description.inputValue(),'Stale switch draft');
    assert.equal(await dialog.getByRole('button',{name:'Keep Elasticsearch'}).count(),0);
    assert.ok(await dialog.getByRole('button',{name:'Save',exact:true}).isDisabled());
    await click('Cancel');
    console.log('PASS: a stale version cannot be saved through the source conflict controls.');

    // The synthetic PG and ES records share an ID. Show the actual reason
    // instead of inviting a retry that could remove another system’s score.
    await choose(pgArchive);await systemAction('Delete');
    failRefresh=true;
    const deletion=p.waitForResponse(r=>r.request().method()==='DELETE');
    await click('Delete System');await closed();
    const conflict=await deletion;
    assert.equal(conflict.status(),409);
    const reason=await conflict.json();
    assert.equal(reason.code,'AMBIGUOUS_EVENT_OWNER');
    const error=p.getByRole('alert').filter({hasText:reason.error});
    await error.filter({hasText:/could not refresh/i}).waitFor();
    assert.doesNotMatch(await error.innerText(),/retry|try again|review the list before deleting/i);
    assert.equal((await db('events').where({id:shared})).length,1);
    assert.equal((await db('es_event_metadata').where({es_event_id:shared})).length,1);
    assert.equal((await db('event_scores').where({event_id:shared})).length,1);
    assert.equal((await other('GET','systems/'+pgArchive.id)).id,pgArchive.id);
    console.log('PASS: ambiguous event owner prevented deletion and surfaced a specific error without retry guidance.');
    assert.deepEqual(errors,[]);
  } finally {
    releaseSystems();
    if(browser)await browser.close();
    fixture.close();await api.close();await closeDb();await pg.close();
  }
})().catch(err=>{console.error(err.stack);process.exitCode=1;});
