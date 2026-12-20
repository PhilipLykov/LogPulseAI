import { useEffect, useState, useCallback } from 'react';
import { NumericInput } from './NumericInput';
import {
  type DashboardConfig,
  type DashboardConfigResponse,
  fetchDashboardConfig,
  updateDashboardConfig,
} from '../api';

interface DashboardConfigSectionProps {
  onAuthError: () => void;
}

/**
 * Dashboard configuration panel — lets the admin configure the score
 * display window (how many days of analysis the dashboard score bars
 * represent).  Stored in the DB via the app_config table.
 */
export function DashboardConfigSection({ onAuthError }: DashboardConfigSectionProps) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [config, setConfig] = useState<DashboardConfig | null>(null);
  const [defaults, setDefaults] = useState<DashboardConfig | null>(null);

  // Local form state
  const [windowDays, setWindowDays] = useState(7);
  const [reevalWindowDays, setReevalWindowDays] = useState(7);
  const [reevalMaxEvents, setReevalMaxEvents] = useState(500);

  const loadConfig = useCallback(async () => {
    try {
      setLoading(true);
      setError('');
      const resp: DashboardConfigResponse = await fetchDashboardConfig();
      setConfig(resp.config);
      setDefaults(resp.defaults);
      setWindowDays(resp.config.score_display_window_days);
      setReevalWindowDays(resp.config.reeval_window_days);
      setReevalMaxEvents(resp.config.reeval_max_events);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) {
        onAuthError();
        return;
      }
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, [onAuthError]);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  const handleSave = async () => {
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      const resp = await updateDashboardConfig({
        score_display_window_days: windowDays,
        reeval_window_days: reevalWindowDays,
        reeval_max_events: reevalMaxEvents,
      });
      setConfig(resp.config);
      setSuccess('Dashboard configuration saved successfully.');
      setTimeout(() => setSuccess(''), 4000);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) {
        onAuthError();
        return;
      }
      setError(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    if (defaults) {
      setWindowDays(defaults.score_display_window_days);
      setReevalWindowDays(defaults.reeval_window_days);
      setReevalMaxEvents(defaults.reeval_max_events);
    }
  };

  const isDirty = config
    ? windowDays !== config.score_display_window_days
      || reevalWindowDays !== config.reeval_window_days
      || reevalMaxEvents !== config.reeval_max_events
    : false;

  if (loading) {
    return (
      <div className="settings-loading">
        <div className="spinner" />
        Loading dashboard configuration…
      </div>
    );
  }

  return (
    <section className="config-section">
      <h3>Dashboard Display</h3>
      <p className="config-section-desc">
        Score bars show the latest scheduled window. Historical peaks and manual analyses are separate.
      </p>

      {error && (
        <div className="error-msg" role="alert">
          {error}
          <button className="error-dismiss" onClick={() => setError('')} aria-label="Dismiss error">
            &times;
          </button>
        </div>
      )}
      {success && (
        <div className="success-msg" role="status">
          {success}
        </div>
      )}

      <div className="config-form-group">
        <label className="config-label" htmlFor="score-window-days">
          Score display window (days)
          <span className="config-hint">
            Choose the history period for peak scores, event counts and the latest scheduled window.
            Range: 1–90 days. Default: {defaults?.score_display_window_days ?? 7}.
          </span>
        </label>
        <div className="config-input-row">
          <NumericInput
            value={windowDays}
            onChange={setWindowDays}
            min={1}
            max={90}
            className="config-input config-input-short"
            disabled={saving}
          />
          <span className="config-unit">days</span>
        </div>
      </div>

      <div className="config-form-group">
        <label className="config-label" htmlFor="reeval-window-days">
          Re-evaluate time window (days)
          <span className="config-hint">
            How many days of events to include when re-evaluating a system.
            Range: 1–90 days. Default: {defaults?.reeval_window_days ?? 7}.
          </span>
        </label>
        <div className="config-input-row">
          <NumericInput
            value={reevalWindowDays}
            onChange={setReevalWindowDays}
            min={1}
            max={90}
            className="config-input config-input-short"
            disabled={saving}
          />
          <span className="config-unit">days</span>
        </div>
      </div>

      <div className="config-form-group">
        <label className="config-label" htmlFor="reeval-max-events">
          Max examples for re-evaluation
          <span className="config-hint">
            Limit the examples in the AI prompt. The analysis uses aggregates for the full selected period.
            Range: 50–10000. Default: {defaults?.reeval_max_events ?? 500}.
          </span>
        </label>
        <div className="config-input-row">
          <NumericInput
            value={reevalMaxEvents}
            onChange={setReevalMaxEvents}
            min={50}
            max={10000}
            className="config-input config-input-short"
            disabled={saving}
          />
          <span className="config-unit">events</span>
        </div>
      </div>

      <div className="config-actions">
        <button
          className="btn btn-primary"
          onClick={handleSave}
          disabled={saving || !isDirty}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button
          className="btn btn-outline"
          onClick={handleReset}
          disabled={saving || !defaults}
          title="Reset to default value"
        >
          Reset to Default
        </button>
      </div>
    </section>
  );
}
