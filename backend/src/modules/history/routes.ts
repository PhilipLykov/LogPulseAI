import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { getDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../middleware/permissions.js';
import { HistorySearch, HistoryError, catalog, periods, type Options } from './search.js';

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function invalid(msg='Invalid history request.'):never {throw new HistoryError(400,msg);}
function identity(value:unknown) {
  if(typeof value!=='string'||!uuid.test(value)) invalid('Choose an event and its PostgreSQL system.');
  return value.toLowerCase();
}
function list(value:unknown) {
  if(!Array.isArray(value)||value.length>500) invalid();
  return [...new Set(value.map(identity))].sort();
}
function time(input:unknown) {
  if(typeof input!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(input)
    ||!Number.isFinite(Date.parse(input))) invalid('Invalid UTC time.');
  return Date.parse(input);
}
function number(value:unknown,min:number,max:number) {
  if(typeof value!=='number'||!Number.isInteger(value)||value<min||value>max) invalid();
  return value;
}
export function parseHistory(body:unknown,now:number):Options {
  if(!body||typeof body!=='object'||Array.isArray(body)) invalid();
  const b=body as Record<string,unknown>;
  const period=b.period===undefined?'24h':periods.find(p=>p===b.period);
  const clock=b.clock===undefined?'event':b.clock;
  const timezone=b.timezone===undefined?'UTC':b.timezone;
  if(!period||(clock!=='event'&&clock!=='received')||typeof timezone!=='string'||
    timezone.length>85 || !/^[a-zA-Z][a-zA-Z0-9_+\-/]*$/.test(timezone)) invalid();
  try {new Intl.DateTimeFormat('en',{timeZone:timezone});} catch {invalid('Unknown time zone.');}
  const as_of=b.as_of===undefined?now:time(b.as_of);
  if(as_of>now+1000||as_of<0) invalid('Invalid search time.');
  const system_id=identity(b.system_id);
  return {system_id,event_id:identity(b.event_id),period,clock,timezone,as_of,
    systems:b.systems===undefined?[system_id]:list(b.systems),
    sources:b.sources===undefined?[]:list(b.sources),
    threshold:b.threshold===undefined?20:number(b.threshold,0,20),
    offset:b.offset===undefined?0:number(b.offset,0,1000000000),
    bucket:b.bucket===undefined?undefined:time(b.bucket),
    weekday:b.weekday===undefined?undefined:number(b.weekday,1,7),
    hour:b.hour===undefined?undefined:number(b.hour,0,23)};
}

type Entry={actor:string; search:HistorySearch; done:Promise<void>};
export async function historyRoutes(app:FastifyInstance) {
  const db=getDb();
  const jobs=new Map<string,Entry>();
  // Include workers still unwinding a cancelled cursor in the capacity
  // budget, even after another request has replaced their cache entry.
  const active=new Set<HistorySearch>();
  const purge=()=>{
    for(const [k,j] of jobs) if(Date.now()-j.search.accessed>180000) {
      j.search.cancelled=true;
      jobs.delete(k);
    }
  };
  const sweep=setInterval(purge,30000);
  sweep.unref();
  app.addHook('onClose',async()=>{
    clearInterval(sweep);
    for(const j of jobs.values()) j.search.cancelled=true;
    await Promise.allSettled([...jobs.values()].map(j=>j.done));
    jobs.clear();
  });
  app.post('/api/v1/events/history',{preHandler:requireAuth(PERMISSIONS.EVENTS_VIEW)},async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    try {
      const q=parseHistory(req.body,Date.now());
      const {anchor,systems,sources}=await catalog(db,q);
      const actor=String(req.currentSession?.id??req.apiKey?.id??req.currentUser?.id);
      const signature=createHash('sha256').update(JSON.stringify([actor,anchor.id,anchor.system_id,anchor.message,
        q.systems,q.sources,q.timezone,q.clock])).digest('hex');
      const key=signature+':'+q.threshold;
      purge();
      const explicit=(req.body as {as_of?:unknown}).as_of!==undefined;
      // Reuse the same observation set when the user narrows the distance.
      // A refresh with no as_of starts a fresh snapshot, unless a matching
      // scan is already in flight. Never borrow another session's results.
      const cached=[...jobs].find(([k,j])=>k.startsWith(signature+':') &&
          j.search.q.threshold>=q.threshold && !j.search.reason &&
          (explicit?j.search.q.as_of===q.as_of:j.search.running));
      let job=cached?.[1] ?? (explicit && jobs.get(key)?.search.q.as_of===q.as_of ? jobs.get(key):undefined);
      if(!job && !explicit) {
        for(const [k,j] of jobs) if(k.startsWith(signature+':')&&!j.search.running) jobs.delete(k);
      }
      if(!job) {
        for(const [other,j] of jobs) if(j.actor===actor && j.search.running) {
          j.search.cancelled=true;jobs.delete(other);
        }
        if(active.size>=2) {
          return reply.code(429).send({error:'Two event searches are running. Retry shortly.'});
        }
        if(jobs.size>=6) {
          const oldest=[...jobs.entries()].filter(([,j])=>!j.search.running)
            .sort((a,b)=>a[1].search.accessed-b[1].search.accessed)[0];
          if(oldest) jobs.delete(oldest[0]);
        }
        const search=new HistorySearch(db,q,anchor);
        active.add(search);
        const done=search.run().catch(()=>{if(jobs.get(key)?.search===search) jobs.delete(key);})
          .finally(()=>{active.delete(search);});
        job={actor,search,done};
        jobs.set(key,job);
      }
      job.search.accessed=Date.now();
      const current=job.search;
      if(current.running) {
        let timer:NodeJS.Timeout|undefined;
        await Promise.race([job.done,new Promise(resolve=>{timer=setTimeout(resolve,current.ready?60:420);})]);
        clearTimeout(timer);
        if(!current.ready) await Promise.race([job.done,new Promise(resolve=>setTimeout(resolve,500))]);
      }
      if(!current.ready) return reply.code(503).send({error:'Could not start history. Retry shortly.'});
      const view=await current.view(q,systems);
      return {anchor,systems,sources,...view};
    } catch(e) {
      if(e instanceof HistoryError) return reply.code(e.status).send({error:e.message});
      req.log.warn({code:(e as {code?:string}).code},'History lookup unavailable');
      return reply.code(503).send({error:'History unavailable. Try a smaller scope.'});
    }
  });
}
