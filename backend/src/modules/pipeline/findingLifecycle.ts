import { DEFAULT_FRESH_MS, duration, usableCadence, type Cadence } from './findingCadence.js';

/** Evidence is independent of acknowledgement and never inferred from a report's publication time. */
export const ACTIVE_MS = DEFAULT_FRESH_MS;
export const ARCHIVE_MS = 7 * 86_400_000;
export type Observation = {
  version: 1; checked_at:string; observed_at:string|null; event_ids:string[];
  basis:'original'|'repeat'|'missing'|'ambiguous'|'excluded'|'external'|'pending'|'shared';
  window_end:string|null;
  samples?:[string,number][];
  cadence?:Cadence;
};
export type State = 'active'|'unconfirmed'|'recovered'|'archived';
export type Lifecycle = {
  freshness_ms?:number; cadence?:Cadence;
  state:State; observed_at:string|null; reason:string; checked_at:string|null; event_ids:string[];
};
export function decoded(x:unknown) {
  if (typeof x!=='string') return x;
  try {return JSON.parse(x);} catch {return null;}
}
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function ids(value:unknown):string[] {
  const a=decoded(value);
  return Array.isArray(a) && a.length<=20 && a.every(v=>typeof v==='string' && uuid.test(v))
    && new Set(a).size===a.length ? a : [];
}
type Row={status:string; observation?:unknown; resolved_at?:unknown; resolved_by_meta_id?:string|null; resolution_evidence?:unknown};
const timestamp=(v:unknown)=>v instanceof Date ? v.getTime() : typeof v==='string' ? Date.parse(v) : NaN;
export function lifecycle(f:Row,now=Date.now()):Lifecycle {
  const unknown = {state:'unconfirmed',observed_at:null,checked_at:null,event_ids:[]} as const;
  if (f.status==='resolved') {
    const data=decoded(f.resolution_evidence);
    const proof=ids(data?.event_ids);
    const at=timestamp(f.resolved_at);
    if (typeof data?.text==='string' && /^Auto-closed: evicted due to open findings cap\b/.test(data.text))
      return {state:'archived',reason:'Closed by an old capacity limit without recovery evidence.',
        observed_at:null,event_ids:[],checked_at:at<=now?new Date(at).toISOString():null};
    const corroboration=ids(data?.corroborating_event_ids);
    // Old model prose and references alone never certify restoration.
    const twoRuns=['systemd reported two completed runs of the same task.',
      'systemd reported two completed runs of the same unit in this window.'].includes(data?.text)
      && corroboration.some(id=>!proof.includes(id));
    if (proof.length && f.resolved_by_meta_id && at<=now && (twoRuns ||
      (data.verifier==='sender-operation-v1' && typeof data.text==='string' && data.text.trim()))) {
      return {state:'recovered',reason:'Recovery recorded with explicit event evidence.',observed_at:null,
        event_ids:[...proof,...ids(data.corroborating_event_ids)],checked_at:new Date(at).toISOString()};
    }
    return {...unknown,event_ids:[],reason:'Historical closure without sufficient recovery evidence.'};
  }
  const o=decoded(f.observation) as Observation | null;
  const checked=timestamp(o?.checked_at);
  if (o?.version!==1 || !Number.isFinite(checked) || checked>now)
    return {...unknown,event_ids:[],reason:'Awaiting event verification.'};
  const seen=timestamp(o.observed_at);
  const refs=ids(o.event_ids);
  const valid=(o.basis==='original'||o.basis==='repeat') && seen<=checked && refs.length>0;
  const cadence=valid?usableCadence(o.cadence,seen):undefined;
  const freshness=cadence?.fresh_ms??ACTIVE_MS;
  const timing=cadence
    ? 'Typical interval '+duration(cadence.period_ms)+' across '+cadence.observations+' observations. Fresh for '+duration(freshness)+'.'
    : 'Default freshness of 30 minutes. No stable recurrence verified.';
  const result={observed_at:valid?o.observed_at:null,checked_at:o.checked_at,event_ids:valid?refs:[],
    ...(valid?{freshness_ms:freshness,cadence}:{})};
  if (valid && now-seen<=freshness)
    return {...result,state:'active',reason:(o.basis==='repeat'?'Matching failure observed again. ':'Direct event evidence. ')+timing};
  const end=timestamp(o.window_end);
  const ageFrom=valid?seen:end;
  if (o.basis!=='pending' && o.basis!=='shared' && ageFrom<=checked && now-ageFrom>=ARCHIVE_MS)
    return {...result,state:'archived',reason:valid?'Last verified signal at least 7 days ago. Recovery unknown.':'Source window at least 7 days old. No verified recent signal or recovery.'};
  const reasons: Record<Observation['basis'],string>={
    original:'Confirmation expired. Recovery unknown. '+timing,
    repeat:'Confirmation expired. Recovery unknown. '+timing,
    missing:'Missing or expired source events. Recovery unknown.',
    excluded:'Evidence acknowledged, excluded or still awaiting assessment.',
    ambiguous:'No unambiguous adverse signal from the original producer.',
    external:'Local event history unavailable for this external source.',
    pending:'Awaiting event verification.',
    shared:'The same events support a more recent finding. No independent confirmation for this record.',
  };
  return {...result,state:'unconfirmed',reason:reasons[o.basis]??reasons.pending};
}
