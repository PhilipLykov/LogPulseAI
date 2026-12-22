// Synthetic integration test, from backend: node --import tsx ../dashboard/bench/source-ops.cjs
// Needs a same-origin dashboard build, Playwright and CHROME_BIN. No live systems.
const assert=require('node:assert/strict'),path=require('node:path'),{chromium}=require('playwright');
const repo=path.resolve(__dirname,'../..');
const local=require('node:module').createRequire(path.join(repo,'backend/package.json'));
const fixture=require(path.join(repo,'dashboard/bench/fixture.cjs'));
const {getDb,closeDb}=local('./src/db/index.ts'), {PGlite}=local('@electric-sql/pglite');
const {systemGroupKey}=local('./src/modules/discovery/selection.ts');
const {matchSource}=local('./src/modules/ingest/sourceMatch.ts');
const A='aa222222-2222-4222-a222-222222222222',S='cc222222-2222-4222-a222-222222222222';
const pause=ms=>new Promise(done=>setTimeout(done,ms));
(async()=>{
  const pg=new PGlite(),db=getDb();
  db.client.acquireConnection=async()=>({query({text,values},cb){
    pg.query(text,values).then(r=>cb(null,{...r,command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:r.affectedRows}),cb);
  }});
  db.client.releaseConnection=async()=>{};
  let browser;
  try{
    await pg.exec(`
      CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
      INSERT INTO app_config VALUES ('discovery_config','{"split_by_program":true,"auto_accept":false}');
      CREATE TABLE monitored_systems(id text PRIMARY KEY,name text,event_source text);
      INSERT INTO monitored_systems VALUES ('${A}','Gateway · Lab','postgresql');
      CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id text,label text,description text,selector jsonb,priority int,parse_profile text,created_at timestamptz,updated_at timestamptz);
      CREATE TABLE audit_log(id text,actor text,action text,resource_type text,resource_id text,details jsonb,ip text,user_id text,session_id text);
      CREATE TABLE discovery_suggestions(id text PRIMARY KEY,suggested_name text,host_pattern text,ip_pattern text,program_patterns jsonb,sample_messages jsonb,
          event_count int,status text,updated_at timestamptz,last_seen_at timestamptz,first_seen_at timestamptz,merge_target_id text,group_key text UNIQUE);
      INSERT INTO discovery_suggestions VALUES ('${S}','Lab','lab','192.0.2.99','["smtp"]','[]',15,'pending',now(),now(),now(),null,'${systemGroupKey('lab','192.0.2.99')}');
      CREATE TABLE events(id text,system_id text,template_id text,message text,timestamp timestamptz,acknowledged_at timestamptz,
        scored_at timestamptz,program text,severity text,host text,service text,source_ip text,log_source_id text,facility text,connector_id uuid,received_at timestamptz);
      CREATE TABLE normal_behavior_templates(id text,system_id text,enabled boolean,pattern text,pattern_regex text,host_pattern text,program_pattern text);
      CREATE TABLE es_event_metadata(system_id text,es_event_id text,template_id text,event_timestamp timestamptz,acknowledged_at timestamptz,scored_at timestamptz);
      CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text DEFAULT 'event',severity_label text,reason_codes jsonb,created_at timestamptz DEFAULT now());
      CREATE TABLE windows(id text PRIMARY KEY,system_id text,from_ts timestamptz,to_ts timestamptz,trigger text DEFAULT 'time',created_at timestamptz DEFAULT now());
      CREATE TABLE effective_scores(window_id text,system_id text,criterion_id int,meta_score real,max_event_score real,effective_value real,updated_at timestamptz);
      CREATE TABLE findings(id text,system_id text,status text,severity text,created_at timestamptz,meta_result_id text);
      CREATE TABLE meta_results(id text,window_id text,meta_scores jsonb,key_event_ids jsonb);
      INSERT INTO windows VALUES ('w','${A}',now()-interval '1 hour',now()-interval '1 minute');
      INSERT INTO effective_scores VALUES ('w','${A}',1,0.2,0,0.2,now());
      INSERT INTO meta_results VALUES ('m','w','{"it_security":0.2}','[]');
      INSERT INTO events(id,system_id,message,timestamp,scored_at) VALUES
        ('recent','${A}','recent',now()-interval '10 minutes',now()),('old','${A}','old',now()-interval '80 minutes',now());
      INSERT INTO event_scores VALUES ('recent',1,0.9);
    `);
    const routes=new Map(),reg=m=>(url,opts,handler)=>routes.set(m+' '+url.slice(8),handler);
    const app={post:reg('POST'),get:reg('GET'),put:reg('PUT'),delete:reg('DELETE'),log:{warn(){},info(){},error(){}}};
    for(const mod of ['Source','Discovery','Dashboard','Event']){
      const dir=mod.toLowerCase()+(['Source','Event'].includes(mod)?'s':'');
      await local('./src/modules/'+dir+'/routes.ts')['register'+mod+'Routes'](app);
    }
    async function api(route,body,params={},query={},actor='lab-A'){
      let status=200;
      const json=await routes.get(route)({params,query,body,ip:'127.0.0.1',currentUser:{username:actor,id:actor}},
        {code(c){status=c;return this;},send(data){return data;},header(){return this;}});
      return {status,json};
    }
    const score=async()=>Number((await db('effective_scores').first()).max_event_score);
    const acked=()=>db('events').whereNotNull('acknowledged_at').pluck('id');
    const target=(ip,program='smtp')=>matchSource(db,{host:'lab',program,source_ip:'192.0.2.'+ip});
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,
      args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1350,height:920}});
    const p=await context.newPage();p.setDefaultTimeout(4300);
    const click=name=>p.getByRole('button',{name,exact:true}).click(),tab=name=>p.getByRole('tab',{name}).click();
    // Browsers on HTTP have getRandomValues but may have no randomUUID.
    await p.addInitScript(()=>Object.defineProperty(crypto,'randomUUID',{value:undefined}));
    const responses=[],errors=[],creates=[],puts=[],merges=[];let behavior='delay',releaseMerge;
    const delayedMerge=new Promise(done=>{releaseMerge=done;});
    p.on('pageerror',e=>errors.push(e.message));
    await p.route('**/*',async r=>{
      const req=r.request(),u=new URL(req.url());
      if(u.origin!==origin)return r.abort();
      const k=u.pathname.slice(8),m=req.method(),body=req.postDataJSON();
      if(k==='systems')return r.fulfill({json:await db('monitored_systems').select('*')});
      const key=k.replace(/^sources\/.+/,'sources/:id').replace(/^systems\/.+\/recalculate-scores/,'systems/:systemId/recalculate-scores')
        .replace(/^discovery\/suggestions\/.+\/(merge|accept)$/,'discovery/suggestions/:id/$1');
      if(!['dashboard/systems','sources','sources/:id','systems/:systemId/recalculate-scores','events/acknowledge','events/unacknowledge','discovery/config',
          'discovery/suggestions','discovery/suggestions/:id/merge','discovery/suggestions/:id/accept','parse-profiles'].includes(key))return r.continue();
      if(key==='sources'&&m==='POST'){
        creates.push(body);
        if(behavior==='401')return r.fulfill({status:401,json:{error:'Authentication required'}});
      }
      if(key.endsWith('/merge'))merges.push(body);
      if(key==='sources/:id'&&m==='PUT')puts.push(body);
      const id=key.startsWith('discovery/suggestions/:id/')?S:k.split('/').at(-1);
      const actor=req.headers().authorization==='Bearer synthetic-B'?'lab-B':'lab-A';
      const out=await api(m+' '+key,body,{id,systemId:A},Object.fromEntries(u.searchParams),actor);
      if(m!=='GET')responses.push([key,out.status]);
      if(key==='sources'&&m==='POST'&&behavior==='delay'){
        await pause(450);
        return r.fulfill({status:503,json:{error:'Gateway lost response'}});
      }
      if(key.endsWith('/merge')&&out.status===200)await delayedMerge;
      return r.fulfill(out);
    });
    await p.goto(origin);
    await p.locator('input:not([type=password])').first().fill('lab');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    await p.getByText('Gateway · Lab',{exact:true}).first().click();
    async function manage(reopen){
      await click('Manage events');
      await p.getByLabel('Event period').selectOption('1');
      const received=p.waitForResponse('**/events/'+(reopen?'unacknowledge':'acknowledge'));
      await click(reopen?'Reopen events':'Acknowledge events');
      const res=await received;
      assert.deepEqual(res.request().postDataJSON(),{system_id:A,period_hours:1});
      assert.equal(res.status(),200);await res.finished();await p.getByRole('button',{name:'Manage events',exact:true}).waitFor();
    }
    const scoreVisible=()=>p.locator('.drill-down-scores [role="progressbar"][aria-valuenow="41"]').first().waitFor();
    await click('Recalculate scores');await p.getByText(/Updated 1 score records/).waitFor();assert.equal(await score(),.9);await scoreVisible();
    await manage(false);assert.deepEqual(await acked(),['recent']);assert.equal(await score(),0);await p.locator('.drill-down-scores .status-no_data').waitFor();
    await manage(true);assert.deepEqual(await acked(),[]);assert.equal(await score(),.9);await scoreVisible();
    console.log('PASS: actual recalculate/ACK/reopen/dashboard routes. Max 0.9, 0, 0.9. UI 41%, No data, 41%.');
    await p.clock.setFixedTime(new Date(Date.now()-3600000));await manage(false);
    assert.deepEqual(await acked(),['recent']);assert.equal(await score(),0);
    await p.locator('.drill-down-scores .status-no_data').waitFor();
    await manage(true);assert.deepEqual(await acked(),[]);assert.equal(await score(),.9);await scoreVisible();
    console.log('PASS: Last hour with a clock one hour behind applies to the 10-minute event only.');
    await tab('Settings');await p.getByRole('option',{name:/Gateway/}).first().click();
    await click('+ Add Source');
    const label=p.locator('#source-label'),pattern=p.getByLabel('Pattern for group 1 rule 1');
    const description=p.locator('#source-description');
    const contextText='Primary for checkout.\nОстановка записи блокирует все заказы.';
    await description.fill('  '+contextText+'  ');
    await label.fill('Database');await p.getByLabel('Field for group 1 rule 1').selectOption('source_ip');
    await pattern.fill('192.0.2.10');await click('Save');await p.keyboard.press('Enter');
    await p.locator('dialog').getByText('Gateway lost response',{exact:false}).first().waitFor();
    assert.equal(creates.length,1);assert.equal(await label.inputValue(),'Database');
    assert.equal(await description.inputValue(),'  '+contextText+'  ');
    behavior='retry';await click('Save');await p.getByRole('dialog').waitFor({state:'detached'});
    const table=p.getByRole('table',{name:'Log sources'});
    const saved=await api('GET sources',undefined,{}, {system_id:A});
    assert.equal(creates.length,2);
    assert.match(creates[0].request_id,/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
    assert.deepEqual(creates[0],creates[1]);
    assert.equal(creates[0].description,contextText);
    assert.equal(saved.json[0].description,contextText);
    await table.getByText('Description',{exact:true}).click();
    assert.equal(await table.locator('.source-description').evaluate(el=>el.lastChild.textContent),contextText);
    assert.equal(await table.locator('tbody tr').count(),1);assert.equal(saved.json.length,1);
    assert.equal((await db('audit_log').where({action:'source_create'})).length,1);
    assert.ok(saved.json[0].version);
    console.log('PASS: Lost response after commit, one source, one audit receipt, one row in the UI.');
    await table.getByRole('button',{name:'Edit',exact:true}).first().click();
    assert.equal(await description.inputValue(),contextText);
    await pattern.fill('192.0.2.11');await click('Save');await p.getByRole('dialog').waitFor({state:'detached'});
    assert.equal(puts[0].expected_version,saved.json[0].version);
    assert.ok(!Object.hasOwn(puts[0],'description'));
    assert.equal(!!(await target(10)),false);assert.equal((await target(11)).log_source_id,saved.json[0].id);
    await table.getByRole('button',{name:'Edit',exact:true}).first().click();
    const current=(await target(11)).log_source_id;
    const version=(await api('GET sources',undefined,{}, {system_id:A})).json[0].version;
    assert.ok(version);assert.notEqual(version,saved.json[0].version);
    const other=await api('PUT sources/:id',{selector:{source_ip:'^192[.]0[.]2[.]12$'},expected_version:version},{id:current});
    assert.equal(other.status,200);assert.equal((await target(12)).log_source_id,current);
    await description.fill('Keep this draft');
    await label.fill('Database renamed');
    const stale=p.waitForResponse(r=>r.request().method()==='PUT'&&r.url().endsWith('/sources/'+current));
    const reload=p.waitForResponse('**/sources?system_id=*');
    await click('Save');assert.equal((await stale).status(),409);await (await reload).finished();
    assert.equal(await description.inputValue(),'Keep this draft');
    assert.equal(puts[1].expected_version,version);assert.equal(await label.inputValue(),'Database renamed');
    assert.equal(!!(await target(11)),false);assert.equal((await target(12)).log_source_id,current);
    await click('Cancel');
    await table.getByRole('button',{name:'Edit',exact:true}).first().click();
    assert.match(await pattern.inputValue(),/12/);assert.equal(await label.inputValue(),'Database');
    assert.equal(await description.inputValue(),contextText);
    const nextText='Weekly failover during maintenance.';
    await description.fill(nextText);
    await click('Save');await p.getByRole('dialog').waitFor({state:'detached'});
    const edited=(await api('GET sources',undefined,{},{system_id:A})).json[0];
    assert.equal(edited.description,nextText);
    assert.notEqual(edited.version,other.json.version);
    assert.equal(puts[2].expected_version,other.json.version);
    await table.getByRole('button',{name:'Edit',exact:true}).first().click();
    assert.equal(await description.inputValue(),nextText);
    await description.fill('   ');
    await click('Save');await p.getByRole('dialog').waitFor({state:'detached'});
    assert.equal(puts[3].description,null);
    assert.equal(puts[3].expected_version,edited.version);
    assert.equal((await db('log_sources').where({id:current}).first()).description,null);
    assert.equal(await table.locator('.source-description').count(),0);
    console.log('PASS: source context survives a lost response, unchanged edits, a conflict, a text-only edit and an explicit clear.');
    console.log('PASS: 409 preserves the draft and protects the other operator’s IP. Reopening shows the new rule.');
    await tab('Discovery');
    const ipMatch=p.getByLabel('Group by source IP'),merge=p.getByLabel('Merge into system');
    await merge.selectOption(A);assert.equal(await p.getByLabel('Split by program').count(),0);
    assert.equal(await ipMatch.isChecked(),true);
    assert.equal((await api('PUT discovery/config',{split_by_program:true})).status,400);
    const changed=await api('PUT discovery/config',{group_by_ip:false,auto_accept:true});assert.equal(changed.status,200);
    const conflict=p.waitForResponse('**/merge');
    await click('Merge');assert.equal((await conflict).status(),409);
    const panel=p.locator('.discovery-panel');
    await panel.getByRole('alert').waitFor();
    assert.equal(await panel.getByRole('button',{name:'Merge',exact:true}).isEnabled(),false);
    assert.deepEqual(merges,[{system_id:A,expected_split_by_program:false}]);
    assert.equal(!!(await target(99,'unrelated')),false);assert.equal(!!(await target(99)),false);
    const refresh=async expected=>{
      const cfg=p.waitForResponse('**/discovery/config');
      const list=p.waitForResponse('**/discovery/suggestions?*');
      await panel.getByRole('button',{name:'Refresh',exact:true}).click();
      await(await cfg).finished();await(await list).finished();await ipMatch.waitFor();
      assert.equal(await ipMatch.isChecked(),expected);
      assert.equal(await p.getByLabel(/Auto-accept suggestions/).isChecked(),!expected);
    };
    const restore=async()=>{
      assert.equal((await api('PUT discovery/config',{group_by_ip:true,auto_accept:false})).status,200);
      await refresh(true);
    };
    await restore();
    // Both single and batch acceptance must keep the displayed grouping,
    // even when another operator changed it in the meantime.
    for (const batch of [false,true]) {
      assert.equal((await api('PUT discovery/config',{group_by_ip:false,auto_accept:batch})).status,200);
      if(batch)await panel.locator('.discovery-card-checkbox').check();
      const pending=p.waitForResponse('**/accept');
      await click(batch?'Accept 1':'Accept');
      const cancelled=await pending;
      assert.equal(cancelled.request().postDataJSON().expected_split_by_program,false);
      assert.equal(cancelled.status(),409);
      await panel.getByRole('alert').waitFor();
      assert.equal((await db('monitored_systems')).length,1);
      await restore();
    }
    assert.equal((await api('PUT discovery/config',{group_by_ip:true,auto_accept:false})).status,200);
    await panel.locator('input[type=number]').first().fill('11');
    const saveConfig=p.waitForResponse('**/discovery/config');
    await click('Save Configuration');
    assert.deepEqual((await saveConfig).request().postDataJSON(),{min_events_threshold:11});
    await panel.getByText('Configuration saved.',{exact:true}).waitFor();
    assert.equal(await ipMatch.isChecked(),true);
    assert.equal(await p.getByLabel(/Auto-accept suggestions/).isChecked(),false);
    await merge.selectOption(A);
    const first=p.waitForResponse('**/merge');
    await click('Merge');
    const mergeButton=panel.getByRole('button',{name:'Merge',exact:true});
    try {
      assert.equal(await mergeButton.isEnabled(),false);
      await mergeButton.evaluate(el=>el.click());
    } finally {releaseMerge();}
    assert.equal((await first).status(),200);
    await panel.getByRole('status').waitFor();
    assert.deepEqual(merges,[{system_id:A,expected_split_by_program:false},{system_id:A,expected_split_by_program:false}]);
    assert.deepEqual(responses.filter(x=>x[0].endsWith('/merge')).map(v=>v[1]),[409,200]);
    assert.equal((await db('log_sources').where({label:'Lab'})).length,1);
    assert.equal(!!(await target(99,'unrelated')),true);assert.equal(!!(await target(99)),true);
    assert.equal(await panel.getByRole('alert').count(),0);
    console.log('PASS: Stale merge rejected. Refresh updates both settings. Two clicks make one system rule covering multiple services.');
    await p.getByRole('button',{name:'Configure System'}).click();
    await click('+ Add Source');await label.fill('Expired');await pattern.fill('blocked');
    {
      // A second, ordinary tab in the same throwaway profile logs out and in.
      const q=await p.context().newPage();q.setDefaultTimeout(3200);
      await q.route('**/*',async r=>{
        const u=new URL(r.request().url());
        if(u.origin!==origin)return r.abort();
        if(!u.pathname.endsWith('/auth/login'))return r.continue();
        const res=await(await r.fetch()).json();
        return r.fulfill({json:{token:'synthetic-B',user:{...res.user,id:'lab-B',username:'lab-B'}}});
      });
      await q.goto(origin);await q.getByRole('button',{name:'Logout'}).click();
      await q.locator('input:not([type=password])').first().fill('lab-B');await q.locator('input[type=password]').fill('synthetic');
      await q.locator('button[type=submit]').click();await q.getByText('Gateway · Lab',{exact:true}).first().waitFor();
      await p.bringToFront();
      if(await label.isVisible()){
        await click('Save');
        await p.locator('dialog').getByText(/Session changed/).waitFor();
        await click('Cancel');
      }
      assert.equal(creates.length,2);
      assert.equal((await db('audit_log').where({action:'source_create'}).whereRaw("details->>'label'='Expired'")).length,0);
      await q.close();
    }
    await p.reload();
    await tab('Settings');await p.getByRole('option',{name:/Gateway/}).first().click();
    behavior='401';await click('+ Add Source');await label.fill('Test B');await pattern.fill('blocked');
    await click('Save');await p.locator('input[type=password]').waitFor();
    assert.equal(await label.isVisible(),false);
    assert.equal(creates.length,3);assert.notEqual(creates[0].request_id,creates[2].request_id);
    assert.equal((await db('log_sources')).length,2);
    console.log('PASS: Another login cannot commit the old draft. A 401 closes the editor and opens login.');
    assert.deepEqual(errors,[]);
  }finally{
    if(browser)await browser.close();fixture.close();await closeDb();await pg.close();
  }
})().catch(e=>{console.error(e.message);process.exitCode=1;});
