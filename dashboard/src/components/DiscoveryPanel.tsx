import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import {
  ApiResponseError,
  captureSession,
  fetchDiscoveryConfig,
  updateDiscoveryConfig,
  fetchDiscoverySuggestions,
  acceptDiscoverySuggestion,
  mergeDiscoverySuggestion,
  dismissDiscoverySuggestion,
  fetchSystems,
  type DiscoveryConfig,
  type DiscoverySuggestion,
  type MonitoredSystem,
} from '../api';

function formatEuDate(iso: string): string {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    const seconds = String(d.getSeconds()).padStart(2, '0');
    return `${day}-${month}-${year} ${hours}:${minutes}:${seconds}`;
  } catch {
    return iso;
  }
}

interface DiscoveryPanelProps {
  ownerId?: string;
  canManage: boolean;
  onAuthError: () => void;
  onNavigateToSystem?: (systemId: string) => void;
}

export function DiscoveryPanel({ ownerId, canManage, onAuthError, onNavigateToSystem }: DiscoveryPanelProps) {
  const [config, setConfig] = useState<DiscoveryConfig | null>(null);
  const [savedConfig, setSavedConfig] = useState<DiscoveryConfig | null>(null);
  const savedSplit = savedConfig?.split_by_program === true;
  const [mustRefresh, setMustRefresh] = useState(false);
  const requestId = useRef(0);
  const [suggestions, setSuggestions] = useState<DiscoverySuggestion[]>([]);
  const [systems, setSystems] = useState<MonitoredSystem[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('pending');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [expandedSamples, setExpandedSamples] = useState<Set<string>>(new Set());
  const [editingNames, setEditingNames] = useState<Record<string, string>>({});
  const [mergeTargets, setMergeTargets] = useState<Record<string, string>>({});
  const [ignoreText, setIgnoreText] = useState('');
  const [acceptedSystem, setAcceptedSystem] = useState<{ id: string; name: string } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [processing, setProcessing] = useState(false);
  const readBusy = processing || saving || mustRefresh || !savedConfig;
  const batchBusy = !canManage || readBusy;
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number; accepting: boolean } | null>(null);

  const [sessionCurrent] = useState(() => captureSession(ownerId));
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function currentBatch() {
    if (!mounted.current) return false;
    if (sessionCurrent()) return true;
    setProcessing(false);
    setBatchProgress(null);
    setMustRefresh(true);
    setError('Session changed. Reload the page and review the remaining suggestions.');
    return false;
  }

  const loadSuggestions = useCallback(async (filter: string, refresh = false, refreshSystems = refresh) => {
    if (!sessionCurrent()) {
      setError('Session changed. Reload the page.');
      setLoading(false);
      return;
    }
    const id = ++requestId.current;
    if (refresh) setLoading(true);
    try {
      const [data, cfg, targets] = await Promise.all([
        fetchDiscoverySuggestions(filter),
        refresh ? fetchDiscoveryConfig() : null,
        refreshSystems ? fetchSystems() : null,
      ]);
      if (id !== requestId.current || !mounted.current || !sessionCurrent()) return;
      if ((refresh && (!cfg || typeof cfg.split_by_program !== 'boolean' || typeof cfg.auto_accept !== 'boolean')) ||
          (refreshSystems && !Array.isArray(targets))) {
        throw new Error('Invalid Discovery settings.');
      }
      if (targets) {
        setSystems(targets);
        const available = new Set(targets.filter(t => t.event_source !== 'elasticsearch').map(t => t.id));
        setMergeTargets(prev => Object.fromEntries(Object.entries(prev).filter(([, id]) => available.has(id))));
      }
      if (cfg) {
        setConfig(cfg);
        setSavedConfig(cfg);
        setIgnoreText((cfg.ignore_patterns ?? []).join('\n'));
        setMergeTargets({});
        setMustRefresh(false);
      }
      setSuggestions(data);
    } catch (err: unknown) {
      if (id !== requestId.current || !mounted.current || !sessionCurrent()) return;
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
      setSuggestions([]);
      setMustRefresh(true);
      setError('Failed to load Discovery. Refresh before making changes.');
    } finally {
      if (id === requestId.current && mounted.current) setLoading(false);
    }
  }, [sessionCurrent, onAuthError]);

  useEffect(() => {
    void loadSuggestions('pending', true);
  }, [loadSuggestions]);

  // Send only fields edited here. Saving an unrelated limit must not revert
  // another operator's choice of grouping mode or auto-accept.
  const changes: Partial<DiscoveryConfig> = Object.fromEntries(
    Object.entries(config ?? {}).filter(([key, value]) => key !== 'ignore_patterns' &&
      value !== savedConfig?.[key as keyof DiscoveryConfig]),
  );
  if (ignoreText !== (savedConfig?.ignore_patterns ?? []).join('\n')) {
    changes.ignore_patterns = ignoreText.split('\n').map(line => line.trim()).filter(Boolean);
  }
  const dirty = Object.keys(changes).length > 0;
  const refreshDiscovery = () => {
    if (processing || saving || !currentBatch()) return;
    if (dirty && !window.confirm('Discard unsaved Discovery settings and refresh?')) return;
    setSuccess('');
    setError('');
    setAcceptedSystem(null);
    setSelected(new Set());
    void loadSuggestions(statusFilter, true);
  };

  const actionFailed = (err: unknown, context = '') => {
    if (!currentBatch()) return;
    if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
    if (context || !(err instanceof ApiResponseError) || err.status === 409 || err.status >= 500) setMustRefresh(true);
    setError(context + (err instanceof Error ? err.message : String(err)));
  };

  const handleSaveConfig = async () => {
    if (!config || batchBusy || !currentBatch()) return;
    setSaving(true);
    setError('');
    setSuccess('');
    setAcceptedSystem(null);
    try {
      const updated = await updateDiscoveryConfig(changes);
      if (!currentBatch()) return;
      setConfig(updated);
      setSavedConfig(updated);
      setIgnoreText((updated.ignore_patterns ?? []).join('\n'));
      setSuccess('Configuration saved.');
    } catch (err: unknown) {
      actionFailed(err);
    } finally {
      setSaving(false);
    }
  };

  const nameFor = (s: DiscoverySuggestion) => (editingNames[s.id] ?? s.suggested_name).trim();
  const canCreate = (s: DiscoverySuggestion) =>
    !mergeTargets[s.id] && nameFor(s).length > 0 && nameFor(s).length <= 255;

  const handleSuggestion = async (
    s: DiscoverySuggestion,
    action: 'accept' | 'merge' | '24h' | '7d' | 'forever',
  ) => {
    if (batchBusy || !currentBatch()) return;
    const targetId = mergeTargets[s.id];
    if (action === 'accept' && !canCreate(s)) return;
    if (action === 'merge' && !targetId) { setError('Select a system to merge into.'); return; }
    if (action === 'forever' && (!window.confirm('Dismiss this suggestion for 3,650 days?') || !currentBatch())) return;
    setProcessing(true);
    setSuccess('');
    setError('');
    setAcceptedSystem(null);
    try {
      if (action === 'accept' || action === 'merge') {
        const name = nameFor(s);
        const result = action === 'merge'
          ? await mergeDiscoverySuggestion(s.id, targetId, savedSplit)
          : await acceptDiscoverySuggestion(s.id, { name, replay_events: false, expected_split_by_program: savedSplit });
        if (!currentBatch()) return;
        setAcceptedSystem({ id: result.system_id, name: result.name });
        setSuccess(action === 'merge' ? `Merged into "${result.name}".` : `System "${result.name}" created successfully.`);
      } else {
        await dismissDiscoverySuggestion(s.id, action);
      }
      if (currentBatch()) await loadSuggestions(statusFilter, false, action === 'accept');
    } catch (err: unknown) {
      actionFailed(err);
    } finally {
      setProcessing(false);
    }
  };

  const toggleSamples = (id: string) => {
    setExpandedSamples(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const pendingSuggestions = suggestions.filter(s => s.status === 'pending');

  const toggleSelect = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    const pendingIds = pendingSuggestions.map(s => s.id);
    const allSelected = pendingIds.length > 0 && pendingIds.every(id => selected.has(id));
    if (allSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(pendingIds));
    }
  };

  const selectedPending = pendingSuggestions.filter(s => selected.has(s.id));

  const batchCanCreate = selectedPending.every(canCreate);
  const handleBatch = async (action: 'accept' | '24h' | '7d' | 'forever') => {
    const total = selectedPending.length;
    const accepting = action === 'accept';
    if (!total || batchBusy || (accepting && !batchCanCreate) || !currentBatch()) return;
    if (total > 1 || action === 'forever') {
      const duration = action === '24h' ? 'for 24 hours' : action === '7d' ? 'for 7 days' : 'for 3,650 days';
      const description = accepting
        ? `Create ${total} new systems? Each selected suggestion creates a separate system. Buffered events will not be replayed.`
        : `Dismiss ${total} suggestion${total === 1 ? '' : 's'} ${duration}?`;
      const preview = selectedPending.slice(0, 5).map(s => nameFor(s) || s.suggested_name);
      if (total > preview.length) preview.push(`… and ${total - preview.length} more`);
      if (!window.confirm([description, ...preview].join('\n'))) return;
    }
    setProcessing(true);
    setBatchProgress({ done: 0, total, accepting });
    setError('');
    setSuccess('');
    setAcceptedSystem(null);
    let done = 0;
    try {
      for (const s of selectedPending) {
        if (!currentBatch()) return;
        if (action === 'accept') {
          await acceptDiscoverySuggestion(s.id, {
            name: nameFor(s), replay_events: false, expected_split_by_program: savedSplit,
          });
        } else {
          await dismissDiscoverySuggestion(s.id, action);
        }
        if (!currentBatch()) return;
        done++;
        setBatchProgress({ done, total, accepting });
      }
      setSelected(new Set());
      setSuccess(accepting
        ? `${done} system${done !== 1 ? 's' : ''} created successfully.`
        : `${done} suggestion${done !== 1 ? 's' : ''} dismissed.`);
      await loadSuggestions(statusFilter, false, accepting);
    } catch (err: unknown) {
      // A lost response can hide an already committed change. Check the
      // server before touching the remaining rows or retrying this one.
      actionFailed(err, `Batch stopped. ${done} confirmed, 1 unconfirmed, ${total - done - 1} not attempted. Refresh to review. `);
    } finally {
      setBatchProgress(null);
      setProcessing(false);
    }
  };

  if (loading) return <div className="loading"><div className="spinner" /> Loading discovery settings...</div>;

  const splitByProgram = savedSplit;

  return (
    <div className="discovery-panel">
      {error && (
        <div className="error-msg" role="alert">
          {error}
          <button className="error-dismiss" onClick={() => setError('')}>&times;</button>
        </div>
      )}
      {success && (
        <div className="success-msg" role="status">
          {success}
          {acceptedSystem && onNavigateToSystem && (
            <button
              className="btn btn-sm"
              style={{ marginLeft: '12px' }}
              onClick={() => {
                onNavigateToSystem(acceptedSystem.id);
                setAcceptedSystem(null);
                setSuccess('');
              }}
            >
              Configure System
            </button>
          )}
        </div>
      )}

      {/* ── Configuration ── */}
      <div className="discovery-config-section">
        <h3>Auto-Discovery Configuration</h3>
        {!canManage && <p className="field-hint">Read only. Managing settings and suggestions requires system management permission.</p>}
        <p className="field-hint">{mustRefresh || !savedConfig
          ? 'Refresh to check the current configuration before making changes.'
          : `Saved auto-accept is ${savedConfig.enabled && savedConfig.auto_accept ? 'on' : 'off'}. Program splitting is ${savedSplit ? 'on' : 'off'}.${dirty ? ' Changes are not saved yet.' : ''}`}</p>
        {config && (
          <fieldset className="discovery-config-grid" disabled={batchBusy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            <div className="discovery-config-col">
              <label className="discovery-toggle">
                <input
                  type="checkbox"
                  checked={config.enabled}
                  onChange={e => setConfig({ ...config, enabled: e.target.checked })}
                />
                <span className="discovery-toggle-label">Enable Auto-Discovery</span>
              </label>
              <label className="discovery-toggle">
                <input
                  type="checkbox"
                  checked={config.group_by_host}
                  onChange={e => setConfig({ ...config, group_by_host: e.target.checked })}
                  disabled={!config.enabled}
                />
                Group by hostname
              </label>
              <label className="discovery-toggle">
                <input
                  type="checkbox"
                  checked={config.group_by_ip}
                  onChange={e => setConfig({ ...config, group_by_ip: e.target.checked })}
                  disabled={!config.enabled}
                />
                Group by source IP
              </label>
              <label className="discovery-toggle">
                <input
                  type="checkbox"
                  checked={config.split_by_program}
                  onChange={e => setConfig({ ...config, split_by_program: e.target.checked })}
                  disabled={!config.enabled}
                />
                Split by program
              </label>
              <label className="discovery-toggle">
                <input
                  type="checkbox"
                  checked={config.auto_accept}
                  onChange={e => setConfig({ ...config, auto_accept: e.target.checked })}
                  disabled={!config.enabled}
                />
                Auto-accept suggestions
                {config.auto_accept && (
                  <span className="discovery-auto-accept-warn">Only unambiguous host and IP pairs. Up to 10 systems per cycle.</span>
                )}
              </label>
              <p className="field-hint">With both grouping options enabled, the host and IP must match together. Split by program only when names are stable. Numeric PIDs are ignored.</p>
            </div>
            <div className="discovery-config-col">
              <div className="form-group">
                <label>Min events threshold</label>
                <input
                  className="input-short"
                  type="number"
                  min={1}
                  value={config.min_events_threshold}
                  onChange={e => setConfig({ ...config, min_events_threshold: Number(e.target.value) || 1 })}
                  disabled={!config.enabled}
                />
              </div>
              <div className="form-group">
                <label>Min rate per hour</label>
                <input
                  className="input-short"
                  type="number"
                  min={0}
                  value={config.min_rate_per_hour}
                  onChange={e => setConfig({ ...config, min_rate_per_hour: Number(e.target.value) || 0 })}
                  disabled={!config.enabled}
                />
              </div>
              <div className="form-group">
                <label>Buffer TTL (hours)</label>
                <input
                  className="input-short"
                  type="number"
                  min={1}
                  value={config.buffer_ttl_hours}
                  onChange={e => setConfig({ ...config, buffer_ttl_hours: Number(e.target.value) || 1 })}
                  disabled={!config.enabled}
                />
              </div>
            </div>
            <div className="discovery-config-full">
              <div className="form-group">
                <label>Ignore patterns (one regex per line)</label>
                <textarea
                  rows={3}
                  value={ignoreText}
                  onChange={e => setIgnoreText(e.target.value)}
                  disabled={!config.enabled}
                  className="discovery-ignore-textarea"
                  placeholder={'^scanner-.*\n10\\.0\\.0\\.1'}
                />
              </div>
              <button className="btn" onClick={handleSaveConfig} disabled={saving || !dirty}>
                {saving ? 'Saving...' : 'Save Configuration'}
              </button>
            </div>
          </fieldset>
        )}
      </div>

      {/* ── Suggestions ── */}
      <div className="discovery-suggestions-section">
        <div className="discovery-suggestions-header">
          <h3>Discovered Sources</h3>
          <div className="discovery-status-filters">
            {['pending', 'accepted', 'dismissed', 'all'].map(st => (
              <button
                key={st}
                className={`btn btn-sm${statusFilter === st ? '' : ' btn-outline'}`}
                disabled={readBusy}
                onClick={() => { setStatusFilter(st); setSuggestions([]); setSelected(new Set()); void loadSuggestions(st); }}
              >
                {st.charAt(0).toUpperCase() + st.slice(1)}
              </button>
            ))}
          </div>
          <button className="btn btn-sm btn-outline" disabled={processing || saving} onClick={refreshDiscovery}>Refresh</button>
        </div>

        {canManage && selectedPending.length > 0 && (
          <div className="discovery-batch-bar">
            <label className="discovery-select-all">
              <input
                type="checkbox"
                checked={pendingSuggestions.length > 0 && pendingSuggestions.every(s => selected.has(s.id))}
                onChange={toggleSelectAll}
                disabled={batchBusy}
              />
              {selectedPending.length === pendingSuggestions.length
                ? 'All selected'
                : `${selectedPending.length} of ${pendingSuggestions.length} selected`}
            </label>
            <div className="discovery-batch-actions">
              {!batchCanCreate && <span className="field-hint">To create systems, enter a name for each selection and clear any merge targets.</span>}
              <button
                className="btn btn-sm"
                onClick={() => handleBatch('accept')}
                disabled={batchBusy || !batchCanCreate}
              >
                {batchProgress
                  ? `${batchProgress.accepting ? 'Accepting' : 'Dismissing'} ${batchProgress.done}/${batchProgress.total}...`
                  : `Accept ${selectedPending.length}`}
              </button>
              <select
                className="discovery-dismiss-select"
                aria-label="Dismiss selected suggestions"
                onChange={e => { if (e.target.value) handleBatch(e.target.value as '24h' | '7d' | 'forever'); e.target.value = ''; }}
                defaultValue=""
                disabled={batchBusy}
              >
                <option value="" disabled>Dismiss {selectedPending.length}...</option>
                <option value="24h">24 hours</option>
                <option value="7d">7 days</option>
                <option value="forever">3,650 days</option>
              </select>
              <button
                className="btn btn-sm btn-outline"
                onClick={() => setSelected(new Set())}
                disabled={batchBusy}
              >
                Clear
              </button>
            </div>
            {batchProgress && (
              <div className="discovery-batch-progress">
                <div
                  className="discovery-batch-progress-fill"
                  style={{ width: `${(batchProgress.done / batchProgress.total) * 100}%` }}
                />
              </div>
            )}
          </div>
        )}

        {suggestions.length === 0 ? (
          <div className="discovery-empty">
            {mustRefresh ? 'Refresh to load suggestions.' : statusFilter === 'pending'
              ? 'No pending suggestions. Unmatched events will appear here after the grouping engine runs.'
              : `No ${statusFilter} suggestions.`}
          </div>
        ) : (
          <div className="discovery-cards">
            {canManage && pendingSuggestions.length > 0 && selectedPending.length === 0 && (
              <label className="discovery-select-all-hint">
                <input
                  type="checkbox"
                  checked={false}
                  disabled={batchBusy}
                  onChange={toggleSelectAll}
                />
                Select all to perform batch actions
              </label>
            )}
            {suggestions.map(s => (
              <div
                key={s.id}
                className={
                  `discovery-card`
                  + (s.status !== 'pending' ? ' discovery-card--resolved' : '')
                  + (selected.has(s.id) ? ' discovery-card--selected' : '')
                }
              >
                <div className="discovery-card-header">
                  <div className="discovery-card-name">
                    {canManage && s.status === 'pending' && (
                      <input
                        type="checkbox"
                        className="discovery-card-checkbox"
                        checked={selected.has(s.id)}
                        onChange={() => toggleSelect(s.id)}
                        disabled={batchBusy}
                      />
                    )}
                    {canManage && s.status === 'pending' ? (
                      <input
                        type="text"
                        aria-label="Suggested system name" maxLength={255} disabled={batchBusy}
                        className="discovery-name-input"
                        value={editingNames[s.id] ?? s.suggested_name}
                        onChange={e => setEditingNames(prev => ({ ...prev, [s.id]: e.target.value }))}
                      />
                    ) : (
                      <span className="discovery-card-title">{s.suggested_name}</span>
                    )}
                    {s.status === 'accepted' && <span className="badge badge-success">Accepted</span>}
                    {s.status === 'dismissed' && <span className="badge badge-muted">Dismissed</span>}
                    {s.status === 'merged' && <span className="badge badge-info">Merged</span>}
                  </div>
                  <div className="discovery-card-event-count">
                    <span className="discovery-event-badge">{s.event_count.toLocaleString()}</span>
                    <span className="discovery-event-label">events</span>
                    {s.sample_messages?.length > 0 && (
                      <button
                        className="btn btn-sm btn-outline discovery-samples-btn"
                        onClick={() => toggleSamples(s.id)}
                      >
                        {expandedSamples.has(s.id) ? 'Hide' : 'Samples'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="discovery-card-meta">
                  <div className="discovery-card-meta-row">
                    {s.host_pattern && (
                      <span className="discovery-meta-tag" title="Hostname">
                        <span className="discovery-meta-label">Host</span>
                        {s.host_pattern}
                      </span>
                    )}
                    {s.ip_pattern && (
                      <span className="discovery-meta-tag" title="Source IP">
                        <span className="discovery-meta-label">IP</span>
                        {s.ip_pattern}
                      </span>
                    )}
                    {(s.program_patterns ?? []).length > 0 && (
                      <span className="discovery-meta-tag" title={splitByProgram ? 'Programs' : 'Programs observed on this host'}>
                        <span className="discovery-meta-label">
                          {splitByProgram ? 'Program' : 'Observed'}
                        </span>
                        {(s.program_patterns ?? []).filter(p => !/^\d+$/.test(p)).join(', ') || 'No stable program'}
                      </span>
                    )}
                  </div>
                  <div className="discovery-card-dates">
                    <span title="First seen">
                      {s.first_seen_at ? formatEuDate(s.first_seen_at) : '\u2014'}
                    </span>
                    <span className="discovery-date-separator">{'\u2192'}</span>
                    <span title="Last seen">
                      {s.last_seen_at ? formatEuDate(s.last_seen_at) : '\u2014'}
                    </span>
                  </div>
                </div>

                {canManage && s.status === 'pending' && (
                  <div className="discovery-card-actions">
                    <span className="field-hint">Exact match on {[
                      s.host_pattern && 'host', s.ip_pattern && 'IP', splitByProgram && 'program',
                    ].filter(Boolean).join(' + ') || 'no stable source'}</span>
                    <button className="btn btn-sm" disabled={batchBusy || !canCreate(s)} onClick={() => handleSuggestion(s, 'accept')}>Accept</button>
                    <div className="discovery-merge-group">
                      <select
                        aria-label="Merge into system" className="discovery-merge-select" disabled={batchBusy}
                        value={mergeTargets[s.id] ?? ''}
                        onChange={e => setMergeTargets(prev => ({ ...prev, [s.id]: e.target.value }))}
                      >
                        <option value="">Merge into...</option>
                        {systems.filter(sys => sys.event_source !== 'elasticsearch').map(sys => (
                          <option key={sys.id} value={sys.id}>{sys.name}</option>
                        ))}
                      </select>
                      {mergeTargets[s.id] && (
                        <button className="btn btn-sm btn-outline" disabled={batchBusy} onClick={() => handleSuggestion(s, 'merge')}>Merge</button>
                      )}
                    </div>
                    <select
                      className="discovery-dismiss-select"
                      aria-label="Dismiss suggestion"
                      disabled={batchBusy}
                      onChange={e => { if (e.target.value) handleSuggestion(s, e.target.value as '24h' | '7d' | 'forever'); e.target.value = ''; }}
                      defaultValue=""
                    >
                      <option value="" disabled>Dismiss...</option>
                      <option value="24h">24 hours</option>
                      <option value="7d">7 days</option>
                      <option value="forever">3,650 days</option>
                    </select>
                  </div>
                )}

                {expandedSamples.has(s.id) && s.sample_messages?.length > 0 && (
                  <div className="discovery-samples-inline">
                    <strong>Sample Messages</strong>
                    {s.sample_messages.map((msg, i) => (
                      <pre key={i} className="discovery-sample-msg">{msg}</pre>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
