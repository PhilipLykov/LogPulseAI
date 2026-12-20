import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { groupTemplateEvents } from './dedup.js';

const sample = { id: 'a', system_id: 'prod', message: 'status', severity: 'info' };
describe('template equivalence', () => {
  it('reuses a Smallstep health result only for the exact fast loopback probe in one UTC hour', () => {
    const hit = (time:string, duration='18.456', ns='18456', suffix='a') => {
      const timestamp = '2026-12-20T' + time + 'Z';
      return {...sample, id:time, timestamp, access_on_time:true, log_source_id:'src', connector_id:null,
        host:'node', source_ip:'192.0.2.15', program:'step-ca', facility:'daemon',
        message:'time="'+timestamp+'" level=info duration="'+duration+'µs" duration-ns='+ns+
          ' fields.time="'+timestamp+'" method=GET name=ca path=/health protocol=HTTP/2.0 referer='+
          ' remote-address=127.0.0.1 request-id=12345678-1234-4234-8234-1234567890a'+suffix+
          ' size=16 status=200 user-agent="Smallstep CLI/0.28.1 (linux/amd64)" user-id='};
    };
    const a=hit('05:00:00'), b=hit('05:59:59','999.999','999999','b');
    const args=[false,true,undefined,true,true] as const;
    const pair=[a,b];
    const [g,...rest]=groupTemplateEvents(pair,...args);
    assert.equal(rest.length,0);
    assert.deepEqual(g.events,[hit('05:00:00'),hit('05:59:59','999.999','999999','b')]);
    assert.equal(groupTemplateEvents([b,a],...args)[0].patternHash,g.patternHash);
    for (const [us,ns] of [['1','1000'],['9.1','9100'],['12.01','12010'],['0.001','1']])
      assert.equal(groupTemplateEvents([a,hit('05:02:00',us,ns)],...args).length,1);
    assert.equal(groupTemplateEvents(pair).length,2);
    assert.equal(groupTemplateEvents(pair,false,true,undefined,true,false).length,2);
    assert.equal(groupTemplateEvents(pair,false,true,undefined,false,true).length,2);
    assert.equal(groupTemplateEvents(pair,false,true,new Set(['prod']),true,true).length,2);
    assert.equal(groupTemplateEvents([a,{...b,timestamp:'2026-12-20 07:59:59.999999+02'}],...args).length,1);
    for (const c of [hit('06:00:00'),{...b,timestamp:a.timestamp},{...b,timestamp:b.timestamp.slice(0,-1)},
      {...b,host:'else'}, {...b,source_ip:'192.0.2.16'}, {...b,system_id:'else'}, {...b,service:'other'},
      {...b,program:'step-2'}, {...b,facility:'local0'}, {...b,connector_id:'other'}, {...b,log_source_id:'b'},
      {...b,message:b.message.replace('0.28.1','0.28.2')}])
      assert.equal(groupTemplateEvents([a,c],...args).length,2);
    for (const fields of [{access_on_time:false},{access_on_time:undefined},{severity:'warning'},
      {program:'other'},{program:'step'},{program:'step-cache'},{program:'side-step-camera'},{facility:'local0'},
      {log_source_id:null},{connector_id:undefined},{facility:null},{host:'-'},{source_ip:'::1'},{program:'1'}])
      assert.equal(groupTemplateEvents(pair.map(e=>({...e,...fields})),...args).length,2);
    // Both invalid rows must use ordinary keys. Keeping them apart from one
    // good row alone would not rule out a second, overly broad probe key.
    for (const [us,ns] of [['0','0'],['01','1000'],['1.2345','1234'],['12.3','12301'],
      ['1','01000'],['1000','1000000'],['-1','1000'],['1e2','100000']]) {
      const invalid=[hit('05:00:00',us,ns),hit('05:00:01',us,ns)];
      assert.equal(groupTemplateEvents(invalid,...args).length,2,us);
    }
    for (const [from,to] of [['level=info','level=warn'],['µs','ms'],['µs','μs'],['µs',' µs'],
      ['fields.time="2026','fields.time="2025'], ['GET','POST'],['name=ca','name=cb'],
      ['/health','/health?id=123'],['/health','/sign'],['HTTP/2.0','HTTP/1.1'],['referer=','referer=local'],
      ['127.0.0.1','127.0.0.2'],['-4234','-1234'],['-8234','-7234'],['size=16','size=15'],
      ['status=200','status=500'],['status=200','status=401 status=200'],['Smallstep CLI','Suspicious CLI'],
      ['amd64','arm64'],['user-id=','user-id=bob'],['user-id=','user-id= error=timeout'],
      ['user-id=','user-id= '],['user-id=','user-id=\n']]) {
      const changed=pair.map(e=>({...e,message:e.message.replace(from,to)}));
      assert.deepEqual(groupTemplateEvents(changed,...args),groupTemplateEvents(changed),to);
    }
  });

  it('keeps simultaneous Mosquitto sessions separate even with UUID or trace-like client IDs', () => {
    for (const format of ['Client % disconnected.', 'New client connected from 192.0.2.1:49152 as % (p2, c1, k60).']) {
      for (const prefix of ['1797742800: ', '- - 1797742800: ', '']) {
        const events = [1,2].map(n=>({...sample,program:'mosquitto',id:String(n),severity:'notice',
          message:prefix+format.replace('%','auto-00000000-0000-4000-8000-00000000000'+n)}));
        const distinct = groupTemplateEvents(events,false,true);
        assert.equal(distinct.length,2);
        assert.equal(groupTemplateEvents([events[0],{...events[0],id:'3'}],false,true).length,1);
        const trace = events.map(e=>({...e,message:prefix+format.replace('%','req_id='+e.id)}));
        assert.equal(groupTemplateEvents(trace,false,true).length,2);
      }
    }
  });
  it('groups only on-time local root GETs in one UTC hour, preserving the original log', () => {
    const hit = (time:string) => ({ ...sample, id:time, timestamp:'2026-12-20T'+time+'Z',
      host:'web', source_ip:'192.0.2.4', program:'nginx', facility:'daemon',
      log_source_id:'src', connector_id:null, access_on_time:true,
      message:'127.0.0.1 - - [20/Dec/2026:'+time+' +0000] "GET / HTTP/1.1" 200 45 "-" "Wget"' });
    const a = hit('05:00:00'), b = hit('05:59:59');
    const args = [false,true,undefined,true] as const;
    const g = groupTemplateEvents([a,b],...args);
    assert.equal(g.length,1);
    assert.deepEqual(g[0].events,[hit('05:00:00'),hit('05:59:59')]);
    assert.equal(groupTemplateEvents([b,a],...args)[0].patternHash,g[0].patternHash);
    assert.equal(groupTemplateEvents([a,b]).length,2);
    assert.equal(groupTemplateEvents([a,b],false,true,new Set(['prod']),true).length,2);
    for (const timestamp of ['2026-12-20 07:59:59.999999+02','2026-12-19T22:59:59-07:00',
      '2026-12-20T11:29:59+0530']) assert.equal(groupTemplateEvents([a,{...b,timestamp}],...args).length,1);
    for (const other of [hit('06:00:00'), {...b,message:b.message.replace('45 ', '46 ')},
      {...b,facility:'local0'}, {...b,connector_id:'other'}, {...b,log_source_id:'b'},
      {...b,host:'other'}, {...b,source_ip:'192.0.2.5'}, {...b,program:'other'}, {...b,service:'other'},
      {...b,system_id:'else'}, {...b,timestamp:a.timestamp}, {...b,timestamp:b.timestamp.slice(0,-1)},
      {...b,timestamp:'2026-12-20T20:00:59+14:01'}, {...b,timestamp:'2026-12-20T08:59:59+02:60'}])
      assert.equal(groupTemplateEvents([a,other],...args).length,2,JSON.stringify(other));
    for (const fields of [{access_on_time:false},{access_on_time:undefined},{severity:'error'},
      {log_source_id:null},{connector_id:undefined},{facility:null},{host:'-'},{source_ip:'::1'},{program:'1'}])
      assert.equal(groupTemplateEvents([a,b].map(e=>({...e,...fields})),...args).length,2);
    for (const [from,to] of [['GET','POST'],['GET /','GET /?id=123'],['GET /','GET /status'],['1.1"','1.0"'],
      ['127.0.0.1','127.0.0.2'],['45 ','0 '],['- -','- user'],['"-"','"ref"'],['Wget','wget'],
      ['+0000','+0200'],['Dec','Foo'],['20/Dec','31/Nov'],['"Wget"','"Wget"\n'],['"Wget"','"Wget" failed'],
      ...['201','401','403','499','503'].map(n=>['200',n])]) {
      const pair = [a,b].map(e=>({...e,message:e.message.replace(from,to)}));
      assert.equal(groupTemplateEvents(pair,...args).length,2,to);
    }
    const invalid = [a,b].map(e=>({...e,timestamp:e.timestamp.replace('12-20','02-29'),
      message:e.message.replace('20/Dec','01/Mar')}));
    assert.equal(groupTemplateEvents(invalid,...args).length,2);
  });

  it('reuses only the timestamp of an otherwise identical private session request within its UTC hour',()=>{
    const row = (time:string)=>({...sample,id:time,timestamp:'2026-12-20T'+time+'Z',
      host:'web', source_ip:'192.0.2.4', program:'edge', facility:'daemon',log_source_id:'src',
      connector_id:null,access_on_time:true,message:'192.168.2.7 - - [20/Dec/2026:'+time+
        ' +0000] "POST /api/v1/cameras/lab-1/session HTTP/1.1" 201 402 "https://edge.test:8443/" "Mozilla/5.0 (X11)"'});
    const a=row('05:00:00'), b=row('05:59:59');
    const args=[false,true,undefined,true,true] as const;
    const grouped=groupTemplateEvents([a,b],...args);
    assert.equal(grouped.length,1);
    assert.deepEqual(grouped[0].events,[row('05:00:00'),row('05:59:59')]);
    assert.equal(groupTemplateEvents([b,a],...args)[0].patternHash,grouped[0].patternHash);
    assert.equal(groupTemplateEvents([a,b],false,true,undefined,true).length,2);
    assert.equal(groupTemplateEvents([a,b],false,true,new Set(['prod']),true,true).length,2);
    for(const other of [row('06:00:00'),{...b,timestamp:a.timestamp},{...b,access_on_time:false},
      {...b,connector_id:'other'},{...b,facility:'other'},{...b,program:'other'},{...b,host:'other'},
      {...b,service:'other'},{...b,source_ip:'192.0.2.7'},{...b,severity:'warning'},{...b,log_source_id:'other'}]) {
      assert.equal(groupTemplateEvents([a,other],...args).length,2);
    }
    for(const [from,to] of [['192.168.2.7','10.1.1.1'],['lab-1','lab-2'],['402','401'],['edge.test','other'],
      ['Mozilla/5.0','Mozilla/6.0']]) {
      assert.equal(groupTemplateEvents([a,{...b,message:b.message.replace(from,to)}],...args).length,2,to);
    }
    for(const [from,to] of [['192.168.2.7','192.0.2.7'],['192.168.2.7','10.0.0.900'],[' - - ',' - admin '],
      ['POST','DELETE'],['POST','GET'],['/session ','/session?token=test '],['+0000','+0100'],['HTTP/1.1','HTTP/2.0'],
      ['8443/','8443/?secret'],['X11','X11\n'],['Mozilla','Robot']]) {
      const pair=[a,b].map(e=>({...e,message:e.message.replace(from,to)}));
      assert.equal(groupTemplateEvents(pair,...args).length,2,to);
    }
    for(const code of ['200','401','403','429','500','503']) {
      const pair=[a,b].map(e=>({...e,message:e.message.replace(' 201 ',' '+code+' ')}));
      assert.equal(groupTemplateEvents(pair,...args).length,2,code);
    }
  });

  it('only collapses a verified broker accept with one changing high peer port in the same hour',()=>{
    const second=Date.parse('2026-12-20T00:11:00Z')/1000;
    const accept=(dt:number,port:string)=>({...sample,id:String(dt),timestamp:new Date((second+dt)*1000).toISOString(),
      program:'mosquitto',host:'broker',source_ip:'192.0.2.4',log_source_id:'src',severity:'notice',
      connector_id:null,facility:'daemon',message:(second+dt)+': New connection from 192.0.2.5:'+port+' on port 1883.'});
    const a=accept(0,'32768'),b=accept(25,'65535');
    const grouped=groupTemplateEvents([a,b],false,true);
    assert.equal(grouped.length,1);
    assert.deepEqual(grouped[0].events,[a,b]);
    assert.equal(groupTemplateEvents([b,a],true,true)[0].patternHash,grouped[0].patternHash);
    assert.equal(groupTemplateEvents([a,b]).length,2);
    assert.equal(groupTemplateEvents([a,b],false,true,new Set(['prod'])).length,2);
    assert.equal(groupTemplateEvents([a,{...b,timestamp:'2026-12-20 00:11:25.000000+00'}],false,true).length,1);
    assert.equal(groupTemplateEvents([a,{...b,timestamp:'2026-12-20 02:11:25.999999+02'}],false,true).length,1);
    for(const other of [accept(1,'32767'),accept(1,'65536'),accept(1,'040001'),accept(3600,'34567'),
      {...b,source_ip:'192.0.2.44'},{...b,program:'other'},{...b,host:'peer'},{...b,service:'other'},
      {...b,system_id:'else'},{...b,log_source_id:'another'},{...b,connector_id:'other'},
      {...b,facility:'other'},{...b,severity:'warning'},{...b,timestamp:a.timestamp},
      {...b,timestamp:'2026-12-20 00:11:24.999999+00'},
      {...b,message:b.message.replace('1883','8883')},{...b,message:b.message.replace('.5:', '.6:')},
      {...b,message:b.message+' Failed'},{...b,message:b.message+'\n'},
      {...b,message:'<TIME>: New connection from 192.0.2.5:<CLIENT_PORT> on port 1883.'}])
      assert.equal(groupTemplateEvents([a,other],false,true).length,2,JSON.stringify(other));
    for(const fields of [{log_source_id:null},{timestamp:undefined},{host:'-'},{facility:undefined},
      {connector_id:undefined},{program:'other'},{severity:'warning'}]){
      assert.equal(groupTemplateEvents([{...a,...fields},{...b,...fields}],false,true).length,2);
    }
    for(const edit of [(s:string)=>s.replace('192.0.2.5','999.0.2.5'),(s:string)=>s.replace('1883','8883'),
      (s:string)=>s.replace('connection','client connected'),(s:string)=>s+'\nfailed'])
      assert.equal(groupTemplateEvents([a,b].map(v=>({...v,message:edit(v.message)})),false,true).length,2);
  });

  it('separates resource IDs and validity windows but keeps correlation reuse', () => {
    const ids = ['7721e303-b3eb-4618-b889-e608d6d097bb','fa247fad-d651-4713-91da-7c897d31cba3'];
    const size = (make: (id:string,i:number)=>string) => {
      const a=ids.map((v,i)=>({...sample,id:String(i),message:make(v,i)}));
      const g=groupTemplateEvents(a);
      assert.equal(groupTemplateEvents([...a].reverse()).length,g.length);
      assert.ok(g.every(x=>!ids.some(id=>x.templateText.includes(id))));
      return g.length;
    };
    for (const f of [(id:string)=>'Started worker@'+id+'.service.',
      (id:string)=>'Granted privileges to user '+id,
      (id:string)=>'{"owner_id":"'+id+'"}',
      (id:string)=>'DELETE /api/v1/camera-media/'+id,
      (_:string,i:number)=>'2026-12-19T20:01:12Z valid until '+(2026+i)+'-12-31T23:59:59Z',
      (_:string,i:number)=>'{"expires":"'+(2026+i)+'-12-31T23:59:59Z"}']) assert.equal(size(f),2);
    assert.equal(size(id=>'request-id='+id+' health'),1);
    assert.equal(size(id=>'{"request_id":"'+id+'","status":200}'),1);
    assert.equal(size(id=>'Gateway request failed http_status=503 method=GET path=/api/v1/camera-media/'+id+' reason=Internal failure detail suppressed.'),1);
    assert.equal(size(id=>'Gateway request failed {"method":"GET","path":"/api/v1/camera-media/'+id+'","status":503,"reason":"Internal failure detail suppressed."}'),1);
    assert.equal(size((_,i)=>'time="2026-12-19T20:01:1'+i+'Z" level=info msg="ok"'),1);
    for(const x of [{facility:'auth'},{connector_id:'b'}])
      assert.equal(groupTemplateEvents([sample,{...sample,...x}]).length,2);
  });

  it('bounds radio tick reuse to routine outcomes from the same observed hour and source',()=>{
    const row = (n:number)=>({...sample,id:String(n),timestamp:'2026-12-20T11:13:00Z',
      program:'Router',host:'radio-a',facility:'user',source_ip:'192.0.2.4',log_source_id:'one',connector_id:null,
      message:'['+n+']: Packet History - insert: Reusing slot aged '+n+'.128s TRACE MATCHED PACKET'});
    const a=row(1001),b=row(1099);
    const together=(x:typeof a,y:typeof a)=>groupTemplateEvents([x,y],false,true);
    assert.equal(together(a,b).length,1);
    assert.equal(together(a,row(100)).length,2);
    assert.equal(groupTemplateEvents([a,b]).length,2);
    for (const edit of [{timestamp:'2026-12-20T12:00:00Z'},{host:'radio-b'}, {program:'other'}, {facility:'auth'},
      {message:b.message.replace('MATCHED PACKET','OLDEST SLOT')},{message:b.message+'\nFailed'}])
      assert.equal(together(a,{...b,...edit}).length,2);
    for(const [program,body,count] of [['DeviceTelemetry','Send packet to phone',1],
      ['mqtt','Ignore downlink message we originally sent',1],['RadioIf','Can not send yet, busyRx',2],
      ['Router','Neighbor DB is full, replace oldest neighbor',2],['RadioIf','Error=3, return NAK and drop packet',2]] as const){
      const [x,y]=[a,b].map(e=>({...e,program,message:'['+e.id+']: '+body}));
      assert.equal(together(x,y).length,count);
      assert.equal(together({...x,severity:'error'},{...y,severity:'error'}).length,2);
    }
  });

  it('reuses successful empty camera session closes in one verified second only',()=>{
    const row=(n:number)=>({...sample,id:String(n),access_on_time:true,log_source_id:'edge',host:'docker',
      program:'edge',facility:'daemon',connector_id:null,source_ip:'127.0.0.1',timestamp:'2026-12-20T10:11:22.526Z',
      message:'10.0.3.1 - - [20/Dec/2026:10:11:22 +0000] "DELETE /api/v1/camera-sessions/16a27122-5618-4261-afab-5efc96f7ee3'+n+' HTTP/1.1" 204 0 "https://example.net/" "Mozilla/5.0"'});
    const a=row(1),b=row(2);
    const args=[false,true,undefined,true,true] as const;
    assert.equal(groupTemplateEvents([a,b],...args).length,1);
    assert.equal(groupTemplateEvents([a,b],false,true,undefined,true,false).length,2);
    const z='2026-12-20T10:11:23Z';
    assert.equal(groupTemplateEvents([a,{...b,timestamp:z,message:b.message.replace(':22 ',':23 ')}],...args).length,2);
    for(const [k,v] of [['204','403'],['204 0','204 6'],['10.0.3.1','1.2.3.4'],['DELETE','GET'],
      [' HTTP/','?token=other HTTP/'],['camera-sessions','cameras'],['Mozilla','Other'],[':22 ',':23 ']]){
      assert.equal(groupTemplateEvents([a,b].map(e=>({...e,message:e.message.replace(k,v)})),...args).length,2,k);
    }
    for (const edit of [{access_on_time:false},{severity:'error'},{program:'different'},{host:'other'},{timestamp:z},
      {message:b.message.replace('10.0.3.1','10.0.3.2')},{message:b.message.replace('net/','com/')}])
      assert.equal(groupTemplateEvents([a,{...b,...edit}],...args).length,2);
  });

  it('retains risk-bearing parameters regardless of input order', () => {
    for (const [a, b] of [
      ['GET /health HTTP 200', 'GET /health HTTP 503'],
      ['disk usage 10%', 'disk usage 99%'],
      ['auth result="success"', 'auth result="failed"'],
      ['request took 0.1 s', 'request took 1.5 s'],
      ['src=192.168.1.1 port 22', 'src=192.168.1.1 port 80'],
      ['STATEMENT: select x from y where status=200', 'STATEMENT: select x from y where status=500'],
    ]) {
      const inputs = [a, b].map((message, i) => ({ ...sample, message, id: String(i) }));
      const keys = groupTemplateEvents(inputs, true).map(group => group.patternHash);
      assert.equal(new Set(keys).size, 2);
      assert.deepEqual(groupTemplateEvents(inputs.reverse(), true).map(group => group.patternHash), keys.reverse());
    }
  });

  it('groups only verified volatile identifiers and retains risk-bearing changes', () => {
    const size = (messages:string[])=>groupTemplateEvents(messages.map((message,n)=>({...sample,message,id:String(n)}))).length;
    const restart=(n:number)=>'- - run.service: Scheduled restart job, restart counter is at '+n+'.';
    assert.equal(size([4,8,9,10,22,100].map(restart)),3);
    assert.equal(size([1,2,3,4].map(restart)),4);
    assert.equal(size(['New session 151 of user local.', 'New session 152 of user local.']),1);
    assert.equal(size(['New session 151 of user one.', 'New session 152 of user two.']),2);
    assert.equal(size(['session-42.scope: Deactivated successfully.', 'session-50.scope: Deactivated successfully.']),1);
    assert.equal(size(['GET /session-42.scope', 'GET /session-50.scope']),2);
    const ssh=(port:number)=>'Accepted publickey for a from 192.0.2.1 port '+port;
    assert.equal(size([ssh(1024),ssh(11200),ssh(40001),ssh(40992),ssh(22)]),2);
    assert.equal(size([ssh(2000),ssh(2001).replace('192.0.2.1','192.0.2.2')]),2);
    assert.equal(size([ssh(2000),ssh(2001)].map(s=>s.replace('Accepted','Failed'))),2);
    const pam=(n:string,user='alice',action='opened')=>({...sample,host:'a',program:n,
      message:'- - (job)['+n+']: pam_unix(cron:session): session '+action+' for user '+user});
    assert.equal(groupTemplateEvents([pam('200'),pam('201'),pam('202','bob'),pam('203','alice','closed')]).length,3);
    assert.equal(size(['- - \uFEFF[1111]: dropped id=1','- - \uFEFF[1234]: dropped id=1','- - \uFEFF[1111]: dropped id=9']),2);
    const row={...sample,host:'one',message:'- - {"summary":"worker","event":"task_error"}'};
    assert.equal(groupTemplateEvents([{...row,program:'12'},{...row,program:'33'}]).length,1);
    assert.equal(groupTemplateEvents([{...row,program:'12'},{...row,program:'33',host:'two'}]).length,2);
    assert.equal(groupTemplateEvents([{...sample,program:'12'},{...sample,program:'33'}]).length,2);
  });

  it('keeps account, action and namespace when logind uses c-prefixed sessions', () => {
    const size = (...lines:string[]) => groupTemplateEvents(lines.map((message,i)=>({...sample,id:String(i),message}))).length;
    const start = (id:string,user='a') => 'Started session-'+id+'.scope - Session '+id+' of User '+user+'.';
    assert.equal(size(start('c12'),start('c456')),1);
    assert.equal(size(start('12'),start('456')),1);
    assert.equal(size(start('c12'),start('12'),start('c12','b'),start('c12').replace('Session c12','Session c50')),4);
    for (const message of ['New session c22 of user alice.', 'Removed session c22.',
      'Session c22 logged out. Waiting for processes to exit.', 'session-c22.scope: Deactivated successfully.']) {
      assert.equal(size(message,message.replace('c22','c333')),1);
    }
    assert.equal(size('session-c22.scope: Failed.','session-c33.scope: Failed.'),2);
    assert.equal(size('New session c22 of user a.','New session c22 of user b.'),2);
  });

  it('isolates systems, sources, host, program and levels', () => {
    for (const delta of [{ system_id: 'dev' }, { log_source_id: 'audit' }, { host: 'host' },
      { program: 'prog' }, { severity: 'critical' }]) {
      assert.equal(groupTemplateEvents([sample, { ...sample, ...delta, id: 'b' }]).length, 2);
    }
  });

  it('collapses repeated events with different timestamps and request IDs', () => {
    const events = [1, 2, 3].map(n => ({ ...sample, id: String(n),
      message: '2026-12-10T12:00:0' + n + 'Z req_id=' + n + ' GET /health HTTP 200' }));
    const groups = groupTemplateEvents(events);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].events.map(event => event.id), ['1', '2', '3']);
  });
});
