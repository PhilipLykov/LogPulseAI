// Run against a built dashboard (VITE_API_URL='') with Playwright and CHROME_BIN.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const server = require('./fixture.cjs');

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN, headless: true,
    args: ['--disable-background-networking', '--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  try {
    await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const api = url + 'api/v1/';

    const p=await browser.newPage({locale:'en-GB',serviceWorkers:'block',viewport:{width:1366,height:900}});
    p.setDefaultTimeout(5000);
    const uid=n=>'ff222222-2222-4222-a222-'+String(n).padStart(12,'0');
    const owner='aa222222-2222-4222-a222-222222222222', incident=uid(1), main=uid(2), extra=uid(3);
    const system='systems/'+owner+'/';
    const time=minute=>new Date(Date.UTC(2026,10,1,8,minute)).toISOString();
    const origin={system_id:owner,log_source_id:uid(4),host:'lab-A',source_ip:'192.0.2.88',program:'systemd'};
    const events=[
      {...origin,id:incident,timestamp:time(2),message:'Initial failure'},
      {...origin,id:main,timestamp:time(11),message:'Finished lab operation.'},
      {...origin,id:extra,timestamp:time(17),message:'Finished lab operation.'}
    ];
    const w={id:uid(5),system_id:owner,trigger:'time',from_ts:time(10),to_ts:time(20)};
    const meta={id:uid(6),window_id:w.id,summary:'Scheduled summary'};
    const f={id:uid(7),system_id:owner,status:'resolved',severity:'high',created_at:time(10),
      resolved_at:time(21),meta_result_id:uid(8),resolved_by_meta_id:meta.id,
      text:'A resolved incident',key_event_ids:[incident]};
    const evidence={text:'Two completions',event_ids:[main],corroborating_event_ids:[extra]};
    const errors=[],lookups=[],queries=[];
    let mode='good', release;
    p.on('pageerror',e=>errors.push(e.message));
    await p.route('**/*',async r=>{
      const req=r.request(),u=new URL(req.url());
      if(!req.url().startsWith(url))return r.abort();
      if(!req.url().startsWith(api))return r.continue();
      const k=u.pathname.slice('/api/v1/'.length);
      if(k==='auth/login' && mode==='viewer'){
        const {user}=await(await r.fetch()).json();
        return r.fulfill({json:{token:'viewer',user:{...user,id:'viewer',role:'viewer',permissions:['dashboard:view']}}});
      }
      if(k===system+'findings')return r.fulfill({json:u.searchParams.get('status')==='resolved'?[
        {...f,resolution_evidence:JSON.stringify(evidence)},
        {...f,id:uid(9),text:'Legacy',resolution_evidence:{text:'Single proof',event_ids:[main]}},
        {...f,id:uid(10),text:'Old format',resolution_evidence:'Earlier explanation'},
        {...f,id:uid(11),text:'Duplicate link',resolution_evidence:{...evidence,corroborating_event_ids:[main]}},
        {...f,id:uid(12),text:'Broken proof',resolution_evidence:{...evidence,corroborating_event_ids:['bad:id']}},
      ]:[]});
      if(k===system+'events'){
        const ids=(u.searchParams.get('event_ids')||'').split(',');
        lookups.push(ids);
        if(mode==='conflict')return r.fulfill({status:409,json:{error:'Unexpected identifier'}});
        const rows=events.filter(e=>ids.includes(e.id)).map(e=>({...e}));
        if(mode==='owner')rows[0].system_id=uid(15);
        if(mode==='ip')rows[1].source_ip='192.0.2.1';
        if(mode==='log-source')rows[2].log_source_id=uid(18);
        if(mode==='host')rows[2].host='lab-B';
        if(mode==='boundary')rows[2].timestamp=w.to_ts;
        if(mode==='missing')rows.pop();
        if(mode==='duplicate')rows.push(rows[0]);
        if(mode==='hold')await new Promise(resolve=>{release=resolve});
        return r.fulfill({json:rows.reverse()});
      }
      if(k==='windows'){
        queries.push([u.searchParams.get('system_id'),u.searchParams.get('to')]);
        if(mode==='old-backend')return r.fulfill({status:404,json:{error:'No windows'}});
        if(mode==='ambiguous')return r.fulfill({json:[w,{...w,id:uid(17)}]});
        if(mode==='window-owner')return r.fulfill({json:[{...w,system_id:uid(19)}]});
        return r.fulfill({json:[mode==='manual'?{...w,trigger:'manual'}:w]});
      }
      if(k===system+'meta' && u.searchParams.get('window_id')===w.id)
        return r.fulfill({json:mode==='replacement'?{...meta,id:uid(16)}:
          mode==='wrong-window'?{...meta,window_id:uid(23)}:meta});
      return r.continue();
    });
    await p.goto(url);
    await p.locator('input:not([type=password])').first().fill('lab');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    await p.getByText('Gateway · Lab',{exact:true}).first().click();
    await p.locator('.findings-tab').filter({hasText:'Resolved'}).click();
    const card=text=>p.locator('.finding-card').filter({hasText:text});
    const links=card('A resolved incident').locator('.resolution-event-link');
    await links.first().waitFor();
    console.log('Resolution links',await links.allTextContents());
    assert.equal(await links.count(),2);assert.match(await links.last().innerText(),/Corroborating/i);
    assert.equal(lookups.length,0);assert.equal(queries.length,0);
    const modal=p.locator('.proof-event-modal'),close=()=>modal.getByRole('button',{name:'Close'}).click();
    const check=async (button,id)=>{
      await button.click();
      const msg=await modal.locator('.proof-event-message').innerText();
      if(id){
        assert.equal(await modal.locator('.proof-event-id').innerText(),id);
        assert.equal(msg,events[1].message);
      }else assert.match(msg,/Could not verify/,mode);
      await close();
    };
    await check(links.first(),main);await check(links.last(),extra);
    assert.deepEqual(queries,[[owner,time(21)],[owner,time(21)]]);
    assert.ok(lookups.every(ids=>ids.length===3 && [incident,main,extra].every(id=>ids.includes(id))));
    await check(card('Legacy').locator('.resolution-event-link'),main);
    assert.deepEqual(lookups.at(-1),[main]);
    await card('Old format').getByText(/Earlier explanation/).waitFor();
    for(const bad of ['Duplicate link','Broken proof']){
      const controls=card(bad).locator('.resolution-event-link');
      const before=lookups.length;
      if(await controls.count())await check(controls.first());
      assert.equal(lookups.length,before);
    }
    for(mode of ['owner','ip','log-source','host','boundary','missing','duplicate','ambiguous','manual',
      'window-owner','replacement','wrong-window','conflict','old-backend']){
      await check(links.last());await check(links.first());
    }
    mode='hold';
    const first=p.waitForRequest('**/events?*');
    await links.last().click();await first;await close();
    mode='good';
    const done=p.waitForResponse('**/events?*');release();await done;
    await check(links.first(),main);
    const reads=lookups.length;
    await p.getByRole('button',{name:'Logout',exact:true}).click();
    mode='viewer';
    await p.locator('input:not([type=password])').first().fill('viewer');
    await p.locator('input[type=password]').fill('isolated');
    await p.locator('button[type=submit]').click();
    await p.getByText('Gateway · Lab',{exact:true}).first().click();
    await p.locator('.findings-tab').filter({hasText:'Resolved'}).click();
    await card('A resolved incident').getByText(/Two completions/).waitFor();
    assert.equal(await p.locator('.resolution-event-link').count(),0);
    assert.equal(lookups.length,reads);
    assert.deepEqual(errors,[]);
    console.log('PASS: both resolution links, original emitter, scheduled window, meta ownership, legacy, ambiguity and late replies');
  }finally{await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
