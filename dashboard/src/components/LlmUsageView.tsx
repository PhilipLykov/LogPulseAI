import { useEffect, useState, useLayoutEffect } from 'react';
import { type LlmUsageResponse, ApiResponseError, captureSession, fetchLlmUsage, fetchSystems, type MonitoredSystem } from '../api';

interface LlmUsageViewProps {
  onAuthError: () => void;
}

type DateRange = '24h' | '7d' | '30d' | 'all';

function formatCost(raw: number | string | null | undefined): string {
  if (raw === null || raw === undefined) return '—';
  const cost = typeof raw === 'string' ? Number(raw) : raw;
  if (!Number.isFinite(cost)) return '—';
  if (cost < 0.000001) return '$0.00';
  if (cost < 0.01) return `$${cost.toFixed(6)}`;
  if (cost < 1) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

function formatTokens(raw: number | string | null | undefined): string {
  if (raw === null || raw === undefined) return '—';
  const count = typeof raw === 'string' ? Number(raw) : raw;
  if (!Number.isFinite(count)) return '—';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

function formatDateTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${dd}-${mm}-${yyyy} ${hh}:${min}:${ss}`;
  } catch {
    return iso;
  }
}

function getDateFrom(range: DateRange): string | undefined {
  if (range === 'all') return undefined;
  const now = new Date();
  const hours = range === '24h' ? 24 : range === '7d' ? 168 : 720;
  return new Date(now.getTime() - hours * 3600_000).toISOString();
}

type UsageQuery = { dateRange: DateRange; systemFilter: string };
type UsageResult = { query: UsageQuery; data?: LlmUsageResponse; error?: string };

export function LlmUsageView({ onAuthError }: LlmUsageViewProps) {
  const [sessionCurrent] = useState(() => captureSession());
  const [systems, setSystems] = useState<MonitoredSystem[]>([]);
  const [query, setQuery] = useState<UsageQuery>({ dateRange: '7d', systemFilter: '' });
  const [result, setResult] = useState<UsageResult>();

  // A refresh or a return to the same filters still starts a distinct request.
  // Invalidate stale callbacks on commit, including a late authentication error.
  useLayoutEffect(() => {
    if (!sessionCurrent()) return;
    let active = true;
    const from = getDateFrom(query.dateRange);
    fetchLlmUsage({ from, system_id: query.systemFilter || undefined }).then(data => {
      if (!active || !sessionCurrent()) return;
      if (!Array.isArray(data?.records) || !data.totals) throw new Error('Incomplete usage report.');
      setResult({ query, data });
    }).catch((err: unknown) => {
      if (!active || !sessionCurrent()) return;
      if (err instanceof ApiResponseError && err.status === 401) return onAuthError();
      setResult({ query, error: 'Could not load AI usage. Refresh to try again.' });
    });
    return () => { active = false; };
  }, [query, onAuthError, sessionCurrent]);

  useEffect(() => {
    if (!sessionCurrent()) return;
    let active = true;
    fetchSystems().then(rows => {
      if (active && sessionCurrent() && Array.isArray(rows)) setSystems(rows);
    }).catch(() => { /* AI usage permission is independent of system list access. */ });
    return () => { active = false; };
  }, [sessionCurrent]);

  if (!sessionCurrent()) return <p role="alert">Session changed. Reload to view usage.</p>;
  const current = result?.query === query ? result : undefined;
  const { dateRange, systemFilter } = query;
  const { data, error } = current ?? {};
  const loading = !current;
  const { records = [], totals, current_model: model, pricing } = data ?? {};
  const totalRuns = Number(totals?.total_runs ?? records.length);

  return (
    <div className="usage-view">
      <div className="usage-header">
        <div className="usage-header-info">
          <h2>AI Usage Log</h2>
          {model && (
            <span className="usage-model-badge">
              Default model <strong>{model}</strong>
              {pricing && (
                <span className="usage-pricing-hint">
                  {' '}(base rates ${pricing.input}/M input, ${pricing.output}/M output)
                </span>
              )}
            </span>
          )}
        </div>
        <div className="usage-filters">
          <select
            className="usage-filter-select"
            value={dateRange}
            onChange={(e) => setQuery({ ...query, dateRange: e.target.value as DateRange })}
            aria-label="Time range filter"
          >
            <option value="24h">Last 24 hours</option>
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
            <option value="all">All time</option>
          </select>
          <select
            className="usage-filter-select"
            value={systemFilter}
            onChange={(e) => setQuery({ ...query, systemFilter: e.target.value })}
            aria-label="System filter"
          >
            <option value="">All systems</option>
            {systems.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
          <button
            className="btn btn-sm btn-outline"
            onClick={() => setQuery({ ...query })}
            disabled={loading}
            aria-label="Refresh usage data"
          >
            {loading ? '...' : 'Refresh'}
          </button>
        </div>
      </div>

      {error && <div className="error-msg" role="alert">{error}</div>}

      {/* Summary cards */}
      {totals && <div className="usage-summary">
        <div className="usage-summary-card">
          <div className="usage-summary-label">Total Requests</div>
          <div className="usage-summary-value">{totals.total_requests?.toLocaleString() ?? '—'}</div>
        </div>
        <div className="usage-summary-card">
          <div className="usage-summary-label">Tokens In</div>
          <div className="usage-summary-value">{formatTokens(totals.total_input)}</div>
        </div>
        <div className="usage-summary-card">
          <div className="usage-summary-label">Tokens Out</div>
          <div className="usage-summary-value">{formatTokens(totals.total_output)}</div>
        </div>
        <div className="usage-summary-card usage-summary-cost">
          <div className="usage-summary-label">Estimated Cost</div>
          <div className="usage-summary-value">{formatCost(totals.total_cost)}</div>
          <div className="usage-summary-label">
            All {totalRuns.toLocaleString()} run{totalRuns !== 1 ? 's' : ''} in this period
          </div>
        </div>
      </div>}

      {records.length > 0 && (
        <p id="usage-events-note">
          Source events count the original events represented in a scoring request or the eligible events in a summary window.
          {' '}Local cache hits are excluded from scoring requests. Retries can count the same event again.
        </p>
      )}

      {/* Records table */}
      {loading ? (
        <div className="loading" aria-live="polite">
          <div className="spinner" />
          Loading usage data...
        </div>
      ) : error ? null : records.length === 0 ? (
        <div className="usage-empty">
          <h3>No AI usage for these filters</h3>
          <p>Choose another period or system to see other requests.</p>
        </div>
      ) : (
        <div className="table-responsive">
          <table className="usage-table" aria-label="LLM API usage log" aria-describedby="usage-events-note">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Type</th>
                <th>System</th>
                <th>Model</th>
                <th className="col-num">Source events</th>
                <th className="col-num">Tokens In</th>
                <th className="col-num">Tokens Out</th>
                <th className="col-num">Requests</th>
                <th className="col-num">Est. Cost</th>
              </tr>
            </thead>
            <tbody>
              {records.map((r) => (
                <tr key={r.id}>
                  <td className="usage-ts">{formatDateTime(r.created_at)}</td>
                  <td>
                    <span className={`usage-type-badge ${r.run_type}`}>
                      {r.run_type === 'per_event' ? 'Event Scoring' : r.run_type === 'meta' ? 'Meta Analysis' : r.run_type}
                    </span>
                  </td>
                  <td className="usage-system">{r.system_name ?? '—'}</td>
                  <td className="usage-model">{r.model}</td>
                  <td className="col-num">{r.run_type === 'per_event' || r.run_type === 'meta' ? r.event_count : '—'}</td>
                  <td className="col-num">{Number(r.token_input || 0).toLocaleString()}</td>
                  <td className="col-num">{Number(r.token_output || 0).toLocaleString()}</td>
                  <td className="col-num">{r.request_count}</td>
                  <td className="col-num col-cost">{formatCost(r.cost_estimate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {records.length > 0 && (
        <div className="usage-footer">
          <span className="usage-disclaimer">
            Estimates use the model recorded for each run, which can differ from the default.
            Stored estimates are retained. Missing estimates use available OpenAI reference rates in USD per million tokens.
            The total covers the full selected period. Rates for custom providers and long contexts may differ.
          </span>
          <span className="usage-record-count">
            Showing latest {records.length.toLocaleString()} of {totalRuns.toLocaleString()} run{totalRuns !== 1 ? 's' : ''}
          </span>
        </div>
      )}
    </div>
  );
}
