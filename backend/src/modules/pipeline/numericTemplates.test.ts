import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupTemplateEvents, type TemplateEvent } from './dedup.js';
import { accountingRepresentative, accountingTemplate, coversPeak, hasMeasurementLimit, priorZeroCovers, retainZeroPeaks } from './numericTemplates.js';

const observed=(sec:string,mb:string,unit='user-3001.slice'):TemplateEvent=>({
  id:sec+'/'+mb,system_id:'a',program:'systemd',severity:'info',log_source_id:'local',host:'edge-a',
  connector_id:null,facility:'daemon',timestamp:'2026-12-21T18:22:00Z',source_ip:'192.0.2.3',access_on_time:true,
  message:unit+': Consumed '+sec+'s CPU time, '+mb+'M memory peak.',
});
const size=(events:TemplateEvent[],es?:Set<string>)=>
  groupTemplateEvents(events,false,true,es,true,true,()=>true).length;

test('numeric templates preserve measurement type, owner, account, asset and re-sampling hour',()=>{
  const a=observed('2.111','24.1'), b=observed('2.709','28.3');
  assert.equal(size([a,b]),1);
  assert.equal(size([a,{...b,timestamp:'2026-12-21 20:53:51.002+02'}]),1);
  assert.equal(size([a,b],new Set(['a'])),2);
  assert.equal(groupTemplateEvents([a,b]).length,2);
  for (const fields of [{system_id:'b'}, {service:'send'}, {connector_id:'other'}, {facility:'other'},
    {program:'another'}, {log_source_id:'new'}, {host:'edge-b'}, {source_ip:'192.0.2.4'},
    {timestamp:'2026-12-21T19:01:00Z'}, {severity:'error'}, {access_on_time:false}]) {
    assert.equal(size([a,{...b,...fields}]),2);
  }
  for(const unit of ['user-3002.slice','job@22.service','job@23.service','nested.scope']) {
    assert.equal(size([a,observed('2.709','28.3',unit)]),2);
    assert.equal(size([observed('2.111','24.1',unit),observed('2.709','28.3',unit)]),1);
  }
  for(const other of [observed('3.000','24.1'),observed('2.111','32.0'),
    observed('0.123','24.1'),observed('21.111','124.1'),observed('2min 2.111','24.1'),
    observed('2.111','512.0'),observed('-2.111','24.1'),observed('2.111','24.11')])
    assert.equal(size([a,other]),2);
  assert.equal(size([observed('59.999','24.1'),observed('1min 0.001','24.1')]),2);
  assert.equal(size([observed('1min 1.111','24.1'),observed('1min 29.999','25.8')]),1);
  assert.equal(size([observed('1min 30.000','24.1'),observed('1min 29.999','25.8')]),2);
});

test('unknown metrics and incomplete context keep ordinary scoring keys',()=>{
  const a=observed('2.111','24.1'), b=observed('2.709','28.3');
  for(const change of [{facility:'local0'},{access_on_time:false},{severity:'notice'},{program:'replay'},
    {access_on_time:undefined},{timestamp:undefined},{timestamp:'yesterday'},{connector_id:undefined},
    {host:'unknown'}, {source_ip:'-'},{source_ip:'0.0.0.0'},{log_source_id:null}]){
    assert.equal(size([a,b].map(e=>({...e,...change}))),2);
  }
  assert.equal(size([observed('1','700','session-111.scope'),observed('1','700','session-112.scope')]),2);
  for(const text of [a.message+' Failed!', a.message+' swap pressure', 'Previous: '+a.message,
    a.message.replace('CPU time','free space'),a.message.replace('memory peak','available memory'),
    a.message.replace('M memory','G memory'), a.message.replace('2.111','1min 60.111'),
    a.message.replace('24.1M','24.1%'),a.message.replace('2.111','2e3'),a.message+'\\n',
    'CPU degrades above 70%', 'resource=sda available=2GB', 'queue wait 2.111s']) {
    assert.equal(accountingTemplate({...a,message:text}),undefined,text);
  }
  for(const context of ['Limit by host', 'очередь больше 12 МБ', 'prag 100', 'CPU≥1.5s', 'peak 9MiB',
    '1200ms per job', 'critical above 5%', 'не выше 15', 'CPU 5s', 'CPU 2,5', 'memory 45', '1.2 cpu'])assert.ok(hasMeasurementLimit(context),context);
  assert.ok(!hasMeasurementLimit('Operating system logs from node-2'));
});

test('only inspected peaks in the same bands cover later samples',()=>{
  const x=observed('2.991','24.9'),y=observed('2.980','29.9');
  const rep=accountingRepresentative([y,x]);
  assert.equal(rep.representativeEventId,x.id);
  assert.ok(rep.representativeMessage.includes(x.message));
  assert.ok(rep.representativeMessage.includes(y.message));
  assert.deepEqual(rep.peak,{cpuMs:2991,memoryTenths:299});
  assert.equal(accountingRepresentative([x,x]).representativeMessage,x.message);
  const measured={_accounting:rep.peak};
  assert.equal(coversPeak({},rep.peak),false);
  assert.equal(coversPeak(measured,{cpuMs:2911,memoryTenths:298}),true);
  for(const other of [{cpuMs:2992,memoryTenths:291},{cpuMs:2900,memoryTenths:300},
    {cpuMs:1999,memoryTenths:298},{cpuMs:NaN,memoryTenths:299}])
    assert.equal(coversPeak(measured,other),false);
});

test('zero-score history retains real observations without composing peaks or renewing old evidence',()=>{
  const cpu={cpuMs:2860,memoryTenths:254},memory={cpuMs:2140,memoryTenths:300};
  const cached={_accounting:cpu};
  const _priorPeaks=retainZeroPeaks(cached,100,memory,150,200);
  const newer={_accounting:memory,_priorPeaks};
  assert.equal(priorZeroCovers(newer,{cpuMs:2810,memoryTenths:250},299,200),true);
  assert.equal(priorZeroCovers(newer,cpu,300,200),false);
  assert.equal(priorZeroCovers(newer,cpu,99,200),false);
  assert.equal(priorZeroCovers(newer,{cpuMs:2850,memoryTenths:290},160,200),false);
  assert.deepEqual(retainZeroPeaks(newer,150,{cpuMs:2999,memoryTenths:301},160,200),[]);
  assert.deepEqual(retainZeroPeaks(newer,150,{cpuMs:2900,memoryTenths:241},310,200),[{...memory,at:150}]);
  assert.equal(retainZeroPeaks({...newer,_priorPeaks:Array(4).fill(_priorPeaks[0])},150,
    {cpuMs:2900,memoryTenths:241},160,200).length,4);
});

test('only the tick is variable for timely short Router sorts with the same origin and interval',()=>{
  const sample={...observed('1','10'),facility:'user',program:'Router',message:'[4211]: Sort took 0 milliseconds'};
  const next={...sample,id:'next',message:'[4292]: Sort took 0 milliseconds'};
  const count=(a:TemplateEvent,b:TemplateEvent,allow=true)=>groupTemplateEvents([a,b],false,true,new Set(),false,false,()=>allow).length;
  assert.equal(count(sample,next),1);
  assert.equal(count(sample,next,false),2);
  for(const change of [{timestamp:'2026-12-21T18:25:00Z'},{access_on_time:false},{program:'other'},{source_ip:'0.0.0.0'},
    {host:'-'},{severity:'warning'},{system_id:'y'},{log_source_id:'another'},{connector_id:'c'},{facility:'other'}])
    assert.equal(count(sample,{...next,...change}),2);
  for(const message of [next.message+' failure',next.message+'\\n',next.message.replace('0 milliseconds','1 milliseconds'),
    next.message.replace('0 milliseconds','2 milliseconds'),'[0]: Sort took 0 milliseconds','[4292]: Sort took 0 seconds'])
    assert.equal(count(sample,{...next,message}),2);
});
