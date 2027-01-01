import {failure} from '../attention/pressure.js';
import { observedOutcome } from './outcomePolicy.js';
import { undecodableOutput } from './outputQuality.js';

type Candidate = { message?: string; program?: string | null; severity?: string | null };
type Rank = 0 | 1 | 2;
// Only affects the next turn. Never supplies a score, state change or alert.
const contrary = /\b(?:simulat(?:e[ds]?|ion)|example|dry[ -]run|test mode|historical|previously|false alarm|no longer|(?:no|zero|without)\s+(?:\w+ ){0,2}(?:errors?|failures?|loss|outage|violations?)|(?:errors?|failures?)[=: ]+0\b|(?:issue |incident )?(?:resolved|cleared|recovered|restored)|recovery (?:complete|succeeded)|back to normal)\b/i;
const impact = /\b(?:data (?:loss detected|lost|corrupt(?:ed|ion))|corruption detected|out of memory|out of space|no space left|read.only file system|quorum lost|lost quorum|all (?:replicas|nodes|backends|workers) (?:down|failed|unavailable)|(?:service|cluster|volume|storage|database) (?:is )?(?:down|unavailable|offline)|(?:security|access) (?:breach|violation)|unauthorized access (?:detected|granted)|privilege escalation detected|ransomware detected|kernel panic|fatal error)\b|(?:потеря данных|обнаружена порча|место закончилось|нет места на устройстве|сервис недоступен|несанкционированный доступ)/iu;
const cleanRun = /^(?:test run successful[.!]?|(?:failed\s*[:=]\s*0\s*[,|;]\s*passed\s*[:=]\s*[1-9]\d*|passed\s*[:=]\s*[1-9]\d*\s*[,|;]\s*failed\s*[:=]\s*0)[.]?)$/i;
const outcomeHint = /fail|violation|deadline|unavailable|exhaust|capacity|remaining|available|free|timeout/i;
export function reviewPriority(event?: Candidate): Rank {
  if (!event) return 0;
  const text = typeof event.message === 'string' ? event.message : '';
  const f=failure(text,event.program);
  if(f&&f.kind!=='upstream')return 2;
  const level = typeof event.severity === 'string' ? event.severity.toLowerCase() : undefined;
  const urgent = level === 'emergency' || level === 'alert' || level === 'critical';
  // Bound work per row, including data from external connectors.
  const head = text.slice(0, 4096);
  // Most low-level fragments contain no candidate evidence. Check these
  // same two predicates before running full Unicode and counterevidence scans.
  const harm = !urgent && impact.test(head);
  const hint = !urgent && !harm && level !== 'error' && text.length <= 4096 && outcomeHint.test(head);
  if (!urgent && !harm && !hint && level !== 'error') return 0;
  if (undecodableOutput(head)) return 0;
  if (!contrary.test(head) && !/\b(?:not|no|without)\s+(?:a |any )?(?:data |service |security )?(?:loss|unavailable|corruption|breach|violation)\b/i.test(head)) {
    if (urgent || harm) return 2;
    if (level === 'error') return text.length <= 256 && cleanRun.test(text.trim()) ? 0 : 1;
    if (hint) {
      const outcome = observedOutcome(text, event.program);
      if (outcome && Object.values(outcome).some(n => n >= 0.7)) return 2;
    }
  }
  return 0;
}

// Within each age lane keep at least half the turns in original order.
// A retry, group member or a second severe event cannot duplicate a turn.
export function prioritizeGroups<T extends { eventIds: string[] }>(
  rows: T[], priority: (id: string) => Rank,
): T[] {
  if (rows.length < 2) return rows;
  const severe: number[] = [], errors: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    let best = 0;
    for (const id of rows[i].eventIds) {
      best = Math.max(best, priority(id));
      if (best === 2) break;
    }
    if (best === 2) severe.push(i);
    else if (best === 1) errors.push(i);
  }
  if (!severe.length && !errors.length) return rows;
  const promoted = severe.concat(errors);
  const taken = new Uint8Array(rows.length);
  const result: T[] = [];
  let next = 0, first = 0;
  while (result.length < rows.length) {
    while (taken[promoted[next]]) next++;
    while (taken[first]) first++;
    const index = result.length % 2 === 0 && next < promoted.length ? promoted[next++] : first++;
    result.push(rows[index]);
    taken[index] = 1;
  }
  return result;
}
