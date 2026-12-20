import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import {
  type DashboardSystem,
  type RagHistoryEntry,
  type AskAiParams,
  ApiResponseError,
  captureSession,
  getStoredUser,
  askAi,
  fetchRagHistory,
  clearRagHistory,
} from '../api';
import { EuDateInput } from './EuDateInput';
import { euToIso, isoToEu, formatEuDateTime as formatEuDate } from '../utils/dateTime';
import { hasPermission } from '../utils/permissions';

const SESSION_CHANGED = 'Session changed. Reload this page before continuing.';
const HISTORY_LIMIT = 100;

type DisplayEntry = RagHistoryEntry & { answeredLocally?: boolean };

// A history read and the current answer can arrive in either order. Reserve
// exact ID matches before reconciling legacy POSTs that did not return an ID.
function mergeHistory(recent: DisplayEntry[], saved: RagHistoryEntry[]): DisplayEntry[] {
  if (!recent.length) return saved;
  const ids = new Set(recent.map(row => row.id));
  const remaining = saved.filter(row => !ids.has(row.id));
  for (const answer of recent) {
    if (!answer.id.startsWith('local-')) continue;
    const index = remaining.findIndex(row =>
      row.system_id === answer.system_id && row.context_used === answer.context_used &&
      row.answer === answer.answer && row.question === answer.question.replace(/[\r\n\t]/g, '') &&
      Date.parse(row.created_at) >= Date.parse(answer.created_at) &&
      (row.from_filter ? Date.parse(row.from_filter) : null) === (answer.from_filter ? Date.parse(answer.from_filter) : null) &&
      (row.to_filter ? Date.parse(row.to_filter) : null) === (answer.to_filter ? Date.parse(answer.to_filter) : null));
    if (index >= 0) remaining.splice(index, 1);
  }
  return [...recent, ...remaining].slice(0, HISTORY_LIMIT);
}

// ── Props ────────────────────────────────────────────────────

interface AskAiPanelProps {
  /** If set, the panel is scoped to this single system (DrillDown mode). */
  fixedSystemId?: string;
  fixedSystemName?: string;
  /** Available systems for the multi-system selector (Dashboard mode). */
  systems?: DashboardSystem[];
  /** Called on 401 / auth failure. */
  onAuthError: () => void;
}

// ── Component ────────────────────────────────────────────────

export function AskAiPanel({
  fixedSystemId,
  fixedSystemName,
  systems,
  onAuthError,
}: AskAiPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [question, setQuestion] = useState('');
  const [systemId, setSystemId] = useState(fixedSystemId ?? '');
  const [periodMode, setPeriodMode] = useState<'all' | 'custom'>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [recent, setRecent] = useState<DisplayEntry[]>([]);
  const [saved, setSaved] = useState<RagHistoryEntry[]>([]);
  const history = useMemo(() => mergeHistory(recent, saved), [recent, saved]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [clearing, setClearing] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const historyLoaded = useRef(false);
  const writing = useRef(false);
  const mounted = useRef(false);
  const sequence = useRef(0);
  const [sessionCurrent] = useState(() => captureSession());
  const [canClear] = useState(() => hasPermission(getStoredUser(), 'privacy:manage'));
  const busy = loading || clearing;
  const missingSystem = !fixedSystemId && !!systemId && !systems?.some(s => s.id === systemId);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const current = useCallback(() => {
    if (!mounted.current) return false;
    if (sessionCurrent()) return true;
    setError(SESSION_CHANGED);
    return false;
  }, [sessionCurrent]);

  const loadHistory = useCallback(async () => {
    if (!current()) return;
    setHistoryError('');
    setHistoryLoading(true);
    try {
      const rows = await fetchRagHistory({ system_id: fixedSystemId, limit: HISTORY_LIMIT });
      if (!current()) return;
      if (!Array.isArray(rows) || (fixedSystemId && rows.some(row => row.system_id !== fixedSystemId))) {
        throw new Error('Unexpected history scope.');
      }
      setSaved(rows);
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
      setHistoryError('Could not load saved history.');
    } finally {
      if (mounted.current) setHistoryLoading(false);
    }
  }, [fixedSystemId, onAuthError, current]);

  useEffect(() => {
    if (expanded && !historyLoaded.current) {
      historyLoaded.current = true;
      loadHistory();
    }
  }, [expanded, loadHistory]);

  // Focus input when panel opens
  useEffect(() => {
    if (!expanded) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 100);
    return () => window.clearTimeout(timer);
  }, [expanded]);

  const handleAsk = async () => {
    const q = question.trim();
    if (!q || writing.current || busy || !current()) return;
    if (missingSystem) { setError('The selected system is no longer available. Choose a system.'); return; }
    const effectiveSystemId = fixedSystemId ?? systemId;
    const params: AskAiParams = { question: q };
    if (effectiveSystemId) params.system_id = effectiveSystemId;
    if (periodMode === 'custom') {
      for (const key of ['from', 'to'] as const) {
        const value = (key === 'from' ? fromDate : toDate).trim();
        if (!value) continue;
        const iso = euToIso(value);
        if (!iso || isoToEu(iso) !== value) {
          setError(`Enter a valid ${key === 'from' ? 'From' : 'To'} date in DD-MM-YYYY HH:MM format.`);
          return;
        }
        params[key] = iso;
      }
      if (!params.from && !params.to) {
        setError('Enter at least one date or select All time.');
        return;
      }
      if (params.from && params.to && Date.parse(params.from) >= Date.parse(params.to)) {
        setError('From must be earlier than To.');
        return;
      }
    }

    writing.current = true;
    setLoading(true);
    setError('');
    try {
      const submitted = new Date().toISOString();
      const res = await askAi(params);
      if (!current()) return;
      const entry: DisplayEntry = {
        id: res.history_id || 'local-' + ++sequence.current,
        question: q,
        answer: res.answer,
        system_id: effectiveSystemId || null,
        system_name: fixedSystemName ?? systems?.find(s => s.id === effectiveSystemId)?.name ?? null,
        from_filter: params.from ?? null,
        to_filter: params.to ?? null,
        context_used: res.context_used,
        answeredLocally: res.context_used === 0,
        created_at: res.created_at && Number.isFinite(Date.parse(res.created_at)) ? res.created_at : submitted,
      };
      setRecent(prev => [entry, ...prev.filter(row => row.id !== entry.id)].slice(0, HISTORY_LIMIT));
      setQuestion('');
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      writing.current = false;
      if (mounted.current) setLoading(false);
    }
  };

  const handleClearHistory = async () => {
    if (!canClear || writing.current || busy || historyLoading || !current()) return;
    const scope = fixedSystemId ? `for "${fixedSystemName}"` : '(all systems)';
    if (!window.confirm(`Clear shared Ask AI history ${scope} for all users?`) || !current()) return;
    writing.current = true;
    setClearing(true);
    setError('');
    try {
      await clearRagHistory(fixedSystemId);
      if (!current()) return;
      setSaved([]);
      setRecent([]);
      setHistoryError('');
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      writing.current = false;
      if (mounted.current) setClearing(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!e.repeat) void handleAsk();
    }
  };

  /** Build a human-readable period label for a history entry. */
  const periodLabel = (h: RagHistoryEntry): string => {
    if (!h.from_filter && !h.to_filter) return 'All time';
    const from = h.from_filter ? formatEuDate(h.from_filter) : 'beginning';
    const to = h.to_filter ? formatEuDate(h.to_filter) : 'now';
    return `${from} — ${to}`;
  };

  return (
    <div className="ask-ai-panel">
      <button
        className="ask-ai-toggle"
        onClick={() => setExpanded((p) => !p)}
        aria-expanded={expanded}
      >
        <span className="ask-ai-icon">&#x1F916;</span>
        {' '}
        Ask AI
        {history.length > 0 && !expanded && (
          <span className="ask-ai-count">{history.length}</span>
        )}
        <span className="ask-ai-chevron">{expanded ? '\u25B2' : '\u25BC'}</span>
      </button>

      {expanded && (
        <div className="ask-ai-body">
          <div className="ask-ai-hint">
            Ask about published summaries and tracked findings. Questions with matching evidence may incur AI costs.
            History is shared with other Ask AI users.
            {fixedSystemName
              ? <> Scoped to <strong>{fixedSystemName}</strong>.</>
              : ' You can optionally narrow by system and time range.'
            }
          </div>

          {/* ── Filters row ── */}
          <div className="ask-ai-filters">
            {!fixedSystemId && systems && systems.length > 0 && (
              <div className="ask-ai-filter-group">
                <label>System</label>
                <select aria-label="System" disabled={busy} value={systemId} onChange={(e) => setSystemId(e.target.value)}>
                  <option value="">All systems</option>
                  {missingSystem && <option value={systemId} disabled>System unavailable</option>}
                  {systems.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              </div>
            )}
            <div className="ask-ai-filter-group">
              <label>Period</label>
              <select
                aria-label="Period" disabled={busy}
                value={periodMode}
                onChange={(e) => setPeriodMode(e.target.value as 'all' | 'custom')}
              >
                <option value="all">All time</option>
                <option value="custom">Custom range</option>
              </select>
            </div>
            {periodMode === 'custom' && (
              <>
                <label className="ask-ai-filter-group">
                  From
                  <EuDateInput disabled={busy} value={fromDate} onChange={setFromDate} />
                </label>
                <label className="ask-ai-filter-group">
                  To
                  <EuDateInput disabled={busy} value={toDate} onChange={setToDate} />
                </label>
              </>
            )}
          </div>

          {periodMode === 'custom' && (
            <div className="ask-ai-hint">Use local time. Leave one date blank for an open range.</div>
          )}

          {/* ── Question input ── */}
          <div className="ask-ai-input-row">
            <textarea
              ref={inputRef}
              className="ask-ai-textarea"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="e.g. What were the main issues in the last 24 hours?"
              rows={2}
              maxLength={500}
              disabled={busy}
            />
            <button
              className="btn btn-accent ask-ai-submit"
              onClick={handleAsk}
              disabled={busy || !question.trim()}
            >
              {loading ? 'Thinking...' : 'Ask'}
            </button>
          </div>
          <div className="ask-ai-shortcut-hint">Ctrl+Enter to submit</div>

          {error && <div className="error-msg" role="alert">{error}</div>}

          {/* ── History header with clear button ── */}
          {history.length > 0 && (
            <div className="ask-ai-history-header">
              <span className="ask-ai-history-title">
                Chat History ({history.length}){!fixedSystemId && ' · All systems'}
              </span>
              {canClear && <button
                className="btn btn-xs btn-outline"
                onClick={handleClearHistory}
                disabled={busy || historyLoading}
                title="Clear all chat history"
              >
                {clearing ? '...' : 'Clear History'}
              </button>}
            </div>
          )}

          {historyError && (
            <div className="error-msg" role="alert">
              {historyError}{' '}
              <button className="btn btn-xs btn-outline" onClick={loadHistory} disabled={busy || historyLoading}>
                Retry history
              </button>
            </div>
          )}

          {historyLoading && (
            <div className="ask-ai-history-loading">Loading history...</div>
          )}

          {/* ── Answer history ── */}
          {history.length > 0 && (
            <div className="ask-ai-history">
              {history.map((h) => (
                <div key={h.id} className="ask-ai-entry">
                  <div className="ask-ai-entry-header">
                    <span className="ask-ai-entry-q">Q: {h.question}</span>
                    <span className="ask-ai-entry-meta">
                      {h.system_name ?? (h.system_id ? 'Unknown system' : 'All systems')}
                      {' · '}
                      {periodLabel(h)}
                      {' · '}
                      {h.context_used === 0 ? 'No matching evidence' : `${h.context_used} context item${h.context_used !== 1 ? 's' : ''}`}
                      {h.answeredLocally && ' · Answered locally'}
                      {' · '}
                      {formatEuDate(h.created_at)}
                    </span>
                  </div>
                  <div className="ask-ai-entry-answer">{h.answer}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
