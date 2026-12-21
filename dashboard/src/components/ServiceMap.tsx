import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ApiResponseError, fetchTopology, changeTopology, poolName,
  type ProviderLink, type RoleSetting, type Topology, type TopologyIncident, type TopologyWrite,
} from '../api';
import './serviceMap.css';

type Props = {
  canManage: boolean;
  sessionCurrent: () => boolean;
  close: () => void;
  onChange: () => void;
  onAuthError: () => void;
};
type Lookup = (id: string) => string;
const roleNames = { unspecified: 'Unspecified', required: 'Required', optional: 'Optional', standby: 'Standby' };
const basisNames = { host: 'Co-location', target: 'Calls', trace: 'Traces' };
const stamp = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const when = (value: string) => stamp.format(new Date(value));
const rolesOf = (items: RoleSetting[]) => items.map(({ depends_on, role, pool }) => ({ depends_on, role, pool }));
const labelOf = (edge: RoleSetting) => roleNames[edge.role] + (edge.pool ? ' · ' + edge.pool : '');

function roleError(providers: RoleSetting[]) {
  const pools = new Map<string, { required: number; standby: number }>();
  for (const { role, pool } of providers) {
    if (role === 'standby' && !pool) return 'Assign every standby to a pool with a required provider.';
    if (!pool) continue;
    if (role !== 'standby' && role !== 'required') return 'Only required and standby providers can share a pool.';
    if (!poolName.test(pool)) return 'Use 1–32 lowercase letters, digits, underscores or hyphens. Start with a letter or digit.';
    const totals = pools.get(pool) ?? { required: 0, standby: 0 };
    totals[role]++;
    pools.set(pool, totals);
  }
  for (const [pool, totals] of pools) {
    if (totals.required !== 1 || !totals.standby) return 'Pool “' + pool + '” needs one required provider and at least one standby.';
  }
}

// A saved edge is context, not automatically a sole path. Withhold
// decisions if a read mixes a former cause with a newly optional or
// redundant route. Leave the graph available to inspect and repair.
function checkedSnapshot(data: Topology): Topology {
  if (data.status !== 'ready' || !data.incidents.length) return data;
  const eligible = new Set<string>();
  const blocked = new Set<string>();
  for (const e of data.edges) {
    if (e.review_roles) blocked.add(e.system_id);
    if (!e.pool && (e.role === 'required' || e.role === 'unspecified')) {
      eligible.add(e.system_id + '/' + e.depends_on);
    }
  }
  if (data.incidents.some(i => i.affected.some(client =>
    blocked.has(client) || !eligible.has(client + '/' + i.cause_system_id)))) {
    return { ...data, status: 'partial', incidents: [] };
  }
  return data;
}

function verifiedChange(data: Topology, change: TopologyWrite, previous: Topology) {
  if ('providers' in change) {
    const saved = new Map(data.edges.filter(e => e.system_id === change.system_id).map(e => [e.depends_on, e]));
    return saved.size === change.providers.length && change.providers.every(p => {
      const e = saved.get(p.depends_on);
      return e && !e.review_roles && e.role === p.role && e.pool === p.pool;
    });
  }
  // A cause ID is stable across changes to evidence and affected services.
  // In particular, a new unconfirmed episode is not proof of withdrawal.
  const prior = previous.incidents.find(i => i.id === change.id);
  const current = data.incidents.find(i => i.id === change.id);
  if (!prior || !current || data.status !== 'ready' || data.version !== previous.version ||
      current.confirmed !== change.confirmed || current.token === change.token ||
      prior.cause_system_id !== current.cause_system_id || prior.observations !== current.observations ||
      prior.first_seen !== current.first_seen || prior.last_seen !== current.last_seen) return false;
  const affected = new Set(prior.affected);
  return current.affected.length === affected.size && current.affected.every(id => affected.has(id));
}

function RoleEditor({ draft, canSave, update, name, system, busy, cancel, apply }: {
  draft: RoleSetting[]; canSave: boolean; update: (draft: RoleSetting[]) => void; name: Lookup; system: string;
  busy: boolean; cancel: () => void; apply: () => void;
}) {
  const warning = roleError(draft);
  function change(index: number, patch: Partial<RoleSetting>) {
    update(draft.map((d, i) => i === index ? { ...d, ...patch } : d));
  }
  return <section className="sm-roles" aria-label="Provider roles">
    <h3>Providers used by {system}</h3>
    <p>Required services support normal operation. Optional services provide extra features. To model redundancy, give one required provider and its standby providers the same pool name.</p>
    {draft.map((p, index) => <div className="sm-role-line" key={p.depends_on}>
      <strong>{name(p.depends_on)}</strong>
      <label>Role
        <select aria-label={'Role for ' + name(p.depends_on)} disabled={busy} value={p.role}
          onChange={e => {
            const role = e.target.value as RoleSetting['role'];
            change(index, { role, pool: role === 'required' || role === 'standby' ? p.pool : null });
          }}>
          {Object.entries(roleNames).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
      </label>
      {(p.role === 'required' || p.role === 'standby') && <label>Pool {p.role === 'required' && '(optional)'}
        <input aria-label={'Pool for ' + name(p.depends_on)} value={p.pool ?? ''} disabled={busy}
          spellCheck={false} maxLength={32} autoComplete="off" onChange={e => change(index, { pool: e.target.value || null })} />
      </label>}
    </div>)}
    {warning ? <p className="sm-warning" role="alert">{warning}</p>
      : <p>Changing provider roles expires current cause confirmations across the map.</p>}
    <div className="sm-line sm-actions">
      <button type="button" className="btn btn-outline btn-sm" disabled={busy} onClick={cancel}>Cancel</button>
      <button type="button" className="btn btn-sm" disabled={busy || !!warning || !canSave} onClick={apply}>Save roles</button>
    </div>
  </section>;
}

function History({ edges, selected, name, period, setPeriod }: {
  edges: ProviderLink[]; selected: string; name: Lookup; period: 7 | 30; setPeriod: (period: 7 | 30) => void;
}) {
  return <section className="sm-history" aria-label="Link history">
    <div className="sm-line">
      <h3>Link history</h3>
      <div className="sm-tabs" role="group" aria-label="History range">
        {([7, 30] as const).map(days => <button type="button" key={days} aria-pressed={period === days}
          onClick={() => setPeriod(days)}>{days} days</button>)}
      </div>
    </div>
    <p>Matches count checks with supporting evidence. Coverage shows how many two-hour intervals were checked. Gaps cannot disprove a link.</p>
    <div className="sm-table">
      <div className="sm-h-row sm-h-head" aria-hidden="true">
        <span>Linked system</span><span>Days seen</span><span>Matches / checks</span><span>Last observed</span>
      </div>
      {edges.map(edge => {
        const h = edge.history;
        const days = h[`days${period}`], checks = h[`checks${period}`], hits = h[`observed${period}`];
        const provider = edge.system_id === selected;
        return <div className="sm-h-row" key={edge.system_id + edge.depends_on}>
          <div><strong>{name(provider ? edge.depends_on : edge.system_id)}</strong>
            <small>{provider ? 'Provider' : 'Client'} · {labelOf(edge)}</small>
            {h.review && <span className="sm-review">Review link</span>}
          </div>
          <div><span className="sm-mobile">Days seen </span>{checks ? days : '—'}</div>
          <div><span className="sm-mobile">Matches / checks </span>{checks ? hits + ' / ' + checks : 'No checks'}
            {checks > 0 && <span className="sm-gauge"><span style={{ width: (100 * hits / checks) + '%' }} /></span>}
            <small>Coverage {checks} / {period * 12}</small>
          </div>
          <div><span className="sm-mobile">Last observed </span>{h.last_seen ? when(h.last_seen) : 'No record'}
            {h.basis && <small>{basisNames[h.basis]}</small>}
          </div>
        </div>;
      })}
    </div>
    {edges.some(e => e.history.review) && <p className="sm-warning">Flagged links had earlier evidence and a week of continuous checks without a match. Verify them before removing any in Settings.</p>}
  </section>;
}

function Impact({ incident, name, canManage, confirming, blocked, choose, commit }: {
  incident: TopologyIncident; name: Lookup; canManage: boolean; confirming: boolean; blocked: boolean;
  choose: (id: string) => void; commit: () => void;
}) {
  const undo = incident.confirmed;
  const title = name(incident.cause_system_id);
  return <section aria-label={'Observed impact from ' + title} className="sm-impact">
    <div className="sm-line">
      <h3>{undo ? 'Confirmed cause' : 'Probable cause'} · {title}</h3>
      {canManage && !confirming && <button className="btn btn-outline btn-sm" type="button"
        disabled={blocked} onClick={() => choose(incident.id)}>{undo ? 'Undo confirmation' : 'Confirm cause'}</button>}
    </div>
    <p>Observed impact on <strong>{incident.affected.map(name).join(', ')}</strong></p>
    <small>{incident.observations.toLocaleString()} observations · {when(incident.first_seen)} – {when(incident.last_seen)}</small>
    {confirming && <div className="sm-approval">
      <p>{undo ? 'Withdraw this cause confirmation?' : 'Have you verified that ' + title + ' caused this incident?'} Confirmation expires when affected systems or evidence change. This action will not acknowledge or close incidents.</p>
      <div className="sm-line sm-actions">
        <button type="button" className="btn btn-sm btn-outline" onClick={() => choose('')} disabled={blocked}>Cancel</button>
        <button type="button" className="btn btn-sm" onClick={commit} disabled={blocked}>{undo ? 'Withdraw confirmation' : 'Confirm verified cause'}</button>
      </div>
    </div>}
  </section>;
}

function FocusMap({ data, id, setId, canManage, pending, commit, locked, name }: {
  data: Topology; id: string; setId: (id: string) => void; canManage: boolean;
  pending: boolean; commit: (change: TopologyWrite) => void; locked: (v: boolean) => void; name: Lookup;
}) {
  const [search, setSearch] = useState('');
  const [period, setPeriod] = useState<7 | 30>(7);
  const [roles, setRoles] = useState<RoleSetting[]>();
  const [confirming, setConfirming] = useState('');
  const title = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const providers = data.edges.filter(e => e.system_id === id);
  // A malformed saved role falls back to Unspecified. Allow explicit repair
  // even if the operator wants to keep that exact value.
  const canSave = providers.some(e => e.review_roles) || !!roles?.some((p, i) => p.role !== providers[i].role || p.pool !== providers[i].pool);
  const clients = data.edges.filter(e => e.depends_on === id);
  const linked = [...providers, ...clients];
  const incidents = data.status === 'ready' ? data.incidents : [];
  const involved = incidents.filter(i => i.cause_system_id === id || i.affected.includes(id));
  const impacts = new Map<string, string>();
  // Independent groups can involve the same system. Do not promote one
  // incident's confirmation to a system-wide statement about the others.
  function mark(system: string, label: string) {
    const previous = impacts.get(system);
    impacts.set(system, previous && previous !== label ? 'Multiple incidents' : label);
  }
  for (const i of incidents) {
    for (const a of i.affected) mark(a, 'Affected');
    mark(i.cause_system_id, i.confirmed ? 'Confirmed cause' : 'Probable cause');
  }
  const review = new Set(data.edges.filter(e => e.review_roles).map(e => e.system_id));
  const counts = new Map<string, number>();
  for (const link of data.edges) {
    for (const endpoint of [link.system_id, link.depends_on]) counts.set(endpoint, (counts.get(endpoint) ?? 0) + 1);
  }
  const query = search.trim().toLowerCase();
  const matches = data.systems.filter(s => name(s.id).toLowerCase().includes(query))
    .sort((a,b) => Number(review.has(b.id)) - Number(review.has(a.id)) ||
      Number(impacts.has(b.id)) - Number(impacts.has(a.id)) || a.name.localeCompare(b.name));
  const disabled = pending || !!roles || !!confirming;
  function focus(next: string) {
    if (disabled) return;
    setId(next);
    setSearch('');
    content.current?.scrollTo(0, 0);
    title.current?.focus({ preventScroll: true });
    title.current?.scrollIntoView({ block: 'nearest' });
  }
  function edit(next?: RoleSetting[]) {
    setRoles(next);
    locked(!!next);
  }
  function choose(next: string) {
    setConfirming(next);
    locked(!!next);
  }
  function neighbors(upstream: boolean) {
    const rows = upstream ? providers : clients;
    return <div className="sm-stack">
      <h4>{upstream ? 'Providers' : 'Clients'} · {rows.length}</h4>
      {!rows.length && <span className="sm-none">None linked</span>}
      {rows.map(edge => {
        const other = upstream ? edge.depends_on : edge.system_id;
        const impactsHere = involved.filter(i => i.cause_system_id === edge.depends_on && i.affected.includes(edge.system_id));
        return <button type="button" className="sm-node" key={other} disabled={disabled}
          aria-label={'Focus ' + name(other)} onClick={() => focus(other)} data-linked={impactsHere.length > 0}>
          <strong>{name(other)}</strong>
          <small>{labelOf(edge)}</small>
          {impactsHere.length > 0 && <span className="sm-impact-label">{upstream ? (impactsHere.every(i => i.confirmed) ? 'Confirmed cause' : 'Probable cause') : 'Affected'}</span>}
        </button>;
      })}
    </div>;
  }
  return <div className="sm-layout">
    <aside className="sm-rail" aria-label="System picker">
      <div className="sm-line">
        <h3>Systems · {data.systems.length.toLocaleString()}</h3>
        <small>Links</small>
      </div>
      <input type="search" aria-label="Find a system" placeholder="Find a system" disabled={disabled}
        value={search} onChange={e => setSearch(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && matches.length === 1) focus(matches[0].id); }} />
      <div className="sm-list">
        {!matches.length && <p>No matching systems</p>}
        {matches.map(system => <button type="button" key={system.id} disabled={disabled}
          aria-pressed={id === system.id} onClick={() => focus(system.id)}>
          <span>{name(system.id)}{impacts.has(system.id) && <small className="sm-impact-label">{impacts.get(system.id)}</small>}
            {review.has(system.id) && <small className="sm-impact-label">Review roles</small>}
          </span>
          <span className="sm-degree" title="Direct links">{counts.get(system.id) ?? 0}</span>
        </button>)}
      </div>
    </aside>
    <div className="sm-content" ref={content}>
      <div className="sm-line">
        <h2 ref={title} tabIndex={-1}>{name(id)}</h2>
        {canManage && !!providers.length && !roles && <button type="button" className="btn btn-sm btn-outline"
          disabled={disabled} onClick={() => edit(rolesOf(providers))}>Edit roles</button>}
      </div>
      {(data.status === 'partial' || review.has(id)) && <p role="status" className="sm-warning">
        {data.status === 'partial' && 'Some evidence is unavailable. '}{review.size > 0 && <>
        Check provider roles for <strong>{[...review].map(name).join(', ')}</strong>. </>}{roles
        ? 'Invalid roles may appear as Unspecified. Save only after you verify all providers.'
        : 'Check the saved roles and refresh before confirming any cause.'}</p>}
      {!roles && linked.length > 0 && <>
        <p>Possible impact flows from providers to clients. Highlighted links show observed impact.</p>
        <div className="sm-graph" aria-label="Possible impact paths" role="group">
          {neighbors(true)}
          <span aria-hidden="true" className="sm-flow" data-active={providers.length > 0} />
          <div className="sm-stack">
            <h4>Selected system</h4>
            <div className="sm-node sm-focus">
              <strong>{name(id)}</strong>
              <small>{impacts.get(id) ?? (data.status === 'ready' ? 'No linked incident' : 'Evidence incomplete')}</small>
            </div>
          </div>
          <span aria-hidden="true" className="sm-flow" data-active={clients.length > 0} />
          {neighbors(false)}
        </div>
      </>}
      {roles && <RoleEditor draft={roles} canSave={canSave} update={setRoles} name={name} system={name(id)} busy={pending}
        cancel={() => edit()} apply={() => {
          if (!pending && canSave && !roleError(roles)) commit({ expected_version: data.version, system_id: id, providers: roles });
        }} />}
      {!roles && involved.map(i => <Impact key={i.id} incident={i} name={name}
        canManage={canManage} confirming={confirming === i.id} choose={choose}
        blocked={pending || (!!confirming && confirming !== i.id)}
        commit={() => commit({ id: i.id, token: i.token, confirmed: !i.confirmed })} />)}
      {!linked.length && <div className="sm-empty">
        <h3>No saved links</h3>
        <p>This system has no direct providers or clients. Review dependency suggestions in Settings.</p>
      </div>}
      {!!linked.length && !roles && <History edges={linked} selected={id} name={name} period={period} setPeriod={setPeriod} />}
    </div>
  </div>;
}

function defaultFocus(data: Topology) {
  const flagged = data.edges.find(e => e.review_roles);
  if (flagged) return flagged.system_id;
  if (data.status === 'partial') {
    const groups = new Map<string, RoleSetting[]>();
    for (const e of data.edges) {
      if (!groups.has(e.system_id)) groups.set(e.system_id, []);
      groups.get(e.system_id)?.push(e);
    }
    for (const [client, providers] of groups) if (roleError(providers)) return client;
  }
  // Start with an actionable neighborhood even if most systems have no links.
  return (data.status === 'ready' ? data.incidents[0]?.cause_system_id : undefined) ??
    data.edges.find(e => e.history.review)?.system_id ?? data.edges[0]?.system_id ?? data.systems[0]?.id ?? '';
}

// Mounted only on request. The map and its writes share one explicit read
// version. A rejected edit never falls through to an automatic retry.
export function ServiceMap({ canManage, sessionCurrent, close, onChange, onAuthError }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<Topology>();
  const [id, setId] = useState('');
  const [pending, setPending] = useState(false);
  const [locked, setLocked] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const writing = useRef(false);
  const committed = useRef<{ change: TopologyWrite; previous: Topology } | null>(null);
  const active = useRef(false);
  const mounted = () => active.current && sessionCurrent();
  useEffect(() => {
    const element = dialog.current;
    if (!element || !sessionCurrent()) return;
    active.current = true;
    element.showModal();
    return () => {
      active.current = false;
      element.close();
    };
  }, [sessionCurrent]);
  useEffect(() => {
    if (!sessionCurrent()) return;
    const ctrl = new AbortController();
    const current = () => !ctrl.signal.aborted && sessionCurrent();
    void fetchTopology(ctrl.signal).then(snapshot => {
      if (!current()) return;
      const result = checkedSnapshot(snapshot);
      const receipt = committed.current;
      committed.current = null;
      if (receipt) {
        const { change, previous } = receipt;
        setNotice(verifiedChange(result, change, previous)
          ? 'providers' in change ? 'Provider roles saved.' : change.confirmed ? 'Cause confirmed.' : 'Confirmation withdrawn.'
          : 'Evidence or settings changed. Review the latest snapshot before acting.');
      }
      setData(result);
      setId(previous => result.systems.some(s => s.id === previous) ? previous : defaultFocus(result));
    }).catch(err => {
      if (!current()) return;
      committed.current = null;
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
      setError(err instanceof ApiResponseError && [403,404].includes(err.status)
        ? 'Service map unavailable for this account or server version.'
        : 'Could not verify the service map. Refresh to load current information.');
    });
    return () => ctrl.abort();
  }, [revision, sessionCurrent, onAuthError]);

  function refresh() {
    setLocked(false);
    setNotice('');
    setError('');
    setData(undefined);
    setRevision(n => n + 1);
  }
  function dismiss() {
    if (writing.current || (locked && !window.confirm('Discard pending changes to the service map?'))) return;
    close();
  }
  async function save(change: TopologyWrite) {
    if (!mounted() || writing.current || !canManage || !data || error || !locked) return;
    writing.current = true;
    setPending(true);
    try {
      await changeTopology(change);
      if (!mounted()) return;
      committed.current = { change, previous: data };
      onChange();
      refresh();
    } catch (err) {
      if (!mounted()) return;
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
      onChange();
      setLocked(false);
      setData(undefined);
      setError(err instanceof ApiResponseError && err.status === 409
        ? 'The map or evidence changed. Refresh and review the latest version before saving.'
        : 'Save could not be confirmed. Refresh to verify the current state.');
    } finally {
      writing.current = false;
      if (mounted()) setPending(false);
    }
  }
  if (!sessionCurrent()) return null;
  const names = new Map<string,string>(), seen = new Map<string,number>();
  for (const s of data?.systems ?? []) seen.set(s.name.toLowerCase(), (seen.get(s.name.toLowerCase()) ?? 0) + 1);
  for (const s of data?.systems ?? []) {
    names.set(s.id, seen.get(s.name.toLowerCase()) === 1 ? s.name : s.name + ' · ' + s.id.slice(0,8));
  }
  return createPortal(<dialog className="service-map" aria-labelledby="sm-title" ref={dialog}
    onCancel={e => { e.preventDefault(); dismiss(); }}>
    <header>
      <div>
        <h2 id="sm-title">Service map</h2>
        <small>{data && data.edges.length + (data.edges.length === 1 ? ' saved link · ' : ' saved links · ') + when(data.as_of)}</small>
      </div>
      <div className="sm-line">
        <button type="button" className="btn btn-sm btn-outline" disabled={pending || locked || (!data && !error)}
          onClick={refresh}>Refresh</button>
        <button type="button" className="sm-close" aria-label="Close service map" disabled={pending} onClick={dismiss}>×</button>
      </div>
    </header>
    {error && <p role="alert" className="sm-message sm-warning">{error}</p>}
    {notice && <p role="status" className="sm-message">{notice}</p>}
    {!error && !data && <p role="status" className="sm-message">Loading service map…</p>}
    {data && (data.systems.length ? <FocusMap data={data} id={id} name={key => names.get(key) ?? 'Unknown system'}
      setId={setId} canManage={canManage} pending={pending} locked={setLocked} commit={save} />
      : <p className="sm-message">No systems in this snapshot.</p>)}
  </dialog>, document.body);
}
