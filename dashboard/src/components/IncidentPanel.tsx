import { EventHistoryButton } from './EventHistory';
import { useEffect, useRef, useState } from 'react';
import {
  acknowledgeIncident, ApiResponseError, fetchEventsByIds, fetchIncidents,
  type DashboardSystem, type EventDetail, type Incident,
} from '../api';

interface Props {
  systems: DashboardSystem[];
  refreshed: Date;
  onOpen: (system: DashboardSystem) => void;
  onAuthError: () => void;
  sessionCurrent: () => boolean;
  canAcknowledge: boolean;
  canReadEvents: boolean;
}

const labels = { action: 'Needs action', review: 'Review', history: 'History' };
type Level = Incident['level'];

function lane(row: Incident): Level {
  return row.state === 'resolved' ? 'history' : row.level;
}

function date(value: string) {
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }) : 'Unknown time';
}

function elapsed(item: Incident) {
  const span = Date.parse(item.resolved_at || item.last_seen) - Date.parse(item.first_seen);
  if (span < 1000 || !Number.isFinite(span)) return '';
  const minutes = Math.floor(span / 60000);
  return minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm'
    : minutes ? minutes + 'm' : Math.floor(span / 1000) + 's';
}

function Evidence({ row, sessionCurrent, onAuthError }: Pick<Props, 'sessionCurrent'|'onAuthError'> & { row: Incident }) {
  const [data, setData] = useState<EventDetail[]>();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const ids = [...new Set(row.evidence)].slice(0, 10);
  async function load() {
    if (pending || !live.current || !sessionCurrent()) return;
    setPending(true);
    setFailed(false);
    try {
      const { events } = await fetchEventsByIds(ids, row.system_id);
      if (!live.current || !sessionCurrent()) return;
      if (!Array.isArray(events) || events.some(e => e?.system_id !== row.system_id || !ids.includes(e.id) ||
          typeof e.message !== 'string') || new Set(events.map(e => e.id)).size !== events.length) {
        throw new Error('Mismatching incident evidence');
      }
      setData(events);
    } catch (err) {
      if (!live.current || !sessionCurrent()) return;
      if (err instanceof ApiResponseError && err.status === 401) onAuthError();
      else setFailed(true);
    } finally {
      if (live.current) setPending(false);
    }
  }
  if (!ids.length || !sessionCurrent()) return null;
  if (!data) return <>
    <button type="button" className="btn btn-xs btn-outline" disabled={pending} onClick={load}>
      {pending ? 'Loading events…' : 'Show events (' + ids.length + ')'}
    </button>
    {failed && <span role="alert">Could not verify event evidence. Try again.</span>}
  </>;
  return <div className="attention-evidence">
    {data.length < ids.length && <p>Some linked events are unavailable.</p>}
    {data.map(e => <div key={e.id}>
      <span>{date(e.timestamp)} · {e.host || e.program || 'Unknown sender'} · {e.severity || 'Unknown level'}</span>
      <pre>{e.message}</pre>
      <EventHistoryButton event={e}/>
    </div>)}
    <button type="button" className="btn btn-xs btn-outline" onClick={() => setData(undefined)}>Hide events</button>
  </div>;
}

export function IncidentPanel({ systems, refreshed, onOpen, canAcknowledge, canReadEvents, onAuthError, sessionCurrent }: Props) {
  const [rows, setRows] = useState<Incident[]>();
  const [selected, setSelected] = useState<Level>();
  const [expanded, setExpanded] = useState<string>();
  const [more, setMore] = useState(false);
  const [unfold, setUnfold] = useState<string>();
  const [status, setStatus] = useState('');
  const [warning, setWarning] = useState('');
  const [blocked, setBlocked] = useState(false);
  const [pending, setPending] = useState('');
  const [retry, setRetry] = useState(0);
  const writing = useRef(false);
  const active = useRef(false);
  const serial = useRef(0);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (writing.current || !sessionCurrent()) return;
    const read = ++serial.current;
    const ctrl = new AbortController();
    const current = () => read === serial.current && !ctrl.signal.aborted && sessionCurrent();
    void fetchIncidents(ctrl.signal).then(data => {
      if (!current()) return;
      setRows(data);
      setWarning('');
      setBlocked(false);
    }).catch(error => {
      if (!current()) return;
      if (error instanceof ApiResponseError) {
        if (error.status === 401) { onAuthError(); return; }
        if (error.status === 404 || error.status === 403) {
          setRows(undefined);
          setWarning('');
          return;
        }
      }
      setWarning('Could not refresh incidents. Any rows shown are from an earlier snapshot.');
      setBlocked(true);
    });
    return () => ctrl.abort();
  }, [refreshed, sessionCurrent, onAuthError, retry]);

  async function ack(row: Incident, close=false) {
    if (!sessionCurrent() || !active.current || writing.current || blocked || row.state !== (close?'acknowledged':'open') || !canAcknowledge) return;
    if (close && !window.confirm('Close this incident after checking the evidence? Other services and future alerts are unaffected.')) return;
    writing.current = true;
    serial.current++;
    setPending(row.id);
    setStatus('');
    try {
      const result = await acknowledgeIncident(row,close);
      if (!active.current || !sessionCurrent()) return;
      setRows(prev => prev?.map(existing => existing.id === row.id ? result : existing));
      setStatus(close?'Incident closed. Future observations can open a new episode.':'Incident acknowledged. Linked event scores are unchanged.');
    } catch (error) {
      if (!active.current || !sessionCurrent()) return;
      if (error instanceof ApiResponseError && error.status === 401) { onAuthError(); return; }
      setStatus(error instanceof ApiResponseError && error.status === 409
        ? close ? 'This incident changed. Review its latest state before closing.' : 'This incident changed. Review its latest state before acknowledging.'
        : close ? 'Closure unconfirmed. Check the refreshed incident before retrying.' : 'Acknowledgement unconfirmed. Check the refreshed incident before retrying.');
      setBlocked(true);
    } finally {
      writing.current = false;
      if (active.current && sessionCurrent()) {
        setPending('');
        setRetry(n => n + 1);
      }
    }
  }

  if (!sessionCurrent() || (!rows && !warning)) return null;
  const groups: Record<Level, Incident[]> = { action: [], review: [], history: [] };
  const byId = new Map(rows?.map(r => [r.id, r]));
  const names = new Map(systems.map(s => [s.id, s]));
  const affected = new Map<string, Set<string>>();
  const siblings = new Map<string, Incident[]>();
  for (const row of rows || []) {
    const root=row.parent_id && byId.get(row.parent_id);
    if (root && row.state==='open' && root.state==='open' && root.system_id===row.system_id && root.level===row.level) {
      const family=siblings.get(root.id) ?? [];
      family.push(row);siblings.set(root.id,family);
    }
  }
  for (const row of rows || []) {
    if (row.parent_id && siblings.get(row.parent_id)?.includes(row)) continue;
    groups[lane(row)].push(row);
    if (row.parent_id && row.state !== 'resolved') {
      const set = affected.get(row.parent_id) || new Set<string>();
      set.add(names.get(row.system_id)?.name || 'Unknown system');
      affected.set(row.parent_id, set);
    }
  }
  // A correlated symptom may still need independent action. Never hide it under a lower-priority parent.
  const current = selected ?? (groups.action.length ? 'action' : groups.review.length ? 'review' : 'action');
  const items = groups[current].sort((a,b) =>
    (current === 'history' ? 0 : Number(a.state === 'acknowledged') - Number(b.state === 'acknowledged')
      || Number(!!a.parent_id) - Number(!!b.parent_id)) || Date.parse(b.last_seen) - Date.parse(a.last_seen));
  return <section className="attention-panel" aria-label="Incidents">
    <div className="attention-head">
      <h2>Incidents</h2>
      <div role="group" aria-label="Filter incidents" className="attention-filters">
        {(['action','review','history'] as const).map(group =>
          <button key={group} type="button" data-level={group} aria-pressed={current === group}
            onClick={() => { setSelected(group); setMore(false); setExpanded(undefined); }}>
            {labels[group]} <strong>{groups[group].length}</strong>
          </button>)}
      </div>
    </div>
    {warning && <p role="alert">{warning} <button className="link-button" onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
    {status && <p role="status">{status}</p>}
    {rows && !items.length && <p className="attention-quiet">
      {current === 'action' ? 'No incidents listed for immediate action.' : current === 'review' ? 'No incidents listed for review.' : 'No recent incident history.'}
    </p>}
    {current === 'history' && rows && items.length > 0 &&
      <p className="attention-quiet">Low-priority observations and up to 100 recent closed incidents. Check the closure reason before assuming recovery.</p>}
    {items.slice(0, more ? undefined : 4)
      .flatMap(r=>unfold===r.id?[r,...(siblings.get(r.id)??[])]:[r]).map(row => {
      const related=siblings.get(row.id)??[];
      const total=related.reduce((sum,r)=>sum+r.count,row.count);
      const system = names.get(row.system_id);
      const parent = row.parent_id && byId.get(row.parent_id);
      const show = expanded === row.id;
      const duration = elapsed(row);
      return <article key={row.id} data-level={current} className="attention-item">
        <button type="button" className="attention-summary" aria-expanded={show} onClick={() => setExpanded(show ? undefined : row.id)}>
          <span className="attention-system">{system?.name || 'Unknown system'}</span>
          <span className="attention-title">{row.title}{row.resource && ' · ' + row.resource}
            {row.state !== 'open' && <span className="attention-state">{row.state === 'resolved' ? 'closed' : row.state}</span>}
            {parent && <small>Related to {names.get(parent.system_id)?.name || 'another system'} · {parent.title}</small>}
            {related.length>0 && <small>{related.length+1} related signals · {total.toLocaleString()} events on one sender</small>}
            {affected.has(row.id) && <small>Linked systems · {[...affected.get(row.id)!].join(', ')}</small>}
          </span>
          <span className="attention-count">{row.count.toLocaleString()} {row.kind === 'instability' ? 'interruptions' : row.count === 1 ? 'event' : 'events'}{duration && ' · ' + duration}</span>
          <span className="attention-time">Last seen {date(row.last_seen)}</span>
          <span className="attention-arrow" aria-hidden="true">{show ? '−' : '+'}</span>
        </button>
        {related.length>0 && <button className="link-button" type="button" onClick={()=>setUnfold(unfold===row.id?undefined:row.id)}
          aria-expanded={unfold===row.id}>{unfold===row.id?'Hide related signals':'Show related signals'}</button>}
        {show && <div className="attention-detail">
          <p>{row.detail}</p>
          <p className="attention-meta">First seen {date(row.first_seen)}
            {row.acknowledged_at && ' · Acknowledged ' + date(row.acknowledged_at)}
            {row.resolved_at && ' · Closed ' + date(row.resolved_at)}</p>
          <div className="attention-tools">
            {canAcknowledge && row.state === 'open' && current !== 'history' &&
              <button type="button" className="btn btn-sm" disabled={!!pending || blocked} onClick={() => void ack(row)}>
                {pending === row.id ? 'Acknowledging…' : 'Acknowledge incident'}
              </button>}
            {canAcknowledge && row.state === 'acknowledged' &&
              <button type="button" className="btn btn-sm btn-outline" disabled={!!pending||blocked}
                onClick={()=>void ack(row,true)}>{pending === row.id ? 'Closing…' : 'Close incident'}</button>}
            {system && <button type="button" className="btn btn-sm btn-outline" onClick={() => onOpen(system)}>Open system</button>}
            {canReadEvents && <Evidence key={row.id + '/' + row.updated_at} row={row} sessionCurrent={sessionCurrent} onAuthError={onAuthError} />}
          </div>
        </div>}
      </article>;
    })}
    {items.length > 4 && <button className="link-button" onClick={() => setMore(!more)}>{more ? 'Show fewer' : 'Show all ' + items.length}</button>}
  </section>;
}
