import { EventHistoryButton } from './EventHistory';
import { useEffect, useRef, useState } from 'react';
import {
  acknowledgeIncident, ApiResponseError, fetchEventsByIds, fetchIncidents,
  type DashboardSystem, type EventDetail, type Incident, type IncidentFeed,
} from '../api';
import { incidentGroups, type Combined } from './incidentGroups';
import { ServiceMap } from './ServiceMap';

interface Props {
  systems: DashboardSystem[];
  refreshed: Date;
  onOpen: (system: DashboardSystem) => void;
  onAuthError: () => void;
  sessionCurrent: () => boolean;
  canAcknowledge: boolean;
  canReadEvents: boolean;
  canViewMap: boolean;
  canManageMap: boolean;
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

type EvidenceKind = 'events' | 'failed calls' | 'endpoint reports';

function Evidence({ row, sessionCurrent, onAuthError, kind = 'events' }: Pick<Props, 'sessionCurrent'|'onAuthError'> & { row: Pick<Incident,'system_id'|'evidence'>; kind?: EvidenceKind }) {
  const [data, setData] = useState<EventDetail[]>();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const ids = [...new Set(row.evidence)].slice(0, 50);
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
      {pending ? 'Loading ' + kind + '…' : 'Show ' + kind + ' (' + ids.length + ')'}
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
    <button type="button" className="btn btn-xs btn-outline" onClick={() => setData(undefined)}>Hide {kind}</button>
  </div>;
}

export function IncidentPanel({ systems, refreshed, onOpen, canAcknowledge, canReadEvents, canViewMap, canManageMap, onAuthError, sessionCurrent }: Props) {
  const [showMap, setShowMap] = useState(false);
  const [feed, setFeed] = useState<IncidentFeed>();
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
      setFeed(data);
      setWarning('');
      setBlocked(false);
    }).catch(error => {
      if (!current()) return;
      if (error instanceof ApiResponseError) {
        if (error.status === 401) { onAuthError(); return; }
        if (error.status === 404 || error.status === 403) {
          setFeed(undefined);
          setShowMap(false);
          setWarning('');
          return;
        }
      }
      setFeed(prev => prev && { incidents: prev.incidents });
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
      setFeed(prev => prev && { incidents: prev.incidents.map(existing => existing.id === row.id ? result : existing) });
      setStatus(close?'Incident closed. Future observations can open a new episode.':'Incident acknowledged. Linked event scores are unchanged.');
    } catch (error) {
      if (!active.current || !sessionCurrent()) return;
      if (error instanceof ApiResponseError && error.status === 401) { onAuthError(); return; }
      setFeed(prev => prev && { incidents: prev.incidents });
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

  const rows = feed?.incidents;
  if (!sessionCurrent() || (!rows && !warning)) return null;
  const groups: Record<Level, (Incident | Combined)[]> = { action: [], review: [], history: [] };
  const byId = new Map(rows?.map(r => [r.id, r]));
  const names = new Map(systems.map(s => [s.id, s]));
  const links = incidentGroups(feed, names, byId);
  for (const group of links.groups) groups[group.level].push(group);
  const siblings = new Map<string, Incident[]>();
  const nested = new Set<string>();
  for (const row of rows || []) {
    const root = row.parent_id && byId.get(row.parent_id);
    // Legacy parent IDs are not proof of a cross-system relationship.
    // Do not sweep unrelated local siblings into a cross-system group.
    // The board expands one level only. A cycle, self-link or deeper
    // parent chain must not hide a card outside the rendered list.
    if (root && !root.parent_id && !links.claimed.has(row.id) && !links.claimed.has(root.id) &&
        row.state==='open' && root.state==='open' && root.system_id===row.system_id && root.level===row.level) {
      const family=siblings.get(root.id) ?? [];
      family.push(row);siblings.set(root.id,family);
      nested.add(row.id);
    }
  }
  for (const row of rows || []) {
    if (!links.claimed.has(row.id) && !nested.has(row.id)) groups[lane(row)].push(row);
  }
  const current = selected ?? (groups.action.length ? 'action' : groups.review.length ? 'review' : 'action');
  const items = groups[current].sort((a,b) =>
    (current === 'history' ? 0 : Number('state' in a && a.state === 'acknowledged') -
      Number('state' in b && b.state === 'acknowledged')) || Date.parse(b.last_seen) - Date.parse(a.last_seen));

  function evidence(row: Pick<Incident,'system_id'|'evidence'>, key: string, kind?: EvidenceKind) {
    return canReadEvents && <Evidence key={key+'/'+row.evidence.join('/')} row={row} kind={kind}
      sessionCurrent={sessionCurrent} onAuthError={onAuthError} />;
  }

  function details(row: Incident, inGroup = false, kind?: EvidenceKind) {
    const system = names.get(row.system_id);
    return <div className="attention-detail">
      <p>{row.detail}</p>
      <p className="attention-meta">First seen {date(row.first_seen)}
        {inGroup && ' · Last seen ' + date(row.last_seen)}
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
        {system && !inGroup && <button type="button" className="btn btn-sm btn-outline" onClick={() => onOpen(system)}>Open system</button>}
        {evidence(row, row.id + '/' + row.updated_at, kind)}
      </div>
    </div>;
  }

  function combined(group: Combined) {
    const show = expanded === group.id;
    const { cause } = group;
    const causeLabel = group.confirmed === true ? 'Confirmed cause' : 'Probable cause';
    const others = group.systems.filter(s => s.role !== 'cause').map(s => names.get(s.system_id)!.name);
    const hasRows = group.systems.some(s => s.incident_ids.length);
    return <article key={group.id} data-level={group.level} className="attention-item attention-combined">
      <button type="button" className="attention-summary" aria-expanded={show}
        onClick={() => setExpanded(show ? undefined : group.id)}>
        <span className="attention-system">{group.systems.length} systems</span>
        <span className="attention-title">
          {cause ? <>{causeLabel} · {names.get(cause.system_id)!.name} · {cause.title}
            {cause.resource && ' · '+cause.resource}</> :
            <>{group.http_status && 'HTTP '+group.http_status+' · '}Shared observations · Cause unknown</>}
          <small>{cause ? 'Affected' : 'Observed by'} · {others.join(', ')}</small>
        </span>
        <span className="attention-count">{group.observations.toLocaleString()} {group.observations===1?'observation':'observations'}</span>
        <span className="attention-time">Last seen {date(group.last_seen)}</span>
        <span className="attention-arrow" aria-hidden="true">{show ? '−' : '+'}</span>
      </button>
      {show && <div className="attention-combined-body">
        <p>{group.reason}</p>
        <p className="attention-meta">First match {date(group.first_seen)} · {hasRows
          ? 'Actions apply to individual incidents only.'
          : 'Based on matching events. Open either system to investigate.'}</p>
        {group.systems.map(member => {
          const system = names.get(member.system_id)!;
          const members = member.incident_ids.map(id => byId.get(id)!);
          const included = new Set(members.flatMap(row => row.evidence));
          const extra = member.evidence.filter(id => !included.has(id));
          const calls = member.role === 'affected' && extra.length > 0;
          const role = member.role==='cause' ? causeLabel : member.role==='affected' ? 'Affected' : 'Observer';
          return <section key={system.id} className="attention-member" aria-label={role+' · '+system.name}>
            <div className="attention-tools">
              <strong><small>{role}</small>{system.name}</strong>
              <button type="button" className="btn btn-sm btn-outline" onClick={() => onOpen(system)}>Open system</button>
              {extra.length > 0 && evidence({system_id:system.id, evidence:extra}, system.id, calls ? 'failed calls' : 'events')}
            </div>
            {members.map(row => <div key={row.id} data-level={row.level}>
              <p className="attention-signal">{row.title}{row.resource && ' · ' + row.resource}
                {row.observed_host && <small> · Host {row.observed_host}</small>}
                <span>{labels[row.level]}</span>
              </p>
              {details(row,true,calls ? 'endpoint reports' : 'events')}
            </div>)}
          </section>;
        })}
      </div>}
    </article>;
  }

  return <section className="attention-panel" aria-label="Incidents">
    <div className="attention-head">
      <div className="attention-tools">
        <h2>Incidents</h2>
        {canViewMap && <button type="button" className="btn btn-sm btn-outline service-map-launch"
          aria-haspopup="dialog" onClick={() => setShowMap(true)}>
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <rect x="7" y="1" width="6" height="5" rx="1" />
            <path d="M10 6v4M4 14v-4h12v4" />
            <rect x="1" y="14" width="6" height="5" rx="1" /><rect x="13" y="14" width="6" height="5" rx="1" />
          </svg> Service map
        </button>}
      </div>
      {canViewMap && showMap && <ServiceMap key={canManageMap ? 'manage' : 'read'} canManage={canManageMap}
        sessionCurrent={sessionCurrent} onAuthError={onAuthError} close={() => setShowMap(false)}
        onChange={() => {
          // A rejection or a lost response can also make a badge stale.
          // Drop the old proof now, before a new board request completes.
          serial.current++;
          setFeed(prev => prev && { incidents: prev.incidents });
          setRetry(n => n + 1);
        }} />}
      <div role="group" aria-label="Filter incidents" className="attention-filters">
        {(['action','review','history'] as const).map(group =>
          <button key={group} type="button" data-level={group} aria-pressed={current === group}
            onClick={() => { setSelected(group); setMore(false); setExpanded(undefined); }}>
            {labels[group]} <strong>{groups[group].length}</strong>
          </button>)}
      </div>
    </div>
    {warning && <p role="alert">{warning} <button className="link-button" onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
    {links.notice && <p className="attention-meta" role="status">{links.notice}</p>}
    {status && <p role="status">{status}</p>}
    {rows && !items.length && <p className="attention-quiet">
      {current === 'action' ? 'No incidents listed for immediate action.' : current === 'review' ? 'No incidents listed for review.' : 'No recent incident history.'}
    </p>}
    {current === 'history' && rows && items.length > 0 &&
      <p className="attention-quiet">Low-priority observations and up to 100 recent closed incidents. Check the closure reason before assuming recovery.</p>}
    {items.slice(0, more ? undefined : 4)
      .flatMap(r=>unfold===r.id?[r,...(siblings.get(r.id)??[])]:[r]).map(row => {
      if ('basis' in row) return combined(row);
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
            {row.observed_host && <small>Host · {row.observed_host}</small>}
            {row.state !== 'open' && <span className="attention-state">{row.state === 'resolved' ? 'closed' : row.state}</span>}
            {parent && !parent.parent_id && parent.system_id === row.system_id && <small>Related to {names.get(parent.system_id)?.name || 'another system'} · {parent.title}</small>}
            {related.length>0 && <small>{related.length+1} related signals · {total.toLocaleString()} events on one sender</small>}
          </span>
          <span className="attention-count">{row.count.toLocaleString()} {row.kind === 'instability' ? 'interruptions' : row.count === 1 ? 'event' : 'events'}{duration && ' · ' + duration}</span>
          <span className="attention-time">Last seen {date(row.last_seen)}</span>
          <span className="attention-arrow" aria-hidden="true">{show ? '−' : '+'}</span>
        </button>
        {related.length>0 && <button className="link-button" type="button" onClick={()=>setUnfold(unfold===row.id?undefined:row.id)}
          aria-expanded={unfold===row.id}>{unfold===row.id?'Hide related signals':'Show related signals'}</button>}
        {show && details(row)}
      </article>;
    })}
    {items.length > 4 && <button className="link-button" onClick={() => setMore(!more)}>{more ? 'Show fewer' : 'Show all ' + items.length}</button>}
  </section>;
}
