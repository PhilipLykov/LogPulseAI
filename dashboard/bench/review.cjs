const {chromium}=require('playwright'),assert=require('node:assert/strict'),path=require('path');
(async()=>{
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,args:['--disable-background-networking','--disable-component-update']});
const p=await browser.newPage({viewport:{width:1300,height:900},locale:'en-GB',timezoneId:'Europe/Chisinau'});
const err=[];p.on('pageerror',e=>err.push(e.message));p.setDefaultTimeout(3800);
const server=require('./fixture.cjs');
await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
const url='http://127.0.0.1:'+server.address().port+'/';
const shot=async name=>{if(process.env.UI_SHOTS)await p.screenshot({path:path.join(process.env.UI_SHOTS,name+'.png')});};
const snap=async()=>{const s=await p.locator('body').ariaSnapshot();console.log(s.slice(0,1600))};
const click=async (name)=>{const a=p.getByRole('button',{name,exact:true});await a.first().waitFor();assert.equal(await a.count(),1,name);await a.click()};
const wait=async s=>p.getByText(s,{exact:false}).first().waitFor();
await p.route('**/*',route=>route.request().url().startsWith(url)?route.continue():route.abort());
try{
await p.goto(url); await p.locator('input[type=password]').waitFor();
await p.locator('input:not([type=password])').first().fill('lab');
await p.locator('input[type=password]').fill('isolated');
await p.locator('button[type=submit]').click();await wait('Gateway · Lab');
await p.getByText('Gateway · Lab',{exact:true}).first().click();await wait('Scheduled analysis');await wait('Repeated access');
const trial=async()=>await (await p.request.get(url+'api/v1/trial')).json();
const before=await trial();
await click('Recalculate scores');await wait('Updated 6');
await click('Manage events');await shot('manage');await p.keyboard.press('Escape');
await click('Run AI report');await click('Cancel');assert.equal((await trial()).posts,before.posts);
await click('Run AI report');await click('Start report');await wait('Preparing manual');
await p.reload();await wait('Gateway · Lab');await p.getByText('Gateway · Lab',{exact:true}).first().click();await wait('Scheduled analysis');await wait('Repeated access');
await wait('Manual report complete.');assert.equal((await trial()).posts,before.posts+1);await shot('report');
await p.getByText('IT Security',{exact:true}).first().click();await p.getByText('Operational Risk',{exact:true}).first().click();await wait('Service failed to start');await p.waitForTimeout(720);console.log('Wrong criterion',await p.getByText('Port security violation',{exact:true}).count());
assert.equal(await p.getByText('Port security violation',{exact:true}).count(),0);await shot('correct');const ranged=async (value,key)=>{
 const next=p.waitForRequest(r=>r.url().includes('event-scores/grouped?'));await p.getByLabel('Scored event period').selectOption(value);
 assert.equal(new URL((await next).url()).searchParams.get('window_id'),key);await wait('Service failed to start');};
await ranged('peak','peak');await ranged('history',null);await ranged('latest','period');
p.on('dialog',d=>d.accept());await click('Ack');
await p.getByText('Service failed to start',{exact:true}).waitFor({state:'detached'});
await p.getByLabel('Include acknowledged').check();await wait('Reopen group');await click('Reopen group');await wait('Service failed to start');
assert.equal((await trial()).ack,false);
await click('Close');await p.setViewportSize({width:390,height:844});await click('Manage events');await shot('manage-mobile');
console.log('mobile body',await p.locator('body').evaluate(b=>[b.clientWidth,b.scrollWidth]));await p.keyboard.press('Escape');await shot('small');assert.equal(await p.getByText('undefined',{exact:true}).count(),0);
let changes=[];
await p.route('**/events/*acknowledge',async route=>{
const b=route.request().postDataJSON();changes.push(b);
await route.fulfill({json: route.request().url().endsWith('/unacknowledge')?{unacknowledged:2,pending_scoring:1,recalc_status:'pending_scoring',message:'One event awaits scoring.'}:{acknowledged:2,recalc_status:'completed',message:'Acknowledged.'}});
});
await click('Manage events');await p.getByLabel('Event period').selectOption('1');await click('Acknowledge events');await wait('2 events acknowledged');assert.deepEqual(changes[0],{system_id:before.systems[0].id,period_hours:1});
await click('Manage events');await p.getByLabel('Event period').selectOption('168');await click('Reopen events');await wait('One event awaits scoring');assert.deepEqual(changes[1],{system_id:before.systems[0].id,period_hours:168});
assert.equal(changes[1].system_id,changes[0].system_id);assert.ok(changes[1].system_id);
// An empty scheduled report is final even after Undo. The scores come
// from active events and the UI must not promise another scheduled run.
const systemsRoute=url+'api/v1/dashboard/systems*';
await p.route(systemsRoute,async route=>{
  const rows=await (await route.fetch()).json();
  const s=rows[0];
  s.score_status='provisional';s.event_only=true;
  s.scores.operational_risk={effective:.9,max_event:.9,meta:null};
  await route.fulfill({json:rows});
});
await p.reload();await wait('Gateway · Lab');await p.getByText('Gateway · Lab',{exact:true}).first().click();
await wait('No eligible events were available at analysis time.');
await wait('Highest active event score per criterion.');
await p.getByText('Operational Risk',{exact:true}).first().click();
await wait('Meta-analysis unavailable');
assert.equal(await p.getByText(/analysis is pending/i).count(),0);
assert.equal(await p.getByRole('progressbar',{name:'Operational Risk'}).first().getAttribute('aria-valuenow'),'90');
assert.equal((await trial()).posts,before.posts+1);
await shot('event-only');await p.unroute(systemsRoute);
await p.setViewportSize({width:1300,height:900});
await p.getByRole('tab',{name:'Settings'}).click();await p.getByLabel('Add monitored system').waitFor();await p.getByLabel('Add monitored system').click();await p.locator('#system-name').fill('Research gateway');await p.locator('#system-description').fill('Local test');await click('Save');await wait('Research gateway');
await p.getByRole('button',{name:'+ Add Source',exact:true}).click();
const pattern=p.getByLabel('Pattern for group 1 rule 1');
await p.locator('#source-label').fill('Edge database');
await p.getByLabel('Field for group 1 rule 1').selectOption('program');await pattern.fill('123');await click('Save');await p.waitForTimeout(240);
assert.equal(await pattern.isVisible(),true);
await p.getByLabel('Field for group 1 rule 1').selectOption('host');await pattern.fill('db.1');
await click('+ AND condition');await p.getByLabel('Field for group 1 rule 2').selectOption('source_ip');await p.getByLabel('Pattern for group 1 rule 2').fill('192.0.2.50');
await shot('add-dual');await p.setViewportSize({width:390,height:844});await shot('add-small');
await p.setViewportSize({width:1300,height:900});await click('Save');await wait('Edge database');
const state=await(await p.request.get(url+'api/v1/trial')).json();assert.deepEqual(state.sources.at(-1).selector,{host:'^db\\.1$',source_ip:'^192\\.0\\.2\\.50$'});await shot('saved');
// Reject an endpoint before POST/PUT. Submitting by mouse also tests that
// blur did not turn an IPv4 endpoint into an apparently valid regex.
const sourceWrites=[];
p.on('request',r=>{
  if(r.url().startsWith(url+'api/v1/sources') && ['POST','PUT'].includes(r.method())) sourceWrites.push(r.postDataJSON());
});
const rejectPort=async (field,address,enter=false)=>{
  const before=sourceWrites.length;
  await field.fill(address);
  if(enter) await field.press('Enter'); else await click('Save');
  await p.getByRole('alert').filter({hasText:'Enter the source IP address without a port.'}).waitFor();
  assert.equal(await field.inputValue(),address);
  assert.equal(await field.getAttribute('aria-invalid'),'true');
  assert.equal(sourceWrites.length,before);
};

// A literal IPv6 loopback must never act as an unanchored suffix pattern.
// Use the actual source form, including the blur occurring before Save.
for (const [id,address,expected] of [
  ['IPv6 loopback','::1','^::1$'],
  ['IPv6 peer','[2001:db8::42]','^2001:db8::42$'],
  ['IPv6 numeric suffix','2001:db8::514','^2001:db8::514$'],
  ['IPv6 subnet','^2001:db8:.*$','^2001:db8:.*$'],
  ['IPv6 explicit regex','^2001:db8:[0-9a-f]+:514$','^2001:db8:[0-9a-f]+:514$'],
]) {
  await click('+ Add Source');
  await p.locator('#source-label').fill(id);
  await p.getByLabel('Field for group 1 rule 1').selectOption('source_ip');
  if(id==='IPv6 loopback'){
    await rejectPort(pattern,'[2001:db8::13]:514');
    await rejectPort(pattern,'192.0.2.50:514');
  }
  await p.getByLabel('Pattern for group 1 rule 1').fill(address);
  await click('Save');await wait(id);
  const added=(await trial()).sources.find(r=>r.label===id);
  assert.deepEqual(added?.selector,{source_ip:expected});
}
// The shared fixture handles creates. Mock only the selected source's edit.
const original=state.sources.find(s=>s.label==='Edge database');
await p.route(url+'api/v1/sources/'+original.id,route=>route.fulfill({
  json:{...original,...route.request().postDataJSON(),version:'v2'},
}));
const edgeRow=p.getByRole('row').filter({hasText:'Edge database'});
await edgeRow.getByRole('button',{name:'Edit',exact:true}).click();
const changedIp=p.getByLabel('Pattern for group 1 rule 2');
assert.equal(await changedIp.inputValue(),original.selector.source_ip);
await rejectPort(changedIp,'[2001:db8::13]:514',true);
await rejectPort(changedIp,'192.0.2.51:514');
await changedIp.fill('192.0.2.51');
const countBeforeEdit=sourceWrites.length;
await click('Save');
await p.getByRole('dialog',{name:'Edit Log Source'}).waitFor({state:'detached'});
assert.equal(sourceWrites.length,countBeforeEdit+1);
assert.equal(sourceWrites.at(-1).expected_version,'v1');
assert.deepEqual(sourceWrites.at(-1).selector,{host:original.selector.host,source_ip:'^192\\.0\\.2\\.51$'});
await edgeRow.getByRole('button',{name:'Edit',exact:true}).click();
assert.equal(await changedIp.inputValue(),'^192\\.0\\.2\\.51$');
await click('Cancel');

// A failed switch must not expose Edit/Delete from the preceding system.
// Keep one retry in flight while re-selecting the same system via another.
const lab=state.systems.find(s=>s.name==='Gateway · Lab');
const labRule={...original,id:'lab-rule',system_id:lab.id,label:'Lab firewall'};
const labList=url+'api/v1/sources?system_id='+lab.id;
let attempts=0, release;
const delayed=new Promise(resolve=>{release=resolve;});
await p.route(labList,async route=>{
  const n=++attempts;
  if(n===1) return route.fulfill({status:503,json:{error:'Lab sources unavailable'}});
  if(n===2) await delayed;
  await route.fulfill({json:[n===2?{...labRule,label:'Stale lab rule'}:labRule]});
});
const chooseSystem=name=>p.getByRole('option',{name}).click();
await chooseSystem(lab.name);
await wait('Lab sources unavailable');
assert.equal(await edgeRow.count(),0,'A source from another system is still actionable after HTTP 503');
assert.equal(await p.getByRole('table',{name:'Log sources'}).count(),0);
assert.equal(await p.getByText('No log sources configured for this system.').count(),0);
assert.equal(await p.getByRole('button',{name:'+ Add Source'}).count(),0);
const retry=p.waitForRequest(labList);
await click('Retry');
const previousRequest=await retry;
try {
  await chooseSystem('Research gateway');
  await edgeRow.waitFor();
  assert.equal(await p.getByText(/Lab sources unavailable/).count(),0);
  await chooseSystem(lab.name);
  await wait(labRule.label);
} finally {
  release();
}
const late=await previousRequest.response();
assert.ok(late);
await late.finished();
await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
assert.equal(attempts,3);
assert.equal(await edgeRow.count(),0);
assert.equal(await p.getByText('Stale lab rule').count(),0);
const labRow=p.getByRole('row').filter({hasText:labRule.label});
await labRow.getByRole('button',{name:'Delete',exact:true}).click();
await wait('delete the source "Lab firewall"');
await click('Cancel');
await p.getByRole('main').getByRole('button',{name:'Edit',exact:true}).first().click();
await wait('This system receives local logs.');
assert.equal(await p.getByRole('radio',{name:/Elasticsearch/}).isDisabled(),true);
assert.equal(await p.getByRole('radio',{name:/PostgreSQL/}).isChecked(),true);
await click('Cancel');
console.log('Browser checks OK');
assert.deepEqual(err,[]);
} catch(e){console.error(e.message,err);await snap();await shot('debug');process.exitCode=1}finally{server.close();await browser.close()}
})();
