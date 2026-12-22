import RuleCheckWorker from './ruleCheckWorker.ts?worker&inline';
import { useEffect, useState } from 'react';
import type { CurrentUser } from '../api';
import { hasPermission } from './permissions';

// Listing a rule exposes the example and the regex, which can be identical.
export function canManageNormalRules(user?: CurrentUser | null): boolean {
  return ['dashboard:view', 'events:view', 'events:acknowledge']
    .every(permission => hasPermission(user ?? null, permission));
}

// Only label a whole literal as exact. Older suggestions and hand-written
// expressions have no origin flag. Avoid guessing who broadened the rule.
export function isLiteralRule(pattern: string): boolean {
  const plain = pattern.replace(/\\[.*+?^${}()|[\]\\/rn]/g, '_');
  return plain.startsWith('^') && plain.endsWith('$') &&
    !/[.*+?^${}()|[\]\\]/.test(plain.slice(1,-1));
}

// A top-level empty branch, ^ or $ alone matches every input. Check the
// syntax without running the expression. Keep literal pipes, classes,
// optional subgroups and ^$ (only the empty string) distinct.
function emptyRuleBranch(pattern: string): boolean {
  if (!pattern.includes('|')) return pattern === '^' || pattern === '$';
  let start = 0, depth = 0, inClass = false;
  const unconditional = (end: number) => end === start ||
    (end === start + 1 && (pattern[start] === '^' || pattern[start] === '$'));
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') inClass = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === '|' && depth === 0) {
      if (unconditional(i)) return true;
      start = i + 1;
    }
  }
  return start > 0 && unconditional(pattern.length);
}

export function emptyAlternativeField(message: string, host?: string | null, program?: string | null) {
  if (emptyRuleBranch(message)) return 'Message';
  if (host && emptyRuleBranch(host)) return 'Host';
  if (program && emptyRuleBranch(program)) return 'Program';
}

// This is an operator warning, not a new exception to the suppression policy.
// Never run a history query just to save or enable a rule.
export function confirmRuleRisk(scope: string, errors: number, severity?: string | null) {
  const risk: string[] = [];
  if (/^(critical|crit|alert|emergency|emerg|panic|fatal)$/i.test(severity?.trim() ?? '')) {
    risk.push('The selected event is critical or higher.');
  }
  if (errors > 0) {
    risk.push('The history sample matched ' + errors + (errors === 1 ? ' event' : ' events') + ' at error severity or higher.');
  }
  if (!risk.length) return true;
  return window.confirm('Exclude matching events on ' + scope + ' from AI scoring and analysis?\n\n' +
    risk.join('\n') + '\nThis rule applies at every severity level. Critical events can also be hidden.');
}

type RuleResult = { invalid?: string; unsafe?: string; mismatch?: string; pending?: boolean; unavailable?: boolean };

// Fast path for anchored literals only. Never execute a free-form pattern
// against event text in a render, even when a stored rule came from the API.
export function sampleMatches(pattern: string, sample: string): boolean | undefined {
  if (pattern.length > 4000 || !isLiteralRule(pattern)) return undefined;
  return new RegExp(pattern, 'i').test(sample);
}

export function useRuleCheck(
  message: string, host: string, program: string,
  sample?: string, sampleHost?: string | null, sampleProgram?: string | null,
): RuleResult {
  const [last, setLast] = useState<{ key: string; result: RuleResult }>();
  const fields: [string, string, string | undefined][] = [['Message', message, sample]];
  if (host.trim()) fields.push(['Host', host, sampleHost === null ? '' : sampleHost]);
  if (program.trim()) fields.push(['Program', program, sampleProgram === null ? '' : sampleProgram]);
  const invalid = fields.find(([, p]) => !p.trim() || p.length > 4000)?.[0];
  const unsafe = invalid ? undefined : emptyAlternativeField(message, host, program);
  const mismatch = !invalid && fields.find(([, p, s]) => s !== undefined && sampleMatches(p, s) === false)?.[0];
  const key = !invalid && !unsafe && !mismatch && sample !== undefined && fields.some(([, p]) => !isLiteralRule(p))
    ? JSON.stringify(fields) : '';
  useEffect(() => {
    if (!key) return;
    let worker: Worker | undefined;
    let deadline: number | undefined;
    let active = true;
    const finish = (result: RuleResult) => {
      if (!active) return;
      active = false;
      clearTimeout(deadline);
      worker?.terminate();
      setLast({ key, result });
    };
    const timer = window.setTimeout(() => {
      try {
        worker = new RuleCheckWorker();
        worker.onmessage = e => finish(e.data);
        worker.onerror = () => finish({ unavailable: true });
        deadline = window.setTimeout(() => finish({ unavailable: true }), 900);
        worker.postMessage(JSON.parse(key));
      } catch {
        finish({ unavailable: true });
      }
    }, 150);
    return () => { active = false; clearTimeout(timer); clearTimeout(deadline); worker?.terminate(); };
  }, [key]);
  if (invalid) return { invalid };
  if (unsafe) return { unsafe };
  if (mismatch) return { mismatch };
  return !key ? {} : last?.key === key ? last.result : { pending: true };
}

export function checkLabel(check: RuleResult, editing = false) {
  if (check.invalid) return check.invalid + ' pattern is invalid. Use a valid expression of up to 4,000 characters.';
  if (check.unsafe) return check.unsafe + ' pattern has an empty alternative or a lone anchor. This matches every value. Add the missing expression or use \\| for a literal pipe.';
  if (check.mismatch) return check.mismatch + ' does not match the original example.';
  if (check.pending) return 'Checking expression…';
  if (check.unavailable) return 'Local check unavailable. The server checks the rule on save.';
  return editing ? 'Message matches the original example. Host and program examples may be unavailable.'
    : 'Matches this example. The server checks the rule on save.';
}

// Date.parse normalizes some invalid calendar dates and assumes local time
// when the offset is missing. Accept only UTC ISO timestamps from the API.
export function ruleTimestamp(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return NaN;
  const millis = Date.parse(value);
  const iso = value.length === 20 ? value.slice(0, -1) + '.000Z' : value;
  return Number.isFinite(millis) && new Date(millis).toISOString() === iso ? millis : NaN;
}
