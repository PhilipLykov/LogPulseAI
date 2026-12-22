// From backend: node --import tsx ../dashboard/bench/source-safety.cjs
// Uses only the loopback fixture, disposable PGlite and real route handlers.
// Requires a same-origin dashboard build, Playwright and CHROME_BIN.
const assert=require('node:assert/strict'),path=require('node:path'),{chromium}=require('playwright');
const repo=path.resolve(__dirname,'../..');
const local=require('node:module').createRequire(path.join(repo,'backend/package.json'));
const fixture=require(path.join(repo,'dashboard/bench/fixture.cjs'));
const {getDb,closeDb}=local('./src/db/index.ts'), {PGlite}=local('@electric-sql/pglite');
const {matchSource}=local('./src/modules/ingest/sourceMatch.ts');
const A='aa222222-2222-4222-a222-222222222222',B='bb222222-2222-4222-a222-222222222222';
const {normalizeEntry}=local('./src/modules/ingest/normalize.ts');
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
    for(const mod of ['Source','Scores','Dashboard','Event']){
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
    const target=async record=>({[A]:'A',[B]:'B'})[(await matchSource(db,normalizeEntry({message:'Тест',...record})))?.system_id];
    const post=(label,selector,priority=20,system_id=A)=>api('POST sources',{label,selector,priority,system_id});
    const fallback=await post('Резерв',{host:'.*'},100,B);
    assert.equal(fallback.status,201);
    const other=await post('Чужой адрес',{host:'^switch$'},5,B);
    assert.equal(other.status,201);
    const orRule=[{host:'^сервер-[0-9]+$',source_ip:'^192\\.0\\.2\\.7$'},{program:'^демон$',service:'Служба'}];
    const existing=await post('Два правила',orRule);
    assert.equal(existing.status,201);
    const original=await post('Набор из одного условия',[{host:'^Имя1$'}]);
    assert.equal(original.status,201);
    const testRouting=async()=>Promise.all([{host:'сервер-42',source_ip:'192.0.2.7'},
      {host:'сервер-42',source_ip:'192.0.2.8'},{program:'ДЕМОН',service:'Служба 2'},{program:'служба'}].map(target));
    assert.deepEqual(await testRouting(),['A','B','A','B']);
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,
      args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1350,height:920}});
    const p=await context.newPage();p.setDefaultTimeout(4300);
    const click=name=>p.getByRole('button',{name,exact:true}).click(),tab=name=>p.getByRole('tab',{name}).click();
    let offline=false;
    const writes=[],errors=[],dialogs=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.on('dialog',async d=>{dialogs.push(d.message());await d.accept();});
    await p.route('**/*',async r=>{
      const req=r.request(),u=new URL(req.url());
      if(u.origin!==origin)return r.abort();
      if(!u.pathname.startsWith('/api/v1/'))return r.continue();
      const k=u.pathname.slice(8),m=req.method(),body=req.postDataJSON();
      if(k==='systems')return r.fulfill({json:await db('monitored_systems').select('*')});
      if(k==='dashboard/systems'&&offline)return r.fulfill({status:503,json:{error:'Temporary list outage'}});
      const key=k.replace(/^sources\/.+/,'sources/:id')
        .replace(/^systems\/[^/]+\//,'systems/:systemId/');
      if(!['dashboard/systems','sources','sources/:id','systems/:systemId/recalculate-scores','events/acknowledge-group',
          'events/unacknowledge-group','systems/:systemId/event-scores/grouped','parse-profiles'].includes(key))return r.continue();
      const out=await api(m+' '+key,body,{id:k.split('/').at(-1),systemId:A},Object.fromEntries(u.searchParams));
      if(out.status>=400)console.log('API error',k,out.status,out.json?.error);
      if(m!=='GET')writes.push({key,body,out});
      return r.fulfill(out);
    });
    await p.goto(origin);
    await p.locator('input:not([type=password])').first().fill('lab');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    await p.getByText('Gateway · Lab',{exact:true}).first().click();

    await click('Recalculate scores');await p.getByText(/Updated 1 score records/).waitFor();
    assert.equal(await score(),.9);
    await p.getByText('IT Security',{exact:true}).first().click();
    const ack=p.getByRole('button',{name:'Ack',exact:true}).first();
    await ack.waitFor();
    offline=true;
    await ack.click();
    await p.getByText('Temporary list outage').first().waitFor();
    assert.deepEqual(await acked(),['recent']);assert.equal(await score(),0);
    await p.locator('.bulk-ack-msg').filter({hasText:/acknowledged/}).waitFor();
    const stale=async()=>{
      await p.getByText(/Waiting for updated scores/).first().waitFor();
      assert.equal(await ack.isVisible(),false);
      assert.equal(await p.locator('.drill-down-scores [role=progressbar]').count(),0);
    };
    await stale();
    await click('Back to systems overview');
    const card=p.getByRole('listitem',{name:'View details for Gateway · Lab'});
    await card.getByText(/Waiting for updated scores/).waitFor();
    assert.equal(await card.locator('[role=progressbar]').count(),0);
    await card.click();await stale();
    offline=false;
    await click('Refresh dashboard data');
    await p.locator('.drill-down-scores .status-no_data').waitFor();
    assert.equal(await ack.isVisible(),false);
    console.log('PASS: ACK committed before a 503. No stale group or score in either view. Refresh recovers.');
    await tab('Settings');await p.getByRole('option',{name:/Gateway/}).first().click();
    const modal=p.getByRole('dialog'),label=p.locator('#source-label');
    const pattern=(g,r)=>p.getByLabel('Pattern for group '+g+' rule '+r);
    const field=(g,r)=>p.getByLabel('Field for group '+g+' rule '+r);
    const save=async()=>{
      const before=writes.length;
      await click('Save');await modal.waitFor({state:'detached'});
      assert.equal(writes.length,before+1);
      return writes.at(-1);
    };
    const edit=async name=>p.getByRole('row').filter({hasText:name}).getByRole('button',{name:'Edit'}).click();
    await edit('Два правила');
    await label.fill('Переименованные правила');
    const renamed=await save();
    assert.deepEqual(renamed.out.json.selector,orRule);assert.equal(renamed.body.priority,20);
    assert.deepEqual(await testRouting(),['A','B','A','B']);
    console.log('PASS: Two OR groups with AND, Cyrillic, substring matching, name-only edit, priority and fallback.');
    await edit('Набор из одного условия');
    const single=await save();
    assert.deepEqual(single.out.json.selector,original.json.selector);
    assert.equal(single.out.json.version,original.json.version);
    assert.equal(await target({host:'имя1'}),'A');
    console.log('PASS: One-branch OR retains its structure and version on unchanged Save.');

    const mode=(g,r)=>p.getByLabel('Match mode for group '+g+' rule '+r);
    const add=async(name,f,v,regex=false)=>{
      await click('+ Add Source');await label.fill(name);
      await field(1,1).selectOption(f);
      assert.equal(await mode(1,1).inputValue(),'exact');
      if(regex)await mode(1,1).selectOption('regex');
      await pattern(1,1).fill(v);
    };
    // A named source in system B must not be shadowed by a new exact
    // selector at priority 0. Exercise the real ingest matcher after each Save.
    const specific=await post('Existing unit',{service:'^shadow-postgresql@15-main\\.service-canary$'},5,B);
    assert.equal(specific.status,201);
    for(const [f,value,near] of [
      ['service','postgresql@15-main.service','shadow-postgresql@15-main.service-canary'],
      ['service','MSSQL$SQLEXPRESS','MSSQLXSQLEXPRESS'],
      ['service','.NET Runtime','ZNET Runtime'],
      ['service','A+B (copy)|C','AB copy'],
      ['service','^agent$','agent'],
      ['service','.*','other'],
      ['program','worker@db.prod','worker@dbXprod'],
    ]){
      const rule='Literal '+value;
      const targets=()=>Promise.all([value,near,value+'-extra'].map(v=>target({[f]:v})));
      assert.deepEqual(await targets(),['B','B','B']);
      await add(rule,f,value);
      const created=await save();
      assert.deepEqual(await targets(),['A','B','B']);
      await edit(rule);
      assert.equal(await mode(1,1).inputValue(),'exact');
      assert.equal(await pattern(1,1).inputValue(),value);
      assert.equal((await save()).out.json.version,created.out.json.version);
    }
    // Saved substring regexes cannot be reinterpreted during a label-only edit.
    await edit('Переименованные правила');
    assert.equal(await mode(1,1).inputValue(),'regex');
    assert.equal(await mode(2,2).inputValue(),'regex');
    await click('Cancel');
    await add('Explicit substring','service','unit@backend',true);
    assert.equal((await save()).out.json.selector.service,'unit@backend');
    assert.equal(await target({service:'pre-unit@backend-agent'}),'A');
    await edit('Explicit substring');
    assert.equal(await mode(1,1).inputValue(),'regex');
    await mode(1,1).selectOption('exact');
    assert.equal((await save()).out.json.selector.service,'^unit@backend$');
    assert.equal(await target({service:'pre-unit@backend-agent'}),'B');
    console.log('PASS: Exact names survive Save and Edit. Punctuation cannot steal another system’s events.');
    const literal={host:'Сервер-Печати',source_ip:'192.0.2.46'};
    await add('Хост на кириллице','host',literal.host);
    const russian=await save();
    const receivedHost=normalizeEntry({message:'Тест',...literal}).host;
    assert.equal(receivedHost,literal.host);
    assert.equal(russian.out.json.selector.host,'^Сервер-Печати$');
    assert.equal(await target(literal),'A');
    const name='Служба 1С.Резерв';
    await add('Правило службы','service',name);
    const spaced=await save();
    const testNames=await Promise.all([name,name+' копия','Служба 1СХРезерв'].map(service=>target({service})));
    assert.equal(spaced.out.json.selector.service,'^Служба 1С\\.Резерв$');
    assert.deepEqual(testNames,['A','B','B']);
    const advanced='^(?:Agent Backup|Архив\\|Отдел|Сектор[|]А) [0-9]+$';
    await add('Регулярное выражение','service',advanced,true);
    assert.equal((await save()).out.json.selector.service,advanced);
    assert.equal(await target({service:'Архив|Отдел 3'}),'A');
    assert.equal(await target({service:'Сектор|А 4'}),'A');
    assert.equal(await target({service:'Agent Backup copy'}),'B');
    console.log('PASS: Cyrillic host, literal service with whitespace and explicit regex with literal pipes.');

    const reject=async(reason,input=pattern(1,1),submitByEnter=false)=>{
      const n=writes.length;
      if(submitByEnter)await input.press('Enter');else await click('Save');
      await modal.getByRole('alert').filter({hasText:reason}).waitFor();
      assert.equal(await input.getAttribute('aria-invalid'),'true');
      assert.equal(writes.length,n);
      await click('Cancel');
      await modal.waitFor({state:'hidden',timeout:2000});
    };
    await add('Служба с PID','program','sshd[1234]');
    await reject('[PID]');
    assert.equal(await target({program:'sshd2'}),'B');
    await add('Служба с регулярным выражением','program','^sshd[1234]$',true);
    assert.equal((await save()).out.json.selector.program,'^sshd[1234]$');
    assert.equal(await target({program:'sshd2'}),'A');
    for(const expr of ['a|','|b','a||b','(?:|c)','(a|$)']){
      await add('Пустая ветвь','host',expr,true);
      await reject('empty alternative');
    }
    console.log('PASS: PID suffix and empty alternatives rejected before POST. Explicit character class retained.');

    // A copied list with 65 short exact host alternatives. The 512th character is a pipe.
    const expression=Array.from({length:65},(_,n)=>'^уз'+String(n+1).padStart(3,'0')+'$').join('|');
    assert.equal(expression.length,519);assert.equal(expression[511],'|');
    assert.equal(new RegExp(expression,'i').test('switch'),false);
    assert.equal((await post('Чрезмерное выражение',{host:expression})).status,400);
    const unrelated={host:'switch',source_ip:'192.0.2.142'};
    const owner=()=>matchSource(db,normalizeEntry({message:'Тест',...unrelated}));
    assert.equal((await owner()).log_source_id,other.json.id);
    await add('Узлы','host','other-group-1');
    await click('+ OR group');
    assert.equal(await mode(2,1).inputValue(),'exact');
    await mode(2,1).selectOption('regex');
    await pattern(2,1).focus();
    await p.keyboard.insertText(expression);
    assert.equal(await pattern(2,1).inputValue(),expression);
    const previous=dialogs.length;
    await reject('512',pattern(2,1));
    assert.equal(dialogs.length,previous);
    assert.equal((await owner()).log_source_id,other.json.id);
    await add('Предел с якорями','host','a'.repeat(511));
    await reject('512',pattern(1,1),true);
    const valid='^'+'a'.repeat(510)+'$';
    await add('Ровно 512','host',valid,true);
    assert.equal((await save()).out.json.selector.host,valid);
    await edit('Ровно 512');
    await mode(1,1).selectOption('regex');
    await pattern(1,1).fill(expression);
    assert.equal(await pattern(1,1).inputValue(),expression);
    await reject('512',pattern(1,1),true);
    assert.equal((await owner()).log_source_id,other.json.id);
    console.log('PASS: Paste preserves all 519 characters. No silent truncation on POST, PUT or Enter. Exactly 512 is valid.');
    // The collector strips transport labels and ports. A CIDR pasted into
    // a regex input would be stored literally and never match an address.
    await click('+ Add Source');await label.fill('Network selector');
    await field(1,1).selectOption('source_ip');
    const prior=writes.length;
    for(const value of ['192.0.2.0/24','2001:db8::/48','udp://192.0.2.7','tcp://[2001:db8::8]']){
      await pattern(1,1).fill(value);await click('Save');
      assert.equal(await pattern(1,1).getAttribute('aria-invalid'),'true',value);
      assert.equal(writes.length,prior);
    }
    await pattern(1,1).fill('192.0.2.');
    assert.equal((await save()).out.json.selector.source_ip,'^192\\.0\\.2\\.');
    assert.equal(await target({source_ip:'192.0.2.5'}),'A');
    assert.equal(await target({source_ip:'192.0.20.5'}),'B');
    console.log('PASS unsupported network notation cannot create an inactive source, valid IP prefix stays scoped.');
    assert.deepEqual(errors,[]);
  }finally{
    if(browser)await browser.close();fixture.close();await closeDb();await pg.close();
  }
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
