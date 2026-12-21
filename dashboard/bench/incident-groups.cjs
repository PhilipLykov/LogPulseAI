// Run after a same-origin build. All HTTP stays on the loopback fixture.
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {chromium} = require('playwright');
const fixture = require('./fixture.cjs');
const button = (node,name) => node.getByRole('button',{name,exact:typeof name==='string'});
const at = new Date().toISOString();
const before = new Date(Date.now()-90_000).toISOString();
const A = randomUUID(), B = randomUUID(), C = randomUUID();
const systems = [{id:A,name:'Export queue'}, {id:B,name:'Report service'}, {id:C,name:'Task runner'}];
const row = (system_id,level,title) => ({
  id:randomUUID(), system_id, incident_key:randomUUID(), level,title, detail:'Check '+title.toLowerCase()+'.',
  resource:'billing', kind:'check', state:'open', count:1, first_seen:before, last_seen:at,
  updated_at:at, acknowledged_at:null,resolved_at:null,evidence:[randomUUID()],parent_id:null,
});
const root = row(A,'action','Writes blocked'), symptom = row(B,'review','Request failed');
symptom.kind='availability';
const failedCall=randomUUID();
const source = randomUUID(), copy = randomUUID();
const group = {
  id:randomUUID(), basis:'dependency',cause_system_id:A, observations:3,first_seen:before,last_seen:at,
  reason:'Two failed requests point to a configured upstream service.',
  systems:[
    {system_id:B,incident_ids:[symptom.id],evidence:[...symptom.evidence,failedCall],role:'affected'},
    {system_id:A,incident_ids:[root.id],evidence:root.evidence,role:'cause'},
  ],
};
const mirror = {
  id:randomUUID(),basis:'mirror',http_status:503,cause_system_id:null,first_seen:before,last_seen:at,observations:18,
  reason:'The same operations failed at matching times. <img src=x>',
  systems:[
    {system_id:A,incident_ids:[],evidence:[source],role:'observer'},
    {system_id:C,incident_ids:[],evidence:[copy],role:'observer'},
  ],
};
const current = () => ({incidents:[root,symptom],groups:[group,mirror],correlation_status:'ready'});
const within = async node => assert(await node.evaluate(el => el.scrollWidth<=el.clientWidth+1));
const region = node => node.getByRole('region',{name:'Incidents',exact:true});

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  try {
    await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const errors=[];
    const open=async(width,reader=false)=>{
      const page=await browser.newPage({viewport:{width,height:912},serviceWorkers:'block'});
      page.setDefaultTimeout(6000);
      page.on('pageerror',e=>errors.push(e.message));
      const state={feed:current(),mismatch:false,writes:[],reads:[],fail:false};
      await page.route('**/*',async route=>{
        const req=route.request(),url=new URL(req.url()),path=url.pathname;
        if(url.origin!==origin) return route.abort();
        if(/\/auth\/(login|me)$/.test(path)) {
          const old=await (await route.fetch()).json();
          const permissions=['events:view','dashboard:view','systems:view',...(reader?[]:['events:acknowledge'])];
          return route.fulfill({json:{...old,user:{...old.user,permissions,role:'operator'}}});
        }
        if(path==='/api/v1/dashboard/systems'){
          const [old]=await (await route.fetch()).json();
          return route.fulfill({json:systems.map(s=>({...old,...s}))});
        }
        if(path==='/api/attention/incidents')return route.fulfill({status:state.fail?503:200,json:state.feed});
        if(path==='/api/v1/events/by-ids') {
          const body=req.postDataJSON();
          state.reads.push(body);
          return route.fulfill({json:{events:body.ids.map(id=>({
            id,system_id:state.mismatch ? B : body.system_id,timestamp:at,message:state.mismatch?'foreign data':'matching evidence',
          }))}});
        }
        if(path.startsWith('/api/attention/incidents/')){
          state.writes.push([path,req.postDataJSON()]);
          const acked={...symptom,state:'acknowledged',acknowledged_at:at};
          const closed={...acked,state:'resolved',resolved_at:at};
          const result=path.endsWith('/ack')?acked:closed;
          state.feed={...current(),incidents:[root,result],groups:[mirror]};
          return route.fulfill({json:result});
        }
        return route.continue();
      });
      await page.goto(origin);
      await page.locator('input:not([type=password])').first().fill('lab');
      await page.locator('input[type=password]').fill('isolated');
      await page.locator('button[type=submit]').click();
      await region(page).waitFor();
      return {page,state,board:region(page)};
    };
    for(const width of [1370,390]){
      const {page,board,state}=await open(width);
      await button(board,/Needs action 1/).waitFor();
      await button(board,/Review 1/).waitFor();
      assert.equal(await board.locator('article').count(),1);
      await button(board,/Probable cause · Export queue/).click();
      assert.match(await board.innerText(),/Affected · Report service/);
      const cause=board.getByRole('region',{name:'Probable cause · Export queue'});
      const affected=board.getByRole('region',{name:'Affected · Report service'});
      assert.equal(await button(board,'Acknowledge incident').count(),2);
      assert.match(await affected.innerText(),/Request failed/);
      for(const [label,ids] of [['failed calls',[failedCall]],['endpoint reports',symptom.evidence]]){
        await button(affected,'Show '+label+' (1)').click();
        await affected.getByText('matching evidence',{exact:true}).waitFor();
        assert.deepEqual(state.reads.pop(),{ids,system_id:B});
        await button(affected,'Hide '+label).click();
      }
      await button(cause,/Show events/).click();
      await cause.getByText('matching evidence',{exact:true}).waitFor();
      assert.deepEqual(state.reads.pop(),{ids:root.evidence,system_id:A});
      await within(board);
      if(process.env.CORRELATION_SCREENSHOTS) await board.screenshot({path:'dashboard-dependency-'+width+'.png'});
      await button(board,/Review 1/).click();
      await button(board,/HTTP 503 · Shared observations · Cause unknown/).click();
      assert.equal(await board.locator('article').count(),1);
      assert.equal(await button(board,'Acknowledge incident').count(),0);
      assert.equal(await board.locator('img').count(),0);
      assert.doesNotMatch(await board.innerText(),/Affected|Probable cause/);
      assert.match(await board.innerText(),/18 observations/);
      const observer=board.getByRole('region',{name:'Observer · Task runner'});
      state.mismatch=true;
      await button(observer,/Show events/).click();
      await observer.getByText(/Could not verify/).waitFor();
      assert.doesNotMatch(await board.innerText(),/foreign data/);
      state.mismatch=false;
      await button(observer,/Show events/).click();
      await observer.getByText('matching evidence',{exact:true}).waitFor();
      assert.deepEqual(state.reads.pop(),{ids:[copy],system_id:C});
      await within(board);
      if(process.env.CORRELATION_SCREENSHOTS) await board.screenshot({path:'dashboard-mirror-'+width+'.png'});
      await button(board,/Needs action 1/).click();
      await button(board,/Probable cause/).click();
      await button(affected,'Acknowledge incident').click();
      await button(board,/Review 2/).click();
      await button(board,/Request failed/).click();
      page.once('dialog',dialog=>dialog.accept());
      await button(board,'Close incident').click();
      await button(board,/History 1/).click();
      assert.match(await board.innerText(),/Request failed.*closed/);
      await button(board,/Needs action 1/).click();
      assert.match(await board.innerText(),/Writes blocked/);
      assert.doesNotMatch(await board.innerText(),/Probable cause/);
      assert.deepEqual(state.writes,['ack','resolve'].map(action=>['/api/attention/incidents/'+symptom.id+'/'+action,{expected_version:at}]));
      await page.close();
      console.log('PASS dependent symptoms, independent ACK/close, observer evidence ownership and layout at '+width);
    }
    const {page,state,board}=await open(390,true);
    const refresh=async feed=>{
      state.feed=feed;
      await Promise.all([
        page.waitForResponse(res=>res.url().endsWith('/api/attention/incidents')),
        button(page,'Refresh dashboard data').click(),
      ]);
    };
    await button(board,/Probable cause/).click();
    assert.equal(await button(board,'Acknowledge incident').count(),0);
    const [sym,core]=group.systems;
    for(const invalid of [
      {...group,cause_system_id:B},
      {...group,systems:[{...sym,evidence:[failedCall]},core]},
      {...group,systems:[sym,{...core,evidence:[...root.evidence,randomUUID()]}]},
      {...group,systems:[{...sym,evidence:[...sym.evidence,randomUUID()]},core]},
      {...group,systems:[{...sym,incident_ids:[root.id]},core]},
      {...group,systems:[sym,{...core,system_id:randomUUID()}]},
      {...group,systems:[sym,{...core,evidence:sym.evidence}]},
      {...group,systems:[sym,{...core,incident_ids:[randomUUID()]}]},
      {...group,systems:[sym,null]},
      {...group,last_seen:'bad'},
      {...mirror,cause_system_id:A},
      {...mirror,confirmed:true},
      {...group,confirmed:'true'},
      {...mirror,systems:[{...mirror.systems[0],evidence:root.evidence},mirror.systems[1]]},
    ]){
      await refresh({...current(),groups:[invalid]});
      await board.getByText(/could not be verified/).waitFor();
      await button(board,/Writes blocked/).waitFor();
      assert.doesNotMatch(await board.innerText(),/Probable cause/);
      await button(board,/Review 1/).click();
      await button(board,/Request failed/).waitFor();
      await button(board,/Needs action 1/).click();
      await refresh(current());
      await button(board,/Probable cause/).waitFor();
    }
    await refresh({...current(),groups:[group,{...group,id:randomUUID()}]});
    await board.getByText(/could not be verified/).waitFor();
    await refresh({...current(),correlation_status:'partial'});
    await board.getByText(/Only part of the evidence/).waitFor();
    await button(board,/Writes blocked/).waitFor();
    assert.doesNotMatch(await board.innerText(),/Probable cause/);
    await refresh({...current(),correlation_status:'unavailable'});
    await board.getByText(/could not be verified/).waitFor();
    const other=row(A,'action','Second failure');
    await refresh({incidents:[{...root,parent_id:other.id},{...other,parent_id:root.id}]});
    await button(board,/Needs action 2/).waitFor();
    await button(board,/Writes blocked/).waitFor();
    await button(board,/Second failure/).waitFor();
    assert.doesNotMatch(await board.innerText(),/Related to/);
    await refresh({incidents:[root,{...symptom,parent_id:root.id}]});
    await board.getByText(/could not be verified/).waitFor({state:'hidden'});
    assert.doesNotMatch(await board.innerText(),/Linked systems|Probable cause/);
    await refresh(current());
    await button(board,/Probable cause/).waitFor();
    state.fail=true;
    await refresh(current());
    await board.getByText(/Could not refresh/).waitFor();
    assert.doesNotMatch(await board.innerText(),/Probable cause/);
    assert.equal(state.writes.length,0);
    await page.close();
    assert.deepEqual(errors,[]);
    console.log('PASS stale refresh, legacy links, unverified membership, competing causes, read-only access');
  } finally {
    fixture.close();
    await browser.close();
  }
})().catch(err=>{console.error(err);process.exitCode=1});
