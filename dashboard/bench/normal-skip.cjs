// Run with a same-origin UI build, Playwright and CHROME_BIN. Only the loopback fixture is contacted.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fixture = require('./fixture.cjs');

const name = 'Gateway · Lab', id = 'aa222222-2222-4222-a222-222222222222';
const at = new Date().toISOString();
const message = 'Mark as OK previously excluded some events from scoring. Only assessed events are included.';
const prefix = 'Mark as OK previously excluded 2 event(s) from scoring. Only assessed events are included. ';
const excluded = prefix + 'No risk assessment available.';
const system = {
  id, name, event_source:'postgresql', score_display_window_days:7, reeval_window_days:7,
  event_count:2, source_count:1, latest_window:{id:'scheduled',from:at,to:at},
  scores:{}, peak_scores:{}, score_status:'no_data',
};
const meta = {window_id:'scheduled',meta_scores:{},summary:excluded,key_event_ids:null,analysis_confidence:null};
const skipped = {status:'done',window_id:null,summary:excluded,event_count:0,unassessed_count:2,message};
const mixed = {status:'done',window_id:'manual',event_count:1,unassessed_count:2,message,summary:prefix+'Separate incident.'};
const empty = {status:'done',window_id:null,event_count:0,message:'No eligible events in this period.'};
const old = {meta_scores:{it_security:.95},summary:'Prior assessment',analysis_confidence:.99,key_event_ids:['stale'],recommended_action:'Prior action'};

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,
    args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  let release, entered;
  try {
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin = 'http://127.0.0.1:'+fixture.address().port;
    const p = await browser.newPage({serviceWorkers:'block',viewport:{width:1320,height:900}});
    const errors=[], writes=[], reads=[];
    p.setDefaultTimeout(4300);
    p.on('pageerror',e=>errors.push(e.message));
    const click = label => p.getByRole('button',{name:label,exact:true}).click();
    const scheduled = p.locator('.meta-summary').filter({hasText:'Scheduled analysis'});
    const text = (root,value) => root.getByText(value).first().waitFor();
    const report = p.locator('#manual-report');
    const refresh = () => click('Refresh dashboard data');
    const start = async () => { await click('Run AI report'); await click('Start report'); };
    let entry=system, result=meta, manual=skipped, status=200, hold, offline=false;
    await p.route('**/*', async route=>{
      const req=route.request(), u=new URL(req.url());
      if (u.origin!==origin) return route.abort();
      if (!u.pathname.startsWith('/api/v1/')) return route.continue();
      const path=u.pathname.slice(8);
      if (path==='dashboard/systems') return route.fulfill(offline ? {status:503,json:{error:'Refresh offline'}} : {json:[entry]});
      if (path==='systems/'+id+'/meta') {
        reads.push(u.searchParams.get('window_id'));
        const answer={status,json:result};
        if (hold) { const blocked=hold; hold=null; entered(); await blocked; }
        return route.fulfill(answer);
      }
      if (path.endsWith('/meta/evidence')) errors.push('stale evidence requested');
      if (req.method()==='POST' && !path.startsWith('auth/')) writes.push(path);
      if (path==='systems/'+id+'/re-evaluate') return route.fulfill({json:{status:'processing',jobId:'probe'}});
      if (path.endsWith('/re-evaluate-status/probe')) return route.fulfill({json:manual});
      if (path.endsWith('/recalculate-scores')) return route.fulfill({json:{ok:true,updated_rows:0}});
      if (path==='events/acknowledge') return route.fulfill({json:{acknowledged:2,recalc_status:'completed'}});
      if (path==='events/unacknowledge') return route.fulfill({json:{unacknowledged:2,recalc_status:'completed'}});
      return route.continue();
    });
    await p.goto(origin+'/');
    await p.locator('input:not([type=password])').first().fill('operator');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    await p.getByText(name,{exact:true}).first().click();
    await p.getByRole('heading',{name,exact:true}).waitFor();
    await text(scheduled,'Mark as OK previously excluded 2 events from scoring.');
    assert.deepEqual(reads,[system.latest_window.id]);
    assert.equal(await p.locator('.drill-down-scores .score-value').count(),0);
    console.log('PASS no_data explains the historical exclusion without reporting a score');

    await click('Manage events');
    await text(p.getByRole('dialog'),'Events recorded as skipped by Mark as OK stay unassessed.');
    await click('Cancel'); await click('Run AI report');
    await text(p.getByRole('dialog'),'This report excludes events recorded as skipped by Mark as OK');
    await click('Cancel');
    assert.deepEqual(writes,[]);
    for (const action of ['Acknowledge events','Reopen events']) {
      await click('Manage events'); await click(action);
      await text(p,action==='Acknowledge events'?'2 events acknowledged':'2 events reopened');
    }
    await click('Recalculate scores'); await text(p,'No scores changed.');
    assert.deepEqual(writes,['events/acknowledge','events/unacknowledge','systems/'+id+'/recalculate-scores']);
    assert.equal(await p.locator('.drill-down-scores .score-value').count(),0);
    console.log('PASS Cancel, ACK, Reopen and Recalculate never start an AI report');

    await start();
    await text(p.locator('.reeval-msg'),'No risk assessment for this report. Mark as OK previously excluded 2 events from scoring.');
    assert.equal(await report.count(),0);
    manual=mixed; await start();
    await text(report.locator('summary'),'1 assessed · 2 unassessed (Mark as OK)');
    await text(report,'Separate incident.');
    manual=empty; await start(); await text(p,'No eligible events in this period.');
    await text(report,'Previous manual report');
    await text(report,'Separate incident.');
    assert.equal(writes.filter(x=>x.endsWith('/re-evaluate')).length,3);
    console.log('PASS skipped, mixed and empty manual reports preserve their distinct meanings');

    // An ACK can make a previously assessed window empty. Never display its old summary or evidence.
    entry={...system,latest_window:{...system.latest_window,id:'after-ack'}};
    result={...old,window_id:'after-ack'};
    const requested=()=>p.waitForResponse(r=>r.url().includes('/meta?window_id='));
    let response=requested(); await refresh(); await response;
    await text(scheduled,'No scheduled assessment is available');
    assert.doesNotMatch(await scheduled.innerText(),/Prior|Mark as OK|99%/);
    entry={...system,latest_window:{...system.latest_window,id:'other'}};
    result=meta;
    response=requested(); await refresh(); await response;
    await text(scheduled,'Could not load');
    assert.doesNotMatch(await scheduled.innerText(),/excluded 2|Prior/);
    result={...meta,window_id:'other'}; status=503;
    response=requested(); await click('Retry'); await response; await text(scheduled,'Could not load');
    status=200; await click('Retry');
    await text(scheduled,'Mark as OK previously excluded 2 events from scoring.');
    console.log('PASS old scores and wrong-window metadata stay hidden, transient errors can be retried');

    entry={...system,latest_window:{...system.latest_window,id:'changing'}};
    result={...meta,window_id:'changing'};
    hold=new Promise(ok=>{release=ok;});
    const waiting=new Promise(ok=>{entered=ok;});
    const requestedChange=p.waitForRequest('**/meta?window_id=changing');
    await refresh(); await requestedChange; await waiting;
    entry={...entry,score_status:'ready',scores:{it_security:{effective:.63,meta:.5,max_event:.95}}};
    result={window_id:'changing',meta_scores:{it_security:.5},summary:'Current measured assessment'};
    await refresh(); await text(scheduled,'Current measured assessment');
    response=requested(); release(); await response;
    await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
    assert.doesNotMatch(await scheduled.innerText(),/previously excluded/);
    await text(scheduled,'Current measured assessment');
    offline=true;
    await click('Manage events'); await click('Acknowledge events');
    await text(scheduled,'Waiting for the latest assessment status.');
    assert.doesNotMatch(await scheduled.innerText(),/Current measured assessment/);
    offline=false;
    entry={...entry,score_status:'no_data',scores:{}};
    result={...meta,window_id:'changing',summary:'No eligible events in this window. No risk assessment available.'};
    response=requested(); await refresh(); await response;
    await text(scheduled,'No scheduled assessment is available');
    await text(scheduled,'Removing a Mark as OK rule does not score previously skipped events.');
    assert.doesNotMatch(await scheduled.innerText(),/Current measured assessment|excluded 2/);
    const count=reads.length;
    entry={...system,score_status:'pending'};
    await refresh(); await text(scheduled,'Analysis is pending for this window.');
    entry={...system,latest_window:null};
    const noWindow=p.waitForResponse('**/dashboard/systems'); await refresh(); await noWindow;
    await text(scheduled,'No scheduled assessment is available');
    assert.equal(reads.length,count);
    assert.deepEqual(errors,[]);
    console.log('PASS delayed metadata cannot replace a newer assessment and no window triggers no lookup');
  } finally {
    release?.(); await browser.close(); fixture.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
