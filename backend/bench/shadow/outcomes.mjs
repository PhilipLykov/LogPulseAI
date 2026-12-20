import {label} from './truth.mjs';

// Additional exploratory labels. Keep the original population unchanged for comparisons.
export function extraReference(raw) {
  const text=raw.trim().replace(/^-\s+-\s+/,'');
  if(!text.startsWith('{')||text.length>16384)return;
  let j;
  try{j=JSON.parse(text)}catch{return}
  if(typeof j?.summary!=='string' || j.recovered || j.resolved || j.success || j.simulated ||
    /\b(test mode|resolved|restored|recovered|historical|simulated|previously|example|no longer)\b/i.test(j.summary))return;
  if(j.event==='unhandled_exception' && j.errno===28 && j.error_errno==null &&
    /^The service encountered an unexpected error\. error: OSError; storage is full \(errno 28\)\.?$/i.test(j.summary))return 'exceptionFull';
  if(j.event==='archive_fault' && j.error_errno===28 && j.errno==null && j.retained===true &&
    /^The archive worker could not finish its operation; unsent data is retained\..*Archive working storage is full/i.test(j.summary))return 'archiveFull';
  if(j.event==='service_health_transition' && j.message==='FAULT: daemon failure (exit-code)' &&
    j.summary.endsWith('Needs attention: daemon failure (exit-code)'))return 'exitedDaemon';
  if(j.event==='service_health_transition' && typeof j.message==='string' &&
    /systemd restarted the daemon \d+ time\(s\); inspect its journal$/.test(j.message))return 'restartUncertain';
}

export async function outcomes(engines) {
  const {load,normalizer}=engines[1];
  const {storageExplanation,isStorageFailure}=await load('alerting/storageEvidence');
  for(const {side,db,out} of engines){
    const data=out.outcomes={extra:{},unclassifiedHigh:0,unverifiedOtherHigh:0,source:0,storage:0,
      normalizerDifferences:0,normalizerLost:0,normalizerGained:0,eligibleStorageWindows:0,
      highWithStorage:0,summaryMentionsStorage:0,openingsWithStorage:0,invalidRecoveries:0};
    await db.transaction(async t=>{
      await t.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const rows=await t('events as e').join('shadow_source as s','e.id','s.id')
        .select('s.message','s.program','s.service','s.severity','e.severity as actual','e.timestamp');
      data.source=rows.length;
      for(const row of rows){
        const ref=label(row);
        const higher=['error','critical','alert','emergency'].includes(row.actual);
        if(isStorageFailure(row.message))data.storage++;
        if(!ref.level&&higher){
          data.unclassifiedHigh++;
          if(!extraReference(row.message))data.unverifiedOtherHigh++;
        }
        const kind=ref.level?null:extraReference(row.message);
        if(kind){
          const c=data.extra[kind]??={events:0,error:0,higher:0,lower:0};
          c.events++;
          if(row.actual==='error')c.error++; else if(higher)c.higher++; else c.lower++;
        }
        if(side==='next'){
          const current=normalizer.normalizeEntry({timestamp:row.timestamp,message:row.message,program:row.program,severity:row.severity})?.severity??row.severity;
          if(current!==row.actual){
            data.normalizerDifferences++;
            if(ref.level==='error' || ref.level==='critical'){
              if(current===ref.level)data.normalizerGained++;
              if(row.actual===ref.level)data.normalizerLost++;
            }
          }
        }
      }
      const windows=await t('windows as w').join('meta_results as mr','mr.window_id','w.id')
        .join('effective_scores as es','es.window_id','w.id').where('es.criterion_id',6)
        .select('w.id','w.system_id','es.effective_value','mr.summary','mr.findings');
      const alerts=await t('alert_history as a').join('windows as w','w.id','a.window_id')
        .select('a.state','a.criterion_id','a.window_id','a.system_id','w.system_id as owner');
      data.invalidRecoveries=alerts.filter(a=>a.state==='resolved'&&a.system_id!==a.owner).length;
      for(const w of windows){
        const explanation=await storageExplanation(t,w.system_id,w.id);
        if(!explanation)continue;
        data.eligibleStorageWindows++;
        if(w.effective_value>=.8)data.highWithStorage++;
        if(/(?:ENOSPC|errno\s*28|no space left|out of (?:disk |storage )?space|storage (?:is )?full|disk (?:is )?full|storage exhaustion|хранилищ[ае] заполн|недостат[а-я]+ места|мест[ао] на диск)/i.test(w.summary+' '+JSON.stringify(w.findings)))data.summaryMentionsStorage++;
        if(alerts.some(a=>a.state==='firing'&&a.system_id===w.system_id&&a.window_id===w.id&&a.criterion_id===6))data.openingsWithStorage++;
      }
    });
  }
}
