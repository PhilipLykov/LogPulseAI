import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from 'fastify';
import type { Knex } from 'knex';
import { writeAuditLog } from '../../middleware/audit.js';
import { compatible, propose } from './customAi.js';
import { parseDraft, previewCustom, overlapping, type Draft } from './customMatch.js';
import { customConfig, customKey, owner, retire, sample, uuid } from './customStore.js';

type Gate=RouteShorthandOptions['preHandler'];
type Actor=(req:FastifyRequest)=>Pick<Parameters<typeof writeAuditLog>[1],'actor_name'|'user_id'|'session_id'|'ip'>;
type Body=Record<string,unknown>;
class Problem extends Error {
  constructor(readonly status:number,message:string){super(message);}
}
function must(ok:unknown,message:string,status=400):asserts ok {
  if(!ok) throw new Problem(status,message);
}
const invalid='Enter two distinct, complete lines with the same number of {key} slots (0–3), a source, program and axis.';
const retry='Preview the current draft again and save within 10 minutes.';

export function customRoutes(app:FastifyInstance,db:Knex,view:Gate,manage:Gate,ai:Gate,actor:Actor,
  busy:(err:unknown,reply:FastifyReply)=>unknown) {
  // Only a digest is kept. Changes to the actor, draft or system version
  // invalidate the preview. Restarting a worker requires a new preview.
  const previews=new Map<string,{digest:string;expires:number}>();
  const budget=new Map<string,number>();
  function digest(req:FastifyRequest,id:string,version:number,d:Draft) {
    const account=createHash('sha256').update(req.headers.authorization||req.headers.cookie||'').digest('hex');
    return createHash('sha256').update(JSON.stringify([actor(req).user_id,account,id,version,d])).digest('hex');
  }
  type Work=(t:Knex.Transaction,id:string,b:Body,req:FastifyRequest)=>Promise<unknown>;
  const handle=(fn:Work,write=false)=>async(req:FastifyRequest,reply:FastifyReply)=>{
    reply.header('Cache-Control','private, no-store');
    try {
      const b=(req.method==='GET'||req.method==='HEAD'?req.query:req.body) as Body;
      must(uuid(b?.system_id),'Choose a system.');
      const id=b.system_id.toLowerCase();
      const result=await db.transaction(async t=>{
        if(!write) await t.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        await t.raw("SET LOCAL statement_timeout='4s'");
        await t.raw("SET LOCAL lock_timeout='750ms'");
        const q=t('monitored_systems').where({id,event_source:'postgresql'}).first('id');
        must(await (write?q.forUpdate():q),'Choose a PostgreSQL system.',404);
        return fn(t,id,b,req);
      });
      // Never wait for a model with a database connection or row lock held.
      return typeof result==='function'?await result():result;
    } catch(e) {
      if(e instanceof Problem) return reply.code(e.status).send({error:e.message});
      if((e as {code?:string}).code==='57014') return reply.code(503).send({error:'Sample timed out. Choose a narrower source.'});
      return busy(e,reply);
    }
  };
  app.get('/custom',{preHandler:view},handle(async(t,id)=>{
    const sources=await t('log_sources').where({system_id:id}).orderBy('label')
      .select('id',t.raw("coalesce(nullif(label,''),'Source '||left(id::text,8)) AS name"));
    return {system_id:id,...await customConfig(t,id),sources};
  }));
  app.get('/custom/examples',{preHandler:view},handle(async(t,id,{query='',source_id,program})=>{
    must(typeof query==='string'&&query.length<=160&&(!source_id||uuid(source_id))&&
      (!program||typeof program==='string'&&program.length<=128),'Check the source, program and search length.');
    const s=await sample(t,id,{source_id:source_id?String(source_id):undefined,program:program?String(program):undefined});
    const text=query.toLowerCase().trim();
    const events=s.rows.filter(e=>e.message.toLowerCase().includes(text)).slice(0,50)
      .map(({id,system_id,log_source_id,program,message,timestamp})=>({id,system_id,log_source_id,program,message,timestamp}));
    return {system_id:id,events,examined:s.rows.length,truncated:s.truncated};
  }));
  app.post('/custom/preview',{preHandler:manage},handle(async(t,id,b,req)=>{
    const draft=parseDraft(b.draft);
    must(draft,invalid);
    must(await t('log_sources').where({system_id:id,id:draft.source_id}).first('id'),'Choose a source on this system.',404);
    const {version}=await customConfig(t,id);
    const {rows,truncated,excluded}=await sample(t,id,{...draft,diagnose:true});
    const skipped=previewCustom(draft,excluded);
    const result=previewCustom(draft,rows);
    const token=result.openings&&!result.conflicts?randomUUID():'';
    if(token) {
      if(previews.size>=512) previews.delete(previews.keys().next().value!);
      previews.set(token,{digest:digest(req,id,version,draft),expires:Date.now()+600000});
    }
    return {system_id:id,...result,truncated,token,excluded_openings:skipped.openings,excluded_returns:skipped.returns};
  }));
  app.post('/custom/draft',{preHandler:ai},handle(async(t,id,b,req)=>{
    const {opening_id,closing_id,instructions=''}=b;
    must(uuid(opening_id)&&uuid(closing_id)&&opening_id!==closing_id&&typeof instructions==='string'&&
      instructions.length<=500,'Choose two examples and use at most 500 characters of notes.');
    const {rows}=await sample(t,id,{ids:[opening_id,closing_id]});
    const a=rows.find(x=>x.id===opening_id),z=rows.find(x=>x.id===closing_id);
    must(rows.length===2&&a&&z&&compatible(a,z)&&a.message.length<=1024&&z.message.length<=1024,
      'Choose a fault and a later return from the same sender, source and program.',422);
    const who=actor(req).user_id||req.ip;
    must((budget.get(who)??0)<=Date.now(),'Wait 15 seconds before another AI request.',429);
    if(budget.size>=512) budget.delete(budget.keys().next().value!);
    budget.set(who,Date.now()+15000);
    return async()=>{
      let draft;
      try {draft=await propose(db,a,z,instructions);}
      catch {throw new Problem(502,'AI draft unavailable. You can still edit and preview manually.');}
      must(draft,'The proposed pair did not verify against both records. Review the examples manually.',422);
      return {system_id:id,draft};
    };
  }));
  app.post('/custom',{preHandler:manage},handle(async(t,id,b,req)=>{
    const {action,id:ruleId,token}=b;
    must((action==='save'||action==='disable'||action==='delete')&&
      (ruleId===undefined&&action==='save'||uuid(ruleId))&&Number.isSafeInteger(b.version),'Invalid module update.');
    const {version,rules}=await customConfig(t,id);
    must(version===b.version,'Modules changed. Reload and preview again.',409);
    const pos=rules.findIndex(r=>r.id===ruleId);
    must(ruleId===undefined||pos>=0,'No such module on this system.',404);
    const rid=ruleId??randomUUID();
    const prior=rules[pos]?.enabled?owner(rules[pos]):undefined;
    if(action==='save') {
      const d=parseDraft(b.draft);
      must(d,invalid);
      const proof=typeof token==='string'&&previews.get(token);
      must(proof&&proof.expires>Date.now()&&proof.digest===digest(req,id,version,d),retry,409);
      must(await t('log_sources').where({system_id:id,id:d.source_id}).forShare().first('id'),'Source changed.',409);
      must(pos>=0||rules.length<12,'Up to 12 custom modules per system.',409);
      must(!rules.some(r=>r.id!==rid&&r.enabled&&overlapping(r,d)),
        'This pattern overlaps another active module. Narrow the pattern or disable that module.',409);
      rules[pos<0?rules.length:pos]={...d,id:rid,enabled:true};
    } else if(action==='delete') rules.splice(pos,1);
    else rules[pos].enabled=false;
    const next={version:version+1,rules};
    await t('app_config').insert({key:customKey(id),value:JSON.stringify(next)}).onConflict('key').merge(['value']);
    if(prior&&(action!=='save'||owner(rules[pos])!==prior)) await retire(t,id,prior);
    await writeAuditLog(t,{...actor(req),action:'custom_module_update',resource_type:'system',
      resource_id:id,details:{module:rid,action,version:next.version}});
    return {ok:true,version:next.version};
  },true));
}
