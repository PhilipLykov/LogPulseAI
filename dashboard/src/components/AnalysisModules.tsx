import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  ApiResponseError, changeAnalysisModule, fetchAnalysisModules,
  type AnalysisModule, type AnalysisModuleAction, type ModuleSnapshot, type MonitoredSystem,
} from '../api';
import './analysisModules.css';

interface Props {
  system: Pick<MonitoredSystem, 'id' | 'name'>;
  canManage: boolean;
  onAuthError: () => void;
  sessionCurrent: () => boolean;
}

const statuses = {
  suggested: 'Suggested',
  enabled: 'Assigned',
  available: 'Available',
  dismissed: 'Dismissed',
};

const date = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
});
const displayTime = (value: string) => <time dateTime={value}>{date.format(new Date(value))}</time>;

function verifiedState(module: AnalysisModule, action: AnalysisModuleAction) {
  if (action === 'reset') return module.state === 'available' || module.state === 'suggested';
  return module.state === (action === 'enable' ? 'enabled' : 'dismissed');
}

// Remount for each system. Do not carry suggestions, versions or actions
// between owners, including when a pending request finishes after navigation.
export function AnalysisModules({ system, canManage, sessionCurrent, onAuthError }: Props) {
  const [snapshot, setSnapshot] = useState<ModuleSnapshot>();
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(true);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [removing, setRemoving] = useState('');
  const reading = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const listId = useId();

  useLayoutEffect(() => () => reading.current?.abort(), []);
  useEffect(() => {
    const request = new AbortController();
    reading.current = request;
    const { signal } = request;
    const active = () => !signal.aborted && sessionCurrent();
    async function read() {
      if (!active()) return;
      try {
        const result = await fetchAnalysisModules(system.id, signal);
        if (active()) setSnapshot(result);
      } catch (err) {
        if (!active()) return;
        if (err instanceof ApiResponseError && err.status === 401) onAuthError();
        else setError(err instanceof ApiResponseError && err.status === 403
          ? 'You do not have permission to review analysis modules.'
          : 'Module settings are unavailable. Reload to check for suggestions.');
      } finally {
        if (active()) setPending(false);
      }
    }
    const timer = window.setTimeout(read, 140);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [system.id, revision, onAuthError, sessionCurrent]);

  function reload() {
    if (!sessionCurrent() || pending || writing.current) return;
    setError('');
    setMessage('');
    setRemoving('');
    setPending(true);
    setSnapshot(undefined);
    setRevision(v => v + 1);
  }

  async function apply(module: AnalysisModule, action: AnalysisModuleAction) {
    const signal = reading.current?.signal;
    if (!snapshot || snapshot.system_id !== system.id || !canManage || !sessionCurrent() ||
        !signal || signal.aborted || writing.current || pending || error) return;
    writing.current = true;
    setPending(true);
    setMessage('');
    setRemoving('');
    const active = () => !signal.aborted && sessionCurrent();
    try {
      const version = await changeAnalysisModule(snapshot, module.id, action);
      if (!active()) return;
      // A saved version alone does not establish which module is enabled.
      const next = await fetchAnalysisModules(system.id, signal);
      if (!active()) return;
      const actual = next.modules.find(m => m.id === module.id);
      if (next.version < version || !actual || !verifiedState(actual, action)) {
        throw new Error('Unconfirmed assignment.');
      }
      setSnapshot(next);
      const verb = action === 'enable' ? 'assigned' : action === 'dismiss' ? 'dismissed'
        : module.state === 'enabled' ? 'unassigned' : 'restored';
      setMessage(module.name + ' ' + verb + ' for ' + system.name + '.');
    } catch (err) {
      if (!active()) return;
      setSnapshot(undefined);
      if (err instanceof ApiResponseError && err.status === 401) onAuthError();
      else if (err instanceof ApiResponseError && err.status === 409) {
        setError('Module settings changed elsewhere. Reload and review the latest assignments.');
      } else if (err instanceof ApiResponseError && err.status === 403) {
        setError('You do not have permission to change these assignments.');
      } else {
        setError('Save unconfirmed. Reload to check the assigned modules before trying again.');
      }
    } finally {
      writing.current = false;
      if (active()) setPending(false);
    }
  }

  if (!sessionCurrent()) return null;
  const modules = snapshot?.system_id === system.id ? snapshot.modules : [];
  const suggested = modules.filter(m => m.state === 'suggested');
  const assigned = modules.filter(m => m.state === 'enabled');
  const available = modules.filter(m => m.state === 'available');
  const dismissed = modules.filter(m => m.state === 'dismissed');
  function card(m: AnalysisModule) {
    const action = (label: string, click: () => void, primary = false) =>
      <button type="button" disabled={pending} onClick={click} aria-label={label + ' ' + m.name}
        className={'btn btn-sm' + (primary ? '' : ' btn-outline')}>{label}</button>;
    return <article key={m.id} data-state={m.state} className="am-card" aria-label={m.name}>
      <div className="am-copy">
        <div className="am-line"><h5>{m.name}</h5><span className="am-state">{statuses[m.state]}</span></div>
        <p>{m.description}</p>
        {m.inputs && <p className="am-muted"><b>Required input</b> · {m.inputs}</p>}
        <div className="am-evidence">
          {m.reason && <p>{m.reason}</p>}
          <span>{m.examined ? m.matches.toLocaleString() + (m.matches === 1 ? ' match in ' : ' matches in ') + m.examined.toLocaleString() + ' sampled events'
            : 'No events sampled'}</span>
          {m.last_seen && <span> · Last match {displayTime(m.last_seen)}</span>}
        </div>
      </div>
      {canManage && <div className="am-actions">
        {m.state === 'enabled' ? removing === m.id ? <>
          <p>Stop using this module on {system.name}?</p>
          {action('Confirm removal', () => void apply(m, 'reset'))}
          {action('Cancel', () => setRemoving(''))}
        </> : action('Unassign', () => setRemoving(m.id))
          : m.state === 'dismissed' ? action('Restore', () => void apply(m, 'reset'))
            : <>
              {action('Assign', () => void apply(m, 'enable'), m.state === 'suggested')}
              {m.state === 'suggested' && action('Dismiss', () => void apply(m, 'dismiss'))}
            </>}
      </div>}
    </article>;
  }

  return <section className="am-panel" aria-label="Analysis modules">
    <div className="am-heading">
      <button type="button" className="am-toggle" aria-expanded={expanded} aria-controls={listId}
        onClick={() => setExpanded(value => !value)}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="1.6" fill="none"/>
        </svg>
        <strong>Analysis modules</strong>
        {snapshot && <span className="am-muted">{assigned.length} assigned</span>}
        {!!suggested.length && <span className="am-state">{suggested.length} suggested</span>}
      </button>
      <button type="button" className="link-button" onClick={reload} disabled={pending}
        aria-label="Reload analysis modules">Reload</button>
    </div>
    {pending && <p className="am-muted" role="status">{snapshot ? 'Verifying assignment…' : 'Checking recent events…'}</p>}
    {error && <p className="am-alert" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {!expanded && suggested.length>0 && <p className="am-hint">
      <button type="button" className="link-button" onClick={() => setExpanded(true)}>Review suggestions</button>
      {' · '}{suggested.map(m=>m.name).join(', ')}
    </p>}
    <div id={listId} hidden={!expanded}>
      {snapshot && <>
        <p className="am-intro">General analysis stays active for all log formats. Assign a module to interpret
          matching events from <b>{system.name}</b>. Suggestions require your approval.</p>
        <p className="am-muted">Up to 4,096 events from the past 7 days · Checked {displayTime(snapshot.sampled_at)}{!canManage && ' · Read only'}</p>
        {[...suggested, ...assigned, ...available].map(card)}
        {dismissed.length>0 && <details className="am-dismissed">
          <summary>Dismissed suggestions ({dismissed.length})</summary>
          {dismissed.map(card)}
        </details>}
        {!modules.length && <p>No modules are available for this system.</p>}
      </>}
    </div>
  </section>;
}
