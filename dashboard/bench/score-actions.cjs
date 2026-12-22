// From backend: node --import tsx ../dashboard/bench/score-actions.cjs
// Uses only the loopback fixture, disposable PGlite and real route handlers.
// Requires a same-origin dashboard build, Playwright and CHROME_BIN.
const assert=require('node:assert/strict'),path=require('node:path'),{chromium}=require('playwright');
// DASHBOARD_DIST can point to a separate Vite build instead of dashboard/dist.
const repo=path.resolve(__dirname,'../..');
const local=require('node:module').createRequire(path.join(repo,'backend/package.json'));
const fixture=require(path.join(repo,'dashboard/bench/fixture.cjs'));
const {getDb,closeDb}=local('./src/db/index.ts'), {PGlite}=local('@electric-sql/pglite');
const A='aa222222-2222-4222-a222-222222222222',B='bb222222-2222-4222-a222-222222222222';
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
      CREATE TABLE monitored_systems(id text PRIMARY KEY,name text,event_source text);
      INSERT INTO monitored_systems VALUES ('${A}','Gateway · Lab','postgresql');
      CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id text,label text,selector jsonb,priority int,parse_profile text,created_at timestamptz,updated_at timestamptz);
      CREATE TABLE audit_log(id text,actor text,action text,resource_type text,resource_id text,details jsonb,ip text,user_id text,session_id text);
      CREATE TABLE criteria(id int,slug text,name text);
      INSERT INTO criteria VALUES (1,'it_security','IT Security');
      INSERT INTO monitored_systems VALUES ('${B}','Запасной','postgresql');
      CREATE TABLE events(id text,system_id text,template_id text,message text,timestamp timestamptz,acknowledged_at timestamptz,
        scored_at timestamptz,program text,severity text,host text,service text,source_ip text,log_source_id text,facility text,connector_id uuid,received_at timestamptz);
      CREATE TABLE normal_behavior_templates(id text,system_id text,enabled boolean,pattern text,pattern_regex text,host_pattern text,program_pattern text);
      CREATE TABLE es_event_metadata(system_id text,es_event_id text,template_id text,event_timestamp timestamptz,acknowledged_at timestamptz,scored_at timestamptz);
      CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text DEFAULT 'event',severity_label text,reason_codes jsonb,created_at timestamptz DEFAULT now());
      CREATE TABLE windows(id text PRIMARY KEY,system_id text,from_ts timestamptz,to_ts timestamptz,trigger text DEFAULT 'time',created_at timestamptz DEFAULT now());
      CREATE TABLE effective_scores(window_id text,system_id text,criterion_id int,meta_score real,max_event_score real,effective_value real,updated_at timestamptz);
      CREATE TABLE findings(id text,system_id text,status text,severity text,created_at timestamptz,meta_result_id text);
      CREATE TABLE meta_results(id text,window_id text,meta_scores jsonb,key_event_ids jsonb);
      INSERT INTO windows VALUES ('00000000-0000-4000-8000-000000000003','${A}',now()-interval '1 hour',now()-interval '1 minute');
      INSERT INTO effective_scores VALUES ('00000000-0000-4000-8000-000000000003','${A}',1,0.2,0,0.2,now());
      INSERT INTO meta_results VALUES ('m','00000000-0000-4000-8000-000000000003','{"it_security":0.2}','[]');
      INSERT INTO events(id,system_id,message,timestamp,scored_at) VALUES
        ('recent','${A}','recent',now()-interval '10 minutes',now()),('old','${A}','old',now()-interval '80 minutes',now());
      INSERT INTO event_scores VALUES ('recent',1,0.9);
    `);
    const routes=new Map(),reg=m=>(url,opts,handler)=>routes.set(m+' '+url.slice(8),handler);
    const app={post:reg('POST'),get:reg('GET'),put:reg('PUT'),delete:reg('DELETE'),log:{warn(){},info(){},error(){}}};
    for(const mod of ['Scores','Dashboard','Event']){
      const dir=mod.toLowerCase()+(mod==='Event'?'s':'');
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
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,
      args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1350,height:920}});
    const p=await context.newPage();p.setDefaultTimeout(4300);
    const click=name=>p.getByRole('button',{name,exact:true}).click(),tab=name=>p.getByLabel('Main navigation').getByRole('tab',{name}).click();
    const requests=[],errors=[];
    let releaseAck;
    const holdAck=new Promise(resolve=>{releaseAck=resolve;});
    let loseReopen=false;
    p.on('pageerror',e=>errors.push(e.message));
    p.on('dialog',d=>d.accept());
    await p.route('**/*',async r=>{
      const req=r.request(),u=new URL(req.url());
      if(u.origin!==origin)return r.abort();
      if(!u.pathname.startsWith('/api/v1/'))return r.continue();
      const k=u.pathname.slice(8),m=req.method(),body=req.postDataJSON();
      if(k==='systems')return r.fulfill({json:await db('monitored_systems').select('*')});
      const key=k.replace(/^systems\/[^/]+\//,'systems/:systemId/');
      if(!['dashboard/systems','systems/:systemId/recalculate-scores','events/acknowledge-group','events/unacknowledge-group',
          'events/unacknowledge','events/acknowledge','systems/:systemId/event-scores/grouped'].includes(key))return r.continue();
      const systemId=k.startsWith('systems/')?k.split('/')[1]:A;
      if(m==='POST')requests.push({key,body});
      if(key==='events/acknowledge-group')await holdAck;
      const out=await api(m+' '+key,body,{systemId},Object.fromEntries(u.searchParams));
      if(out.status>=400)console.log('API error',k,out.status,out.json?.error);
      if(key==='events/unacknowledge-group'&&loseReopen&&out.status===200){
        loseReopen=false;
        return r.fulfill({status:503,json:{error:'Reply lost at proxy'}});
      }
      return r.fulfill(out);
    });
    await p.goto(origin);
    await p.locator('input:not([type=password])').first().fill('lab');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    const open=name=>p.getByRole('listitem',{name:'View details for '+name}).click();
    const btn=name=>p.getByRole('button',{name,exact:true});
    const back=()=>click('Back to systems overview');
    const first=()=>open('Gateway · Lab');
    const criterion=()=>p.getByText('IT Security',{exact:true}).first().click();
    const score41=()=>p.locator('.drill-down-scores [role=progressbar][aria-valuenow="41"]').first();
    const noData=p.locator('.drill-down-scores .status-no_data');
    await first();await click('Recalculate scores');
    await p.getByText(/Updated 1 score records/).waitFor();
    assert.equal(await score(),.9);await score41().waitFor();
    await criterion();await btn('Ack').waitFor();
    // Delay the first write before the transaction. A premature period reopen
    // would see zero affected rows, then the older ACK would take effect.
    const ackSent=p.waitForRequest('**/events/acknowledge-group');
    const ackDone=p.waitForResponse('**/events/acknowledge-group');
    ackDone.catch(()=>{});
    await click('Ack');await ackSent;
    const blocked = async () => (await btn('Manage events').isDisabled()) && (await btn('Recalculate scores').isDisabled());
    try{
      const applied=p.waitForResponse('**/event-scores/grouped?*');applied.catch(()=>{});
      await p.getByLabel('Include acknowledged').check();await applied;
      const refreshed=p.waitForResponse('**/dashboard/systems');
      await click('Refresh dashboard data');await refreshed;
      assert.ok(await blocked(),'pending group ACK must exclude a conflicting period change or recalculation');
      await tab('Settings');await p.getByRole('option',{name:/Gateway/}).waitFor();
      await tab('Dashboard');await open('Запасной');
      assert.equal(await btn('Manage events').isEnabled(),true,'different system should stay independent');
      await back();await first();await criterion();
      await p.locator('.criterion-group-row').first().waitFor();
      assert.ok(await blocked(),'same system unlocked after leaving and reopening the dashboard');
      assert.equal(await p.locator('.btn-ack-group').first().isDisabled(),true);
      assert.deepEqual(requests.map(x=>x.key),['systems/:systemId/recalculate-scores','events/acknowledge-group']);
    }finally{releaseAck();}
    assert.equal((await ackDone).status(),200);
    await noData.waitFor();assert.deepEqual(await acked(),['recent']);assert.equal(await score(),0);
    console.log('PASS: pending ACK survives filter changes, refresh, Settings and a visit to another independent system.');

    // This time the mutation commits, but the browser receives a proxy error.
    // Reload the snapshot and the active group without resending the mutation.
    await p.getByLabel('Review acknowledged events').selectOption('it_security');
    await btn('Reopen group').waitFor();
    loseReopen=true;
    const reopened=p.waitForResponse('**/events/unacknowledge-group');
    await click('Reopen group');assert.equal((await reopened).status(),503);
    await p.locator('.bulk-ack-error').waitFor();
    assert.deepEqual(await acked(),[]);assert.equal(await score(),.9);
    await p.locator('.bulk-ack-error').filter({hasText:'before retrying'}).waitFor();
    await score41().waitFor();
    await btn('Ack').waitFor();
    assert.equal(await noData.isVisible(),false);
    assert.equal(await btn('Reopen group').isVisible(),false);
    assert.deepEqual(requests.map(x=>x.key),['systems/:systemId/recalculate-scores','events/acknowledge-group','events/unacknowledge-group']);
    assert.deepEqual(requests[1].body,{system_id:A,group_key:'recent'});
    assert.deepEqual(requests[2].body,requests[1].body);
    console.log('PASS: lost response after Reopen. Scores 41% / No data / 41%, one group ACK and one Reopen.');

    // The lock is released after both success and a lost response.
    for(const reopen of [false,true]){
      await click('Manage events');
      await p.getByLabel('Event period',{exact:true}).selectOption('1');
      await click(reopen?'Reopen events':'Acknowledge events');
      await (reopen?score41():noData).waitFor();
      assert.equal(requests.at(-1).key,reopen?'events/unacknowledge':'events/acknowledge');
      assert.deepEqual(requests.at(-1).body,{system_id:A,period_hours:1});
      assert.deepEqual(await acked(),reopen?[]:['recent']);
    }
    assert.equal(requests.length,5);
    console.log('PASS: a subsequent explicit period ACK and Reopen are possible and preserve older events.');
    // A late event in the ACK window does not let a stale high score become zero.
    // A newer published window is already complete, so checking only the latest
    // score_status would miss the problem in the older window.
    await back();await first();await criterion();await btn('Ack').waitFor();
    await db('events').insert({system_id:A,id:'late',message:'Late sample',timestamp:db.raw("now()-interval '5 minutes'")});
    const latest='00000000-0000-4000-8000-000000000004';
    await db('windows').insert({id:latest,system_id:A,from_ts:db.raw("now()-interval '1 minute'"),to_ts:db.raw("now()")});
    await db('events').insert({system_id:A,id:'new',message:'Measured normal',timestamp:db.raw("now()-interval '30 seconds'"),scored_at:db.raw("now()")});
    await db('meta_results').insert({id:'m2',window_id:latest,meta_scores:{it_security:0},key_event_ids:'[]'});
    await db('effective_scores').insert({window_id:latest,system_id:A,criterion_id:1,meta_score:0,max_event_score:0,effective_value:0,updated_at:db.raw('now()')});
    const stored=()=>db('effective_scores').where({window_id:'00000000-0000-4000-8000-000000000003'}).first();
    const ackLate=p.waitForResponse('**/events/acknowledge-group');
    await click('Ack');
    const lateStatus=(await (await ackLate).json()).recalc_status;
    console.log('late ACK status',lateStatus);
    assert.equal(lateStatus,'pending_scoring');
    await p.getByText(/Published windows will refresh/).waitFor();
    assert.equal((await stored()).max_event_score,.9);
    const recalculated=p.waitForResponse('**/recalculate-scores');
    await click('Recalculate scores');
    const reply=await (await recalculated).json();
    const status=p.locator('.reeval-msg').filter({hasText:/Last recalculation/});
    await status.waitFor();
    const message=await status.innerText();
    const durable=!!await db('app_config').where({key:'ack-recalc:'+A}).first('key');
    const snapshot=await api('GET dashboard/systems',null,{},{});
    const fresh=(snapshot.json.systems??snapshot.json).find(row=>row.id===A);
    console.log(JSON.stringify({reply,durable,message,max:(await stored()).max_event_score,latestStatus:fresh.score_status}));
    assert.equal(fresh.score_status,'ready');
    assert.ok(durable);
    assert.equal((await stored()).max_event_score,.9);
    assert.match(message,/windows with pending events|pending scoring|incomplete windows/i);
    assert.equal(reply.skipped_windows,true);
    assert.equal(reply.pending_windows,undefined);
    await back();
    await p.getByText('Review the last update in system details.').waitFor();
    await first();
    await db('events').where({system_id:A,id:'late'}).update({scored_at:db.raw('now()')});
    const done=p.waitForResponse('**/recalculate-scores');
    await click('Recalculate scores');
    const after=await (await done).json();
    assert.equal(after.skipped_windows,undefined);
    assert.equal(after.updated_rows,1);
    await status.filter({hasText:/Updated 1 score records/}).waitFor();
    assert.doesNotMatch(await status.innerText(),/skipped/i);
    assert.equal((await stored()).max_event_score,0);
    assert.equal(requests.length,8);
    console.log('PASS: a newer ready window does not hide an incomplete ACK window, and rescoring clears the warning.');

    assert.deepEqual(errors,[]);
  }finally{
    if(browser)await browser.close();fixture.close();await closeDb();await pg.close();
  }
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
