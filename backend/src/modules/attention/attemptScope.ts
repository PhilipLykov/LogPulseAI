import type {WindowEvidence} from '../../services/EventSource.js';
import type {MetaAnalysisResult} from '../llm/adapter.js';
import { delivery } from './modules.js';

type Representative=WindowEvidence['examples'][number];
const performance='performance_degradation';
const operational='operational_risk';
const axes=[performance,operational] as const;
const high=Math.fround(.65);
const urgent=Math.fround(.90);

// The shared assessment rule is independent of installed incident trackers.
// One attempted operation may itself be slow. Its score and the generated
// summary of it cannot together establish that the entire service is slow.
export function scopedAttempt(data:WindowEvidence) {
  if(!data.allRoutineLevels || data.unassessed || data.pending || !data.active ||
    !axes.some(k=>data.maxima[k]>=high) ||
    Object.entries(data.maxima).some(([k,v])=>v>=urgent || (k!==performance&&k!==operational&&v>=high))) return;
  const rows=data.examples.filter(r=>!r.acknowledged);
  // A coalesced template can contain different task IDs. Do not infer a
  // common identity if a relevant observation is outside the sample.
  if(rows.reduce((n,r)=>n+r.count,0)!==data.active) return;
  const elevated=rows.filter(r=>axes.some(k=>r.scores[k]>=high));
  if(!elevated.length) return;
  let key:string|undefined;
  const ids=new Set<string>();
  for(const row of elevated) {
    const d=delivery(row,['postfix','job_delivery']);
    if(!d || d.state!=='deferred'||row.count!==1||!row.originIndex||!row.sourceId) return;
    const identity=JSON.stringify([row.sourceId,row.originIndex,d.key]);
    if(key && key!==identity) return;
    key=identity;
    ids.add(row.id);
  }
  return ids;
}

export function groundAttempt(result:MetaAnalysisResult, ids:Set<string>, examples:Representative[]) {
  const scores=result.meta_scores;
  if(Object.entries(scores).some(([k,v])=>v>=urgent || (k!==performance&&k!==operational&&v>=high))) return false;
  const belongs=(refs?:number[])=>!!refs?.length && refs.every(n=>ids.has(examples[n-1]?.id));
  // Preserve independent findings and specific next steps. The model may
  // have additional context about urgency that the parser cannot establish.
  if(result.findings.some(f=>!belongs(f.event_refs) || f.severity==='critical' ||
       f.criterion && f.criterion!==performance && f.criterion!==operational)) return false;
  if(!axes.some(k=>scores[k]>=high)) return false;
  for(const k of axes) scores[k]=Math.min(scores[k],.60);
  const fact='Delivery was deferred for one operation. Wider disruption and completion are unverified.';
  result.summary=fact;
  result.recommended_action='Check the target and the retry history of this operation.';
  for(const f of result.findings) {
    f.text=fact;
    if(f.severity==='high') f.severity='medium';
  }
  result.findingsFlat=result.findings.map(f=>f.text);
  result.key_event_ids=[...new Set([...ids,...result.key_event_ids??[]])].slice(0,26);
  return true;
}
