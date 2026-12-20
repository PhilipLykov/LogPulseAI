// Run with Playwright and CHROME_BIN after building the dashboard with VITE_API_URL=''.
// All browser traffic is restricted to a synthetic loopback fixture.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');

function gate() {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return {wait,release};
}

(async () => {
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,
    args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const pending = gate(), findingsWrite = gate(), lateStatus = gate();
  let block;
  try {
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const url='http://127.0.0.1:'+fixture.address().port+'/';
    const api=url+'api/v1/';
    const p=await browser.newPage({serviceWorkers:'block',viewport:{width:1400,height:980}});
    p.setDefaultTimeout(5000);
    const errors=[],writes=[],requests=[];
    p.on('pageerror',err=>errors.push(err.message));
    p.on('dialog',d=>d.accept());
    const A='Gateway · Lab', B='Backup · Lab';
    const id='aa222222-2222-4222-a222-222222222222';
    const now=new Date().toISOString();
    const group={group_key:'g1',hosts:['local'],event_id:'test',message:'Active example',program:'service',
      score:.9,first_seen:now,last_seen:now,occurrence_count:2,acknowledged:false,acknowledged_count:1};
    const finding={system_id:id,id:'item',status:'open',severity:'high',title:'Independent finding',created_at:now};
    let phase='processing',polls=0;
    await p.route('**/*',async r=>{
      const req=r.request();
      if(!req.url().startsWith(url))return r.abort();
      if(!req.url().startsWith(api))return r.continue();
      const k=new URL(req.url()).pathname.slice(8);
      if(k==='dashboard/systems'){
        const [system]=await (await r.fetch()).json();
        return r.fulfill({json:[system,{...system,name:B,id:'bb222222-2222-4222-a222-222222222222'}]});
      }
      if(k.endsWith('/event-scores/grouped'))
        return r.fulfill({json:[group,{...group,group_key:'g2',message:'Muted example',acknowledged:true}]});
      if(k.endsWith('/event-scores/grouped/g1/events'))return r.fulfill({json:[{...group,host:'local'}]});
      if(k.endsWith('/findings'))return r.fulfill({json:[{...finding,system_id:k.split('/')[1]}]});
      if(k==='findings/item/acknowledge'){
        await findingsWrite.wait;
        return r.fulfill({json:{...finding,status:'acknowledged'}});
      }
      if(k.endsWith('/re-evaluate')){
        requests.push(req.postDataJSON());
        await pending.wait;
        return r.fulfill({json:{status:'processing',jobId:'fixture-job'}});
      }
      if(k.endsWith('/re-evaluate-status/fixture-job')){
        polls++;
        if(phase==='replaced')await lateStatus.wait;
        if(phase==='lost')return r.fulfill({status:503,json:{error:'Temporarily unavailable'}});
        return r.fulfill({json:phase==='processing'?{status:'processing',elapsed_seconds:172}
          :{status:'done',message:'Snapshot ready',window_id:'report',summary:'Synthetic result'}});
      }
      if(k==='normal-behavior-templates/preview'){
        const b=req.postDataJSON();
        return r.fulfill({json:{original_message:b.message,host:b.host,program:b.program,suggested_pattern:'^Active example$'}});
      }
      if(req.method()==='POST' && (k.startsWith('events/') || k.endsWith('/recalculate-scores') || k==='normal-behavior-templates')){
        writes.push(k);
        if(block)await block.wait;
        return r.fulfill({json:{ok:true,updated_rows:1,acknowledged:1,unacknowledged:1,recalc_status:'completed',message:'Changed'}});
      }
      return r.continue();
    });

    const button=name=>p.getByRole('button',{name,exact:true});
    const click=name=>button(name).click();
    const text=name=>p.getByText(name,{exact:true}).first();
    const open=async name=>{
      await text(name).click();
      await p.getByRole('heading',{name,exact:true}).waitFor();
    };
    const back=()=>click('Back to systems overview');
    const groupRows=async()=>{
      await text('Operational Risk').click();
      await text('Active example').waitFor();
    };
    const disabled=async label=>{
      await button(label).first().waitFor();
      assert.ok(await button(label).first().isDisabled(),label+' must be unavailable');
    };
    async function checkActions() {
      for(const label of ['Ack','Reopen group','Reopen (1)','Mark OK','Manage events','Recalculate scores'])await disabled(label);
      assert.ok(await button('Copy').first().isEnabled());
      assert.ok(await button('Ack All').isEnabled(), 'finding acknowledgements are independent');
    }
    async function otherSystem(){
      await back();
      await open(B);
      assert.ok(await button('Run AI report').isEnabled());
      assert.ok(await button('Manage events').isEnabled());
      await back();
      await open(A);
    }
    const login=async()=>{
      await p.locator('input[type=password]').waitFor();
      await p.locator('input:not([type=password])').first().fill('local');
      await p.locator('input[type=password]').fill('isolated');
      await p.locator('button[type=submit]').click();
      await open(A);
    };
    await p.goto(url);
    await login();
    await groupRows();
    const changingFinding=p.waitForRequest('**/findings/item/acknowledge');
    await click('Ack All');
    await changingFinding;
    assert.ok(await button('Manage events').isEnabled());
    assert.ok(await button('Run AI report').isEnabled());
    await click('Run AI report');
    await p.getByText(/up to three minutes for scheduled event scoring/).waitFor();
    const post=p.waitForRequest('**/re-evaluate');
    await click('Start report');await post;
    findingsWrite.release();
    await button('Ack All').waitFor();
    await checkActions();
    await otherSystem();
    await groupRows();
    await checkActions();
    pending.release();
    await p.getByText(/Preparing manual report.*172s/).waitFor();
    await p.getByText(/has not reported the current step/).waitFor();
    await p.getByLabel('Scored event period').selectOption('history');
    await p.getByLabel('Include acknowledged').check();
    await checkActions();
    await p.locator('.criterion-group-row').first().click();
    await button('Mark OK').nth(1).waitFor();
    assert.ok(await button('Mark OK').nth(1).isDisabled(),'expanded Mark OK must be unavailable');
    assert.equal(writes.length,0);
    phase='lost';
    await otherSystem();
    const retry=button('Check status');
    await retry.waitFor({timeout:15000});
    await groupRows();
    await checkActions();
    phase='done';
    await retry.click();
    await p.getByText(/Snapshot ready/).waitFor();
    assert.equal(requests.length,1);
    assert.ok(polls>=5);
    assert.ok(await button('Ack').isEnabled());
    assert.ok(await button('Manage events').isEnabled());
    await back();
    await open(B);
    assert.equal(await text('Synthetic result').count(),0);
    await back();
    await open(A);
    await text('Synthetic result').waitFor();
    await groupRows();

    // Check the reverse direction including a remount with an outstanding event write.
    for(const [label,endpoint] of [
      ['Ack','events/acknowledge-group'],['Reopen group','events/unacknowledge-group'],
      ['Reopen (1)','events/unacknowledge-group'],['Acknowledge events','events/acknowledge'],
      ['Reopen events','events/unacknowledge'],['Recalculate scores','systems/'+id+'/recalculate-scores'],
      ['Mark OK','normal-behavior-templates'],
    ]) {
      block=gate();
      const started=p.waitForRequest(req=>req.method()==='POST' && req.url()===api+endpoint);
      if(label.endsWith(' events'))await click('Manage events');
      await click(label);
      if(label==='Mark OK')await p.getByRole('button',{name:/Confirm.*Mark as Normal/}).click();
      await started;
      await disabled('Run AI report');
      if(label==='Ack'){
        await otherSystem();
        await disabled('Run AI report');
        await groupRows();
        await checkActions();
      }
      assert.equal(writes.at(-1),endpoint);
      const reload=p.waitForResponse('**/dashboard/systems*');
      block.release();
      await reload;
      if(label==='Mark OK')await p.locator('dialog[open]').getByRole('button',{name:'Close'}).click();
      await p.locator('button:enabled').filter({hasText:'Run AI report'}).waitFor();
      await text('Active example').waitFor();
    }
    assert.equal(requests.length,1);
    assert.equal(writes.length,7);
    await click('Logout');
    await login();
    assert.equal(await text('Synthetic result').count(),0,'completed report carried over to another login');
    phase='replaced';
    const checking=p.waitForRequest('**/re-evaluate-status/fixture-job');
    await click('Run AI report');await click('Start report');await checking;
    await p.evaluate(()=>localStorage.setItem('sessionToken','synthetic-replacement'));
    lateStatus.release();
    await p.getByText(/Your session changed.*check the report/).waitFor();
    assert.equal(await text('Synthetic result').count(),0);
    assert.equal(requests.length,2);
    assert.deepEqual(errors,[]);
    console.log('PASS manual reservation, polling, reconnect, filters and system navigation, independent findings, seven event actions, session isolation.');
  } finally {
    pending.release();findingsWrite.release();lateStatus.release();block?.release();
    await browser.close();fixture.close();
  }
})().catch(err=>{console.error(err);process.exitCode=1});
