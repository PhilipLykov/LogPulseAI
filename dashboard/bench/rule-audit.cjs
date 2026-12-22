// Same-origin dashboard build, local Chromium and Playwright. No production requests.
'use strict';
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const fixture = require('./fixture.cjs');
const system = 'aa222222-2222-4222-a222-222222222222';
const base = '/api/v1/normal-behavior-templates';
const to = '2026-12-20T12:00:00.000Z', from = '2026-12-19T12:00:00.000Z';
const statuses = ['disabled','retained','unsupported','checked','checked','checked','checked'];
const rules = statuses.map((status,i) => ({
  id:'ad12367'+i+'-2222-4222-a222-222222222222', version:'rule-v'+i,
  system_id:system, enabled:status !== 'disabled', attention_mode:status === 'retained' ? 'expected' : null,
  created_at:from, created_by:'lab', original_message:'service '+i+' ready',
  pattern:'^service '+i+' .*$', pattern_regex:'^service '+i+' .*$',
  host_pattern:'^gateway$', program_pattern:'^worker$',
}));
const empty = rules.map(({id,version},i)=>({
  id, version, status:statuses[i], matches:0, overlap:0, critical:0, failures:0, recoveries:0, starts:0,
  warnings:0, paired:0, high_level:0, last_signal:null, category:null,
}));
const report = { from, to, checked_at:to, scanned:456, completed:23, total:24, partial:2, unsupported:1,
  rules:[...empty.slice(0,4),
    {...empty[4],matches:2,overlap:2,high_level:1},
    {...empty[5],matches:5,starts:2,failures:2,warnings:1,critical:2},
    {...empty[6],matches:9,overlap:1,recoveries:3,paired:2,category:'state_change',last_signal:'2026-12-20T11:33:45.000Z'},
  ].reverse(),
};
const button = (parent,name) => parent.getByRole('button',{name,exact:true});
const tick = p => p.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,
    args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try {
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin = 'http://127.0.0.1:'+fixture.address().port;
    const page = await browser.newPage({serviceWorkers:'block',viewport:{width:1360,height:920}});
    page.setDefaultTimeout(5000);
    const errors=[], checks=[], writes=[], held=[];
    let response={json:report}, lists=0;
    page.on('pageerror',e=>errors.push(e.message));
    // A late 401 can still arrive from a transport that ignored cancellation.
    await page.addInitScript(()=>{
      const send=window.fetch;
      window.fetch=(url,opts)=>String(url).endsWith('/normal-behavior-templates/audit')
        ? send(url,{...opts,signal:undefined}) : send(url,opts);
    });
    await page.route('**/*',async r=>{
      const req=r.request(), url=new URL(req.url()), path=url.pathname;
      if (url.origin!==origin) return r.abort();
      if (path.endsWith('/auth/login')) {
        const data=await (await r.fetch()).json();
        const permissions=['dashboard:view','events:view','events:acknowledge'];
        return r.fulfill({json:{...data,user:{...data.user,role:'operator',permissions}}});
      }
      if(path===base+'/audit' && req.method()==='GET') {
        if(req.headers().authorization!=='Bearer isolated' || req.headers()['x-api-key']) errors.push('Expected session only');
        if(response==='hold') {held.push(r); return;}
        return r.fulfill(response);
      }
      if(path===base && req.method()==='GET') {
        ++lists;
        return r.fulfill({json:rules});
      }
      if(path===base+'/impact' && req.method()==='POST') {
        checks.push(req.postDataJSON());
        return r.fulfill({json:{from,to,examined:100,matched:14,error_plus:3,systems:1,truncated:false,external:false}});
      }
      if(req.method()!=='GET') {writes.push(path);return r.abort();}
      return r.continue();
    });
    await page.goto(origin);
    await page.locator('input:not([type=password])').first().fill('lab');
    await page.locator('input[type=password]').fill('isolated');
    await page.locator('button[type=submit]').click();
    await page.getByRole('tab',{name:'Settings',exact:true}).click();
    await page.getByRole('tab',{name:'Normal Behavior'}).click();
    const audit=page.getByRole('region',{name:'Mark OK audit'});
    const rows=page.locator('.nb-table tbody tr');
    const recovered=page.locator('#nb-rule-'+rules[6].id);
    const refresh=async reply=>{
      response=reply;
      const sent=page.waitForRequest(req=>req.url().endsWith('/audit'));
      await button(audit,'Refresh audit').click();
      await sent;
    };
    const release=async reply=>{
      const r=held.shift();
      assert.ok(r);
      const result=page.waitForResponse(res=>res.request()===r.request());
      await r.fulfill(reply);
      await (await result).finished();
      await tick(page);
    };
    await button(audit,'All rules 7').waitFor();
    if(process.env.AUDIT_PNG) await audit.screenshot({path:process.env.AUDIT_PNG.replace('.png','-wide.png')});
    const summary=await audit.innerText();
    assert.match(summary,/23 of 24 slices checked · 2 partial/);
    assert.match(summary,/External systems excluded · 1/);
    assert.match(summary,/cannot prove a rule is safe/);
    assert.equal(await rows.count(),7);
    assert.match(await rows.nth(0).innerText(),/Disabled/);
    assert.match(await rows.nth(1).innerText(),/Retains events/);
    assert.match(await rows.nth(2).innerText(),/Outside audit scope/);
    assert.match(await recovered.innerText(),/3 recoveries/);
    assert.match(await recovered.innerText(),/2 after visible failure on the same resource/);
    assert.match(await recovered.innerText(),/state change/);
    await page.setViewportSize({width:390,height:844});
    await tick(page);
    assert.ok(await audit.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth));
    if(process.env.AUDIT_PNG) await audit.screenshot({path:process.env.AUDIT_PNG});
    await page.setViewportSize({width:1360,height:920});
    for(const [label,ids] of [
      ['Review first 2',[5,6]],['No matches 1',[3]],['Error or higher 1',[4]],['Overlap 2',[4,6]],['Critical changes 1',[5]],
      ['Failures 1',[5]],['Starts or warnings 1',[5]],['Recoveries 1',[6]],['After visible failure 1',[6]],
    ]) {
      await button(audit,label).click();
      if(label==='Review first 2') {
        const selected=button(audit,label);
        await selected.hover();
        const contrast=await selected.evaluate(el=>{
          const luminance=color=>color.match(/\d+/g).slice(0,3).map(v=>Number(v)/255)
            .map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
            .reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
          const style=getComputedStyle(el);
          return (luminance(style.backgroundColor)+.05)/(luminance(style.color)+.05);
        });
        assert.ok(contrast>=4.5,'Hover must preserve the contrast of the selected priority filter');
      }
      assert.deepEqual(await rows.evaluateAll(list=>list.map(el=>el.id)),ids.map(i=>'nb-rule-'+rules[i].id));
    }
    await button(audit,'Go to first rule · Check history').click();
    assert.ok(await button(recovered,'Check history').evaluate(b=>document.activeElement===b));
    assert.deepEqual(checks,[]);
    await button(recovered,'Check history').click();
    await recovered.getByText('14 of 100 matched').waitFor();
    assert.equal(checks[0].pattern,rules[6].pattern);
    await refresh('hold');
    await button(recovered,'Edit').click();
    const draft=recovered.getByLabel('Message pattern');
    await draft.fill('^new pattern$');
    assert.ok(await button(audit,'Refresh audit').isDisabled());
    await release({status:401,json:{error:'Late'}});
    assert.equal(await draft.inputValue(),'^new pattern$');
    response={json:report};
    await button(recovered,'Cancel').click();
    await button(audit,'All rules 7').click();
    for(const invalid of [
      {...report,rules:[...report.rules,report.rules[0]]},
      {...report,rules:report.rules.map(r=>({...r,paired:99}))},
      {...report,checked_at:null}, {...report,completed:25}, {...report,from:to},
    ]) {
      await refresh({json:invalid});
      await audit.getByText(/audit is unavailable/).waitFor();
      assert.equal(await page.locator('.nb-finding').count(),0);
    }
    await refresh({status:403,json:{error:'hidden'}});
    await audit.getByText(/permission/).waitFor();
    await refresh({json:{...report,scanned:0,completed:0,partial:0,checked_at:null,rules:empty}});
    await audit.getByText(/Results are pending/).waitFor();
    assert.equal(await page.locator('.nb-finding').count(),0);
    await refresh({json:{...report,rules:report.rules.map((r,i)=>i?r:{...r,version:'different'})}});
    await audit.getByText(/versions differ/).waitFor();
    assert.equal(await page.locator('.nb-finding').count(),0);
    const before=lists;
    response={json:report};
    await button(audit,'Reload rules and audit').click();
    await button(audit,'All rules 7').waitFor();
    assert.ok(lists>before);
    await refresh('hold');
    await page.evaluate(()=>localStorage.setItem('sessionToken','replacement'));
    await release({json:report});
    assert.equal(await page.locator('.nb-finding').count(),0);
    assert.deepEqual(writes,[]);
    assert.deepEqual(errors,[]);
    console.log('PASS Mark OK audit · scope, partial and pending, revisions, filters, explicit impact, drafts, late 401, session and mobile');
  } finally {await browser.close(); fixture.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
