import { useLayoutEffect, useRef, useState } from 'react';
import { ApiResponseError, fetchNormalRuleImpact, getStoredUser, type NormalRuleImpact, type NormalRuleMask } from '../api';
import { canManageNormalRules } from '../utils/normalBehavior';

interface Props {
  mask: NormalRuleMask;
  scope: string;
  context: readonly unknown[];
  disabled: boolean;
  sessionCurrent: () => boolean;
  onAuthError: () => void;
  selected?: boolean;
  onSelect?: () => void;
  errorCount?: { current: number };
}

type Result = { data: NormalRuleImpact } | { error: string } | 'loading';

// Date.parse normalizes some invalid calendar dates and assumes local time
// when the offset is missing. Accept only UTC ISO timestamps from the API.
function stamp(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return NaN;
  const millis = Date.parse(value);
  const iso = value.length === 20 ? value.slice(0, -1) + '.000Z' : value;
  return Number.isFinite(millis) && new Date(millis).toISOString() === iso ? millis : NaN;
}

function valid(data: NormalRuleImpact, singleSystem: boolean) {
  if (!data || typeof data !== 'object') return false;
  const from = stamp(data.from), to = stamp(data.to);
  const { examined, matched, error_plus: errors, systems, truncated, external } = data;
  if (to - from !== 86_400_000 || typeof truncated !== 'boolean' || typeof external !== 'boolean' ||
    ![examined, matched, errors, systems].every(n => Number.isSafeInteger(n) && n >= 0) ||
    examined > 2000 || (truncated && examined !== 2000) || matched > examined || errors > matched ||
    systems > matched || (matched > 0 && systems === 0) || (singleSystem && systems > 1)) return false;
  if (data.oldest === undefined) return true;
  const oldest = stamp(data.oldest);
  return truncated && oldest >= from && oldest < to;
}

function depth(ms: number) {
  if (ms < 1000) return ms + ' ms';
  if (ms < 600_000) return ms / 1000 + (ms === 1000 ? ' second' : ' seconds');
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  return (hours ? hours + 'h ' : '') + minutes + 'm ' + (ms % 60_000) / 1000 + 's';
}

function failure(err: unknown) {
  if (err instanceof ApiResponseError) {
    if (err.status === 422) {
      if (err.code === 'impact_size_limit') return 'An event exceeds the size limit for a history check. No counts are available.';
      if (err.code === 'external_source') return 'Elasticsearch history is unavailable. Only PostgreSQL events can be checked.';
      return 'This sample could not be checked. No counts are available.';
    }
    if (err.status === 404) return 'History checks are unavailable for this rule.';
    if (err.status === 403) return 'You do not have permission to check this history.';
    if (err.status === 400) return 'Check the rule patterns and system selection.';
    if (err.status === 429) return 'Too many history checks. Wait before trying again.';
    if (err.status === 503) return 'The history check is busy or timed out. Try again shortly.';
  }
  return 'Could not check history. No rules were changed.';
}

function Summary({ data, scope }: { data: NormalRuleImpact; scope: string }) {
  const { examined, matched, error_plus: errors, systems } = data;
  const oldest = data.oldest ? stamp(data.oldest) : undefined;
  const period = new Intl.DateTimeFormat(undefined, {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatRange(oldest ?? stamp(data.from), stamp(data.to));
  return <>
    <strong>{scope}</strong> · Requested 24 hours by event time<br />
    {data.truncated && oldest === undefined ? 'Sample start unavailable' : <>{period} (local time)</>}<br />
    {examined === 0 ? <strong>No PostgreSQL events in this period.</strong> : (
      <>
        <strong style={{ color: 'var(--text)' }}>{matched} of {examined} matched</strong> · {systems} {systems === 1 ? 'system' : 'systems'} ·{' '}
        <strong style={{ color: errors ? 'var(--yellow)' : undefined }}>{errors} at error severity or higher</strong>
        {data.truncated && <div style={{ color: 'var(--yellow)' }}>
          Only the newest {examined} events were checked.
          {oldest !== undefined && <> The sample reaches back <strong>{depth(stamp(data.to) - oldest)}</strong> of 24 hours.</>}
        </div>}
      </>
    )}
    {data.external && <div><strong>Elasticsearch events are excluded.</strong></div>}
    {errors === 0 && <div style={{ color: 'var(--yellow)' }}>This sample does not prove the rule is safe. Other events may match.</div>}
    <div>Preview only · PostgreSQL, including suppressed events. Regex results may differ from JavaScript and do not predict alerts.</div>
  </>;
}

// A change and then a reversal is still a new draft. Never revive old counts.
export function RuleImpact(props: Props) {
  return <Check key={JSON.stringify([props.context, props.scope, props.mask])} {...props} />;
}

function Check({ mask, scope, disabled, onAuthError, sessionCurrent, selected = true, onSelect, errorCount }: Props) {
  const [result, setResult] = useState<Result>();
  const pending = useRef<AbortController | null>(null);
  const blocked = disabled || !mask.pattern.trim() || (mask.system_id !== null && !mask.system_id?.trim()) ||
    [mask.pattern, mask.host_pattern, mask.program_pattern].some(p => p != null && (p.length > 4000 || p.includes('\0')));
  // Moving to another saved rule or leaving the draft invalidates even a late 401.
  useLayoutEffect(() => {
    if (!selected) return;
    return () => { pending.current?.abort(); pending.current = null; };
  }, [selected]);

  // Only the visible sample for this draft may influence a write prompt.
  // A new key, a hidden result or another row immediately clears its count.
  const errors = result && result !== 'loading' && 'data' in result ? result.data.error_plus : 0;
  useLayoutEffect(() => {
    if (!selected || !errorCount) return;
    errorCount.current = errors;
    return () => { errorCount.current = 0; };
  }, [selected, errorCount, errors]);

  async function run() {
    if (blocked || !sessionCurrent() || pending.current) return;
    if (!canManageNormalRules(getStoredUser())) return;
    onSelect?.();
    const request = new AbortController();
    pending.current = request;
    const current = () => pending.current === request && sessionCurrent() && canManageNormalRules(getStoredUser());
    setResult('loading');
    try {
      const data = await fetchNormalRuleImpact(mask, request.signal);
      if (!current()) return;
      setResult(valid(data, mask.system_id !== null) ? { data } : { error: 'Invalid history counts or dates. Please retry.' });
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiResponseError && err.status === 401) onAuthError();
      else setResult({ error: failure(err) });
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }

  function hide() {
    pending.current?.abort();
    pending.current = null;
    setResult(undefined);
  }

  if (selected && (!sessionCurrent() || !canManageNormalRules(getStoredUser()))) return null;
  const visible = selected && result;
  return (
    <div className="mark-ok-hint" style={{ overflowWrap: 'anywhere', whiteSpace: 'normal' }}>
      <button type="button" className="btn btn-xs btn-outline" onClick={run}
        disabled={blocked || visible === 'loading'}
        title="Check the latest 2,000 PostgreSQL events from the last 24 hours without saving">
        Check history
      </button>{' '}
      {visible ? (
        <button type="button" className="btn btn-xs btn-outline" onClick={hide}>
          {visible === 'loading' ? 'Stop check' : 'Hide results'}
        </button>
      ) : <span>Last 24h · up to 2,000 events · read only</span>}
      {visible && <div role={visible !== 'loading' && 'error' in visible ? 'alert' : 'status'} style={{ marginTop: 4 }}>
        {visible === 'loading' ? 'Checking PostgreSQL events…' : 'error' in visible
          ? visible.error : <Summary data={visible.data} scope={scope} />}
      </div>}
    </div>
  );
}
