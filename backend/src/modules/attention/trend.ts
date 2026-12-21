import {balance} from './modules.js';
import { createHash } from 'node:crypto';
import type { Fact, Incident } from './incidents.js';
import { measuredReturn, operationalImpact } from '../ingest/operationalImpact.js';

/**
 * Caller reads eligible rows from [window start - 1 hour, window end) and
 * keeps only derived facts in the current half-open window before reduction.
 * SQL prefilter (alias e), in addition to source ownership and exclusions:
 *   e.log_source_id IS NOT NULL AND e.program IS NOT NULL AND left(e.message,1)='{'
 *   AND octet_length(e.message)<=1024 AND (strpos(e.message,'"available_bytes"')>0
 *   OR strpos(e.message,'"available_inodes"')>0)
 * These facts are ephemeral. Never store them as new events or LLM inputs.
 */
const hour = 3600000, spacing = 30000;
const units = ['bytes','inodes','units'] as const;
const placeholder = /^(?:-|unknown|localhost|0\.0\.0\.0|::|null|none|undefined)$/i;
const field = /^(?:available|total)_(?:bytes|inodes)$/;
const sender = /^[A-Za-z][A-Za-z0-9_.@-]{0,127}(?:\[[1-9][0-9]{0,9}\])?$/;
const nonLive = /(?:^|[_.@-])(?:replay|example|demo|test|mock|simulation|simulator|dry-run|unknown)(?:[_.@-]|\[|$)/i;
type RawReading = {resource:string; response_seconds:number}
  & Partial<Record<'available_bytes'|'available_inodes'|'total_bytes'|'total_inodes'|'available_units'|'total_units',number>>;
const name = /^[a-zA-Z0-9/][a-zA-Z0-9_.:/-]{0,119}$/;
const natural = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n>=0;
type Point = { fact:Fact; at:number; available:number; total:number; budget:number };
type Series = { resource:string; points:Point[]; previous?:Incident };

// Strict flat numeric measurements, never summaries, ambiguous duplicates,
// partial unit pairs, annotations, dry runs or quoted/replayed telemetry.
function sample(raw:string) {
  if (raw.length>1024 || /"\s*:\s*-?\d+[eE.]/.test(raw) || !raw.startsWith('{') || raw.includes('\\') ||
      !raw.includes('"available_') || !raw.includes('"resource"')) return;
  let row;
  try { row=JSON.parse(raw); } catch { return; }
  if (typeof row.resource!=='string' || !name.test(row.resource) || placeholder.test(row.resource) ||
      !natural(row.response_seconds) || !row.response_seconds || row.response_seconds>=1e15) return;
  const keys=Object.keys(row);
  if ((keys.length!==4 && keys.length!==6) || raw.split(',').length!==keys.length ||
      keys.some(k=>k!=='resource' && k!=='response_seconds' && !field.test(k))) return;
  for (const unit of units) {
    const v=row['available_'+unit], total=row['total_'+unit];
    if (v===undefined && total===undefined) continue;
    if (!natural(v) || !natural(total) || total===0 || v>total) return;
  }
  return row as RawReading;
}

function derive(series:Series, points:Point[]): Fact | undefined {
  const {resource,previous}=series;
  const {fact,at,available,budget}=points[points.length-1];
  const base={...fact,axis:3,template_id:undefined,high_axes:undefined};
  // Zero is important even without a usable slope. Do not invent a rate or
  // infer a failed write. Stable text gives one review per sender and unit.
  if (!available) return {...base,score:0.7,message:JSON.stringify({resource,available:0})};
  if (points.length<4 || at-points[0].at>hour || new Set(points.map(p=>p.fact.id)).size!==4) return;
  const rates=points.slice(1).map((p,i)=>(points[i].available-p.available)*1000/(p.at-points[i].at))
    .sort((a,b)=>a-b);
  const [slow,median,fast]=rates;
  // Three independent periods must agree. Stay silent when the deadline
  // sits inside the observed range. Use a 25% margin before closing a risk.
  if (slow<=0 || fast>slow*2) return;
  const danger=available<=slow*budget;
  if (!danger && (!previous || !(points[0].at>+new Date(previous.last_seen)) || available<fast*budget*1.25)) return;
  // Preserve sub-unit rates (e.g. one inode per minute) with a common
  // multiplier. Round towards uncertainty. Reject overflow or a sign flip.
  const scale=Math.min(Math.ceil(100/median),Math.floor((1e15-1)/Math.max(available,median)));
  if (!scale) return;
  const rate=danger ? Math.floor(median*scale) : Math.ceil(median*scale);
  if (!rate) return;
  const message=JSON.stringify({resource, remaining_units:available*scale,
    consumption_per_second:rate, response_seconds:budget});
  if (danger) {
    const impact=operationalImpact(message,fact.program);
    if (impact?.kind==='capacity_deadline') return {...base,score:impact.score,message};
  } else if (measuredReturn(message,fact.program)) return {...base,score:0,message};
}

export function trendFacts(rows: Fact[], previous: Incident[], customUnits=false): Fact[] {
  const open=new Map(previous.filter(i=>i.kind==='capacity_deadline' && i.state!=='resolved')
    .map(i=>[i.incident_key,i]));
  const groups=new Map<string,Series>();
  for (const f of rows) {
    const at=+new Date(f.timestamp);
    if (!Number.isFinite(at) || !f.id || !f.system_id || !f.log_source_id || !f.program ||
        !sender.test(f.program) || nonLive.test(f.program) ||
        ![f.host,f.source_ip,f.service].some(v=>v && !placeholder.test(v))) continue;
    const row:RawReading|undefined=sample(f.message) ?? (customUnits ? balance(f.message) : undefined);
    if (!row) continue;
    for (const unit of units) {
      const available=row[`available_${unit}`], total=row[`total_${unit}`];
      if (available===undefined || total===undefined) continue;
      const resource=unit+':'+row.resource;
      // Match the exact incident identity. A PID change is not a new service.
      const key=JSON.stringify([f.system_id,f.log_source_id,f.connector_id,f.service,f.host,f.source_ip,
        f.program.replace(/\[\d+\]$/,''),'capacity_deadline',resource]);
      let series=groups.get(key);
      if (!series) {
        const prior=open.size ? open.get(createHash('sha256').update(key).digest('hex')) : undefined;
        series={resource,points:[],previous:prior?.resource===resource && prior.system_id===f.system_id ? prior : undefined};
        groups.set(key,series);
      }
      series.points.push({fact:f,at,available,total,budget:row.response_seconds});
    }
  }
  const out:Fact[]=[];
  for (const series of groups.values()) {
    const points=series.points.sort((a,b)=>a.at-b.at);
    const recent:Point[]=[];
    let prev:Point|undefined;
    for (let i=0;i<points.length;i++) {
      const p=points[i];
      let conflict=false;
      while (points[i+1]?.at===p.at) {
        const duplicate=points[++i];
        if (duplicate.available!==p.available || duplicate.total!==p.total || duplicate.budget!==p.budget) conflict=true;
      }
      if (conflict) { recent.length=0; prev=undefined; continue; }
      if (prev && (prev.total!==p.total || prev.budget!==p.budget || prev.available<p.available)) recent.length=0;
      prev=p;
      if (p.available && recent.length && p.at-recent[recent.length-1].at<spacing) continue;
      recent.push(p);
      if (recent.length>4) recent.shift();
      const derived=derive(series,recent);
      if (derived) out.push(derived);
    }
  }
  return out.sort((a,b)=>+new Date(a.timestamp)-+new Date(b.timestamp));
}
