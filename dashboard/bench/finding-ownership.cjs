// From backend run node --import tsx ../dashboard/bench/finding-ownership.cjs
// Repeat with --batch for logout and --routing for Discovery in PGlite.
// Browser tests require Playwright, CHROME_BIN and a same-origin dashboard build.
// Isolated synthetic app. No deployed services, account, or actual log data.
const {createRequire}=require('node:module');
const assert=require('node:assert/strict');
const path=require('node:path');
const root=path.resolve(__dirname,'../..');
const local=createRequire(path.join(root,'backend/package.json'));
const {PGlite}=local('@electric-sql/pglite');
const {getDb,closeDb}=local('./src/db/index.ts');
const {registerDashboardRoutes}=local('./src/modules/dashboard/routes.ts');
const {registerNormalBehaviorRoutes}=local('./src/modules/normalBehavior/routes.ts');
const {registerSourceRoutes}=local('./src/modules/sources/routes.ts');
const {runGroupingEngine}=local('./src/modules/discovery/groupingEngine.ts');
const {matchSource}=local('./src/modules/ingest/sourceMatch.ts');
const fixture=require(path.join(root,'dashboard/bench/fixture.cjs'));
const A='aa222222-2222-4222-a222-222222222222',B='bb222222-2222-4222-a222-222222222222';
const uid='cc222222-2222-4222-a222-222222222222',uid2='dd222222-2222-4222-a222-222222222222';
const now=new Date().toISOString();
const tick=p=>p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
(async()=>{
  const pg=new PGlite(),db=getDb();
  db.client.acquireConnection=async()=>({query({text,values},cb){
    pg.query(text,values).then(r=>cb(null,{...r,command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:r.affectedRows}),cb);
  }});
  db.client.releaseConnection=async()=>{};
  let browser;
  try {
    await pg.exec(`
      CREATE TABLE app_config(key text,value jsonb);
      CREATE TABLE monitored_systems(id uuid,name text,event_source text DEFAULT 'postgresql',description text,created_at timestamptz,updated_at timestamptz);
      INSERT INTO monitored_systems VALUES ('${A}','Gateway · Lab','postgresql');
      CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid,label text,selector jsonb,priority int,
        parse_profile text,created_at timestamptz,updated_at timestamptz);
      CREATE TABLE discovery_buffer(host text,source_ip text,program text,message_sample text,received_at timestamptz DEFAULT now());
      CREATE TABLE discovery_suggestions(id uuid DEFAULT gen_random_uuid(),group_key text UNIQUE,suggested_name text,host_pattern text,
        ip_pattern text,program_patterns jsonb, sample_messages jsonb,event_count int,first_seen_at timestamptz,last_seen_at timestamptz,
        status text,dismissed_until timestamptz,merge_target_id uuid,created_at timestamptz,updated_at timestamptz);
      CREATE TABLE findings(id text,system_id uuid,status text,severity text,text text,created_at timestamptz,acknowledged_at timestamptz,acknowledged_by text,key_event_ids jsonb,meta_result_id uuid);
      INSERT INTO findings VALUES ('open-id','${A}','open','critical','Old open incident',now()-interval '1 day',NULL,NULL,'["${uid}"]');
      INSERT INTO findings SELECT i::text,'${A}','resolved','low','Resolved case '||i,now()-i*interval '1 second' FROM generate_series(1,200) i;
      CREATE TABLE windows(id uuid,system_id uuid,trigger text,from_ts timestamptz,to_ts timestamptz,created_at timestamptz);
      CREATE TABLE audit_log(id text,actor text,action text,resource_type text,resource_id text,details jsonb,ip text,user_id text,session_id text);
      CREATE TABLE meta_results(id uuid,window_id uuid,meta_scores jsonb);
      CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,effective_value real,meta_score real,max_event_score real);
      CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text,reason_codes jsonb,created_at timestamptz DEFAULT now());
      CREATE TABLE events(id uuid,system_id uuid,timestamp timestamptz,message text,host text,program text,acknowledged_at timestamptz,scored_at timestamptz);
      INSERT INTO events VALUES ('${uid}','${B}',now(),'Example message','foreignhost','foreignprogram');
      CREATE TABLE normal_behavior_templates(system_id uuid,enabled boolean,program_pattern text,host_pattern text,pattern_regex text);
    `);
    const handlers=new Map(), register=(path,opts,fn)=>handlers.set(path,fn);
    const app={get:register,post:register,put:register,delete:register,log:{error(){},warn(){},info(){}}};
    await registerDashboardRoutes(app); await registerNormalBehaviorRoutes(app);
    const api=async(path,req={})=>{
      let status=200;
      const json=await handlers.get('/api/v1/'+path)({ip:'127.0.0.1',currentUser:{id:'lab-1',username:'lab'},params:{id:A},query:{},...req},
        {code(n){status=n;return this;},header(){return this;},send(data){return data;}});
      return {status,json};
    };
    if(process.argv.includes('--routing')){
      await registerSourceRoutes(app);
      const source=await api('sources',{body:{system_id:A,label:'Error watch',priority:70,selector:{severity:'^error$'}}});
      assert.equal(source.status,201);
      const identity={host:'lab-gw',source_ip:'192.0.2.42',program:'daemon'};
      const target=()=>matchSource(db,{...identity,severity:'error'});
      const first=await target();
      assert.equal(first.system_id,A);assert.equal(await matchSource(db,{...identity,severity:'info'}),null);
      await db('app_config').insert({key:'discovery_config',value:JSON.stringify({enabled:true,auto_accept:true})});
      await db('discovery_buffer').insert(Array.from({length:12},(_,i)=>({...identity,message_sample:'Synthetic info '+i})));
      await runGroupingEngine(db);
      const second=await target();
      const rules=await db('log_sources').orderBy('priority').select('label','priority','selector');
      console.log('Routing before (error to configured system)',first.system_id===A,'after auto-accept',second.system_id===A,
        'suggestion status',(await db('discovery_suggestions').first())?.status,'rules',JSON.stringify(rules));
      assert.equal(second.system_id,A);
      assert.equal((await db('discovery_suggestions').first()).status,'pending');
      assert.equal(rules.length,1);
      return;
    }
    const one=await api('dashboard/systems');
    assert.equal(one.json[0].active_findings.critical,1);
    console.log('PG active, all 200, status=open counts',one.json[0].active_findings.total,
      (await api('systems/:id/findings',{query:{limit:'200'}})).json.length,
      (await api('systems/:id/findings',{query:{status:'open'}})).json.length);
    const {chromium}=require('playwright');
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,
      args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const open=async(test,route)=>{
      const p=await browser.newPage({serviceWorkers:'block'});p.setDefaultTimeout(3800);
      const errors=[];
      p.on('pageerror',err=>errors.push(err.message));
      await p.route('**/*',async r=>{
        const u=new URL(r.request().url());
        if(u.origin!==origin)return r.abort();
        const handled=await route(r,u);
        if(handled!==false)return;
        if(u.pathname.endsWith('/dashboard/systems'))return r.fulfill(await api('dashboard/systems'));
        if(u.pathname.endsWith('/findings'))return r.fulfill(await api('systems/:id/findings',{query:Object.fromEntries(u.searchParams)}));
        if(u.pathname.endsWith('/findings/open-id/acknowledge'))return r.fulfill(await api('findings/:findingId/acknowledge',{params:{findingId:'open-id'}}));
        return r.continue();
      });
      await p.goto(origin);
      await p.locator('input:not([type=password])').first().fill('lab');
      await p.locator('input[type=password]').fill('isolated');
      await p.locator('button[type=submit]').click();
      await p.getByText('Gateway · Lab',{exact:true}).first().waitFor();
      const count=await p.locator('.active-findings-badge').allTextContents();
      await p.getByText('Gateway · Lab',{exact:true}).first().click();
      try{
        await test(p,count);
        // Saving a rule refreshes the dashboard. Finish intercepted responses
        // before closing the page and disposing its request context.
        await p.unrouteAll({behavior:'wait'});
        assert.deepEqual(errors,[]);
      }
      catch(e){console.error('case failed:',e.message,errors);process.exitCode=1;}
      finally{await p.close();}
    };
    const inspectFindings=async(p,count)=>{
      await p.locator('.findings-empty, .finding-card, .findings-panel [role="alert"]').first().waitFor();
      await tick(p);
      console.log('overview badge -> detail',count,await p.locator('.findings-empty, .finding-card, .findings-panel [role="alert"]').first().textContent(),
        'Show Events available',await p.getByRole('button',{name:/Show Events/}).count());
    };
    if(process.argv.includes('--batch')){
      await pg.exec(`DELETE FROM findings WHERE status='resolved';
        INSERT INTO findings VALUES ('second-id','${A}','open','critical','Other incident',now())`);
      const actors=[];
      let release;
      const hold=new Promise(r=>{release=r;});
      await open(async p=>{
        p.on('dialog',d=>d.accept());
        const req=p.waitForRequest('**/findings/*/acknowledge');
        await p.getByRole('button',{name:'Ack All',exact:true}).click();
        const first=await req;
        await p.getByRole('button',{name:'Logout',exact:true}).click();
        await p.locator('input:not([type=password])').first().fill('other');
        await p.locator('input[type=password]').fill('isolated');
        await p.locator('button[type=submit]').click();
        await p.getByText('Gateway · Lab',{exact:true}).first().waitFor();
        const late=p.waitForResponse(r=>r.request()===first);
        release();
        await(await late).finished();
        await p.waitForTimeout(400);
        console.log('Ack All initiated by operator A. Subsequent PUT actors',actors,
          'synthetic DB acknowledgements',await db('findings').orderBy('created_at','desc').pluck('acknowledged_by'));
        assert.deepEqual(actors,['operatorA']);
        assert.deepEqual(await db('findings').orderBy('created_at','desc').pluck('acknowledged_by'),['operatorA',null]);
      },async(r,u)=>{
        if(u.pathname.endsWith('/auth/login')){
          const user=r.request().postDataJSON().username==='lab'?'operatorA':'operatorB';
          const res=await(await r.fetch()).json();
          return r.fulfill({json:{user:{...res.user,id:user,username:user},token:user}});
        }
        if(u.pathname.endsWith('/acknowledge')){
          const user=({ 'Bearer operatorA':'operatorA','Bearer operatorB':'operatorB' })[r.request().headers().authorization];
          if(!user)return r.fulfill({status:401,json:{error:'Authentication required'}});
          actors.push(user);
          const out=await api('findings/:findingId/acknowledge',{params:{findingId:u.pathname.split('/').at(-2)},
            currentUser:{id:user,username:user}});
          if(actors.length===1)await hold;
          return r.fulfill(out);
        }
        return false;
      });
      return;
    }
    await open(async(p,count)=>{
      await inspectFindings(p,count);
      assert.equal(await p.getByText('Old open incident',{exact:true}).count(),1);
      assert.equal(await p.getByRole('button',{name:/Show Events/}).count(),1);
      await p.locator('.findings-tab').filter({hasText:'Resolved'}).click();
      await p.getByText('Resolved case 1',{exact:true}).waitFor();
      await p.locator('.findings-tab').filter({hasText:'Open'}).click();
      await p.getByText('Old open incident',{exact:true}).waitFor();
    },async()=>false);
    await pg.exec("DELETE FROM findings WHERE status='resolved'");
    let rejectRead=true;
    await open(async(p,count)=>{
      await inspectFindings(p,count);
      assert.equal(await p.locator('.findings-empty').count(),0);
      assert.equal(await p.locator('.findings-panel [role="alert"]').count(),1);
      rejectRead=false;
      await p.getByTitle('Refresh findings').click();
      await p.getByText('Old open incident',{exact:true}).waitFor();
    },async(r,u)=>rejectRead&&u.pathname.endsWith('/findings')? r.fulfill({status:503,json:{error:'Synthetic temporary issue'}}):false);
    let slow,hold=false;
    await open(async p=>{
      const card=p.getByText('Old open incident',{exact:true});
      await card.waitFor();
      hold=true;
      const req=p.waitForRequest('**/findings?*');
      await p.getByTitle('Refresh findings').click();
      const request=await req;
      const ack=p.waitForResponse('**/findings/open-id/acknowledge');
      await p.locator('.finding-card .btn-ack').first().click();
      const response=await ack;
      assert.equal(response.status(),200);
      await card.waitFor({state:'detached'});
      const old=p.waitForResponse(r=>r.request()===request);
      await slow();
      await (await old).finished();
      await tick(p);
      console.log('old /findings completed after ACK: DB status', (await db('findings').first()).status,
        'UI open card count',await card.count(),'UI acknowledge button count',await p.locator('.finding-card .btn-ack').count());
      assert.equal((await db('findings').first()).status,'acknowledged');
      assert.equal(await card.count(),0);
      await p.locator('.findings-tab').filter({hasText:"Ack'd"}).click();
      await card.waitFor();
    },async(r,u)=>{
      if(hold&&u.pathname.endsWith('/findings')){
        hold=false;
        const snap=await api('systems/:id/findings',{query:Object.fromEntries(u.searchParams)});
        slow=()=>r.fulfill(snap);return;
      }
      return false;
    });
    const group={group_key:'g1',event_id:uid,message:'Example message',severity:'error',criterion_slug:'operational_risk',
      score:.42,occurrence_count:2,first_seen:now,last_seen:now,hosts:[],source_ips:[],program:null};
    for(const store of ['elasticsearch','postgresql']){
    const previews=[],saves=[];
    const eventIds=store==='elasticsearch'?[uid,uid2]:[uid2,uid];
    if(store==='postgresql')await db('events').insert({id:uid2,system_id:A,timestamp:now,message:group.message});
    await open(async p=>{
      await p.getByText('Operational Risk',{exact:true}).first().click();
      await p.getByText('Example message',{exact:true}).first().click();
      const marks=p.locator('.criterion-detail-row .btn-mark-ok');
      await marks.first().click();
      const host=p.locator('#mark-ok-host-input');
      await host.waitFor();
      assert.equal(await host.inputValue(),'');
      if(store==='elasticsearch'){
        await p.keyboard.press('Escape');
        await marks.nth(1).click();
        await host.waitFor();
        assert.equal(previews.length,2);
      }
      const saved=p.waitForResponse('**/normal-behavior-templates');
      await p.getByRole('button',{name:/Confirm.*Mark as Normal/i}).click();
      await saved;
      assert.equal(saves.length,1);
      assert.equal(saves[0].system_id,A);
      for(const body of [...previews,...saves]){
        assert.equal(body.event_id,store==='postgresql'?uid2:undefined);
        assert.equal(body.event_system_id,store==='postgresql'?A:undefined);
        if(store==='elasticsearch')assert.equal(body.message,group.message);
      }
      console.log('Mark OK event ownership verified for',store);
    },async(r,u)=>{
      if(u.pathname.endsWith('/dashboard/systems')){
        const [s]=await(await r.fetch()).json();
        return r.fulfill({json:[{...s,event_source:store}]});
      }
      if(u.pathname.endsWith('/event-scores/grouped'))return r.fulfill({json:[group]});
      if(u.pathname.endsWith('/grouped/g1/events'))return r.fulfill({json:eventIds.map(event_id=>({...group,event_id,host:null,timestamp:now}))});
      if(u.pathname.endsWith('/normal-behavior-templates/preview')){
        const body=r.request().postDataJSON();previews.push(body);
        const grantedPermissions=new Set(['events:view','events:acknowledge','dashboard:view']);
        return r.fulfill(await api('normal-behavior-templates/preview',{body,grantedPermissions}));
      }
      if(u.pathname.endsWith('/normal-behavior-templates')&&r.request().method()==='POST'){
        saves.push(r.request().postDataJSON());
        return r.fulfill({status:201,json:{id:uid2,enabled:true}});
      }
      return false;
    });
    }
  }finally{
    if(browser)await browser.close();
    fixture.close();await closeDb();await pg.close();
  }
})().catch(e=>{console.error(e.message);process.exitCode=1;});
