const http=require('http'),fs=require('fs'),path=require('path');
const root=process.env.DASHBOARD_DIST ? path.resolve(process.env.DASHBOARD_DIST) : path.join(__dirname,'../dist');
const id='aa222222-2222-4222-a222-222222222222',now=()=>new Date().toISOString(),t=now();
const systems=[{id,name:'Gateway · Lab',description:'Integration environment',retention_days:30,event_source:'postgresql',created_at:t,updated_at:t}];
const sources=[]; let polls=0, posts=0, ack=false;
const score={effective:0.81,meta:0.72,max_event:0.81};
const user={id:'lab-1',username:'operator',role:'administrator',display_name:'Test operator',permissions:[],must_change_password:false};
const server=http.createServer(async(req,res)=>{
 const u=new URL(req.url,'http://localhost'), k=u.pathname.slice(8),method=req.method;
 if(!u.pathname.startsWith('/api/v1/')){
 const f=u.pathname==='/'?'index.html':u.pathname.slice(1);
 if(!/^index\.html$|^assets\/[a-zA-Z0-9_-]+\.(css|js)$/.test(f)||!fs.existsSync(path.join(root,f)))return res.writeHead(404).end();
 res.setHeader('Content-Type',f.endsWith('.css')?'text/css':f.endsWith('.js')?'text/javascript':'text/html; charset=utf-8');res.setHeader('Cache-Control','no-store');return res.end(fs.readFileSync(path.join(root,f)))}
 let raw='';for await (const chunk of req) raw+=chunk;
 const b=JSON.parse(raw||'{}');
 const json=(obj,status=200)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(obj))};

 if(k==='auth/login'||k==='auth/me')return json({token:'isolated',user});
 if(k==='dashboard/systems')return json(systems.map(s=>({...s,latest_window:{id:'period',from:new Date(Date.parse(t)-300000).toISOString(),to:t},score_status:'ready',event_count:348,source_count:1,scores:{it_security:score,operational_risk:{effective:.41,meta:.31,max_event:.41}},peak_scores:{operational_risk:{effective:.8,max_event:.8,meta:.8,window_id:'peak',from:new Date(Date.parse(t)-600000).toISOString(),to:new Date(Date.parse(t)-300000).toISOString()}}})));
 if(k==='discovery/suggestions/count')return json({count:0});
 if(k==='dashboard-config')return json({config:{score_display_window_days:7,reeval_window_days:7,reeval_max_events:500}});
 if(k.endsWith('/meta'))return json({window_id:u.searchParams.get('window_id'),created_at:t,summary:u.searchParams.get('window_id')==='period'?'Repeated access policy violations on a single interface.':'Manual analysis complete. Review the policy on the affected port.',analysis_confidence:.84});
 if(k.endsWith('/event-scores/grouped')){
 const c=u.searchParams.get('criterion_id');
 if(c==='1')await new Promise(r=>setTimeout(r,600));
 return json(ack&&!u.searchParams.has('show_acknowledged')?[]:[{group_key:'g1',hosts:['lab-1'],source_ips:[],message:c==='1'?'Port security violation':'Service failed to start',severity:'error',program:'audit',score:c==='1'?.81:.41,occurrence_count:1,first_seen:t,last_seen:t,acknowledged:ack}])}
 if(k.endsWith('/re-evaluate')){posts++;polls=0;return json({status:'processing',jobId:'report-'+posts})}
 if(k.includes('/re-evaluate-status/'))return json(++polls===1?{status:'processing',elapsed_seconds:3}:{status:'done',window_id:k.split('/').pop(),event_count:343,message:'Manual report complete.'});
 if(k.endsWith('/recalculate-scores'))return json({ok:true,updated_rows:6});
 if(k==='events/acknowledge-group'){ack=true;return json({acknowledged:1,recalc_status:'completed',message:'Events acknowledged.'})}
 if(k==='events/unacknowledge-group'){ack=false;return json({unacknowledged:1,recalc_status:'completed',message:'Events reopened.'})}
 if(k==='systems'||k==='sources'){
 const data=k==='systems'?systems:sources;
 if(method==='POST'){const obj={...b,id:crypto.randomUUID(),created_at:t,updated_at:t,...(k==='sources'?{version:'v1'}:{})};data.push(obj);return json(obj,201)}
 return json(data)}
 if(k==='trial')return json({posts,polls,ack,sources,systems});
 return json([]);
});
module.exports=server;
