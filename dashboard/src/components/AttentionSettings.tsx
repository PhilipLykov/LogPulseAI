import { useEffect, useRef, useState } from 'react';
import {
  ATTENTION_MODES,
  type AttentionConfig, type AttentionMode, type AttentionPolicy, type MonitoredSystem, type NormalBehaviorTemplate,
} from '../api';
import { DependencySuggestions } from './DependencySuggestions';
import { policyDraft, timingError, type PolicyDraft } from '../utils/attention';
import { modeNames, useAttentionConfig } from './useAttentionConfig';

const modeHelp: Record<AttentionMode, string> = {
  ignore: 'Exclude matching events from scoring. This can hide real failures and leave gaps in the incident timeline.',
  expected: 'Retain the evidence while reducing attention to expected behavior.',
  transient: 'If recovery is missing at the end of the grace period, the interruption goes to Review. Three separate outages on the same resource within 10 minutes also appear in Review. Repeated messages during one outage count only once.',
  repeat: 'Raise attention when this resource reports the same problem at distinct times within the interval.',
  important: 'Prioritize matching events even when the same message is frequent.',
};

export function HandlingFields({ draft, setDraft, pending, excluding }: {
  draft: PolicyDraft;
  setDraft: (next: PolicyDraft) => void;
  pending: boolean;
  excluding: boolean;
}) {
  const { mode, grace, count, period, confirmed } = draft;
  const error = timingError(draft);
  return <>
    <div className="attention-fields">
      <label>Incident handling
        <select value={mode} disabled={pending} onChange={e => setDraft({ ...draft, mode: e.target.value as AttentionMode, confirmed: false })}>
          {ATTENTION_MODES.map(key => <option key={key} value={key}>{modeNames[key]}</option>)}
        </select>
      </label>
      {mode === 'transient' && <label>Grace period (seconds)
        <input disabled={pending} type="number" min="1" max="86400" step="1" required value={grace} onChange={e => setDraft({ ...draft, grace: e.target.value })} />
      </label>}
      {mode === 'repeat' && <>
        <label>Occurrences
          <input disabled={pending} type="number" min="2" max="1000" step="1" required value={count} onChange={e => setDraft({ ...draft, count: e.target.value })} />
        </label>
        <label>Within (seconds)
          <input disabled={pending} type="number" min="1" max="604800" step="1" required value={period} onChange={e => setDraft({ ...draft, period: e.target.value })} />
        </label>
      </>}
    </div>
    <p>{modeHelp[mode]} {mode !== 'ignore' && 'Matches remain eligible for scoring. Strong evidence can still require action.'}</p>
    {mode === 'transient' && <p>Review alone does not send a notification. Telegram delivery depends on alert rules and channel settings.</p>}
    {mode !== 'ignore' && <p>Another matching “Ignore completely” rule can still exclude these events.</p>}
    {error && <p className="attention-warning" role="alert">{error}</p>}
    {excluding && <label className="attention-warning"><input type="checkbox" checked={confirmed} disabled={pending}
      onChange={e => setDraft({ ...draft, confirmed: e.target.checked })} /> I understand that matching critical events may be skipped.</label>}
  </>;
}

type Settings = ReturnType<typeof useAttentionConfig>;

export function RuleMode({ settings, rule, scope, close, saved }: {
  settings: Settings;
  rule: NormalBehaviorTemplate;
  scope: string;
  close: () => void;
  saved: () => void;
}) {
  const initial = settings.config?.policies.find(p => p.rule_id === rule.id);
  const [draft, setDraft] = useState(() => policyDraft(initial));
  const { mode, grace, count, period, confirmed } = draft;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const { config, pending, stale, save } = settings;
  if (!config) return null;
  const excluding = mode === 'ignore' && initial?.mode && initial.mode !== 'ignore';
  const policy: AttentionPolicy = {
    rule_id: rule.id, mode,
    grace_seconds: mode === 'transient' ? Number(grace) : initial?.grace_seconds ?? 120,
    repeat_count: mode === 'repeat' ? Number(count) : initial?.repeat_count ?? 3,
    repeat_seconds: mode === 'repeat' ? Number(period) : initial?.repeat_seconds ?? 600,
  };
  const matches = (p: AttentionPolicy) => p.mode === policy.mode && p.rule_id === policy.rule_id &&
    p.grace_seconds === policy.grace_seconds && p.repeat_count === policy.repeat_count && p.repeat_seconds === policy.repeat_seconds;
  const changed = initial ? !matches(initial) : mode !== 'ignore';
  const disabled = pending || stale || !!timingError(draft) || (!!excluding && !confirmed) || !changed;
  return <form className="attention-edit" aria-label="Incident handling" onSubmit={async e => {
    e.preventDefault();
    if (disabled) return;
    const policies = [...config.policies.filter(p => p.rule_id !== rule.id), policy];
    if (await save({ ...config, policies }, result => result.policies.some(matches))) saved();
  }}>
    <h4 ref={heading} tabIndex={-1}>{scope} · {rule.id.slice(0, 8)}{!rule.enabled && ' · Disabled rule'}</h4>
    <code>{rule.pattern_regex || rule.pattern}</code>
    <HandlingFields draft={draft} setDraft={setDraft} pending={pending} excluding={!!excluding} />
    {settings.error}
    <div className="attention-tools">
      <button type="submit" className="btn btn-sm" disabled={disabled}>{pending ? 'Saving…' : 'Save handling'}</button>
      <button type="button" className="btn btn-sm btn-outline" disabled={pending} onClick={close}>Cancel</button>
    </div>
  </form>;
}

// Suggest only whole, unique names and require explicit approval. Mentions
// can be negative, historical or ambiguous and never create relationships.
function mentionExcerpt(description: string, name: string) {
  if (!name.trim()) return;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp('(^|[^\\p{L}\\p{N}_-])(' + escaped + ')(?![\\p{L}\\p{N}_-])', 'iu').exec(description);
  if (!match) return;
  const start = match.index + match[1].length;
  const end = start + match[2].length;
  // Bound the excerpt while preserving the actual capitalization and Unicode characters.
  const before = Array.from(description.slice(Math.max(0, start - 160), start)).slice(-72).join('');
  const after = Array.from(description.slice(end, end + 160)).slice(0, 72).join('');
  return {
    before: (start > before.length ? '…' : '') + before,
    name: match[2],
    after: after + (end + after.length < description.length ? '…' : ''),
  };
}

function wouldCycle(config: AttentionConfig, id: string, other: string) {
  const seen = new Set<string>();
  const queue = [other];
  while (queue.length) {
    const node = queue.pop()!;
    if (node === id) return true;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const edge of config.dependencies) if (edge.system_id === node) queue.push(edge.depends_on);
  }
  return false;
}

export function SystemDependencies({ systems, system, canManage, onAuthError }: {
  canManage: boolean;
  systems: MonitoredSystem[];
  system: MonitoredSystem;
  onAuthError: () => void;
}) {

  const [selected, setSelected] = useState('');
  const [receipt, setReceipt] = useState('');
  const provider = useRef<HTMLSelectElement>(null);
  function select(id: string) {
    setSelected(id);
    setReceipt('');
  }
  const { config, pending, stale, save, error } = useAttentionConfig(true, onAuthError, () => select(''));
  if (!config) return error || null;

  const linked = config.dependencies.filter(e => e.system_id === system.id).map(e => e.depends_on);
  const dependents = config.dependencies.filter(e => e.depends_on === system.id).map(e => e.system_id);
  const choices = systems.filter(s => s.id !== system.id && !linked.includes(s.id));
  if (!choices.length && !linked.length && !dependents.length) return null;
  const frequencies = new Map<string, number>();
  for (const s of systems) {
    const name = s.name.toLowerCase();
    frequencies.set(name, (frequencies.get(name) ?? 0) + 1);
  }
  const names = new Map(systems.map(s => [s.id, frequencies.get(s.name.toLowerCase()) === 1
    ? s.name : s.name + ' · ' + s.id.slice(0, 8)]));
  const suggestions = choices.flatMap(s => {
    if (!system.description || frequencies.get(s.name.toLowerCase()) !== 1) return [];
    const excerpt = mentionExcerpt(system.description, s.name);
    return excerpt ? [{ id: s.id, name: s.name, excerpt }] : [];
  });
  const invalid = !!selected && (!choices.some(s => s.id === selected) || wouldCycle(config, system.id, selected));
  async function update(other: string, add: boolean) {
    if (!canManage || !config || pending || stale || !other || (add && invalid)) return;
    if (!add && !window.confirm('Remove the dependency of ' + system.name + ' on ' + (names.get(other) || other) + '?')) return;
    const dependencies = add
      ? [...config.dependencies, { system_id: system.id, depends_on: other }]
      : config.dependencies.filter(d => d.system_id !== system.id || d.depends_on !== other);
    setReceipt('');
    const ok = await save({ ...config, dependencies }, result =>
      result.dependencies.some(d => d.system_id === system.id && d.depends_on === other) === add);
    if (ok) {
      setSelected('');
      setReceipt(add ? 'Dependency added.' : 'Dependency removed.');
    }
  }
  return <section className="attention-deps" aria-label="System dependencies">
    <h4>Dependencies</h4>
    {dependents.length > 0 && <p>Used by {dependents.map(id => names.get(id) || id).join(', ')}</p>}
    {linked.length > 0 && <div className="attention-links">
      {linked.map(id => <span key={id}>{names.get(id) || id}
        {canManage && <button type="button" aria-label={'Remove dependency on ' + (names.get(id) || id)}
          disabled={pending || stale} onClick={() => void update(id, false)}>×</button>}
      </span>)}
    </div>}
    {system.event_source !== 'elasticsearch' && <DependencySuggestions key={config.version} systemId={system.id}
      names={names} selected={selected} reset={() => select('')}
      choose={canManage ? id => { select(id); provider.current?.focus(); } : undefined}
      blocked={pending || stale} linked={linked} cyclic={id => wouldCycle(config, system.id, id)} onAuthError={onAuthError} />}
    {canManage && suggestions.length > 0 && <>
      <p>Mentioned in the saved description. Check the direction before adding a dependency.</p>
      <ul className="attention-mentions">
        {suggestions.map(s => <li key={s.id}>
          <button type="button" className="link-button" disabled={pending || stale} aria-pressed={selected === s.id}
            onClick={() => select(s.id)}>{s.name}</button>
          <q dir="auto">{s.excerpt.before}<mark>{s.excerpt.name}</mark>{s.excerpt.after}</q>
        </li>)}
      </ul>
    </>}
    {canManage && choices.length > 0 && <div className="attention-fields">
      <label>{system.name} depends on
        <select ref={provider} aria-label="Depends on" value={selected} disabled={pending || stale} onChange={e => select(e.target.value)}>
          <option value="">Choose a system</option>
          {choices.map(s => <option key={s.id} value={s.id}>{names.get(s.id)}</option>)}
        </select>
      </label>
      <button type="button" className="btn btn-sm btn-outline" disabled={pending || stale || !selected || invalid}
        onClick={() => void update(selected, true)}>Add dependency</button>
    </div>}
    {invalid && <p className="attention-warning">Select another system. Circular dependencies are not allowed.</p>}
    {error}
    {receipt && <p role="status">{receipt}</p>}
  </section>;
}
