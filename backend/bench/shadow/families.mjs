// Only aggregate classes and counters leave the isolated comparison.
function family(text){
 const patterns=[
  ['json',/^- - \{/],['network',/%PORT_SECURITY/],['gateway',/Gateway request/],
  ['success',/^(?:- - )?(Started|Finished|Starting|Stopping|Stopped|\S+\.(?:scope|service): Deactivated)/],
  ['systemd_usage',/(Consumed|CPU time|memory peak|swap peak)/],
  ['systemd',/(?:\.service|\.scope|Session |session |\.slice)/],
  ['sql',/\b(?:checkpoint|[sS]tatement|duration:|[sS][eE][lL][eE][cC][tT]|postgresql)\b/i],
  ['pg',/^\d{4}-\d{2}-\d{2} .* [A-Z]{2,5} \[/],
  ['ssh',/\b(ssh|pam_unix|Accepted publickey|Disconnected from|Received disconnect)\b/],
  ['device',/^(- - )?\uFEFF?\[\d+\]:|Meshtastic|packet|LoRa/],
  ['ip',/\b\d{1,3}(?:\.\d{1,3}){3}\b/],
  ['auth',/login|auth|password/i],
  ['duration',/\d+(?:\.\d+)?(ms|s)\b/],
  ['hex',/0x[0-9a-f]+|\b[a-f0-9]{12,}\b/i],['pid',/\[\d+\]/],['number',/\d/],
 ];
 return patterns.find(([,r])=>r.test(text))?.[0]??'other';
}
export async function families({engines}){
 for(const {db,out,side,load} of engines){
  out.storage=(await db.raw(`
    SELECT root.relname as relation,
           sum(pg_total_relation_size(t.relid))::bigint as bytes,
           sum(pg_indexes_size(t.relid))::bigint as indexes
    FROM (select oid,relname from pg_class where relnamespace='public'::regnamespace
      and relname IN ('events','message_templates','event_scores','analysis_jobs','analysis_turns','windows','alert_outbox','effective_scores')) root
    CROSS JOIN LATERAL (SELECT relid FROM pg_partition_tree(root.oid) WHERE isleaf
      UNION ALL SELECT root.oid WHERE NOT EXISTS (SELECT FROM pg_partitioned_table p WHERE p.partrelid=root.oid)) t
    GROUP BY 1 ORDER BY 1`)).rows;
  if(side==='next'){
   const {groupTemplateEvents}=await load('pipeline/dedup');
   const sample=await db('events as e').select('e.id','e.program','e.host','e.source_ip','e.service','e.system_id',
    'e.log_source_id','e.template_id','e.message','e.timestamp','e.severity',
    db.raw("array(select coalesce(s.score,0) from generate_series(1,6) c left join event_scores s on s.event_id=e.id::text and s.score_type='event' and s.criterion_id=c order by c) as vector")).orderBy('timestamp');
   const sql=!!(await db('app_config').where({key:'pipeline_config'}).first())?.value?.normalize_sql_statements;
   const groups=groupTemplateEvents(sample,sql);
   const opt=await (await load('pipeline/scoringJob')).loadTokenOptConfig(db);
   const skipped=new Set(opt.severity_filter_enabled?opt.severity_skip_levels.map(s=>s.toLowerCase()):[]);
   const keys=new Map(groups.flatMap(g=>g.events.map(e=>[e.id,g.patternHash])));
   if(!opt.score_cache_enabled||opt.score_cache_ttl_minutes < 15||opt.scoring_batch_size!==40)throw Error('Projection parameters');
   const slots=await db('shadow_windows').select('start_at','finish_at').orderBy('start_at');
   function projection(key){
    const seen=new Set();
    return slots.map(slot=>{
     const count=new Map();
     for(const e of sample){
      if(e.timestamp<slot.start_at||e.timestamp>=slot.finish_at||skipped.has((e.severity??'').toLowerCase()))continue;
      const id=key(e);
      if(seen.has(id))continue;
      seen.add(id);count.set(e.system_id,(count.get(e.system_id)||0)+1);
     }
     return [...count.values()].flatMap(n=>Array.from({length:Math.ceil(n/40)},(_,i)=>Math.min(n-40*i,40))).sort((a,b)=>a-b);
    });
   }
   out.calls={before:projection(e=>e.template_id),after:projection(e=>keys.get(e.id))};
   const data=out.projection={events:sample.length,original:new Set(sample.map(e=>e.template_id)).size,proposed:groups.length,merged:0,mergedEvents:0,vectorConflicts:0,conflictingGroups:[],distinctDevices:0};
   for(const g of groups){
    if(new Set(g.events.map(e=>e.template_id)).size<2)continue;
    data.merged++;data.mergedEvents+=g.events.length;
    if(new Set(g.events.map(e=>JSON.stringify([e.host,e.source_ip,e.log_source_id,e.system_id,e.severity]))).size>1)data.distinctDevices++;
    if(new Set(g.events.map(e=>JSON.stringify(e.vector))).size>1){
     data.vectorConflicts++;data.conflictingGroups.push(family(g.events[0].message));
    }
   }
  }
  const inputs=await db('events as e').select('e.id','e.template_id','e.timestamp','e.message','e.severity',
    db.raw("coalesce((select max(s.score) from event_scores s where s.event_id=e.id::text and s.score_type='event'),0) as peak")).orderBy('timestamp');
  const seen=new Set(), summary={};
  for(const e of inputs){
   const key=family(e.message);
   const row=summary[key]??={events:0,templates:0,nonzero:0,peak:0,high:0};
   row.events++;if(!seen.has(e.template_id)){row.templates++;seen.add(e.template_id)}
   if(+e.peak>0)row.nonzero++;
   row.peak=Math.max(+e.peak,row.peak);if(+e.peak>=.8)row.high++;
  }
  out.families=Object.fromEntries(Object.entries(summary).sort((a,b)=>b[1].templates-a[1].templates));
 }
}
