import { EventHistoryButton } from './EventHistory';
import { useEffect, useState, useCallback, useRef, Fragment } from 'react';
import {
  type LogEvent,
  type SearchEventsParams,
  type SearchEventsResponse,
  type EventFacets,
  searchEvents,
  fetchEventFacets,
} from '../api';
import { TracePanel } from './TracePanel';
import { MultiSelect } from './MultiSelect';
import { EuDateInput } from './EuDateInput';
import { euToIso, isoToEu } from '../utils/dateTime';

type System = { id:string; name:string; event_source?:string };
interface Props {
  historyMode:boolean;
  systems:System[];
  initialSystem?:System;
  onBack?:()=>void;
  onAuthError: () => void;
}

const PAGE_SIZE = 100;

type Filters = {
  q: string; q_mode: 'fulltext' | 'contains'; system_id: string;
  severity: string[]; host: string[]; source_ip: string[]; program: string[];
  from: string; to: string;
};
const EMPTY: Filters = {
  q: '', q_mode: 'fulltext', system_id: '', severity: [], host: [],
  source_ip: [], program: [], from: '', to: '',
};
type Sort = { sort_by: string; sort_dir: 'asc' | 'desc' };
const DEFAULT_SORT: Sort = { sort_by: 'timestamp', sort_dir: 'desc' };
type Results = SearchEventsResponse & { filters: Filters; sort: Sort; countedAt?: string };

function searchParams(filters: Filters): SearchEventsParams | string {
  const q = filters.q.trim();
  if (filters.q_mode === 'contains' && Array.from(q).length < 3) {
    return 'Enter at least 3 characters for a Contains search.';
  }
  const params: SearchEventsParams = {};
  if (q) { params.q = q; params.q_mode = filters.q_mode; }
  if (filters.system_id) params.system_id = filters.system_id;
  for (const key of ['severity', 'host', 'source_ip', 'program'] as const) {
    if (filters[key].length) params[key] = filters[key].join(',');
  }
  for (const key of ['from', 'to'] as const) {
    const value = filters[key].trim();
    if (!value) continue;
    const iso = euToIso(value);
    // Date constructors can silently turn 31 February into a day in March.
    if (!iso || isoToEu(iso) !== value) {
      return `Enter a valid ${key === 'from' ? 'From' : 'To'} date in DD-MM-YYYY HH:MM format.`;
    }
    params[key] = iso;
  }
  if (params.from && params.to && params.from > params.to) {
    return 'From cannot be later than To.';
  }
  return params;
}

// ── EU date format helpers ────────────────────────────────────

/** Format ISO string as DD-MM-YYYY HH:MM:SS (EU format). */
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

// ── Keyword highlighting ──────────────────────────────────────

/** Highlight all occurrences of `term` in `text` (case-insensitive). */
function highlightText(text: string, term: string): React.ReactNode[] {
  if (!term || term.length === 0) return [text];
  const parts: React.ReactNode[] = [];
  const lower = text.toLowerCase();
  const termLower = term.toLowerCase();
  let start = 0;
  let idx = lower.indexOf(termLower, start);
  let key = 0;
  while (idx !== -1) {
    if (idx > start) {
      parts.push(text.slice(start, idx));
    }
    parts.push(
      <mark key={key++} className="ee-highlight">
        {text.slice(idx, idx + term.length)}
      </mark>,
    );
    start = idx + term.length;
    idx = lower.indexOf(termLower, start);
  }
  if (start < text.length) {
    parts.push(text.slice(start));
  }
  return parts;
}

/** Build a plain-text representation of an event for clipboard. */
function eventToClipboardText(e: LogEvent): string {
  const lines: string[] = [
    `Event ID:    ${e.id}`,
    `Timestamp:   ${formatEuDate(e.timestamp)}`,
    `System:      ${e.system_name ?? e.system_id}`,
    `Severity:    ${e.severity ?? '—'}`,
    `Host:        ${e.host ?? '—'}`,
    `Source IP:   ${e.source_ip ?? '—'}`,
    `Program:     ${e.program ?? '—'}`,
    `Service:     ${e.service ?? '—'}`,
    `Facility:    ${e.facility ?? '—'}`,
  ];
  if (e.received_at) lines.push(`Received:    ${formatEuDate(e.received_at)}`);
  if (e.trace_id) lines.push(`Trace ID:    ${e.trace_id}`);
  if (e.span_id) lines.push(`Span ID:     ${e.span_id}`);
  if (e.external_id) lines.push(`External ID: ${e.external_id}`);
  if (e.acknowledged_at) lines.push(`Acknowledged: ${formatEuDate(e.acknowledged_at)}`);
  lines.push('', '--- Message ---', e.message);
  if (e.raw) {
    lines.push('', '--- Raw Data ---', typeof e.raw === 'string' ? e.raw : JSON.stringify(e.raw, null, 2));
  }
  return lines.join('\n');
}

export function EventExplorerView({ onAuthError, historyMode, systems, initialSystem, onBack }: Props) {
  // Both modes share the same search, including filters, page and receipt cutoff.
  const [initial] = useState(() => initialSystem ? { ...EMPTY, system_id:initialSystem.id } : EMPTY);
  const external = new Set(systems.filter(s => s.event_source === 'elasticsearch').map(s => s.id));
  // ── Facets (for filter dropdowns) ────────────────────────
  const [facets, setFacets] = useState<EventFacets | null>(null);

  // Edits stay separate from the filters that produced the visible page.
  const [draft, setDraft] = useState(initial);
  const [result, setResult] = useState<Results | null>(null);
  const [loading, setLoading] = useState<'search' | 'count' | null>(null);
  const [error, setError] = useState('');
  const [pageInput, setPageInput] = useState<string | null>(null);
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const edit = (patch: Partial<Filters>) => {
    setDraft(prev => ({ ...prev, ...patch }));
    setError('');
    setPageInput(null);
  };

  // ── Trace panel ──────────────────────────────────────────
  const [traceValue, setTraceValue] = useState<string | null>(null);
  const [traceAnchorTime, setTraceAnchorTime] = useState<string | undefined>(undefined);

  // ── Copy to clipboard ───────────────────────────────────
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const handleCopyEvent = async (e: LogEvent) => {
    try {
      await navigator.clipboard.writeText(eventToClipboardText(e));
      setCopiedId(e.id);
      setTimeout(() => setCopiedId((prev) => (prev === e.id ? null : prev)), 2000);
    } catch {
      // Fallback for insecure contexts
      const ta = document.createElement('textarea');
      ta.value = eventToClipboardText(e);
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setCopiedId(e.id);
      setTimeout(() => setCopiedId((prev) => (prev === e.id ? null : prev)), 2000);
    }
  };

  const searchInputRef = useRef<HTMLInputElement>(null);
  const active = useRef<{ key: string; controller: AbortController } | null>(null);
  const doSearch = useCallback(async (filters: Filters, options: {
    page?: number; sort?: Sort; count?: boolean; previous?: Results;
  } = {}) => {
    const { page = 1, sort = DEFAULT_SORT, count = false, previous } = options;
    const params = searchParams(filters);
    if (typeof params === 'string') {
      active.current?.controller.abort();
      active.current = null;
      setLoading(null);
      setError(params);
      return;
    }
    // Preserve the server's 30-day boundary across count, sort and page requests.
    if (previous?.applied_from) params.from = previous.applied_from;
    if (previous?.received_through) params.received_through = previous.received_through;
    const request = { ...params, ...sort, page, limit: PAGE_SIZE, include_total: count };
    const key = JSON.stringify([request, filters, !!previous]);
    if (active.current?.key === key) return;
    active.current?.controller.abort();
    const controller = new AbortController();
    active.current = { key, controller };
    setLoading(count ? 'count' : 'search');
    setError('');
    setPageInput(null);
    if (!previous) setResult(null);
    try {
      const data = await searchEvents(request, controller.signal);
      if (controller.signal.aborted) return;
      // A requested count belongs to this search only. Never re-count on every
      // page. Discard the snapshot if the new page contradicts it.
      const known = previous?.total;
      const end = (data.page - 1) * data.limit + data.events.length;
      const consistent = known != null && (data.has_more ? known > end : known === end);
      setResult({
        ...data, filters, sort,
        total: data.total ?? (consistent ? known : null),
        countedAt: data.total != null ? new Date().toLocaleTimeString() : previous?.countedAt,
        applied_from: data.applied_from ?? previous?.applied_from,
      });
      setExpandedRow(null);
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) onAuthError();
      else setError(msg);
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setLoading(null);
      }
    }
  }, [onAuthError]);

  useEffect(() => {
    let mounted = true;
    searchInputRef.current?.focus({preventScroll:true});
    // Cancel React's development preflight before it can issue duplicate reads.
    queueMicrotask(() => {
      if (!mounted) return;
      fetchEventFacets().then(data => { if (mounted) setFacets(data); }).catch(err => {
        if (mounted && err.message?.includes('Authentication')) onAuthError();
      });
      void doSearch(initial);
    });
    return () => {
      mounted = false;
      active.current?.controller.abort();
      active.current = null;
    };
  }, [doSearch, initial, onAuthError]);

  const changed = !!result && JSON.stringify(result.filters) !== JSON.stringify(draft);
  const locked = !!loading || changed;
  const sort = result?.sort ?? DEFAULT_SORT;
  const handleSearch = () => { void doSearch(draft, { sort }); };
  const handleSort = (column: string) => {
    if (!result || locked) return;
    const sort_dir = sort.sort_by === column && sort.sort_dir === 'desc' ? 'asc' : 'desc';
    void doSearch(result.filters, { sort: { sort_by: column, sort_dir }, previous: result });
  };
  const handlePageChange = (page: number) => {
    if (!result || locked || page === result.page || !Number.isInteger(page) || page < 1) return;
    void doSearch(result.filters, { page, sort, previous: result });
  };

  const toggleRow = (id: string) => {
    setExpandedRow((prev) => (prev === id ? null : id));
  };

  const handleClickFilter = (field: 'host' | 'source_ip' | 'program' | 'severity', value: string) => {
    if (!result || locked) return;
    const values = result.filters[field];
    if (values.includes(value)) return;
    const next = { ...result.filters, [field]: [...values, value] };
    setDraft(next);
    setFiltersExpanded(true);
    void doSearch(next, { sort });
  };

  const handleTrace = (event: LogEvent) => {
    const value = event.trace_id || '';
    setTraceValue(value || null);
    setTraceAnchorTime(event.timestamp);
  };

  const handleTraceFromInput = (event: LogEvent) => {
    const defaultVal = event.trace_id || '';
    const input = window.prompt('Enter correlation value to trace:', defaultVal);
    if (input && input.trim()) {
      setTraceValue(input.trim());
      setTraceAnchorTime(event.timestamp);
    }
  };

  const clearFilters = () => {
    setDraft(EMPTY);
    setPageInput(null);
    setExpandedRow(null);
    setTraceValue(null);
    setResult(null);
    setError('');
    void doSearch(EMPTY);
  };

  const sortIndicator = (col: string) => {
    if (sort.sort_by !== col) return ' \u21C5';
    return sort.sort_dir === 'desc' ? ' \u2193' : ' \u2191';
  };

  const page = result?.page ?? 1;
  const totalPages = result?.total != null ? Math.ceil(result.total / result.limit) : null;
  const start = result ? (page - 1) * result.limit + 1 : 1;
  const jump = Number(pageInput);
  const canJump = totalPages != null && Number.isInteger(jump) && jump >= 1 && jump <= totalPages && jump !== page;
  const activeHighlight = result?.filters.q_mode === 'contains' ? result.filters.q.trim() : '';
  const appliedSystem = result?.filters.system_id;
  const systemName = (id:string) => systems.find(s => s.id === id)?.name ?? facets?.systems.find(s => s.id === id)?.name ?? id;
  const hasActiveFilters = result && JSON.stringify(result.filters) !== JSON.stringify(EMPTY);

  /** Render message with optional keyword highlighting. */
  const renderMessage = (text: string) => {
    if (activeHighlight) return highlightText(text, activeHighlight);
    return text;
  };

  return (
    <div className="event-explorer">
      <div className="ee-heading">
        {initialSystem && onBack && <button className="link-button" type="button" onClick={onBack}>← Back to {initialSystem.name}</button>}
        <h2>{historyMode ? 'Event history' : 'Events'}</h2>
        {historyMode
          ? <p>Choose a message to see repeats over 24 hours, 7 days, a month or a year. Compare similar messages by system, weekday and hour.</p>
          : <p>Select a row for details and tracing. Use <strong>Event history</strong> to see when a message repeats.</p>}
      </div>
      {/* ── Search bar ───────────────────────────────────── */}
      <div className="ee-search-bar">
        <div className="ee-search-input-group">
          <input
            ref={searchInputRef}
            type="text"
            className="ee-search-input"
            placeholder={draft.q_mode === 'fulltext' ? 'Search events (smart)...' : 'Text to find (3+ characters)'}
            value={draft.q}
            onChange={(e) => edit({ q: e.target.value })}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleSearch(); }}
            aria-label="Search events"
          />
          <select
            className="ee-mode-select"
            aria-label="Search mode"
            value={draft.q_mode}
            onChange={(e) => edit({ q_mode: e.target.value as Filters['q_mode'] })}
            title="Search mode"
          >
            <option value="fulltext" title="Uses PostgreSQL full-text search with stemming and ranking">Smart search</option>
            <option value="contains" title="Finds events containing the exact text (case-insensitive)">Contains</option>
          </select>
          <button className="btn btn-accent" onClick={handleSearch}>
            Search
          </button>
        </div>
        <div className="ee-search-actions">
          <button
            className="btn btn-sm btn-outline"
            onClick={() => setFiltersExpanded((p) => !p)}
          >
            {filtersExpanded ? 'Hide Filters' : 'Filters'}
          </button>
          <button className="btn btn-sm btn-outline" onClick={clearFilters} title="Clear all filters">
            Clear
          </button>
        </div>
      </div>

      {/* ── Filters ──────────────────────────────────────── */}
      {filtersExpanded && (
        <div className="ee-filter-row">
          <div className="ee-filter-group">
            <label htmlFor="ee-system">System</label>
            <select id="ee-system" value={draft.system_id} onChange={(e) => edit({ system_id: e.target.value })}>
              <option value="">All systems</option>
              {draft.system_id && !facets?.systems.some(s => s.id === draft.system_id) &&
                <option value={draft.system_id}>{systemName(draft.system_id)}</option>}
              {facets?.systems.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </div>
          <div className="ee-filter-group">
            <label>Severity</label>
            <MultiSelect
              value={draft.severity}
              options={facets?.severities ?? []}
              onChange={values => edit({ severity: values })}
              placeholder="All"
            />
          </div>
          <div className="ee-filter-group">
            <label>Host</label>
            <MultiSelect
              value={draft.host}
              options={facets?.hosts ?? []}
              onChange={values => edit({ host: values })}
              placeholder="All"
            />
          </div>
          <div className="ee-filter-group">
            <label>Source IP</label>
            <MultiSelect
              value={draft.source_ip}
              options={facets?.source_ips ?? []}
              onChange={values => edit({ source_ip: values })}
              placeholder="All"
            />
          </div>
          <div className="ee-filter-group">
            <label>Program</label>
            <MultiSelect
              value={draft.program}
              options={facets?.programs ?? []}
              onChange={values => edit({ program: values })}
              placeholder="All"
            />
          </div>
          <div className="ee-filter-group">
            <label style={{ display: 'grid', gap: 4 }}>From
              <EuDateInput value={draft.from} onChange={value => edit({ from: value })} />
            </label>
          </div>
          <div className="ee-filter-group">
            <label style={{ display: 'grid', gap: 4 }}>To
              <EuDateInput value={draft.to} onChange={value => edit({ to: value })} />
            </label>
          </div>
        </div>
      )}

      {/* ── Error ────────────────────────────────────────── */}
      {error && <div className="error-msg" role="alert">{error}</div>}

      {changed && result && (
        <div className="ee-results-info" role="status" style={{ flexWrap: 'wrap', gap: 8 }}>
          <span>Filters changed. Search to apply them to the results below.</span>
          <button className="btn btn-sm btn-outline" onClick={() => edit(result.filters)}>Undo changes</button>
        </div>
      )}

      {result && (
        <div className="ee-results-info" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div className="ee-total-count" aria-live="polite">
            {result.events.length > 0 && (
              <>Showing <strong>{start.toLocaleString()}–{(start + result.events.length - 1).toLocaleString()}</strong>{' '}</>
            )}
            {result.total !== null && (
              <>{result.events.length ? 'of ' : 'Total '}<strong>{result.total.toLocaleString()}</strong>{' '}</>
            )}
            {result.events.length > 0 || result.total !== null
              ? <>event{(result.total ?? result.events.length) !== 1 ? 's' : ''}</>
              : 'No matches on this page'}
            {result.total !== null && result.countedAt && <span className="ee-showing"> · Counted at {result.countedAt}</span>}
            {result.received_through && (
              <span className="ee-showing" title="Search again to include new arrivals."> · Received through {formatEuDate(result.received_through)}</span>
            )}
            {appliedSystem && <span className="ee-showing"> · {systemName(appliedSystem)}</span>}
            {hasActiveFilters && <span className="ee-filtered-badge">Filtered</span>}
            {result.applied_from ? (
              <span className="ee-showing"> · From {formatEuDate(result.applied_from)} (30-day default)</span>
            ) : (
              <span className="ee-showing">
                {result.filters.from && ` · From ${result.filters.from}`}
                {result.filters.to && ` · To ${result.filters.to}`}
                {!result.filters.from && !result.filters.to && (
                  result.filters.q_mode === 'contains' ? ' · Server default period' : ' · All time'
                )}
              </span>
            )}
          </div>
          {result.total === null && (result.has_more || page > 1) && (
            <button type="button" className="btn btn-sm btn-outline" disabled={locked}
              title="Count all matching events to enable page numbers. This can take longer."
              onClick={() => void doSearch(result.filters, { page, sort, count: true, previous: result })}>
              {loading === 'count' ? 'Counting…' : 'Get exact count'}
            </button>
          )}
        </div>
      )}

      {/* ── Results table ────────────────────────────────── */}
      {result && result.events.length > 0 && (historyMode ? (
        <ul className="eh-picker" aria-label="Choose a reference event">
          {result.events.map(e => (
            <li key={e.system_id+'/'+e.id+'/'+e.timestamp}>
              {external.has(e.system_id)
                ? <span className="ee-unavailable">{systemName(e.system_id)} · History unavailable for external events.</span>
                : <EventHistoryButton event={e}>
                  <span className="eh-pick-event">
                    <span className="eh-pick-meta">
                      <time dateTime={e.timestamp}>{formatEuDate(e.timestamp)}</time>
                      <strong>{e.system_name ?? systemName(e.system_id)}</strong>
                      {e.host && <span>{e.host}</span>}
                      {e.program && <span>{e.program}</span>}
                      {e.severity && <span className={`severity-badge ${e.severity.toLowerCase()}`}>{e.severity}</span>}
                      {e.acknowledged_at && <span className="ee-ack-badge">ACK</span>}
                    </span>
                    <span className="eh-pick-text">{renderMessage(e.message)}</span>
                  </span>
                </EventHistoryButton>}
            </li>
          ))}
        </ul>
      ) : (
        <div className="table-responsive">
          <table className="events-table ee-table" aria-label="Event search results">
            <thead>
              <tr>
                <th
                  className="sortable-header"
                  onClick={() => handleSort('timestamp')}
                  title="Sort by time"
                >
                  Time{sortIndicator('timestamp')}
                </th>
                <th>System</th>
                <th
                  className="sortable-header"
                  onClick={() => handleSort('severity')}
                  title="Sort by severity"
                >
                  Severity{sortIndicator('severity')}
                </th>
                <th
                  className="sortable-header"
                  onClick={() => handleSort('host')}
                  title="Sort by host"
                >
                  Host{sortIndicator('host')}
                </th>
                <th
                  className="sortable-header"
                  onClick={() => handleSort('source_ip')}
                  title="Sort by source IP"
                >
                  Source IP{sortIndicator('source_ip')}
                </th>
                <th
                  className="sortable-header"
                  onClick={() => handleSort('program')}
                  title="Sort by program"
                >
                  Program{sortIndicator('program')}
                </th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {result.events.map((e) => {
                const eventKey=e.system_id+'/'+e.id+'/'+e.timestamp;
                return <Fragment key={eventKey}>
                  {/* Main row */}
                  <tr
                    className={`event-row ${expandedRow === eventKey ? 'expanded' : ''}${e.acknowledged_at ? ' event-row-acked' : ''}`}
                    onClick={() => toggleRow(eventKey)}
                    tabIndex={0}
                    onKeyDown={(ev) => {
                      if (ev.target !== ev.currentTarget) return;
                      if (ev.key === 'Enter' || ev.key === ' ') {
                        ev.preventDefault();
                        toggleRow(eventKey);
                      }
                    }}
                    aria-expanded={expandedRow === eventKey}
                  >
                    <td className="ee-when">
                      <time dateTime={e.timestamp}>{formatEuDate(e.timestamp)}</time>
                      {e.acknowledged_at && (
                        <span className="ee-ack-badge" title={`Acknowledged at ${formatEuDate(e.acknowledged_at)}`}>ACK</span>
                      )}
                      {!external.has(e.system_id) && <EventHistoryButton event={e}/>}
                    </td>
                    <td>
                      <span className="ee-system-tag">{e.system_name ?? '\u2014'}</span>
                    </td>
                    <td>
                      {e.severity && (
                        <span
                          className={`severity-badge ${e.severity.toLowerCase()}`}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            handleClickFilter('severity', e.severity!);
                          }}
                          title="Click to filter"
                          style={{ cursor: 'pointer' }}
                        >
                          {e.severity}
                        </span>
                      )}
                    </td>
                    <td
                      onClick={(ev) => {
                        ev.stopPropagation();
                        if (e.host) handleClickFilter('host', e.host);
                      }}
                      title={e.host ? 'Click to filter by this host' : undefined}
                    >
                      <span className={e.host ? 'ee-clickable-value' : ''}>{e.host ?? '\u2014'}</span>
                    </td>
                    <td
                      onClick={(ev) => {
                        ev.stopPropagation();
                        if (e.source_ip) handleClickFilter('source_ip', e.source_ip);
                      }}
                      title={e.source_ip ? 'Click to filter by this IP' : undefined}
                    >
                      <span className={e.source_ip ? 'ee-clickable-value' : ''}>{e.source_ip ?? '\u2014'}</span>
                    </td>
                    <td
                      onClick={(ev) => {
                        ev.stopPropagation();
                        if (e.program) handleClickFilter('program', e.program);
                      }}
                      title={e.program ? 'Click to filter by this program' : undefined}
                    >
                      <span className={e.program ? 'ee-clickable-value' : ''}>{e.program ?? '\u2014'}</span>
                    </td>
                    <td className={expandedRow === eventKey ? 'message-expanded' : 'message-truncated'}>
                      {renderMessage(e.message)}
                    </td>
                  </tr>

                  {/* Expanded detail row */}
                  {expandedRow === eventKey && (
                    <tr className="ee-detail-row">
                      <td colSpan={7}>
                        <div className="ee-detail-content">
                          <div className="ee-detail-grid">
                            <div className="ee-detail-field ee-detail-field-wide">
                              <strong>Event ID:</strong> <code className="ee-id-code">{e.id}</code>
                            </div>
                            <div className="ee-detail-field">
                              <strong>System:</strong> {e.system_name ?? e.system_id}
                            </div>
                            <div className="ee-detail-field">
                              <strong>Source IP:</strong>{' '}
                              {e.source_ip ? (
                                <code
                                  className="ee-clickable-value"
                                  onClick={() => handleClickFilter('source_ip', e.source_ip!)}
                                  title="Click to filter by this IP"
                                  style={{ cursor: 'pointer' }}
                                >
                                  {e.source_ip}
                                </code>
                              ) : '\u2014'}
                            </div>
                            <div className="ee-detail-field">
                              <strong>Received:</strong> {e.received_at ? formatEuDate(e.received_at) : '\u2014'}
                            </div>
                            <div className="ee-detail-field">
                              <strong>Service:</strong> {e.service ?? '\u2014'}
                            </div>
                            <div className="ee-detail-field">
                              <strong>Facility:</strong> {e.facility ?? '\u2014'}
                            </div>
                            {e.trace_id && (
                              <div className="ee-detail-field">
                                <strong>Trace ID:</strong>{' '}
                                <code
                                  className="ee-trace-link"
                                  onClick={() => {
                                    setTraceValue(e.trace_id!);
                                    setTraceAnchorTime(e.timestamp);
                                  }}
                                  title="Click to trace"
                                >
                                  {e.trace_id}
                                </code>
                              </div>
                            )}
                            {e.span_id && (
                              <div className="ee-detail-field">
                                <strong>Span ID:</strong> <code>{e.span_id}</code>
                              </div>
                            )}
                            {e.external_id && (
                              <div className="ee-detail-field">
                                <strong>External ID:</strong> <code>{e.external_id}</code>
                              </div>
                            )}
                          </div>

                          <div className="ee-detail-message">
                            <strong>Full message:</strong>
                            <pre>{renderMessage(e.message)}</pre>
                          </div>

                          {e.raw && (
                            <div className="ee-detail-raw">
                              <strong>Raw data:</strong>
                              <pre>{typeof e.raw === 'string' ? e.raw : JSON.stringify(e.raw, null, 2)}</pre>
                            </div>
                          )}

                          <div className="ee-detail-actions">
                            <button
                              className={`btn btn-sm ${copiedId === e.id ? 'btn-success-outline' : 'btn-outline'}`}
                              onClick={(ev) => { ev.stopPropagation(); handleCopyEvent(e); }}
                              title="Copy full event details to clipboard"
                            >
                              {copiedId === e.id ? 'Copied!' : 'Copy Event'}
                            </button>
                            {e.trace_id ? (
                              <button
                                className="btn btn-sm btn-accent"
                                onClick={() => handleTrace(e)}
                              >
                                Trace (trace_id)
                              </button>
                            ) : null}
                            <button
                              className="btn btn-sm btn-outline"
                              onClick={() => handleTraceFromInput(e)}
                            >
                              Trace custom value...
                            </button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>;
              })}
            </tbody>
          </table>
        </div>
      ))}

      {/* ── Empty state ──────────────────────────────────── */}
      {result && result.events.length === 0 && !loading && (
        <div className="empty-state">
          <h3>No events found</h3>
          <p>Try adjusting your search query or filters.</p>
        </div>
      )}

      {/* ── Loading ──────────────────────────────────────── */}
      {loading && (
        <div className="loading" aria-live="polite">
          <div className="spinner" />
          {loading === 'count' ? 'Counting all matching events…' : 'Searching events…'}
        </div>
      )}

      {/* ── Navigation uses the successful search, never edited controls. ── */}
      {result && (page > 1 || result.has_more) && (
        <div className="ee-footer">
          <nav className="ee-pagination" aria-label="Event pages" style={{ flexWrap: 'wrap', gap: 8 }}>
            <button type="button" className="btn btn-sm btn-outline" disabled={locked || page <= 1}
              onClick={() => handlePageChange(page - 1)}>
              Previous
            </button>
            {totalPages != null && totalPages >= page ? (
              <form className="ee-page-display" onSubmit={e => {
                e.preventDefault();
                if (canJump) handlePageChange(jump);
              }}>
                <label>
                  Page{' '}
                  <input type="number" className="ee-page-input" aria-label="Page number"
                    min={1} max={totalPages} disabled={locked} value={pageInput ?? page}
                    onChange={e => setPageInput(e.target.value)} />
                </label>{' '}
                of {totalPages.toLocaleString()}{' '}
                <button className="btn btn-sm btn-outline" type="submit" disabled={locked || !canJump}>Go</button>
              </form>
            ) : <span className="ee-page-display">Page {page.toLocaleString()}</span>}
            <button type="button" className="btn btn-sm btn-outline" disabled={locked || !result.has_more}
              onClick={() => handlePageChange(page + 1)}>
              Next
            </button>
          </nav>
        </div>
      )}

      {/* ── Trace Panel ──────────────────────────────────── */}
      {traceValue !== null && (
        <TracePanel
          value={traceValue}
          anchorTime={traceAnchorTime}
          onClose={() => setTraceValue(null)}
          onAuthError={onAuthError}
        />
      )}
    </div>
  );
}
