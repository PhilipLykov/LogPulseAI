import { useEffect, useLayoutEffect, useState } from 'react';
import { ApiResponseError, fetchNormalRuleAudit, getStoredUser,
  type NormalBehaviorTemplate, type NormalRuleAudit, type NormalRuleFinding } from '../api';
import { canManageNormalRules, ruleTimestamp } from '../utils/normalBehavior';

export const auditFilters = {
  'All rules': () => true,
  'Review first': (r: NormalRuleFinding) => r.critical > 0 || r.paired > 0,
  'Critical changes': (r: NormalRuleFinding) => r.critical > 0,
  'Failures': (r: NormalRuleFinding) => r.failures > 0,
  'Recoveries': (r: NormalRuleFinding) => r.recoveries > 0,
  'After visible failure': (r: NormalRuleFinding) => r.paired > 0,
  'Starts or warnings': (r: NormalRuleFinding) => r.starts + r.warnings > 0,
  'Error or higher': (r: NormalRuleFinding) => r.high_level > 0,
  'Overlap': (r: NormalRuleFinding) => r.overlap > 0,
  'No matches': (r: NormalRuleFinding) => r.status === 'checked' && !r.matches,
};
export type AuditFilter = keyof typeof auditFilters;

type View = { error: 'denied' | 'changed' | 'unavailable' }
  | { report: NormalRuleAudit; byId: Map<string, NormalRuleFinding> };

function count(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}

// Every other Ignore rule affects the meaning of a visible failure and an overlap.
// Join the complete saved revision, never just the unchanged subset.
function snapshot(data: NormalRuleAudit, rules: NormalBehaviorTemplate[]): View {
  const unavailable = { error: 'unavailable' } as const;
  if (!data || !Array.isArray(data.rules)) return unavailable;
  const { scanned, completed, total, partial, unsupported, checked_at } = data;
  const from = ruleTimestamp(data.from), to = ruleTimestamp(data.to);
  if (to - from !== 86_400_000 || ![scanned, completed, total, partial, unsupported].every(count) ||
    completed > total || partial > completed || (checked_at === null ? completed > 0 : !Number.isFinite(ruleTimestamp(checked_at)))) {
    return unavailable;
  }
  const byId = new Map<string, NormalRuleFinding>();
  for (const r of data.rules) {
    if (!r || byId.has(r.id) || !['checked', 'retained', 'disabled', 'unsupported'].includes(r.status) ||
      !count(r.matches) || r.matches > scanned || r.paired > r.recoveries ||
      ![r.critical, r.failures, r.recoveries, r.paired, r.starts, r.warnings, r.overlap, r.high_level]
        .every(n => count(n) && n <= r.matches) ||
      (r.category !== null && typeof r.category !== 'string') ||
      (r.last_signal !== null && !(ruleTimestamp(r.last_signal) >= from && ruleTimestamp(r.last_signal) < to))) return unavailable;
    byId.set(r.id, r);
  }
  if (byId.size !== rules.length || rules.some(r => !r.version || byId.get(r.id)?.version !== r.version)) {
    return { error: 'changed' };
  }
  return { report: data, byId };
}

export function useRuleAudit(rules: NormalBehaviorTemplate[], enabled: boolean, busy: boolean,
  sessionCurrent: () => boolean, onAuthError: () => void) {
  const [result, setResult] = useState<{ rules: NormalBehaviorTemplate[]; view: View }>();
  const [filter, select] = useState<AuditFilter>('All rules');
  const [refreshId, setRefreshId] = useState(0);
  const current = enabled && sessionCurrent() && canManageNormalRules(getStoredUser());
  const view = current && result?.rules === rules ? result.view : undefined;

  useLayoutEffect(() => {
    if (!current || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    const valid = () => !signal.aborted && sessionCurrent() && canManageNormalRules(getStoredUser());
    if (valid()) fetchNormalRuleAudit(signal).then(data => {
      if (valid()) setResult({ rules, view: snapshot(data, rules) });
    }).catch(err => {
      if (!valid()) return;
      if (err instanceof ApiResponseError && err.status === 401) return onAuthError();
      setResult({ rules, view: { error: err instanceof ApiResponseError && err.status === 403 ? 'denied' : 'unavailable' } });
    });
    return () => controller.abort();
  }, [current, busy, rules, refreshId, sessionCurrent, onAuthError]);

  // Refresh the stored report only. Never start an Impact query or move a row under an editor.
  useEffect(() => {
    if (busy || !view || 'error' in view) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setRefreshId(i => i + 1);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [busy, view]);

  const report = view && 'report' in view ? view.report : undefined;
  const findings = view && 'report' in view && view.report.completed > 0 ? view.byId : undefined;
  const filtered = findings && filter !== 'All rules'
    ? rules.filter(r => auditFilters[filter](findings.get(r.id)!)) : rules;
  return {
    current, report, findings, filter, select, filtered,
    error: view && 'error' in view ? view.error : undefined,
    refresh() { setResult(undefined); setRefreshId(i => i + 1); },
  };
}
