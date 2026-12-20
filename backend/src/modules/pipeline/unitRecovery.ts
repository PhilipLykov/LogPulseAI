import type { Knex } from 'knex';
import { failedUnitName } from './outcomePolicy.js';
import type { ResolvedFindingEntry } from '../llm/adapter.js';
import { matchingStart, possibleRecovery, recoveryTarget, sameUnitTask, selected, systemdEmitter, type Example } from './metaEvidence.js';
import type { FindingCandidate, OpenFinding } from './findingDedup.js';
import { exitStatus, priorUnitFailure } from './unitRecurrence.js';
import { PgEventSource } from '../../services/PgEventSource.js';
import { NOT_NORMAL_SQL } from './normalBehavior.js';
import { VERIFIED_ASSESSMENT_SQL } from './normalSkip.js';

type Open = { index:number; status?:string; text:string; criterion?:string; severity?:string; occurrence_count?:number };
type Origin = { host:string; source_ip:string; log_source_id:string };
type ProofRow = Origin & { id:string; program:string; severity:string; message:string; at:string;
  scored_at:unknown; acknowledged_at:unknown };
export type Proposal = ResolvedFindingEntry & { verifyUnit?:string; recheckRecurrence?:boolean };

const strip = (s:string) => s.trim().replace(/^- - /,'').replace(/^systemd(?:\[\d+\])?: /,'');
const services = (s:string) => new Set(s.match(/[\w@.\\:-]+\.service\b/g) ?? []);

export function unitFailureName(text:string) {
  const names=services(text);
  if (names.size===1 && /\b(?:fail(?:ed|s|ing|ures?)?|exit(?:ed|[- ]code)?|unable to start|could not start|timed out)\b/i.test(text))
    return [...names][0];
}

// Only the documented, simultaneous BlockingIOError may accompany the three
// manager records. An INFO priority alone cannot rule out an independent fault.
export function unitFailureWitnesses(unit:string, rows:ProofRow[]) {
  const context = rows.filter(r=>r.program!=='systemd');
  if (!context.length) return rows;
  const [r]=context;
  // A Python wrapper may prefix the exception with its application and
  // task tags. Require both to match the unit plus the original evidence
  // and instant. A generic "stopped" message is insufficient.
  const msg=strip(r.message);
  const tags=/^([A-Z][A-Z0-9]{1,15}) ([A-Z][A-Z0-9]{1,15}) stopped: BlockingIOError$/.exec(msg);
  const tagged=tags && r.program==='python3' && unit.startsWith(tags[1].toLowerCase()) &&
    unit.endsWith('-'+tags[2].toLowerCase()+'.service') &&
    rows.every(x=>x.host===r.host && x.log_source_id===r.log_source_id && x.source_ip===r.source_ip);
  if (context.length!==1 || !exitStatus(unit,rows) || !r.scored_at || r.acknowledged_at!=null ||
      !/^(info|notice|debug)$/.test(r.severity) ||
      !(tagged || /^BlockingIOError(?:: \[Errno 11\] Resource temporarily unavailable)?$/.test(msg))) return [];
  return rows.filter(r=>r.program==='systemd');
}

type SummaryRow = ProofRow & { template_id:string|null; eligible:boolean };

// Representatives favor the earliest event on a tie. Preserve those references,
// but also show the last failure and finish when the outcome changed again.
// Summary links are descriptive only. They never authorize a resolution.
export async function addSummaryCompletions(db:Knex, window:{system_id:string;from_ts:string;to_ts:string},
  examples:Example[], ids:Set<string>):Promise<void> {
  if (ids.size>=26) return;
  const visible=examples.filter(e=>ids.has(e.id) && e.program==='systemd' && !e.acknowledged);
  const candidates=new Map<string,Example>();
  for (const e of visible) {
    if (!strip(e.message).startsWith('Finished ')) continue;
    const unit=recoveryTarget(e);
    if (unit?.endsWith('.service') && unit.length<=255 &&
        visible.some(f=>(e.count>1 || f.count>1) && failedUnitName(f.message)===unit)) {
      candidates.set(unit,e);
    }
  }
  if (!candidates.size || candidates.size>4) return;

  // Bound the entire read, including suppressed, acknowledged and unscored
  // records. A partial history is not evidence. Order in UTC at PG precision.
  const rows:SummaryRow[]=await db('events as e').where('e.system_id',window.system_id)
    .where('e.timestamp','>=',window.from_ts).where('e.timestamp','<',window.to_ts)
    .where(function () {
      for (const unit of candidates.keys()) this.orWhereRaw('strpos(e.message, ?) > 0',[unit]);
    })
    .orderBy(['e.timestamp','e.id']).limit(257)
    .select('e.id','e.host','e.source_ip','e.log_source_id','e.message','e.program','e.severity',
      'e.template_id','e.acknowledged_at','e.scored_at',db.raw(`(${VERIFIED_ASSESSMENT_SQL} AND ${NOT_NORMAL_SQL}) AS eligible`),
      db.raw(`to_char(e.timestamp AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`));
  if (rows.length>256 || new Set(rows.map(r=>r.id)).size!==rows.length) return;
  for (const [unit,example] of candidates) {
    const group=rows.filter(r=>services(r.message).has(unit));
    const origin=group[0];
    if (!origin?.host?.trim() || origin.host==='-' || !origin.source_ip?.trim() || origin.source_ip==='-'
        || !origin.log_source_id || group.some(r=>r.host!==origin.host || r.source_ip!==origin.source_ip
          || r.log_source_id!==origin.log_source_id || r.program!=='systemd' || !r.scored_at
          || r.acknowledged_at!=null || !r.eligible || services(r.message).size!==1)) continue;

    const completed=citedCompletions(example,examples,group);
    if (!completed) continue;
    const failures=group.filter(r=>failedUnitName(r.message)===unit);
    const first=completed[0], last=completed.at(-1), failure=failures.at(-1);
    if (!first?.template_id || !last || !failure || last.at===failure.at
        || !sameExampleGroup(example,completed)
        || !completed.every(r=>r.template_id===first.template_id && r.severity===example.severity)) continue;
    const failedLast = last.at < failure.at;
    const latest = failedLast ? failure : last;
    if (!failedLast && first.at>=failure.at) continue;
    // Don't combine runs across an edited task description, an unresolved
    // start or an unknown manager transition, even if the unit name matches.
    const task = strip(example.message).slice('Finished '.length);
    // A coarse clock can stamp Starting and Finished with the same time.
    // Show only the cited group's Finished, strictly after the failure. No
    // order between the tied records is inferred or used for resolution.
    const tied = group.filter(r=>r.at===last.at && matchingStart(example.message,r.message));
    if (tied.length && !failedLast && (tied.length!==1 || !tied[0].template_id ||
        tied[0].severity!=='info' || last.severity!=='info' ||
        completed.filter(r=>r.at===last.at).length!==1)) continue;
    if (group.some(r=>{
      const line=strip(r.message);
      if (line.startsWith('Failed to start ') && line!=='Failed to start '+task) return true;
      return r.message!==example.message && failedUnitName(r.message)!==unit
        && line!==unit+': Deactivated successfully.'
        && !(!failedLast && r===tied[0])
        && !(r.at<latest.at && matchingStart(example.message,r.message));
    })) continue;
    const refs=visible.filter(e=>failedUnitName(e.message)===unit);
    const linked=refs.map(e=>{
      const same=failures.filter(r=>r.message===e.message && r.severity===e.severity);
      if (!sameExampleGroup(e,same)) return;
      if (failedLast && (!same[0]?.template_id || same.length<2 ||
          !same.some(r=>r.id===e.id && r.at<last.at))) return;
      return same.at(-1);
    });
    if (linked.some(r=>!r)) continue;
    const anchor=linked.find(r=>r?.at===failure.at && ids.has(r.id)) ?? linked.find(r=>r?.at===failure.at);
    if (!anchor) continue;
    const ordered = failedLast ? [last.id,anchor.id] : [anchor.id,last.id];
    const pair=ordered.filter(id=>!ids.has(id));
    if (ids.size+pair.length<=26) pair.forEach(id=>ids.add(id));
  }
}

// After a change of template key a window may contain two groups for
// the same exact text. Only an independently verified, strictly earlier
// prefix may be set aside. Never borrow a row from it as a witness.
function citedCompletions(example:Example, examples:Example[], group:SummaryRow[]) {
  const all=group.filter(r=>r.message===example.message);
  const sample=all.find(r=>r.id===example.id);
  if (!sample?.template_id) return;
  const cited=all.filter(r=>r.template_id===sample.template_id);
  if (cited.length===all.length) return all;
  const prefix=all.filter(r=>r.template_id!==sample.template_id);
  if (!prefix[0].template_id || prefix.at(-1)!.at>=cited[0].at ||
      !prefix.every(r=>r.severity===example.severity)) return;
  const earlier=examples.find(e=>e.id===prefix[0].id);
  if (!earlier || earlier.acknowledged || earlier.program!=='systemd' ||
      earlier.message!==example.message || earlier.severity!==example.severity ||
      !sameExampleGroup(earlier,prefix)) return;
  return cited;
}

// Compare the actual raw group with the count and times supplied to the
// model. JS timestamps here only verify the projection, never the ordering.
function sameExampleGroup(e:Example, rows:SummaryRow[]) {
  const sample=rows.find(r=>r.id===e.id);
  return sample && sample.host===e.host && rows.length===e.count
    && rows.every(r=>r.template_id===sample.template_id)
    && new Date(sample.at).toISOString()===e.timestamp
    && new Date(rows[rows.length-1].at).toISOString()===e.lastTimestamp;
}

// Text similarity alone cannot identify the manager that emitted the
// failure. Scope both within-batch and open-card comparisons before ranking.
// Keep the source tuple local to this call, never in the prompt or finding.
type Candidate = Pick<FindingCandidate,'text'|'criterion'|'event_refs'>;
type Card = Pick<OpenFinding,'text'|'criterion_slug'|'id'>;

// A concrete nonzero exit such as 203/EXEC can identify the failed unit
// even when no calibrated outcome exists for the specific error code.
function failedManagerOperation(message:string) {
  const unit=failedUnitName(message);
  if (unit) return unit;
  const exit=/^([\w@.\\:-]+\.service): (?:Main|Control) process exited, code=(?:exited|killed|dumped), status=([1-9]\d{0,2})(?:\/[A-Z0-9_]+)?\.?$/.exec(strip(message));
  if (exit && Number(exit[2])<=255) return exit[1];
}

export async function unitMatchGuard(db:Knex, window:{system_id:string;from_ts:string;to_ts:string},
  examples:Example[], candidates:Candidate[], open:Card[], canonicalOnly=false) {
  type Claim=Candidate|Card;
  const manager=canonicalOnly ? (r:{program?:string|null})=>r.program==='systemd' : systemdEmitter;
  const failure=canonicalOnly ? failedUnitName : failedManagerOperation;
  const unitOf=(f:Claim)=>('id' in f ? f.criterion_slug : f.criterion)==='operational_risk'
    ? unitFailureName(f.text) : undefined;
  const named=candidates.filter(f=>unitOf(f));
  const prior=open.filter(f=>unitOf(f));
  if (!named.length && !prior.length) return;
  const seen=new Set(prior.map(unitOf));
  const repeated=new Set<string>();
  for (const f of named) {
    const unit=unitOf(f)!;
    if (seen.has(unit)) repeated.add(unit);
    seen.add(unit);
  }
  const competing=named.filter(f=>repeated.has(unitOf(f)!));
  const owners=prior.filter(f=>repeated.has(unitOf(f)!));
  const key=(f:Candidate)=>selected(f.event_refs,examples)
    .filter(e=>manager(e) && failure(e.message)===unitOf(f)).map(e=>e.id);
  type Row=Origin & {id:string;owner:string;program:string;message:string};
  const reads:Knex.QueryBuilder[]=[];
  // At most 30 open cards from context, each restricted to its own time
  // partition and 20 original references. Skip both reads for unrelated units.
  const read=(owner:string,lo:string,hi:string,ids:string[])=>{
    if (!ids.length) return;
    const query=db('events as e').where('system_id',window.system_id)
      .where('timestamp','>=',lo).where('timestamp','<',hi)
      .whereNull('acknowledged_at').whereRaw(VERIFIED_ASSESSMENT_SQL)
      .select('id','program','message','host','source_ip','log_source_id',db.raw('?::text AS owner',[owner]));
    // Legacy cards could carry non-UUIDs. Do not pass those to uuid_in.
    if (!owner || ids.every(id=>/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id))) query.whereIn('id',ids);
    else query.whereRaw('jsonb_exists(?::jsonb,id::text)',[JSON.stringify(ids)]);
    reads.push(query);
  };
  read('',window.from_ts,window.to_ts,[...new Set(competing.flatMap(key))]);
  if (owners.length && reads.length) {
    const original=await db('findings as f').join('meta_results as m','m.id','f.meta_result_id')
      .join('windows as w','w.id','m.window_id')
      .where({'f.system_id':window.system_id,'w.system_id':window.system_id,'f.criterion_slug':'operational_risk'})
      .whereIn('f.id',owners.map(f=>f.id)).where('w.to_ts','<=',window.from_ts)
      .select('f.id','f.text','f.key_event_ids',db.raw('w.from_ts::text AS lo,w.to_ts::text AS hi'));
    for (const f of original) {
      const ids=f.key_event_ids;
      if (owners.some(o=>o.id===f.id && o.text===f.text) && Array.isArray(ids) && ids.length<=20 &&
          ids.every(id=>typeof id==='string')) read(f.id,f.lo,f.hi,ids);
    }
  }
  const rows:Row[]=reads.length ? await db.unionAll(reads) : [];
  const byOwner=new Map<string,Row[]>();
  for(const row of rows) {
    if (!manager(row)) continue;
    if (!byOwner.has(row.owner)) byOwner.set(row.owner,[]);
    byOwner.get(row.owner)!.push(row);
  }
  const scope=(f:Claim,unit:string)=>{
    const ids='id' in f ? undefined : key(f);
    const original=byOwner.get('id' in f ? f.id : '') ?? [];
    const actual=original.filter(r=>(!ids || ids.includes(r.id)) && failure(r.message)===unit);
    const origin=actual[0];
    if (!origin?.log_source_id || !origin.host?.trim() || origin.host==='-' ||
        !origin.source_ip || origin.source_ip==='-' || (ids && ids.length!==actual.length) ||
        actual.some(r=>r.host!==origin.host || r.source_ip!==origin.source_ip ||
          r.log_source_id!==origin.log_source_id)) return;
    return JSON.stringify([origin.host,origin.source_ip,origin.log_source_id]);
  };
  return (a:Candidate,b:Claim)=>{
    const unit=unitOf(a);
    if (unit!==unitOf(b)) return false;
    if (!unit) return true;
    const first=scope(a,unit);
    return first!==undefined && first===scope(b,unit);
  };
}

// An unsupported "still active" claim vetoes automatic closure for the
// current window, but is not a new sighting. Only enforce unit identity on
// operational failures naming one unambiguous systemd service.
export async function supportsUnitActivity(db: Knex, window:{system_id:string;from_ts:string;to_ts:string},
  open:Open & {_dbId:string}, cited:Example[]):Promise<boolean> {
  const unit=unitFailureName(open.text);
  if (open.criterion!=='operational_risk' || !unit) return true;
  const candidate={text:open.text,criterion:open.criterion,event_refs:cited.map((_,i)=>i+1)};
  const card={id:open._dbId,text:open.text,criterion_slug:open.criterion};
  const matches=await unitMatchGuard(db,window,cited,[candidate],[card],true);
  return matches?.(candidate,card)===true;
}

/**
 * Add candidates after model suggestions. A prior resolution date in Recurring
 * describes an earlier episode. The selected summary event is a lead only.
 * The ordinary lifecycle checks and the raw pair verification must both pass.
 */
export function completionCandidates(open: Open[], examples: Example[], keyIds:string[], newIssues:string[]): Proposal[] {
  const proposals:Proposal[] = [];
  for (const [i,row] of examples.entries()) {
    if (row.program!=='systemd' || row.count!==2 || !keyIds.includes(row.id)
        || !strip(row.message).startsWith('Finished ')) continue;
    const unit = recoveryTarget(row);
    if (!unit?.endsWith('.service') || newIssues.some(s=>services(s).has(unit))) continue;
    const matches = open.filter(f=>services(f.text).has(unit));
    const f = matches[0];
    if (matches.length!==1 || f.status!=='open' || f.criterion!=='operational_risk'
        || services(f.text).size!==1) continue;
    const recheckRecurrence = !f.text.startsWith('Recurring: ');
    // Older reports can include an earlier Finished in the failed run's
    // references. Never treat an unmarked first failure as a recurrence.
    if (recheckRecurrence && (f.occurrence_count!==1 || !['low','medium'].includes(f.severity ?? '')
        || !/\bfailed\b/i.test(f.text) || !/\bstart\b/i.test(f.text))) continue;
    proposals.push({index:f.index, event_refs:[i+1], verifyUnit:unit, recheckRecurrence,
      evidence:'systemd reported two completed runs of the same unit in this window.'});
  }
  return proposals;
}

/** Re-evaluate only a stored mixed set of references. The original record
 * stays intact. A prior resolved episode must independently pass the same
 * checks as for new recurrences before we separate context from failures. */
export async function recheckMixedFailure(db:Knex, system:string,
  owner:{window_id:string;from_ts:string;to_ts:string;text:string},
  prior:ProofRow[], proof:Example, since:string) {
  const earlier = prior.filter(r=>r.program==='systemd' && strip(r.message).startsWith('Finished '));
  if (earlier.length!==1 || strip(earlier[0].message)!==strip(proof.message)) return;
  const direct = prior.filter(r=>r!==earlier[0]);
  const unit = recoveryTarget(proof);
  if (!unit || !exitStatus(unit,direct)) return;
  const recent = await db('findings').where({system_id:system,status:'resolved',criterion_slug:'operational_risk'})
    .where('resolved_at','>=',since).where('resolved_at','<',owner.from_ts)
    .orderBy('resolved_at','desc').limit(50).select('id','text','criterion_slug');
  if (!recent.length) return;
  const original = await new PgEventSource(db).getWindowEvidence(system,owner.from_ts,owner.to_ts,
    {limit:500,excludeAcknowledged:false,filterNormal:true});
  const refs = original.examples.filter(r=>prior.some(p=>p.id===r.id));
  if (original.pending || refs.length!==prior.length) return;
  const previous = await priorUnitFailure(db,system,owner.window_id,owner.text,refs,recent);
  if (previous) return {direct, previousId:previous.id};
}

// Deliberately accept only the observed two independent one-shot runs. Every
// reference to the unit must belong to one of those runs, on one known source.
export function verifyCompletionRows(unit:string, proof:Example, prior:ProofRow[], rows:ProofRow[]):string|undefined {
  const origin = prior[0];
  if (!origin?.log_source_id || !origin.source_ip || origin.source_ip==='-' ||
      !origin.host?.trim() || origin.host==='-' || rows.length!==6 || proof.count!==2 ||
      !sameUnitTask(unit,proof,prior) || !exitStatus(unit,prior) ||
      [...prior,...rows].some(r=>r.log_source_id!==origin.log_source_id || r.host!==origin.host ||
        r.source_ip!==origin.source_ip || r.acknowledged_at!=null || !r.scored_at ||
        [...services(r.message)].some(s=>s!==unit)) ||
      !unitFailureWitnesses(unit,prior).length ||
      rows.some(r=>r.program!=='systemd' || r.severity!=='info') ||
      new Set([...prior,...rows].map(r=>r.id)).size!==rows.length+prior.length) return;
  const byTime = (a:ProofRow,b:ProofRow) => Date.parse(a.at)-Date.parse(b.at);
  const finishes = rows.filter(r=>strip(r.message).startsWith('Finished ') &&
    possibleRecovery({...r,acknowledged:false,count:1,scores:{}}) && r.message===proof.message).sort(byTime);
  const starts = rows.filter(r=>matchingStart(proof.message,r.message)).sort(byTime);
  const stopped = rows.filter(r=>strip(r.message)===unit+': Deactivated successfully.').sort(byTime);
  if (finishes.length!==2 || starts.length!==2 || stopped.length!==2 ||
      !finishes.some(r=>r.id===proof.id) || !finishes.every((r,i)=>r.at===stopped[i].at &&
        Date.parse(starts[i].at)<Date.parse(r.at)) ||
      !(Date.parse(finishes[0].at)<Date.parse(starts[1].at))) return;
  return finishes.find(r=>r.id!==proof.id)?.id;
}

export function completionRows(db:Knex, window:{system_id:string;from_ts:string;to_ts:string}, unit:string) {
  // Include ACK and suppressed events, preserve full timestamp precision, limit
  // the read to one system and interval. A seventh row is a veto.
  return db('events as e').where('system_id',window.system_id)
    .where('timestamp','>=',window.from_ts).where('timestamp','<',window.to_ts)
    .whereRaw('strpos(message, ?) > 0',[unit]).limit(7)
    .select('id','host','source_ip','log_source_id','message','program','severity',
      db.raw(`CASE WHEN ${VERIFIED_ASSESSMENT_SQL} THEN e.scored_at END AS scored_at`),
      'acknowledged_at',db.raw('timestamp::text AS at'));
}
