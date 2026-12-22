import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import knex from 'knex';
import {auditStep,ruleAudit,ruleVersion} from './ruleAudit.js';

test('rule audit independently checks exclusions, ownership and return ordering without publishing events',async t=>{
  const pg=new PGlite();
  const db=knex({client:'pg',connection:{},pool:{min:0,max:1}});
  db.client.acquireRawConnection=async()=>({query({text,values}:any,cb:any){
    pg.query(text,values).then(r=>cb(null,{...r,rowCount:r.affectedRows,command:text.trim().split(/\s/)[0].toUpperCase()}),cb);
  }});
  db.client.destroyRawConnection=async()=>{};
  t.after(async()=>{await db.destroy();await pg.close()});
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text);
    CREATE TABLE normal_behavior_templates(id uuid PRIMARY KEY,system_id uuid,enabled boolean,
      attention_mode text,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE events(id uuid,system_id uuid,log_source_id uuid,connector_id uuid,host text,source_ip text,
      program text,service text,timestamp timestamptz,severity text,message text,acknowledged_at timestamptz);
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb NOT NULL);
  `);
  const owner=randomUUID(), other=randomUUID(),external=randomUUID(),source=randomUUID();
  await db('monitored_systems').insert([owner,other,external].map(id=>({id,event_source:id===external?'elasticsearch':'postgresql'})));
  const start=Date.parse('2026-12-20T10:00:00Z'),now=start+720000;
  const add=async(pattern_regex:string,changes={})=>{
    const rule={id:randomUUID(),system_id:owner,enabled:true,attention_mode:null,host_pattern:'^EDGE$',program_pattern:'^agent$',pattern_regex,...changes};
    await db('normal_behavior_templates').insert(rule);return rule;
  };
  const visible=await add('^Endpoint .+ is available$');
  const overlap=await add('is available$',{system_id:null});
  const active=await add('^Endpoint',{attention_mode:'expected'});
  const off=await add('.*',{enabled:false});
  const es=await add('.*',{system_id:external});
  const unused=await add('unseen');
  const excluded=await add('^Endpoint both is unavailable$');
  const critical=await add('^ERROR: failed to flush journal');
  const event=(sec:number,message:string,changes={})=>({id:randomUUID(),system_id:owner,log_source_id:source,host:'edge',
    program:'agent',timestamp:new Date(start+sec*1000),severity:'info',message,acknowledged_at:null,...changes});
  const down=(s:number,key:string,extra={})=>event(s,'Endpoint '+key+' is unavailable',extra);
  const up=(s:number,key:string,extra={})=>event(s,'Endpoint '+key+' is available',extra);
  await db('events').insert([
    down(-5,'alpha'),up(1,'alpha'),up(2,'alpha'),
    down(3,'other',{log_source_id:randomUUID()}),up(4,'other'),
    down(5,'both'),up(6,'both'),down(7,'late'),up(7,'late'),
    up(8,'wrong',{program:'not-agent'}),up(9,'wrong',{host:'elsewhere'}),
    up(10,'x',{system_id:external}),up(11,'x',{system_id:other}),
    down(12,'acked',{acknowledged_at:new Date(now)}),up(13,'acked'),
    event(14,'ERROR: failed to flush journal: Input/output error',{severity:'warning'}),
    up(15,'calm',{severity:'critical'}),up(600,'boundary'),
  ]);
  const read=async()=>ruleAudit(db,now);
  assert.equal((await read()).completed,0);
  assert.equal(await auditStep(db,now),true);
  const a=await read();
  assert.equal(a.completed,1);assert.equal(a.total,144);
  assert.equal(a.scanned,15);
  assert.equal(a.rules.find(r=>r.id===visible.id)?.paired,0);
  await auditStep(db,now);
  const b=await read();
  assert.equal(b.completed,2);
  assert.equal(b.partial,0);
  const get=(id:string)=>b.rules.find(r=>r.id===id)!;
  assert.equal(get(visible.id).recoveries,7);
  assert.equal(get(visible.id).high_level,1);
  assert.equal(get(visible.id).critical,0);
  assert.equal(get(visible.id).overlap,7);
  assert.equal(get(visible.id).paired,1);
  assert.equal(get(overlap.id).recoveries,8);
  assert.equal(get(overlap.id).paired,1);
  assert.equal(get(excluded.id).failures,1);
  assert.equal(get(critical.id).critical,1);
  assert.equal(get(visible.id).version,ruleVersion(visible));
  assert.equal(get(es.id).status,'unsupported');
  assert.equal(get(active.id).status,'retained');
  assert.equal(get(off.id).status,'disabled');
  assert.equal(get(unused.id).matches,0);
  const cached=JSON.stringify(await db('app_config').select());
  assert.doesNotMatch(cached,/alpha|Endpoint|flush journal|"edge"|agent|acknowledged_at/);
  assert.doesNotMatch(JSON.stringify(b),/alpha|Endpoint|flush journal|edge|agent|acknowledged_at/);
  await db('normal_behavior_templates').where({id:visible.id}).update({enabled:false});
  const stale=await read();
  assert.equal(stale.completed,0);
  assert.equal(stale.rules.find(r=>r.id===visible.id)?.status,'disabled');
  await db('events').insert(event(1,'q'.repeat(8200)));
  await auditStep(db,now);
  const limited=await read();
  assert.equal(limited.partial,1);
  assert.equal(limited.rules.find(r=>r.id===overlap.id)?.overlap,0);
  await db('normal_behavior_templates').where({id:overlap.id}).update({pattern_regex:'('});
  await auditStep(db,now);
  assert.equal((await read()).partial,1);
  await db('normal_behavior_templates').update({enabled:false});
  assert.equal(await auditStep(db,now),false);
  assert.equal((await db('events')).length,19);
});
