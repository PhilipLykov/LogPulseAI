import { useId, useLayoutEffect, useRef, useState } from 'react';
import {
  ApiResponseError, CRITERIA, changeCustomRule, fetchCustomCatalog, fetchCustomSamples,
  previewCustomDraft, suggestCustomDraft, type CustomCatalog, type CustomChange,
  type CustomDraft, type CustomPreview, type CustomRule, type CustomSample, type MonitoredSystem,
} from '../api';
import './customModules.css';

interface Props {
  system: Pick<MonitoredSystem, 'id' | 'name'>;
  canManage: boolean;
  canDraft: boolean;
  onAuthError: () => void;
  sessionCurrent: () => boolean;
}

type Operation = 'Loading modules' | 'Searching events' | 'Drafting with AI' | 'Checking history' | 'Verifying changes';
type Run = <T>(name: Operation, request: (signal: AbortSignal) => Promise<T>, accept: (result: T) => void) => void;
type Side = 'opening' | 'closing';
const empty: CustomDraft = { name: '', source_id: '', program: '', axis: 6, opening: '', closing: '' };
const sides: Side[] = ['opening', 'closing'];
const dates = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
});
const time = (iso: string) => <time dateTime={iso}>{dates.format(new Date(iso))}</time>;
const fields = ({ name, source_id, program, axis, opening, closing }: CustomDraft) =>
  ({ name, source_id, program, axis, opening, closing });
const criterion = (axis: number) => CRITERIA.find(c => c.id === axis)?.name;
const source = (list: CustomCatalog, id: string) => list.sources.find(s => s.id === id)?.name ?? 'Unavailable source';

function verified(before: CustomCatalog, after: CustomCatalog, change: CustomChange) {
  if (change.action === 'save') {
    return after.rules.some(r => r.enabled &&
      (change.id ? r.id === change.id : !before.rules.some(old => old.id === r.id)) &&
      JSON.stringify(fields(r)) === JSON.stringify(change.draft));
  }
  const row = after.rules.find(r => r.id === change.id);
  return change.action === 'delete' ? !row : row?.enabled === false;
}

function failure(err: unknown, operation: Operation) {
  if (err instanceof ApiResponseError) {
    if (err.status === 403) return 'You do not have permission for this operation.';
    if (err.status === 409 && /^(Preview the current draft|This pattern overlaps)/.test(err.message)) return err.message.slice(0, 240);
    if (err.status === 409) return 'The module list or preview changed. Reload and review the latest version.';
    if (err.status === 429) return 'Too many requests. Wait a moment before retrying.';
    if (err.status === 400 || err.status === 422) return err.message.slice(0, 240);
  }
  switch (operation) {
    case 'Loading modules': return 'Could not load custom modules. Reload to try again.';
    case 'Searching events': return 'Could not load examples. Check the source and try again.';
    case 'Drafting with AI': return 'AI could not draft this pair. You can edit the patterns manually.';
    case 'Checking history': return 'History unavailable. Preview again before saving.';
    case 'Verifying changes': return 'Change unconfirmed. Reload to check the saved modules.';
  }
}

function Patterns({ draft }: { draft: CustomDraft }) {
  return <dl className="cm-patterns">
    <dt>Problem</dt><dd>{draft.opening}</dd>
    <dt>Recovery</dt><dd>{draft.closing}</dd>
  </dl>;
}

// Keyed by system and permission. One operation owns the editor until it settles.
// A late response cannot fill another system's draft or read back under a new session.
export function CustomModules({ system, canManage, canDraft, sessionCurrent, onAuthError }: Props) {
  const [expanded, expand] = useState(false);
  const [catalog, setCatalog] = useState<CustomCatalog>();
  const [editing, edit] = useState<CustomRule | 'new'>();
  const [confirm, setConfirm] = useState<{ id: string; action: 'disable' | 'delete' }>();
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState<Operation>();
  const [stale, setStale] = useState(false);
  const current = useRef<AbortController | null>(null);
  const bodyId = useId();
  useLayoutEffect(() => () => current.current?.abort(), []);

  const run: Run = async (name, request, accept) => {
    if (current.current || !sessionCurrent() || (name !== 'Loading modules' && !canManage)) return;
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    const active = () => !signal.aborted && sessionCurrent();
    setBusy(name);
    setError('');
    setStatus('');
    try {
      const result = await request(signal);
      if (active()) accept(result);
    } catch (err) {
      if (!active()) return;
      if (err instanceof ApiResponseError && err.status === 401) onAuthError();
      else {
        if (name === 'Verifying changes' && !(err instanceof ApiResponseError && err.status === 409 &&
            /^(Preview the current draft|This pattern overlaps)/.test(err.message))) setStale(true);
        setError(failure(err, name));
      }
    } finally {
      current.current = null;
      if (active()) setBusy(undefined);
    }
  };

  function load() {
    if (!stale) setCatalog(undefined);
    run('Loading modules', signal => fetchCustomCatalog(system.id, signal), data => {
      setCatalog(data);
      setConfirm(undefined);
      edit(undefined);
      setStale(false);
    });
  }
  function save(change: CustomChange) {
    if (!catalog || stale || catalog.system_id !== system.id) return;
    run('Verifying changes', async signal => {
      const version = await changeCustomRule(catalog, change, signal);
      if (signal.aborted || !sessionCurrent()) throw new Error('Session changed.');
      const next = await fetchCustomCatalog(system.id, signal);
      if (next.version < version || !verified(catalog, next, change)) throw new Error('State changed.');
      return next;
    }, next => {
      setCatalog(next);
      edit(undefined);
      setConfirm(undefined);
      const verb = change.action === 'save' ? 'enabled' : change.action === 'delete' ? 'deleted' : 'disabled';
      setStatus('Module ' + verb + ' for ' + system.name + '.');
    });
  }

  if (!sessionCurrent()) return null;
  const disabled = !!busy || stale;
  const managing = canManage && editing;
  const feedback = <>
    {busy && <p className="am-muted" role="status">{busy}…</p>}
    {status && <p role="status">{status}</p>}
    {error && <p className="am-alert" role="alert">{error}</p>}
    {stale && <button type="button" className="link-button" disabled={!!busy} onClick={load}>
      {editing ? 'Discard draft and reload' : 'Reload custom modules'}
    </button>}
  </>;
  return <section className="am-panel cm-panel" aria-label="Custom modules">
    <div className="am-heading">
      <button className="am-toggle" type="button" aria-expanded={expanded} aria-controls={bodyId}
        onClick={() => { expand(!expanded); if (!expanded && !catalog) load(); }}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="1.6" fill="none"/>
        </svg>
        <strong>Custom modules</strong>
        <span className="am-muted">{catalog ? catalog.rules.filter(r => r.enabled).length + ' enabled'
          : 'Pair problem and recovery messages'}</span>
      </button>
      {expanded && !managing && !stale && <button className="link-button" type="button" disabled={!!busy}
        onClick={load} aria-label="Reload custom modules">Reload</button>}
    </div>
    <div id={bodyId} hidden={!expanded}>
      {!managing && feedback}
      {catalog && (managing
        ? <Editor canDraft={canDraft} list={catalog} initial={editing === 'new' ? undefined : editing} run={run} save={save}
            cancel={() => { edit(undefined); setError(''); }} disabled={disabled} feedback={feedback} />
        : <>
          <div className="am-heading cm-overview">
            <p>Define how {system.name} reports a failure and confirms recovery.
              {!canManage && ' Read only.'}</p>
            {canManage && <button type="button" className="btn btn-sm btn-primary"
              disabled={disabled || !catalog.sources.length || catalog.rules.length >= 12}
              onClick={() => { setStatus(''); setConfirm(undefined); edit('new'); }}>New module</button>}
          </div>
          {catalog.rules.length >= 12 && <p className="am-muted">This system has reached the limit of 12 modules.</p>}
          {!catalog.sources.length && <p className="am-muted">Add a log source to create a module.</p>}
          {catalog.rules.map(r => <article className="am-card" data-state={r.enabled ? 'enabled' : 'available'} key={r.id}>
            <div>
              <div className="am-line"><h5>{r.name}</h5><span className="am-state">{r.enabled ? 'Enabled' : 'Disabled'}</span></div>
              <p className="am-muted">{source(catalog, r.source_id)} · {r.program} · {criterion(r.axis)}</p>
              <Patterns draft={r}/>
            </div>
            {canManage && <div className="am-actions">
              {confirm?.id === r.id ? <>
                <p>{confirm.action === 'delete' ? 'Permanently delete' : 'Stop using'} {r.name}?</p>
                <button className="btn btn-sm btn-danger" type="button" disabled={disabled}
                  onClick={() => save(confirm)}>Confirm {confirm.action}</button>
                <button className="btn btn-sm" type="button" disabled={disabled} onClick={() => setConfirm(undefined)}>Cancel</button>
              </> : <>
                <button type="button" className="btn btn-sm" disabled={disabled}
                  onClick={() => { setStatus(''); setConfirm(undefined); edit(r); }}>{r.enabled ? 'Edit' : 'Review & enable'}</button>
                {r.enabled && <button type="button" className="btn btn-sm" disabled={disabled}
                  onClick={() => setConfirm({ id: r.id, action: 'disable' })}>Disable</button>}
                <button type="button" className="btn btn-sm btn-danger" disabled={disabled}
                  onClick={() => setConfirm({ id: r.id, action: 'delete' })}>Delete</button>
              </>}
            </div>}
          </article>)}
        </>)}
    </div>
  </section>;
}

interface EditorProps {
  list: CustomCatalog;
  canDraft: boolean;
  initial?: CustomRule;
  run: Run;
  save: (change: CustomChange) => void;
  cancel: () => void;
  disabled: boolean;
  feedback: React.ReactNode;
}

function issue(d: CustomDraft, list: CustomCatalog) {
  if (!list.sources.some(s => s.id === d.source_id) || !d.program) return 'Choose a source and program or pick an example.';
  if (d.program === '*' || [...d.program].length > 128) return 'Use an exact program name of up to 128 characters.';
  if ([...d.name].length > 80) return 'Shorten the module name to 80 characters.';
  if (!d.name) return 'Give the module a name.';
  if (!d.opening.trim() || !d.closing.trim()) return 'Enter both messages.';
  if (sides.some(k => [...d[k]].length > 512)) return 'Shorten each pattern to 512 characters.';
  if (d.opening === d.closing) return 'Use different messages for the problem and recovery.';
  if (sides.some(k => /[\n\r]/.test(d[k]))) return 'Each pattern must fit on one line.';
  const counts = sides.map(k => d[k].split('{key}').length - 1);
  if (counts[0] !== counts[1] || counts[0] > 3) return 'Use the same number of {key} fields in both patterns, up to three.';
  if (sides.some(k => /\{key\}[a-zA-Z0-9._:/@+-]*\{key\}/.test(d[k]))) return 'Separate keys with a space or comma.';
  if (sides.some(k => /\{[\w-]+\}/.test(d[k].replaceAll('{key}', '')))) return 'The only supported placeholder is {key}.';
}

function Editor({ list, canDraft, initial, run, save, cancel, disabled, feedback }: EditorProps) {
  const [draft, setDraft] = useState(() => fields(initial ?? empty));
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<CustomSample[]>();
  const [picked, setPicked] = useState<Partial<Record<Side, CustomSample>>>({});
  const [instructions, setInstructions] = useState('');
  const [suggestion, setSuggestion] = useState<CustomDraft>();
  const [preview, setPreview] = useState<CustomPreview>();
  const hint = useId();
  const { opening, closing } = picked;
  const clean = { ...draft, name: draft.name.trim(), program: draft.program.trim() };
  const validation = issue(clean, list);
  const scopeMatches = (s: CustomSample) => (!draft.source_id || s.log_source_id === draft.source_id)
    && (!clean.program || s.program === clean.program);
  const visible = results?.filter(scopeMatches);

  function update(changes: Partial<CustomDraft>) {
    setDraft({ ...draft, ...changes });
    setPreview(undefined);
    setSuggestion(undefined);
  }
  function scope(changes: Partial<CustomDraft>) {
    // Editing the owner must not silently transfer a sampled recovery to another service.
    update({ ...changes, ...(opening && { opening: '' }), ...(closing && { closing: '' }) });
    setPicked({});
    setResults(undefined);
    setInstructions('');
  }
  function pick(side: Side, sample: CustomSample) {
    if (!scopeMatches(sample)) return;
    update({ source_id: sample.log_source_id, program: sample.program, [side]: sample.message });
    setPicked({ ...picked, [side]: sample });
  }
  function search() {
    setResults(undefined);
    run('Searching events', signal => fetchCustomSamples(list, query.trim(), clean, signal), setResults);
  }
  function suggest() {
    if (!canDraft || !opening || !closing || opening.id === closing.id) return;
    setSuggestion(undefined);
    run('Drafting with AI', signal => suggestCustomDraft(list.system_id, opening, closing, instructions.trim(), signal),
      result => setSuggestion(fields(result)));
  }
  function check() {
    if (validation) return;
    setPreview(undefined);
    run('Checking history', signal => previewCustomDraft(list.system_id, clean, signal), setPreview);
  }

  return <div className="cm-editor">
    <fieldset className="form-group" disabled={disabled}>
      <legend>{initial ? 'Edit module' : 'Create module'}</legend>
      <div className="cm-grid">
        <label>Log source<select value={draft.source_id} onChange={e => scope({ source_id: e.target.value, program: '' })}>
          <option value="">Choose or search across sources</option>
          {list.sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select></label>
        <label>Program<input value={draft.program} placeholder="Exact program name" autoComplete="off"
          onChange={e => scope({ program: e.target.value })}/></label>
      </div>
      <details className="cm-picker" open={!initial}>
        <summary>Choose examples from logs{opening || closing ? ' · ' + (Number(!!opening) + Number(!!closing)) + ' of 2' : ''}</summary>
        <p className="am-muted">Search up to 4,096 recent eligible events from the last 7 days. Pick a problem and a later recovery from the same sender. The first pick sets the source and program. Each pick replaces that pattern.</p>
        <div className="cm-search">
          <input aria-label="Search messages" placeholder="Message contains…" maxLength={160} value={query} type="search" autoComplete="off"
            onChange={e => setQuery(e.target.value)} onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); search(); }
            }}/>
          <button type="button" className="btn btn-sm" onClick={search}>Find events</button>
        </div>
        {visible && (visible.length ? <div className="cm-scroll" role="region" aria-label="Search results" tabIndex={0}>
          {visible.map(s => <div key={s.id} className="cm-row">
            <p className="am-muted">{source(list, s.log_source_id)} · {s.program} · {time(s.timestamp)}</p>
            <code>{s.message}</code>
            <div className="am-line">
              {sides.map(side => {
                const active = picked[side]?.id === s.id;
                const label = side === 'opening' ? 'problem' : 'recovery';
                return <button key={side} className="btn btn-sm" type="button" aria-pressed={active}
                  disabled={picked[side === 'opening' ? 'closing' : 'opening']?.id === s.id}
                  onClick={() => pick(side, s)}>{active ? 'Selected ' : 'Use as '}{label}</button>;
              })}
            </div>
          </div>)}
        </div> : <p className="am-muted" role="status">No events found. Change the search or type the patterns below.</p>)}
        {canDraft && opening && closing && <div className="cm-ai">
          <label>Notes for AI (optional)<textarea rows={2} maxLength={500} value={instructions}
            placeholder="Which parts identify the same resource?"
            onChange={e => { setInstructions(e.target.value); setSuggestion(undefined); }}/></label>
          <p className="am-muted">Draft with AI sends both redacted samples and your note to the configured AI provider.
            Leave out sensitive information. Usage charges may apply.</p>
          <button className="btn btn-sm" type="button" onClick={suggest}>Draft with AI</button>
          {suggestion && <div className="cm-suggestion">
            <strong>AI suggestion · {suggestion.name}</strong>
            <p className="am-muted">{criterion(suggestion.axis)}</p>
            <Patterns draft={suggestion}/>
            <div className="am-line">
              <button type="button" className="btn btn-sm" onClick={() => update(suggestion)}>Replace draft</button>
              <button type="button" className="link-button" onClick={() => setSuggestion(undefined)}>Dismiss</button>
            </div>
          </div>}
        </div>}
      </details>
      <div className="cm-grid">
        <label>Module name<input value={draft.name} placeholder="e.g. Worker status"
          autoComplete="off" onChange={e => update({ name: e.target.value })}/></label>
        <label>Criterion<select value={draft.axis} onChange={e => update({ axis: Number(e.target.value) })}>
          {CRITERIA.map(c => <option value={c.id} key={c.id}>{c.name}</option>)}
        </select></label>
      </div>
      <p className="am-muted" id={hint}>Match the entire message. Replace a variable identifier with <code>{'{key}'}</code> in both lines.
        Use up to three keys in the same order. Each matches one identifier such as srv-2 or port/5. Spaces and case count.</p>
      <div className="cm-grid">
        {sides.map(side => <label key={side}>
          {side === 'opening' ? 'Problem pattern' : 'Recovery pattern'}
          <textarea aria-describedby={hint} rows={3} spellCheck={false} value={draft[side]}
            placeholder={side === 'opening' ? 'Worker {key} stopped' : 'Worker {key} resumed'}
            onChange={e => update({ [side]: e.target.value })}/>
        </label>)}
      </div>
      {validation && <p className="am-muted">{validation}</p>}
      <div className="am-line">
        <button type="button" className={'btn btn-sm' + (preview ? '' : ' btn-primary')}
          disabled={!!validation} onClick={check}>Preview last 7 days</button>
        {!preview && <button className="link-button" type="button" onClick={cancel}>Cancel</button>}
      </div>
      {preview && <Preview data={preview} cancel={cancel}
        submit={() => save({ action: 'save', id: initial?.id, draft: clean, token: preview.token })}/>}
    </fieldset>
    {feedback}
  </div>;
}

function Preview({ data, submit, cancel }: { data: CustomPreview; submit: () => void; cancel: () => void }) {
  const blocked = !data.token || !!data.conflicts || !data.openings;
  return <div className="cm-preview">
    <div role="status">
      <strong>Last 7 days · {data.examined.toLocaleString()} events checked</strong>
      {data.truncated && <p className="am-alert">Partial history. Counts cover the sampled events only.</p>}
      <dl className="cm-counts">
        <div><dt>Problems</dt><dd>{data.openings}</dd></div>
        <div><dt>Recoveries</dt><dd>{data.returns}</dd></div>
        <div><dt>Matched</dt><dd>{data.matched}</dd></div>
        <div><dt>Unresolved</dt><dd>{data.unresolved}</dd></div>
      </dl>
      {Boolean(data.excluded_openings || data.excluded_returns) && <p className="am-alert">
        Mark as OK or a prior exclusion filtered out {data.excluded_openings ?? 0} problem and {data.excluded_returns ?? 0} recovery messages in this sample. Check both patterns before enabling.
      </p>}
      {!!data.unmatched_returns && <p className="am-alert">{data.unmatched_returns} recovery {data.unmatched_returns === 1 ? 'message' : 'messages'} without a matching problem.</p>}
      {!!data.unresolved && <p className="am-alert">Check unresolved problems for missing evidence or mismatched keys.</p>}
      {!!data.conflicts && <p className="am-alert">{data.conflicts} {data.conflicts === 1 ? 'conflict' : 'conflicts'}. Check sender identity, timestamps and patterns.</p>}
      {!blocked && !data.matched && <p className="am-alert">No complete recovery pair found. Verify the recovery pattern before enabling.</p>}
      {!blocked && <p className="am-muted">This preview is valid for 10 minutes.</p>}
      {blocked && !data.conflicts && <p className="am-alert">No valid preview for this pair. Check both patterns and preview again.</p>}
    </div>
    {!!data.examples.length && <details>
      <summary>View matching messages ({data.examples.length})</summary>
      <div className="cm-scroll" tabIndex={0}>
        {data.examples.map(e => <div key={e.id} className="cm-row">
          <p className="am-muted">{e.kind === 'opening' ? 'Problem' : e.kind === 'return' ? 'Recovery' : 'Conflict'} · {time(e.timestamp)}</p>
          <code>{e.message}</code>
        </div>)}
      </div>
    </details>}
    <div className="am-line">
      <button className="btn btn-sm btn-primary" type="button" disabled={blocked} onClick={submit}>Save and enable</button>
      <button className="link-button" type="button" onClick={cancel}>Cancel</button>
    </div>
  </div>;
}
