import { useEffect, useState } from 'react';
import { ApiResponseError, captureSession, fetchDependencySuggestions, fetchEventsByIds,
  type DependencySnapshot, type DependencySuggestion, type EventDetail } from '../api';

const basis = {
  trace: ['Matched traces', 'Both services recorded the same calls. Check which service needed the other.'],
  target: ['Repeated calls', 'The client repeatedly addressed this provider. Verify that the calls serve a required function.'],
  host: ['Possible host', 'The app reports the same machine as the operating system and runtime. Confirm the app runs here and the machine is not a log forwarder.'],
};

const dates = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const when = (stamp: string) => dates.format(new Date(stamp));
const eventDates = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const count = (n: number) => n.toLocaleString() + (n === 1 ? ' observation' : ' observations');

interface Props {
  systemId: string;
  names: Map<string, string>;
  choose?: (id: string) => void;
  reset: () => void;
  selected: string;
  blocked: boolean;
  linked: string[];
  cyclic: (id: string) => boolean;
  onAuthError: () => void;
}

// Open both sides together. A stale, partial or cross-system response must
// never fill the preview or allow a selection from this suggestion.
function Review({ row, snapshot, session, names, choose, selected, blocked, onAuthError }: {
  row: DependencySuggestion;
  snapshot: DependencySnapshot;
  session: () => boolean;
} & Pick<Props, 'names' | 'choose' | 'selected' | 'blocked' | 'onAuthError'>) {
  const [samples, setSamples] = useState<EventDetail[][]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!session()) return;
    const ctrl = new AbortController();
    const current = () => session() && !ctrl.signal.aborted;
    async function read(id: string, refs: string[]) {
      const { events } = await fetchEventsByIds(refs, id, ctrl.signal);
      if (!Array.isArray(events) || events.length !== refs.length ||
          new Set(events.map(e => e.id)).size !== refs.length ||
          events.some(e => e.system_id !== id || !refs.includes(e.id) || e.acknowledged_at != null ||
            [e.host, e.program].some(v => v != null && typeof v !== 'string') ||
            typeof e.message !== 'string' || typeof e.timestamp !== 'string' ||
            !(Date.parse(snapshot.from) <= Date.parse(e.timestamp) && Date.parse(e.timestamp) <= Date.parse(snapshot.as_of)))) {
        throw new Error('Evidence changed');
      }
      // The read endpoint may return records in storage order.
      return [...events].sort((a, b) => refs.indexOf(a.id) - refs.indexOf(b.id));
    }
    void Promise.all([read(snapshot.system_id, row.client_refs), read(row.depends_on, row.provider_refs)])
      .then(result => {
        if (!current()) return;
        const [clients, providers] = result;
        if (Date.parse(clients[0].timestamp) !== Date.parse(row.first_seen) ||
            Date.parse(clients[clients.length - 1].timestamp) !== Date.parse(row.last_seen) ||
            clients.some((e, i) => i > 0 && Date.parse(e.timestamp) <= Date.parse(clients[i - 1].timestamp)) ||
            (row.basis === 'host' && [...clients, ...providers].some(e => !e.host || e.host !== clients[0].host))) {
          setError(true);
          return;
        }
        setSamples(result);
      })
      .catch(e => {
        if (!current()) return;
        if (e instanceof ApiResponseError && e.status === 401) onAuthError();
        else setError(true);
      });
    return () => ctrl.abort();
  }, [snapshot, row, session, onAuthError]);

  if (!session()) return null;
  if (error) return <p role="alert" className="attention-warning">Could not verify both sources. Refresh the suggestions.</p>;
  if (!samples) return <p role="status">Checking both sources…</p>;
  return <div className="dep-review">
    <p>{basis[row.basis][1]}</p>
    <div className="dep-samples">
      {samples.map((rows, index) => <div className="attention-evidence" key={index}>
        <strong>{index ? (row.basis === 'host' ? 'Possible host' : 'Possible provider') : 'Client'} · {names.get(index ? row.depends_on : snapshot.system_id)}</strong>
        {rows.map(e => <div key={e.id}>
          <small>{eventDates.format(new Date(e.timestamp))} · {[e.host, e.program].filter(Boolean).join(' / ') || 'Unknown sender'}</small>
          <pre dir="auto">{e.message}</pre>
        </div>)}
      </div>)}
    </div>
    {choose && <div className="attention-tools">
      <button type="button" className="btn btn-sm btn-outline" disabled={blocked || selected === row.depends_on}
        onClick={() => { if (session()) choose(row.depends_on); }}>
        {selected === row.depends_on ? 'Selected below' : 'Select provider'}
      </button>
      <small>Check the direction below and use Add dependency to save.</small>
    </div>}
  </div>;
}

export function DependencySuggestions({ systemId, names, selected, choose, reset, blocked, linked, cyclic, onAuthError }: Props) {
  const [session] = useState(() => captureSession());
  const [snapshot, setSnapshot] = useState<DependencySnapshot>();
  const [revision, setRevision] = useState(0);
  const [open, setOpen] = useState('');
  const [error, setError] = useState<'hidden'|'unavailable'>();
  useEffect(() => {
    const ctrl = new AbortController();
    const current = () => session() && !ctrl.signal.aborted;
    // Debounce system navigation. Each owner mounts a fresh panel.
    const timer = window.setTimeout(() => {
      if (!current()) return;
      void fetchDependencySuggestions(systemId, ctrl.signal)
        .then(data => { if (current()) setSnapshot(data); })
        .catch(e => {
          if (!current()) return;
          if (e instanceof ApiResponseError && e.status === 401) onAuthError();
          else setError(e instanceof ApiResponseError && (e.status === 403 || e.status === 404) ? 'hidden' : 'unavailable');
        });
    }, 160);
    return () => { window.clearTimeout(timer); ctrl.abort(); };
  }, [systemId, session, onAuthError, revision]);

  if (!session() || error === 'hidden' || snapshot?.status === 'unsupported') return null;
  const ready = snapshot?.status === 'ready' && snapshot.system_id === systemId;
  const suggestions = ready ? snapshot.suggestions.filter(s => names.has(s.depends_on) &&
    !linked.includes(s.depends_on) && !cyclic(s.depends_on)) : [];
  const shared = ready ? snapshot.shared.filter(s => names.has(s.system_id)) : [];
  const pending = !snapshot && !error;
  const unavailable = snapshot?.status === 'partial' ? 'History is incomplete. Refresh to check again.'
    : 'Could not verify recent activity. Try refreshing.';
  function refresh() {
    if (pending || blocked || !session()) return;
    if (suggestions.some(s => s.depends_on === selected)) reset();
    setOpen('');
    setError(undefined);
    setSnapshot(undefined);
    setRevision(n => n + 1);
  }

  return <section className="dep-discovery" aria-label="Recent activity">
    <header className="attention-head">
      <strong>Recent activity</strong>
      <button type="button" className="link-button" disabled={blocked || pending}
        onClick={refresh} aria-label="Refresh dependency suggestions">Refresh</button>
    </header>
    {!ready ? <small role="status">{pending ? 'Checking logs…' : unavailable}</small> : <>
      <small>History since {when(snapshot.from)} · Checked {when(snapshot.as_of)}</small>
      {!suggestions.length && !shared.length && <p>No new links to review.</p>}
      {suggestions.map(s => <article className="dep-candidate" key={s.depends_on}>
        <div className="attention-head">
          <div>
            <strong>{names.get(s.depends_on)}</strong>
            <span>{basis[s.basis][0]}</span>
          </div>
          <button type="button" className="btn btn-xs btn-outline" aria-expanded={open === s.depends_on}
            onClick={() => setOpen(open === s.depends_on ? '' : s.depends_on)}>
            {open === s.depends_on ? 'Hide evidence' : 'Review evidence'}
          </button>
        </div>
        <small>{s.basis === 'host' ? s.observations.toLocaleString() + ' active minutes' : count(s.observations)} · {when(s.first_seen)} – {when(s.last_seen)}</small>
        {open === s.depends_on && <Review row={s} snapshot={snapshot} session={session} names={names}
          selected={selected} blocked={blocked} choose={choose} onAuthError={onAuthError} />}
      </article>)}
      {shared.length > 0 && <div className="dep-shared">
        <strong>Shared observations</strong>
        {shared.map(s => <div key={s.system_id}>{names.get(s.system_id)}
          <small>{count(s.observations)} · {when(s.first_seen)} – {when(s.last_seen)}</small>
        </div>)}
        <p>Both systems logged the same events. This alone cannot establish a dependency.</p>
      </div>}
    </>}
  </section>;
}
