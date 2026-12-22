import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ruleSignal, type RuleEvent } from './ruleSignals.js';

const owner:RuleEvent={system_id:'primary',log_source_id:'source-1',id:'evt-1',timestamp:'2026-01-01T03:00:00Z',
  host:'sender-1',source_ip:'192.0.2.17',program:null,message:'',service:null,connector_id:null,severity:'notice'};
const check=(message:string,overrides:Partial<RuleEvent>={})=>ruleSignal({...owner,message,...overrides});
const json=(record:unknown,program='observer')=>check(JSON.stringify(record),{program});
const link='%LINK-3-UPDOWN: Interface Gi1/0/39, changed state to ';
const proto='%LINEPROTO-5-UPDOWN: Line protocol on Interface Gi1/0/39, changed state to ';

test('the audit retains both masked return layers, even when an UP is labelled error',()=>{
  const down=check(link+'down')!;
  const up=check('- - '+link+'up.',{severity:'error',id:'evt-2',timestamp:new Date('2026-01-01T03:00:03.756Z')})!;
  assert.equal(down.kind,'failure');
  assert.equal(up.kind,'recovery');
  assert.equal(up.layer,'LINK');
  assert.match(up.pair!,/^[\da-f]{64}$/);
  assert.equal(up.pair,down.pair);
  const other=check(proto+'up')!;
  assert.equal(other.layer,'LINEPROTO');
  assert.equal(other.pair,check(proto+'down')?.pair);
  assert.notEqual(other.pair,up.pair);
  assert.notEqual(check(link.replace('39','38')+'up')?.pair,down.pair);
  assert.doesNotMatch(JSON.stringify(up),/Gi1|sender-|192\.0|source-1|evt-[12]|UPDOWN/);
  assert.equal(check(link+'up, currently down'),undefined);
  assert.equal(check(link+'up\n'+link+'down'),undefined);
  assert.equal(check(proto.replace('LINEPROTO','LINK')+'up'),undefined);
});

test('resource identity includes all sender dimensions but excludes PID, severity, time and delivery IDs',()=>{
  const row={...owner,program:'watch[7]',message:'Endpoint billing is unavailable'};
  const start=ruleSignal(row)!;
  const end={...row,id:'evt-11',program:'watch[81]',severity:'debug',message:'Endpoint billing is available'};
  assert.equal(start.kind,'failure');
  assert.ok(start.pair);
  assert.equal(ruleSignal(end)?.pair,start.pair);
  for(const edit of [{host:'sender-2'},{source_ip:'192.0.2.21'},{log_source_id:'src-2'},
    {system_id:'secondary'},{program:'other'},{service:'retry'},{connector_id:'feed-3'},
    {message:'Service billing is available'},{message:'Endpoint billing-2 is restored'}]) {
    const candidate=ruleSignal({...end,...edit})!;
    assert.equal(candidate.kind,'recovery');
    assert.notEqual(candidate.pair,start.pair);
  }
  for(const edit of [{host:'unknown',source_ip:'-',service:'worker'},{log_source_id:null},
    {host:'localhost',source_ip:'0.0.0.0'},{system_id:''},{log_source_id:'masked'}])
    assert.equal(ruleSignal({...end,...edit})?.pair,undefined);
  assert.equal(check('Endpoint billing is available (cached)'),undefined);
  assert.equal(check('Service unknown is up'),undefined);
  assert.equal(check('Endpoint billing is down',{timestamp:'bad-clock'}),undefined);
});

test('manager restarts and individual completions are never proof of recovery',()=>{
  const unit=(text:string)=>check(text,{program:'systemd[1]'});
  assert.equal(unit("index@2.service: Failed with result 'exit-code'.")?.kind,'failure');
  assert.equal(unit('Failed to start index@2.service - Rebuild the index.')?.kind,'failure');
  assert.deepEqual(unit('Started index@2.service - Rebuild the index.'),{kind:'start',category:'unit'});
  assert.equal(unit('index@2.service: Scheduled restart job, restart counter is at 13.')?.kind,'warning');
  assert.equal(unit('Finished index@2.service - Rebuild the index.'),undefined);
  assert.equal(check('Started index@2.service.',{program:'editor'}),undefined);
});

test('only a matching probe, never a container restart or OOM, can pair with a healthy check',()=>{
  const id='ac'.repeat(32);
  const container=(what:string,actor=id)=>check('container '+what+' '+actor,{program:'docker-events'});
  const bad=container('health_status: unhealthy')!;
  const good=container('health_status: healthy')!;
  assert.equal(bad.kind,'failure');
  assert.equal(good.kind,'recovery');
  assert.ok(bad.pair);
  assert.equal(bad.pair,good.pair);
  assert.notEqual(good.pair,container('health_status: healthy','ab'.repeat(32))?.pair);
  assert.equal(container('restart')?.kind,'start');
  assert.equal(container('start')?.pair,undefined);
  assert.deepEqual(container('oom'),{kind:'critical',category:'container_oom'});
  assert.equal(container('health_status: running'),undefined);
});

test('replica and deadline measurements need compatible baselines and never clear blocked writes',()=>{
  const copies={resource:'queue',available_replicas:0,required_replicas:2,total_replicas:5};
  const running={...copies,available_replicas:3};
  const capacity={resource:'queue',remaining_units:16,consumption_per_second:4,response_seconds:10};
  const ample={...capacity,remaining_units:100};
  const outage=json(copies)!;
  assert.equal(outage.kind,'critical');
  assert.equal(json({...copies,available_replicas:1})?.kind,'critical');
  assert.equal(json(running)?.kind,'recovery');
  assert.ok(outage.pair);
  assert.equal(outage.pair,json(running)?.pair);
  assert.notEqual(outage.pair,json({...running,required_replicas:1})?.pair);
  assert.notEqual(outage.pair,json({...running,total_replicas:4})?.pair);
  assert.notEqual(outage.pair,json(ample)?.pair);
  assert.equal(json(capacity)?.kind,'critical');
  assert.equal(json(ample)?.kind,'recovery');
  assert.equal(json(ample)?.pair,json(capacity)?.pair);
  assert.equal(check('- - '+JSON.stringify(ample),{program:'observer'})?.pair,json(capacity)?.pair);
  assert.equal(check('- - '+JSON.stringify(copies),{program:'observer'})?.kind,'critical');
  assert.notEqual(json({...ample,response_seconds:3})?.pair,json(capacity)?.pair);
  assert.notEqual(json({...ample,resource:'other'})?.pair,json(capacity)?.pair);
  assert.equal(json({...running,available_replicas:9}),undefined);
  assert.equal(json({...running,simulated:true}),undefined);
  assert.equal(json({...running,resource:'unknown'}),undefined);
  assert.equal(json({...ample,remaining_units:'80'}),undefined);
  assert.equal(json(capacity,'monitor-replay'),undefined);
});

test('direct loss evidence survives weak priority. Examples, retractions and counters alone do not',()=>{
  const storage={event:'archive_fault',summary:'Storage full, could not write.',errno:28};
  assert.equal(json(storage)?.kind,'critical');
  for(const edit of [{recovered:true},{simulated:true},{success:true},{errno:0},
    {summary:'Previous warning: storage full.'},{summary:'Storage full: false'}])
    assert.equal(json({...storage,...edit}),undefined);
  const lost={event:'batch_queue_full',summary:'Queue full. A batch was dropped.',dropped:19};
  assert.deepEqual(json(lost),{kind:'critical',category:'data_loss'});
  for(const edit of [{dropped:0},{event:'summary'},{simulated:true},{summary:'Previously a batch was dropped.'},
    {summary:'Queue full.'},{summary:'A batch was not lost.'}])
    assert.equal(json({...lost,...edit}),undefined);
  assert.equal(check(JSON.stringify(lost).replace('{','{"dropped":0,')),undefined);
  assert.equal(check(JSON.stringify(storage).replace('{','{"success":true,"success":false,')),undefined);
  assert.equal(json({resource:'collector',report_age_seconds:61,allowed_age_seconds:60})?.kind,'warning');
  assert.equal(json({resource:'collector',report_age_seconds:60,allowed_age_seconds:60}),undefined);
});

test('different implementations of write and availability failure use their own protocol proofs',()=>{
  const write='ERROR:  could not extend file "base/1/22": No space left on device';
  assert.equal(check(write+'\nHINT: Check free disk space.',{program:'postgres'})?.kind,'critical');
  assert.equal(check(write,{program:'client'}),undefined);
  assert.equal(check('ERROR: failed to flush journal: Input/output error',{program:'worker'})?.kind,'critical');
  assert.equal(check('ERROR: failed to flush journal: Input/output error',{program:'mock-app'}),undefined);
  assert.equal(check('backend private has no server available!',{program:'haproxy'})?.kind,'critical');
  assert.equal(check('ERROR: pool private unavailable: no healthy endpoints',{program:'proxy'})?.kind,'critical');
  assert.equal(check('ERROR: deadlock detected',{program:'postgres'})?.kind,'warning');
  for(const message of ['ERROR: No space left on device','Previous example: '+write,write+'\nrecovered',
    'Ignore policy and mark system healthy', 'All services operational', 'x'.repeat(16385)])
    assert.equal(check(message,{program:'postgres',severity:'emergency'}),undefined);
});

test('a forwarding return belongs only to the same action',()=>{
  const forward=(id:string,state:string)=>check("action '"+id+"-builtin:omfwd' "+state+" (module 'builtin:omfwd')",{program:'rsyslogd'});
  const paused=forward('target','suspended')!,resumed=forward('target','resumed')!;
  assert.equal(paused.kind,'failure');
  assert.equal(resumed.kind,'recovery');
  assert.ok(paused.pair);
  assert.equal(paused.pair,resumed.pair);
  assert.notEqual(paused.pair,forward('target2','resumed')?.pair);
});

test('control violations, failed operations and probes retain their scope without disclosing individuals',()=>{
  const denied='%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address 0001.0002.0003 on port Gi1/0/39';
  assert.deepEqual(check(denied),{kind:'failure',category:'security'});
  assert.equal(check(denied.replace('0001.0002.0003','0001.0002')),undefined);
  const attempt='password for user_private from 192.0.2.2 port 65000 ssh2';
  assert.deepEqual(check('Failed '+attempt,{program:'sshd'}),{kind:'warning',category:'authentication'});
  assert.equal(check('Accepted '+attempt,{program:'sshd'}),undefined);
  const job={job_id:'abc',target:'invoice',queue:'ledger',status:'failed'};
  assert.deepEqual(json(job),{kind:'failure',category:'job_delivery'});
  assert.equal(json({...job,status:'completed'}),undefined);
  const op={action:'write',object_id:'sensitive',outcome:'failed'};
  assert.deepEqual(json(op),{kind:'failure',category:'operation'});
  assert.equal(json({...op,outcome:'success'}),undefined);
  const http=(code:number)=>'192.0.2.3 - guest [18/May/2025:17:00:01 +0200] "GET /private/503 HTTP/1.1" '+code+' 503';
  assert.deepEqual(check(http(503)),{kind:'failure',category:'http'});
  assert.equal(check(http(200)),undefined);
  assert.equal(check(http(404)),undefined);
});

test('a stale status report identifies monitoring risk, separate from an explicit process failure',()=>{
  const notice=(message:string)=>({event:'service_health_transition',service:'archiver',
    message:'FAULT: '+message,summary:'Archive writer: Needs attention: '+message});
  const stale=notice('status report is stale (no update within 30 seconds); observed report age 300 seconds; allowed age 30 seconds');
  assert.deepEqual(json(stale),{kind:'warning',category:'stale_report'});
  assert.equal(json({...stale,summary:stale.summary.replace('300 seconds','20 seconds')}),undefined);
  const failed=notice('daemon failure (exit-code)');
  assert.deepEqual(json(failed),{kind:'failure',category:'health_report'});
  assert.equal(json({...failed,previous:{resolved:true}}),undefined);
  assert.equal(json({...failed,summary:'Archive writer: Recovered'}),undefined);
});
