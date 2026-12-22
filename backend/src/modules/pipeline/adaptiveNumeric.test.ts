import assert from 'node:assert/strict';
import test from 'node:test';
import { AdaptiveNumeric, metricObservation } from './adaptiveNumeric.js';
import type { TemplateEvent } from './dedup.js';
import { CRITERIA } from '../../types/index.js';

const start = Date.parse('2026-12-22T10:00:00Z');
const ttl = 3600_000;
const zero = {it_security:0,performance_degradation:0,failure_prediction:0,
              anomaly:0,compliance_audit:0,operational_risk:0};
const msg = 'Native radio timing: 0 over-budget loops / 3036, interval average 0.468847 ms; interval maximum 4.56774 ms; owner CPU average 0.171656 ms; observer depth 0; TX gaps 0. Timing overruns alone do not prove audio loss.';
const make = (n:number, message=msg):TemplateEvent => ({id:String(n),system_id:'plant',log_source_id:'stage',
  source_ip:'192.0.2.22',program:'sample',facility:'daemon',severity:'info',host:'machine',connector_id:null,
  access_on_time:true,timestamp:new Date(start+n*30_000).toISOString(),message});
const parse=(n:number,message=msg)=>metricObservation(make(n,message),'policy')!;
function warm() {
  const h=new AdaptiveNumeric();
  for(let i=0;i<6;i++) {
    const m=parse(i,msg.replace('4.56774','4.'+(i%2 ? 6 : 5)));
    assert.ok(!h.covers(m,m.at,ttl));
    h.observe(m,zero,m.at);
  }
  return h;
}

test('exact outcomes and full owner context only, never an arbitrary counter or state',()=>{
  const e=make(6);
  const key=parse(6).key;
  for (const change of [{facility:''},{program:'-'},{host:'unknown'},{connector_id:'es'},{source_ip:'::'},
      {access_on_time:false},{severity:'warning'},{log_source_id:null}])
    assert.equal(metricObservation({...e,...change},'policy'),undefined);
  for (const change of [{system_id:'new'},{program:'task'},{service:'db'},{host:'other'},
    {facility:'local0'},{log_source_id:'different'},{source_ip:'192.0.2.8'}])
    assert.notEqual(metricObservation({...e,...change},'policy')?.key,key);
  assert.notEqual(metricObservation(e,'changed')?.key,key);
  for (const message of [msg.replace('TX gaps 0','TX gaps 1'),msg.replace('0 over','1 over'),
    msg.replace('depth 0','depth 1'), msg + '\n', msg+' failed', 'Backup failed in 50ms.',
    'Startup finished in -10ms.', 'Error finished in 10ms.', 'Startup finished in 10ms. recovered'])
    assert.equal(metricObservation(make(9,message),'policy'),undefined);
});

test('independent measured history, no extrapolation or feedback, bounded rechecks',()=>{
  const h=warm();
  for (const m of [parse(5),parse(6,msg.replace('4.56774','4.601')),parse(6,msg.replace('3036','3037')),
    parse(6,msg.replace('0.171656','0.171655')),parse(26)]) assert.ok(!h.covers(m,m.at,ttl));
  for(let i=6;i<=10;i++){
    const m=parse(i);
    assert.ok(h.covers(m,m.at,ttl));
    assert.ok(h.covers(m,m.at,ttl)); // transactional retry
    h.used(m);
    assert.ok(!h.covers(m,m.at,ttl));
  }
  assert.ok(!h.covers(parse(11),parse(11).at,ttl));
  assert.ok(!warm().covers(parse(6),parse(6).at,30_000));
  assert.ok(!warm().covers(parse(6),parse(6).at+ttl,ttl));
});

test('a new positive on any axis blocks further reuse, including delayed results',()=>{
  for(const c of CRITERIA) {
    const h=warm();
    h.observe(parse(3),{...zero,[c.slug]:.01},parse(6).at);
    assert.ok(!h.covers(parse(7),parse(7).at,ttl));
    for(let i=7;i<15;i++)assert.ok(!h.observe(parse(i),zero,parse(i).at));
    assert.ok(!h.covers(parse(15),parse(15).at,ttl));
  }
});

test('other measured completions keep the exact task, format and unit',()=>{
  const h=new AdaptiveNumeric();
  for(let i=0;i<6;i++) {
    const m=parse(i,'Backup completed in '+(100+i)+'ms.');
    h.observe(m,zero,m.at);
  }
  const check=(s:string)=>h.covers(parse(7,s),parse(7).at,ttl);
  assert.ok(check('Backup completed in 102ms.'));
  for (const s of ['Scan completed in 102ms.','Backup completed in 102 ms.',
    'Backup completed in 99ms.','Backup completed in 106ms.']) assert.ok(!check(s));
});

test('a reviewed peak cannot expand or disable the central multi-measurement band',()=>{
  const h=new AdaptiveNumeric();
  const probe=(i:number,ms:number)=>parse(i,msg.replace('4.56774',String(ms)));
  const history=[1,2.9,3.1,3,3.2,3.2,8,2.8,2.7];
  history.forEach((p,i)=>{const sample=probe(i,p); h.observe(sample,zero,sample.at)});
  const use=(ms:number)=>h.covers(probe(10,ms),probe(10,ms).at,ttl);
  assert.ok(use(3.1));
  for (const ms of [1,2.6,3.3,7,8]) assert.equal(use(ms),false);
  const next=probe(11,6);
  h.observe(next,{...zero,anomaly:.1},next.at);
  assert.ok(!h.covers(probe(12,3),probe(12,3).at,ttl));
});
