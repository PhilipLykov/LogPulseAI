import type { Knex } from 'knex';
import { recoveryTarget, sameUnitTask, selected, systemdEmitter, type Example } from './metaEvidence.js';
import { failedUnitName } from './outcomePolicy.js';
import { VERIFIED_ASSESSMENT_SQL, hasNormalSkip } from './normalSkip.js';

type Row = { id:string; host:string; source_ip:string; log_source_id:string; message:string;
  program:string; severity:string; at:string; stage:string;
  finishes?:{ count:number; latest:string; valid:boolean } | null };
type Line = Pick<Row,'at'|'program'|'severity'|'message'|'finishes'> & Partial<Pick<Row,'host'|'source_ip'|'log_source_id'>>;
type Prior = { id:string; text:string; criterion_slug?:string|null };
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const units = (text:string) => new Set(text.match(/[\w@.\\:-]+\.service\b/g) ?? []);
const msg = (s:string) => s.trim().replace(/^- - /,'').replace(/^systemd(?:\[\d+\])?: /,'');

function parse(value:unknown): any {
  try { return typeof value === 'string' ? JSON.parse(value) : value; }
  catch { return undefined; }
}

function valid(ids:unknown): ids is string[] {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= 20
    && new Set(ids).size === ids.length && ids.every(x => typeof x === 'string' && uuid.test(x));
}

/** Only after priorUnitFailure has authenticated the mixed group. A completion
 * before this failure is window context, never one of the failure witnesses.
 * Keep it in the report without adding a new model recovery proposal. */
export function verifiedUnitRefs(refs:number[] | undefined, examples:Example[], summary:Set<string>) {
  const rows = selected(refs,examples);
  const earlier = rows.find(r=>r.program==='systemd' && msg(r.message).startsWith('Finished '));
  if (!earlier || (summary.size>=26 && !summary.has(earlier.id))) return refs;
  summary.add(earlier.id);
  return rows.filter(r=>r!==earlier).map(r=>examples.indexOf(r)+1);
}

// Three messages at one instant describe one failed start. Do not count
// companion lines as separate episodes or infer the underlying cause.
export function exitStatus(unit:string, rows:Line[]) {
  // Only the recurrence query can attest a complete earlier group. Recovery
  // receives plain rows and still requires the original single instant.
  const earlier = rows.filter(r=>r.finishes);
  const episode = rows.filter(r=>!r.finishes);
  if (new Set(episode.map(r=>r.at)).size !== 1) return;
  const manager = episode.filter(r=>r.program==='systemd');
  if (manager.length !== 3 || manager.some(r=>r.severity!=='error')) return;
  const messages = manager.map(r=>msg(r.message));
  if (!messages.includes(unit + ": Failed with result 'exit-code'.")
      || !messages.some(s=>s===('Failed to start '+unit+'.') || s.startsWith('Failed to start '+unit+' - '))) return;
  if (earlier.length) {
    const [r] = earlier;
    const group = r.finishes!;
    const finish = msg(r.message);
    if (earlier.length !== 1 || group.valid!==true || ![1,2].includes(group.count) ||
        r.program!=='systemd' || r.severity!=='info' || !finish.startsWith('Finished '+unit+' - ') ||
        recoveryTarget({...r,id:'',acknowledged:false,count:1,scores:{}})!==unit ||
        !messages.includes(finish.replace(/^Finished /,'Failed to start ')) ||
        !r.host || !r.source_ip || !r.log_source_id || episode.some(e=>e.host!==r.host ||
          e.source_ip!==r.source_ip || e.log_source_id!==r.log_source_id) ||
        !(Date.parse(r.at)<=Date.parse(group.latest) && Date.parse(group.latest)<Date.parse(manager[0].at))) return;
  }
  const prefix = unit + ': Main process exited, code=exited, status=';
  const code = messages.find(s=>s.startsWith(prefix))?.slice(prefix.length);
  if (code && /^[1-9]\d{0,2}(?:\/[A-Z0-9_]+)?$/.test(code)
      && Number(code.split('/')[0]) <= 255) return code;
}

/**
 * undefined permits the normal text path. null means a typed unit failure
 * lacked adequate corroboration and must not fall back to wording alone.
 * The caller supplies the usual time-limited list in reverse resolution order.
 */
export async function priorUnitFailure<T extends Prior>(db:Knex, system:string, windowId:string,
  text:string, current:Example[], recent:T[]):Promise<T|null|undefined> {
  // Partial citations still identify a manager failure. Without a complete
  // episode, do not label another host's job recurring by text similarity.
  if (!current.some(r=>systemdEmitter(r) && (failedUnitName(r.message) ||
      /^[\w@.\\:-]+\.service: (?:Main|Control) process exited,/.test(msg(r.message))))) return;
  if (!current.some(r=>r.program==='systemd' && /\.service: Failed with result 'exit-code'\.$/.test(msg(r.message)))) return null;
  const names = units(text);
  if (names.size!==1) return null;
  const unit = [...names][0];
  const candidate = recent.find(f=>f.criterion_slug==='operational_risk' && units(f.text).has(unit));
  const ids = current.map(r=>r.id);
  if (!candidate || units(candidate.text).size !== 1 || !valid(ids) || !uuid.test(candidate.id)
      || !current.every(r=>!r.acknowledged && (r.count===1 || (r.count===2 && r.program==='systemd' &&
        r.severity==='info' && msg(r.message).startsWith('Finished '+unit+' - ')))) || !uuid.test(windowId)) return null;

  // Read the actual windows, including the one which proved recovery. Exclude
  // manual closure, incomplete chronology and reports from another owner.
  const prior = await db('findings as f')
    .join('meta_results as m','m.id','f.meta_result_id').join('windows as p','p.id','m.window_id')
    .join('meta_results as r','r.id','f.resolved_by_meta_id').join('windows as h','h.id','r.window_id')
    .join('windows as c','c.system_id','f.system_id')
    .where({'f.id':candidate.id,'f.system_id':system,'f.text':candidate.text,'f.status':'resolved','f.criterion_slug':'operational_risk',
      'p.system_id':system,'h.system_id':system,'c.id':windowId,'p.trigger':'time','h.trigger':'time','c.trigger':'time'})
    .whereRaw('p.to_ts<=h.from_ts AND h.to_ts<=c.from_ts AND f.resolved_at IS NOT NULL')
    .first('f.key_event_ids','f.resolution_evidence',db.raw(
      'p.from_ts::text AS a,p.to_ts::text AS b,h.from_ts::text AS d,h.to_ts::text AS e,c.from_ts::text AS g,c.to_ts::text AS h'));
  if (!prior) return null;
  const failed = parse(prior.key_event_ids);
  const recovered = parse(prior.resolution_evidence)?.event_ids;
  if (!valid(failed) || !valid(recovered) || recovered.length!==1) return null;
  const all = [...ids,...failed,...recovered];
  if (new Set(all).size!==all.length) return null;
  // UUID probes with explicit half-open partition bounds. All stages share
  // one statement snapshot. Reject missing or newly acknowledged evidence.
  // Only a cited Finished in a failure window needs another index range.
  // Inspect the entire template and any other completion of this unit,
  // including ACK, suppressed and unscored lines. A third row is a veto.
  const read = (stage:string, keys:string[], from:string, to:string) => db('events as e')
    .where('system_id',system).whereIn('id',keys).where('timestamp','>=',from).where('timestamp','<',to)
    .whereNull('acknowledged_at').whereRaw(VERIFIED_ASSESSMENT_SQL)
    .select('id','host','source_ip','log_source_id','message','program','severity',
      db.raw('timestamp::text AS at, ?::text AS stage',[stage]),
      stage==='ok' ? db.raw('NULL::jsonb AS finishes') : db.raw(`
        CASE WHEN e.program='systemd' AND e.severity='info' AND e.template_id IS NOT NULL
          AND strpos(e.message,?)>0 THEN (
          SELECT jsonb_build_object('count',count(*),'latest',max(g.timestamp)::text,
            'valid',count(DISTINCT g.id)=count(*) AND bool_and((
              g.template_id=e.template_id AND g.host=e.host AND g.source_ip=e.source_ip
              AND g.log_source_id=e.log_source_id AND g.message=e.message
              AND g.program=e.program AND g.severity=e.severity
              AND g.acknowledged_at IS NULL AND g.assessed) IS TRUE))
          FROM (
            SELECT x.id,x.timestamp,x.template_id,x.host,x.source_ip,x.log_source_id,x.message,
              x.program,x.severity,x.acknowledged_at,(x.scored_at IS NOT NULL AND NOT ${hasNormalSkip('x')}) AS assessed
            FROM events x WHERE x.system_id=e.system_id AND x.timestamp>=? AND x.timestamp<?
              AND (x.template_id=e.template_id OR strpos(x.message,?)>0)
            LIMIT 3
          ) g
        ) END AS finishes`,['Finished '+unit,from,to,'Finished '+unit]));
  const rows:Row[] = await db.unionAll([read('first',failed,prior.a,prior.b),
    read('ok',recovered,prior.d,prior.e),read('next',ids,prior.g,prior.h)]);
  const ref = rows[0];
  if (rows.length!==all.length || new Set(rows.map(x=>x.id)).size!==all.length
      || !ref?.host?.trim() || ref.host==='-' || !ref.log_source_id || !ref.source_ip || ref.source_ip==='-'
      || rows.some(r=>r.host!==ref.host || r.log_source_id!==ref.log_source_id || r.source_ip!==ref.source_ip
        || (r.program!=='systemd' && (units(r.message).size>0 || !/^(info|debug|notice)$/.test(r.severity)))
        || [...units(r.message)].some(name=>name!==unit))) return null;
  const ok = rows.find(r=>r.stage==='ok');
  if (!ok || ok.program!=='systemd' || !msg(ok.message).startsWith('Finished ')
      || recoveryTarget({...ok,acknowledged:false,count:1,scores:{}})!==unit
      || rows.some(r=>r.finishes && msg(r.message)!==msg(ok.message))) return null;
  // Old findings retain IDs only. The live group also has to agree with
  // the snapshot presented to the model, including its last occurrence.
  const next = rows.filter(r=>r.stage==='next');
  if (next.some(r=>r.finishes) || current.some(e=>e.count!==1 ||
      (e.program==='systemd' && msg(e.message).startsWith('Finished ')))) {
    for (const r of next) {
      const example = current.find(e=>e.id===r.id);
      if (!example || example.count!==(r.finishes?.count ?? 1) || example.acknowledged!==false ||
          example.program!==(r.program ?? undefined) || example.severity!==r.severity || example.host!==r.host ||
          example.message!==r.message || !example.timestamp || Date.parse(example.timestamp)!==Date.parse(r.at) ||
          (r.finishes && (!example.lastTimestamp ||
            Date.parse(example.lastTimestamp)!==Date.parse(r.finishes.latest)))) return null;
    }
  }
  const first=rows.filter(r=>r.stage==='first');
  const proof={...ok,acknowledged:false,count:1,scores:{}};
  if (!sameUnitTask(unit,proof,first) || !sameUnitTask(unit,proof,next)) return null;
  const code = exitStatus(unit,first);
  return code && code===exitStatus(unit,next) ? candidate : null;
}
