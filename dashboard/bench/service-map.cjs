// Run against a completed same-origin build. Only the loopback fixture is used.
const assert=require('node:assert/strict');
const { randomUUID }=require('node:crypto');
const { chromium }=require('playwright');
const fixture=require('./fixture.cjs');
const button=(node,name)=>node.getByRole('button',{name,exact:typeof name==='string'});
const text=(node,s)=>node.getByText(s,{exact:true}).first();
const read=['dashboard:view','events:view','systems:view'];
const manage=[...read,'systems:manage','events:acknowledge'];
const systems=['Billing API','Orders','Inventory','Ledger A','Ledger B','Metrics','Customer portal','Worker'].map(name=>({id:randomUUID(),name}));
const [A,B,C,D,E,F,G]=systems.map(s=>s.id);
const now=Date.now(),ago=ms=>new Date(now-ms).toISOString();
const before=ago(270000),at=ago(0);
const edge=(system_id,depends_on,role='required',pool=null,history={})=>({
  system_id,depends_on,role,pool,
  history:{days7:7,days30:22,checks7:82,checks30:338,observed7:75,observed30:302,
    last_seen:ago(5400000),basis:'trace',review:false,...history},
});
const edges=[
  edge(A,D,'required','ledger'),edge(A,E,'standby','ledger'),
  edge(A,F,'optional',null,{review:true,days7:0,observed7:0,checks7:84,last_seen:ago(12*86400000),basis:'target'}),
  edge(B,A),edge(C,A,'optional'),edge(G,B,'unspecified',null,{
    days7:0,days30:0,checks7:0,checks30:0,observed7:0,observed30:0,last_seen:null,basis:null,
  }),
];
const incident={id:randomUUID(),cause_system_id:A,affected:[B],observations:5,
  first_seen:before,last_seen:at,confirmed:false,token:'1'.repeat(64)};
const original={version:'a'.repeat(64),as_of:at,status:'ready',systems,edges,incidents:[incident]};
const row=(system_id,level,title)=>({
  id:randomUUID(),system_id,level,incident_key:randomUUID(),title,detail:'Review the evidence',
  resource:'billing',kind:'check',state:'open',count:1,first_seen:before,last_seen:at,updated_at:at,
  acknowledged_at:null,resolved_at:null,evidence:[randomUUID()],parent_id:null,
});
const cause=row(A,'action','Service unavailable'),symptom=row(B,'review','Charge failed');
function board(confirmed){
  const group={id:incident.id,basis:'dependency',cause_system_id:A,observations:5,first_seen:before,last_seen:at,
    confirmed,reason:'Failed calls to a dependency.',systems:[cause,symptom].map(i=>({
      system_id:i.system_id,incident_ids:[i.id],evidence:i.evidence,role:i===cause?'cause':'affected',
    }))};
  return {groups:[group],incidents:[cause,symptom],correlation_status:'ready'};
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  try{
    await new Promise((ok,bad)=>fixture.once('error',bad).listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+fixture.address().port;
    const errors=[];
    async function open(width,permissions=manage){
      const page=await browser.newPage({viewport:{width,height:width===390?890:950},serviceWorkers:'block'});
      page.setDefaultTimeout(5000);
      page.on('pageerror',e=>errors.push(e.message));
      const state={data:structuredClone(original),reads:0,writes:[],status:200,force:0};
      await page.route('**/*',async route=>{
        const req=route.request(),url=new URL(req.url()),path=url.pathname;
        if(url.origin!==origin)return route.abort();
        if(/\/auth\/(login|me)$/.test(path)){
          const old=await (await route.fetch()).json();
          return route.fulfill({json:{...old,user:{...old.user,permissions,role:'operator'}}});
        }
        if(path==='/api/v1/dashboard/systems'){
          const [old]=await (await route.fetch()).json();
          return route.fulfill({json:systems.map(s=>({...old,...s}))});
        }
        if(path==='/api/attention/incidents')return route.fulfill({json:board(state.data.incidents[0]?.confirmed)});
        if(path==='/api/attention/topology'){
          state.reads++;
          return route.fulfill({status:state.status,json:state.status===200?state.data:{error:'not available'}});
        }
        if(path.startsWith('/api/attention/')){
          const input=req.postDataJSON();
          state.writes.push([path,req.method(),input]);
          if(state.force)return route.fulfill({status:state.force,json:{error:'stale'}});
          if(path.endsWith('/roles')){
            state.data.edges=state.data.edges.map(e=>e.system_id===input.system_id
              ? {...e,...input.providers.find(p=>p.depends_on===e.depends_on)}:e);
            state.data.version='b'.repeat(64);
          }
          if(path.endsWith('/confirmation')){
            state.data.incidents[0].confirmed=input.confirmed;
            state.data.incidents[0].token=(input.confirmed?'2':'3').repeat(64);
            if(state.replaced)state.data.incidents[0].observations++;
          }
          return route.fulfill({json:{ok:true}});
        }
        return route.continue();
      });
      await page.goto(origin);
      await page.locator('input:not([type=password])').first().fill('lab');
      await page.locator('input[type=password]').fill('local-fixture');
      await page.locator('button[type=submit]').click();
      const panel=page.getByRole('region',{name:'Incidents',exact:true});
      await button(panel,/Probable cause/).waitFor();
      assert.equal(state.reads,0);
      const launch=button(panel,'Service map'),map=page.getByRole('dialog',{name:'Service map'});
      if(permissions.includes('systems:view'))await launch.click();
      const close=button(map,'Close service map'),refresh=button(map,'Refresh');
      return {page,map,panel,state,launch,close,refresh};
    }
    for(const width of [1370,390]){
      const {page,map,panel,state,launch,close}=await open(width);
      await text(map,'Review link').waitFor();
      assert.equal(state.reads,1);
      const within=async()=>assert.ok(await map.evaluate(el=>[el,...el.querySelectorAll('.sm-layout,.sm-content,.sm-role-line,.sm-graph,.sm-stack,.sm-list')].every(e=>e.scrollWidth<=e.clientWidth+1)));
      await within();
      assert.equal(await map.locator('.sm-node[data-linked=true]').count(),1);
      assert.match(await button(map,'Focus Orders').innerText(),/Affected/);
      assert.doesNotMatch(await button(map,'Focus Inventory').innerText(),/Affected/);
      await map.getByText(/75 \/ 82/).first().waitFor();
      await text(map,'Coverage 82 / 84').waitFor();
      if(process.env.TOPOLOGY_PREFIX)await map.screenshot({path:process.env.TOPOLOGY_PREFIX+width+'.png'});
      await button(map,'30 days').click();
      await map.getByText(/302 \/ 338/).first().waitFor();
      await text(map,'Coverage 338 / 360').waitFor();
      await button(map,'Focus Orders').click();
      await text(map,'Coverage 0 / 360').waitFor();
      await map.getByText(/No checks/).first().waitFor();
      await button(map,'Focus Customer portal').waitFor();
      assert.doesNotMatch(await button(map,'Focus Customer portal').innerText(),/Affected/);
      const search=map.getByRole('searchbox');
      await search.fill('Worker');
      await search.press('Enter');
      await text(map,'No saved links').waitFor();
      await search.fill('billing');
      await search.press('Enter');
      await button(map,'Edit roles').click();
      await within();
      if(process.env.TOPOLOGY_PREFIX)await map.screenshot({path:process.env.TOPOLOGY_PREFIX+'edit-'+width+'.png'});
      const standby=map.getByLabel('Pool for Ledger B'),save=button(map,'Save roles');
      assert.ok(await save.isDisabled());
      await standby.fill('WRONG!');
      assert.ok(await save.isDisabled());
      await standby.fill('wrong');
      assert.ok(await save.isDisabled());
      await standby.fill('ledger');
      await map.getByLabel('Role for Metrics').selectOption('unspecified');
      assert.equal(state.writes.length,0);
      await save.click();
      await text(map,'Provider roles saved.').waitFor();
      assert.equal(state.reads,2);
      assert.deepEqual(state.writes.shift(),['/api/attention/topology/roles','PUT',{
        expected_version:original.version,system_id:A,providers:[
          {depends_on:D,role:'required',pool:'ledger'},{depends_on:E,role:'standby',pool:'ledger'},
          {depends_on:F,role:'unspecified',pool:null},
        ],
      }]);
      await button(map,'Confirm cause').click();
      assert.equal(state.writes.length,0);
      await button(map,'Confirm verified cause').click();
      await text(map,'Cause confirmed.').waitFor();
      assert.deepEqual(state.writes.shift(),['/api/attention/topology/confirmation','POST',{id:incident.id,token:incident.token,confirmed:true}]);
      await close.click();
      await button(panel,/Confirmed cause/).click();
      await panel.getByRole('region',{name:'Confirmed cause · Billing API'}).waitFor();
      await launch.click();
      await button(map,'Undo confirmation').click();
      await button(map,'Withdraw confirmation').click();
      await text(map,'Confirmation withdrawn.').waitFor();
      assert.deepEqual(state.writes.shift(),['/api/attention/topology/confirmation','POST',{id:incident.id,token:'2'.repeat(64),confirmed:false}]);
      await page.keyboard.press('Escape');
      await button(panel,/Probable cause/).waitFor();
      await map.waitFor({state:'hidden'});
      await page.close();
      console.log('PASS directed links, incident membership, history, navigation, role edits and reversible confirmation at '+width);
    }
    // A new unconfirmed observation can replace the group's proof between
    // the operator click and the readback. The group id alone is stable.
    const race=await open(1370);
    await button(race.map,'Confirm cause').click();
    await button(race.map,'Confirm verified cause').click();
    await text(race.map,'Cause confirmed.').waitFor();
    race.state.replaced=true;
    await button(race.map,'Undo confirmation').click();
    await button(race.map,'Withdraw confirmation').click();
    await race.map.getByText(/Evidence or settings changed/).waitFor();
    assert.equal(await text(race.map,'Confirmation withdrawn.').count(),0);
    assert.equal(race.state.writes.length,2);
    // A concurrent edit invalidates a visible cause, even if the current
    // user did not manage to save the stale map.
    race.state.force=409;
    await button(race.map,'Confirm cause').click();
    race.state.data.incidents[0].confirmed=true;
    await button(race.map,'Confirm verified cause').click();
    await race.map.getByText(/evidence changed/).waitFor();
    await race.close.click();
    await button(race.panel,/Confirmed cause/).waitFor();
    await race.page.close();
    const reader=await open(390,read);
    await text(reader.map,'Review link').waitFor();
    assert.equal(await button(reader.map,'Edit roles').count(),0);
    assert.equal(await button(reader.map,'Confirm cause').count(),0);
    assert.equal(reader.state.writes.length,0);
    await reader.page.close();
    const denied=await open(390,['events:view','dashboard:view']);
    assert.equal(await denied.launch.count(),0);
    assert.equal(denied.state.reads,0);
    await denied.page.close();
    const {page,map,state,refresh}=await open(1030);
    await button(map,'Edit roles').click();
    state.force=409;
    await map.getByLabel('Role for Metrics').selectOption('unspecified');
    await button(map,'Save roles').click();
    await map.getByText(/evidence changed/).waitFor();
    assert.equal(await button(map,'Edit roles').count(),0);
    await refresh.click();
    await button(map,'Confirm cause').click();
    await button(map,'Confirm verified cause').click();
    await map.getByText(/evidence changed/).waitFor();
    assert.equal(state.writes.length,2);
    state.data.status='partial';
    state.data.edges[1].pool='other';
    state.data.edges[1].review_roles=true;
    await refresh.click();
    await map.getByText(/Some evidence is unavailable/).waitFor();
    await text(map,'Review roles').waitFor();
    await map.getByText(/Check provider roles for/).waitFor();
    assert.equal(await button(map,'Confirm cause').count(),0);
    await button(map,'Edit roles').click();
    assert.ok(await button(map,'Save roles').isDisabled());
    await map.getByLabel('Pool for Ledger B').fill('ledger');
    assert.ok(await button(map,'Save roles').isEnabled());
    await button(map,'Cancel').click();
    state.data.edges[1].pool='ledger';
    state.data.status='ready';
    await refresh.click();
    await map.getByText(/Check provider roles for/).waitFor();
    assert.equal(await map.getByText(/Some evidence is unavailable/).count(),0);
    await button(map,'Edit roles').click();
    await map.getByText(/Invalid roles may appear/).waitFor();
    assert.ok(await button(map,'Save roles').isEnabled());
    await button(map,'Cancel').click();
    // Do not show a cause on a route that does not establish sole impact.
    for(const [role,pool] of [['optional',null],['standby','another'],['required','another']]){
      state.data={...original,edges:edges.map(e=>e.system_id===B?{...e,role,pool}:e)};
      await refresh.click();
      await map.getByText(/Some evidence is unavailable/).waitFor();
      assert.equal(await button(map,'Confirm cause').count(),0);
      assert.equal(await map.locator('.sm-node[data-linked=true]').count(),0);
    }
    state.data={...original,edges:edges.map(e=>e.system_id===C?{...e,role:'required'}:e),
      incidents:[incident,{...incident,id:randomUUID(),confirmed:true,affected:[C]}]};
    await refresh.click();
    await text(map,'Multiple incidents').waitFor();
    assert.equal(await map.locator('.sm-node[data-linked=true]').count(),2);
    state.data={...original,incidents:[{...incident,affected:[G]}]};
    await refresh.click();
    await map.getByText(/Could not verify/).waitFor();
    state.data={...original,systems:[],incidents:[],edges:[]};
    await refresh.click();
    await text(map,'No systems in this snapshot.').waitFor();
    for(const code of [404,403]){
      state.status=code;
      await refresh.click();
      await map.getByText(/Service map unavailable/).waitFor();
    }
    assert.equal(state.writes.length,2);
    await page.close();
    assert.deepEqual(errors,[]);
    console.log('PASS access, conflicts, changed proof, optional and redundant routes, partial evidence, pool repair, invalid owners and older servers');
  }finally{await browser.close();fixture.close();}
})().catch(err=>{console.error(err);process.exitCode=1});
