// Same-origin build. All requests stay on the synthetic loopback fixture.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const fixture=require('./fixture.cjs');
const gate=()=>{let release;const wait=new Promise(done=>{release=done;});return {release,wait};};
const A='Gateway · Lab',B='Satellite · Lab',id='aa222222-2222-4222-a222-222222222222';
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,
    args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  let held,viewer=false;
  try{
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const p=await browser.newPage({serviceWorkers:'block',viewport:{width:1400,height:920}});
    const writes=[],errors=[];
    p.setDefaultTimeout(4500);
    p.on('dialog',d=>d.accept()); p.on('pageerror',e=>errors.push(e.message));
    await p.route('**/*',async r=>{
      const req=r.request(),url=new URL(req.url());
      if(url.origin!==origin)return r.abort();
      if(!url.pathname.startsWith('/api/v1/'))return r.continue();
      const path=url.pathname.slice(8);
      if(viewer && ['auth/login','auth/me'].includes(path)){
        const {user}=await(await r.fetch()).json();
        return r.fulfill({json:{token:'read-only',user:{...user,id:'second',role:'viewer',permissions:['dashboard:view','systems:view']}}});
      }
      if(viewer && path==='sources' && req.method()==='GET')return r.fulfill({json:[
        {id:'source-lab',version:'v1',system_id:id,label:'Read-only fixture',selector:{host:'^host$'},priority:1}
      ]});
      if(path==='dashboard/systems'){
        const [first]=await(await r.fetch()).json();
        return r.fulfill({json:[first,{...first,id:'bb222222-2222-4222-a222-222222222222',name:B}]});
      }
      if(req.method()==='POST'&&!path.startsWith('auth/')){
        writes.push([path,req.postDataJSON()]);
        const pending=held;
        if(!pending)return r.fulfill({status:409,json:{error:'Unexpected extra action'}});
        held=null;pending.sent.release();
        await pending.ready.wait;
        if(!pending.data)return r.abort('connectionreset');
        return r.fulfill({json:pending.data});
      }
      return r.continue();
    });
    const btn=name=>p.getByRole('button',{name,exact:true});
    const click=name=>btn(name).click();
    const open=name=>p.locator('.system-card').filter({hasText:name}).click();
    const back=()=>click('Back to systems overview');
    const login=async()=>{
      await p.locator('input:not([type=password])').first().fill('operator');
      await p.locator('input[type=password]').fill('isolated');
      await p.locator('button[type=submit]').click();
    };
    const absent=async pattern=>assert.doesNotMatch(await p.locator('body').innerText(),pattern);
    const outcome=[];
    await p.goto(origin+'/');await login();await open(A);
    for(const [action,data,expected] of [
      ['Acknowledge events',{acknowledged:4,recalc_status:'failed',message:'4 events acknowledged. Score recalculation failed.'},/recalculat[^.]*failed|failed[^.]*recalculat/i],
      ['Acknowledge events',{acknowledged:2,recalc_status:'pending_scoring',
        message:'2 events acknowledged. Published windows will refresh after pending events are scored.'},/Status at update · 2 events acknowledged\. Published windows will refresh/],
      ['Reopen events',{unacknowledged:3,recalc_status:'pending_scoring',pending_scoring:2,outside_scoring_horizon:1,
        message:'3 events unacknowledged. 2 require scoring, 1 outside the automatic scoring horizon.'},/1 outside the automatic scoring horizon/],
      ['Ack',null,/Could not confirm the change/],
      ['Recalculate scores',{ok:true,updated_rows:5,recalc_status:'done'},/Updated 5 score records/],
    ]){
      const job=held={sent:gate(),ready:gate(),data};
      if(action.endsWith('events'))await click('Manage events');
      if(action==='Ack')await p.getByText('IT Security',{exact:true}).first().click();
      await click(action);await job.sent.wait;
      await back();
      const card=p.locator('.system-card').filter({hasText:A});
      const updating=await card.getByText('Updating scores and events…').isVisible();
      await open(B);
      assert.ok(await btn('Manage events').isEnabled());
      await back();await open(A);
      assert.ok(await btn('Manage events').isDisabled());
      const refreshed=p.waitForResponse('**/dashboard/systems');
      job.ready.release();await refreshed;
      await p.getByRole('button',{name:'Manage events',disabled:false}).waitFor();
      await p.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok))));
      const text=await p.locator('.drill-down').innerText();
      outcome.push({action,updating,notice:expected.test(text),oldScore:await p.locator('.drill-down-scores [aria-valuenow="81"]').count()>0});
      await back();
      outcome.at(-1).review=await card.getByText('Review the last update in system details.').isVisible();
      await open(B);await absent(expected);await back();await open(A);
      outcome.at(-1).returned=expected.test(await p.locator('.drill-down').innerText());
    }
    console.log(JSON.stringify(outcome));
    assert.deepEqual(writes.map(([key])=>key),['events/acknowledge','events/acknowledge','events/unacknowledge','events/acknowledge-group','systems/'+id+'/recalculate-scores']);
    assert.ok(writes.slice(0,4).every(([,body])=>body.system_id===id));
    viewer=true;await click('Logout');await login();await open(A);
    await absent(/Updated 5 score records|Could not confirm|outside the automatic/);
    assert.equal(await btn('Manage events').count(),0);
    await p.getByRole('tab',{name:'Settings'}).click();
    await p.getByRole('option',{name:/Gateway/}).click();
    await p.getByText('Read-only fixture',{exact:true}).waitFor();
    assert.ok(await btn('Add monitored system').isDisabled());
    assert.equal(await p.getByRole('table',{name:'Log sources'}).getByRole('button').count(),0);
    assert.equal(await p.getByRole('button',{name:/Add source|Add log source|Edit source|Delete source/i}).count(),0);
    assert.deepEqual(errors,[]);
    assert.ok(outcome.every(v=>v.notice && v.returned && v.updating),'Each reply must remain visible on its originating system after Back.');
    assert.deepEqual(outcome.map(v=>v.review),[true,true,true,true,false]);
    console.log('PASS delayed ACK, interrupted group ACK, pending Undo and recalculation notices survive navigation only in their original system and session.');
  }finally{held?.ready.release();await browser.close();fixture.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
