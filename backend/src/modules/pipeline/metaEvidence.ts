import type { WindowEvidence } from '../../services/EventSource.js';
import { CRITERIA, type CriterionSlug } from '../../types/index.js';
import type { MetaAnalysisResult } from '../llm/adapter.js';
import { failedUnitName, isGatewayFailure, observedOutcome } from './outcomePolicy.js';
import { readOmfwd, sameForwardIssue } from './omfwd.js';

export type Example = WindowEvidence['examples'][number];

/** Sample only rows O2 would discard. Keep a real representative with its
 * own count and times. A shared sender does not imply one incident. */
export function zeroErrorWitnesses(rows: Example[], skipped: string[] = []): Example[] {
  const levels = ['emergency','alert','critical','error'];
  const excluded = new Set(skipped.map(s => s.toLowerCase()));
  const bySender = new Map<string, {row: Example; rank: number; at: string}>();
  for (const row of rows) {
    const level = row.severity?.toLowerCase() ?? '';
    const rank = levels.indexOf(level);
    if (rank < 0 || excluded.has(level) || row.acknowledged) continue;
    const key = JSON.stringify([row.originIndex ?? row.host, row.program]);
    const at = row.lastTimestamp ?? row.timestamp ?? '';
    const prior = bySender.get(key);
    if (!prior || rank < prior.rank || (rank === prior.rank && at > prior.at)) {
      bySender.set(key, {row, rank, at});
    }
  }
  return [...bySender.values()].sort((a,b) => a.rank - b.rank || b.at.localeCompare(a.at))
    .slice(0,3).map(item => item.row);
}

export function selected(refs: number[] | undefined, examples: Example[]): Example[] {
  if (!refs?.length || refs.some(i => !Number.isSafeInteger(i) || !examples[i-1] || examples[i-1].acknowledged)) return [];
  return [...new Set(refs)].slice(0, 20).map(i => examples[i-1]);
}

function strongest(examples: Example[]): CriterionSlug | undefined {
  const ranked = CRITERIA.map(c => ({ slug: c.slug,
    value: Math.max(0, ...examples.map(e => e.scores[c.slug] ?? 0)) })).sort((a,b) => b.value-a.value);
  if (ranked[0].value > ranked[1].value) return ranked[0].slug;
}

/** Choose actual witnesses. Do not parse numbers from free text (PID, references
 * to an earlier incident, etc.) or accept identifiers supplied by the model. */
export function evidenceIds(examples: Example[], refs?: number[]): string[] {
  const ids = new Set(selected(refs, examples).map(r => r.id));
  const eligible = examples.filter(e => !e.acknowledged);
  for (const {slug} of CRITERIA) {
    let best: Example | undefined;
    for (const e of eligible) {
      if (e.scores[slug] > (best?.scores[slug] ?? 0)) best = e;
    }
    if (best) ids.add(best.id);
  }
  if (!ids.size && eligible.length) ids.add(eligible[0].id);
  return [...ids].slice(0, 26);
}

export function groundReport(result: MetaAnalysisResult, examples: Example[], custom = false, guardUnits = false,
                             guardForward = false) {
  const conflicts = new Set<string>();
  result.key_event_ids = evidenceIds(examples, result.key_event_refs);
  result.findings = result.findings.flatMap(f => {
    if (typeof f.text !== 'string' || !f.text.trim()) return [];
    const rows = selected(f.event_refs, examples);
    if (!rows.length) return custom ? [{ ...f, event_refs: [] as number[] }] : [];
    const dominant = strongest(rows);
    let criterion = f.criterion ?? dominant;
    if (guardForward && !custom && (!criterion || criterion === 'compliance_audit')) {
      const first = readOmfwd(rows[0]);
      if (first?.state === 'suspended' && sameForwardIssue(f.text, first.action)
          && rows[0].host && rows[0].host !== '-' && new Set(f.event_refs).size === rows.length
          && rows.every(r => {
            const status = readOmfwd(r);
            return r.host === rows[0].host && status?.state === 'suspended' && status.action === first.action;
          })) criterion = 'operational_risk';
    }
    // Repeating an old failure as a new finding otherwise refreshes or
    // escalates it via text dedup, bypassing the still-active guard. Keep
    // mixed or unfamiliar signals. Only reject unambiguous success-only refs.
    if (guardUnits && !custom && (!criterion || criterion === 'operational_risk')
        && /\b(?:fail(?:ed|s|ing|ures?)?|unable to start|could not start)\b/i.test(f.text)) {
      const names = new Set(f.text.match(serviceId) ?? []);
      if (names.size === 1 && rows.every(r => systemdEmitter(r) && (recoveryTarget(r)?.endsWith('.service')
          || (permitted.test(r.severity ?? '') &&
            /^[\w@.\\:-]+\.service: Deactivated successfully\.$/.test(strip(r.message)))))) {
        conflicts.add([...names][0]);
        return [];
      }
    }
    // Correct single-outcome contradictions. Do not overwrite contextual
    // inferences for mixed evidence or installations with custom guidelines.
    if (!custom && dominant && rows.every(r => {
      const outcome = observedOutcome(r.message, r.program ?? null);
      return outcome && outcome[dominant] > 0 && (!criterion || !outcome[criterion as CriterionSlug]);
    })) criterion = dominant;
    return [{ ...f, criterion, event_refs: f.event_refs! }];
  });
  result.findingsFlat = result.findings.map(f => f.text);
  if (!custom) {
    result.stillActiveFindingIndices = result.stillActiveFindingIndices.filter(i =>
      result.activeEvidence?.some(e => e.index === i && selected(e.event_refs, examples).length > 0));
  }
  return conflicts;
}

const positive = /\b(?:restored|recovered|healthy|resumed|started|finished|reconnected|resolved|back online|link up|changed state to up)\b/i;
const negative = /\b(?:no|not|never|without|unresolved|unhealthy|fail(?:ed|ure|ing)?|error|refused|denied|down|lost|unavailable|unreachable|suspended|timeout|persist\w*|ongoing|still|continu\w*|previous\w*|simulat\w*|test|dry.run)\b/i;
const permitted = /^(?:info(?:rmational)?|notice|debug|normal)$/i;
export function possibleRecovery(e: Example): boolean {
  return !e.acknowledged && permitted.test(e.severity ?? '') && positive.test(e.message) && !negative.test(e.message);
}
const strip = (s: string) => s.trim().replace(/^- - /,'').replace(/^systemd(?:\[\d+\])?: /,'');
const serviceId = /[\w@.\\:-]+\.service\b/gi;
// Alternate manager encodings can contradict a proposed recovery. Never use
// them as proof of success or treat a program quoting systemd as PID 1.
export function systemdEmitter(r:{program?:string|null;message:string}) {
  return r.program==='systemd' || /^systemd\[[1-9]\d{0,9}\]$/.test(r.program ?? '')
    || ((!r.program || r.program==='-') && /^(?:- - )?systemd\[[1-9]\d{0,9}\]: /.test(r.message));
}
export function recoveryTarget(e: Example) {
  if (!possibleRecovery(e)) return;
  const msg = strip(e.message);
  const forward = readOmfwd(e, true);
  return /^(?:Started|Finished) ([\w@.\\:-]+\.service)(?: - [^\n]+)?\.?$/.exec(msg)?.[1]
    ?? (forward?.state === 'resumed' ? forward.action : undefined);
}
const actionId = /\baction '[^']+-builtin:omfwd'/i;

/** The same unit name can run a different job after a configuration change.
 * Match the previous start request, not only the current successful cycles. */
export function sameUnitTask(unit: string, proof: Example, prior: Array<{program?: string; message: string}>) {
  const task = strip(proof.message).replace(/^(?:Started|Finished) /, '');
  const starts = prior.filter(r => r.program === 'systemd' && strip(r.message).startsWith('Failed to start '));
  return recoveryTarget(proof) === unit && starts.length > 0 &&
    starts.every(r => strip(r.message) === 'Failed to start ' + task);
}

// The progress line may use a literal or typographic ellipsis. Keep the
// rest of the job description intact, including the unit instance.
export function matchingStart(finished: string, message: string) {
  const start = strip(finished).replace(/^Finished /,'Starting ');
  const line = strip(message);
  return line === start || (start.endsWith('.') &&
    (line === start.slice(0,-1)+'...' || line === start.slice(0,-1)+'…'));
}

/** The model cites a representative, not every member of the template. Verify
 * the cited manager transition and inspect the raw tail for contradictions,
 * including ACKs, late arrivals and exits such as 203/EXEC without "failure". */
export function supportsUnitRecovery(unit: string, explanation: string, proofs: Example[],
    prior: Array<{program?: string; message: string; scored_at: unknown}>,
    tail: Array<{id: string; program: string|null; message: string; severity: string; acknowledged_at: unknown; scored_at: unknown; at: string}>,
    recurring: boolean): false | { corroboration?: string; text: string } {
  let corroboration: string | undefined;
  if ((explanation.match(serviceId) ?? []).some(name => name !== unit)
      || !proofs.length || !prior.length
      || prior.some(r => !r.scored_at || r.program !== 'systemd' || failedUnitName(r.message) !== unit)) return false;
  for (const p of proofs) {
    if (!sameUnitTask(unit,p,prior)) return false;
    const completed = tail.filter(r => r.program==='systemd' && r.message === p.message && r.severity === p.severity &&
      r.acknowledged_at == null && r.scored_at);
    const cited = completed.find(r => r.id === p.id);
    if (!cited) return false;
    // A proposal for a recurring one-shot job must not turn one run (or
    // duplicate deliveries of it) into evidence that the recurrence ended.
    if (recurring) {
      if (!strip(p.message).startsWith('Finished ') || p.count < 2) return false;
      const latest = completed.reduce((a,b) => Date.parse(a.at) > Date.parse(b.at) ? a : b);
      if (cited.id===latest.id || !tail.some(r => r.program==='systemd' && r.acknowledged_at == null && r.scored_at && r.severity === 'info' &&
          matchingStart(p.message,r.message) && Date.parse(cited.at) < Date.parse(r.at) &&
          Date.parse(r.at) < Date.parse(latest.at))) return false;
      corroboration = latest.id;
    }
  }
  if (tail.some(r => {
    if (!systemdEmitter(r)) return false;
    const msg = strip(r.message);
    if (!(msg.match(serviceId) ?? []).some(name => name === unit)) return false;
    if (negative.test(msg)) return true;
    return msg.startsWith(unit + ': ') && (
      /: (?:Main|Control) process exited,/.test(msg) && !/, code=exited, status=0(?:\/SUCCESS)?\.?$/.test(msg)
      || /: (?:Scheduled restart job,|Start request repeated too quickly\b|(?:start|stop|reload|restart) operation timed out\b|.*\bOOM killer\b)/i.test(msg));
  })) return false;
  const completed = proofs.some(p=>strip(p.message).startsWith('Finished '));
  return { corroboration, text: corroboration ? 'systemd reported two completed runs of the same task.'
    : completed ? 'systemd reported a completed run of the same task.'
    : 'systemd reported the same unit started.' };
}

/** Positive transition of the same concrete resource, after the actual problem.
 * Deliberately abstains for untyped successes, telemetry, mixed proofs or
 * truncated samples. A user session cannot fix a database login failure. */
export function provesRecovery(problem: string, explanation: string, proofs: Example[],
                               examples: Example[], total: number,
                               prior: Array<{host?: string; message: string; program?:string; severity?:string; scored_at?:unknown}>) {
  if (!proofs.length || !explanation || negative.test(explanation) || !prior.length
    || examples.reduce((sum,e) => sum + (e.acknowledged ? 0 : e.count), 0) !== total) return false;
  const hosts = new Set(prior.map(r => r.host));
  if (hosts.size !== 1 || !prior[0].host || prior[0].host === '-') return false;
  const units = new Set(prior.flatMap(r => {
    const msg = strip(r.message);
    return /^(?:Failed to start |[\w@.\\:-]+\.service: (?:Main process exited,|Failed with result ))/.test(msg)
      ? msg.match(serviceId) ?? [] : [];
  }));
  if ((problem.match(serviceId) ?? []).some(x => !units.has(x))) return false;
  const actions = new Set(prior.flatMap(r => / suspended\b/.test(r.message) ? r.message.match(actionId)?.[0] ?? [] : []));
  if (units.size + actions.size !== 1) return false;
  const resource = [...units, ...actions][0];
  if (actions.size) {
    // A forwarding resume says nothing about a disk error or an access
    // violation in the same report. Authenticate the entire original set.
    const action = resource.slice("action '".length,-1);
    const named = (problem+' '+explanation).match(/[\w.-]+-builtin:omfwd\b/gi) ?? [];
    // Require an explicit reference, or a forwarding-only description with
    // the action established by all of the original suspension records.
    if (!sameForwardIssue(problem, resource) || named.some(x=>x!==action)
        || prior.some(r => {
          const state = readOmfwd(r, true);
          return !r.scored_at || state?.action !== resource || state.state !== 'suspended';
        }) || proofs.some(r => recoveryTarget(r) !== resource)) return false;
  }
  return proofs.every(e => {
    if (recoveryTarget(e) !== resource || !e.timestamp || e.host !== prior[0].host) return false;
    const msg = strip(e.message);
    if (units.size) {
      const m = /^(Started|Finished) ([\w@.\\:-]+\.service)(?: - [^\n]+)?\.?$/.exec(msg);
      if (!m || m[2] !== resource) return false;
      if (m[1] === 'Started' && !prior.some(p => strip(p.message).startsWith('Failed to start ' + resource))) return false;
    }
    return !examples.some(x => !x.acknowledged && x.host === e.host
      && x.message.includes(resource) && negative.test(x.message)
      && (!x.lastTimestamp || Date.parse(x.lastTimestamp) >= Date.parse(e.timestamp!)));
  });
}

// Only complete historical windows qualify. Counts refer to template matches,
// never distinct hosts, outages, or affected users. No historical alert lifecycle.
export function archiveDigest(data: WindowEvidence) {
  const rows = data.examples.filter(e => !e.acknowledged);
  if (!data.active || data.pending || data.confirmedPortSecurity ||
      rows.reduce((sum,r) => sum + r.count, 0) !== data.active ||
      CRITERIA.some(c => !(data.maxima[c.slug] >= 0 && data.maxima[c.slug] <= 0.65))) return;
  const peaks = CRITERIA.filter(c => data.maxima[c.slug] > 0)
    .sort((a,b) => data.maxima[b.slug] - data.maxima[a.slug]);
  if (!peaks.length) return;
  const max = data.maxima[peaks[0].slug];
  const axis = peaks.map(c => c.slug + ' ' + Number(data.maxima[c.slug].toFixed(3))).join(', ');
  let detail = '';
  // High-volume server responses, with no additional diagnostic or security data.
  if (data.active >= 3 && max <= 0.65 && data.maxima.it_security < 0.3 &&
      rows.every(r => r.severity === 'error' && isGatewayFailure(r.message))) {
    detail = 'All records report gateway HTTP 5xx responses. The cause and scope are unknown. ';
  } else if (max <= 0.25 && rows.every(r => r.severity === 'warning' &&
      /^(?:- - )?offering lease (?:\d{1,3}\.){3}\d{1,3} for (?:[\da-f]{2}:){5}[\da-f]{2} without success\.?$/i.test(r.message))) {
    detail = 'All records report unsuccessful DHCP lease offers. Client availability is unknown. ';
  } else {
    if (!data.allRoutineLevels || max > 0.25) return;
    let resets = 0;
    for (const r of rows) {
      if (/^[^\r\n]{1,180}\bLOG:\s+could not receive data from client: Connection reset by peer\.?$/.test(r.message)) {
        resets += r.count;
        continue;
      }
      // Preserve completed units only as routine context, never as proof of resolution here.
      if (/^(?:- - )?Finished [\w@.\\:-]+\.service(?: - [^\r\n]{1,240})?\.?$/.test(r.message)
          && !negative.test(r.message)) continue;
      if (negative.test(r.message) || possibleRecovery(r) || observedOutcome(r.message, r.program ?? null)?.operational_risk) return;
    }
    if (resets) detail = resets + ' client connection reset records. Server failure cannot be inferred. ';
  }
  return {
    summary: 'Historical aggregate. ' + data.active + ' events in ' + rows.length +
      ' groups. ' + detail + 'Peak event scores by criterion — ' + axis + '. No contextual inference.',
    ids: evidenceIds(rows),
  };
}
