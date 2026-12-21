import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ApiResponseError, captureSession, fetchDashboardConfig, updateDashboardConfig,
  type DashboardConfig, type DashboardConfigResponse,
} from '../api';

interface DashboardConfigSectionProps {
  onAuthError: () => void;
  canManage: boolean;
}

const fields = [
  { key: 'score_display_window_days', id: 'score-window-days', label: 'Score display window (days)',
    hint: 'History for peak scores, event counts and the latest scheduled window.', min: 1, max: 90, unit: 'days' },
  { key: 'reeval_window_days', id: 'reeval-window-days', label: 'Re-evaluate time window (days)',
    hint: 'Period covered by a new manual AI report. Changing this does not start a report.', min: 1, max: 90, unit: 'days' },
  { key: 'reeval_max_events', id: 'reeval-max-events', label: 'Max examples for re-evaluation',
    hint: 'Limit the examples in the AI prompt. Aggregates cover the full period.', min: 50, max: 10000, unit: 'events' },
] as const;

type Draft = Record<keyof DashboardConfig, string>;
const draftOf = (config: DashboardConfig): Draft => ({
  score_display_window_days: String(config.score_display_window_days),
  reeval_window_days: String(config.reeval_window_days),
  reeval_max_events: String(config.reeval_max_events),
});

function valid(value: string, field: typeof fields[number]) {
  return /^\d+$/.test(value) && Number(value) >= field.min && Number(value) <= field.max;
}

export function DashboardConfigSection({ onAuthError, canManage }: DashboardConfigSectionProps) {
  const [sessionCurrent] = useState(() => captureSession());
  const generation = useRef(0);
  const [refresh, setRefresh] = useState(0);
  const [response, setResponse] = useState<DashboardConfigResponse>();
  const [draft, setDraft] = useState<Draft>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [stale, setStale] = useState(false);
  const [resetDraft, setResetDraft] = useState(false);
  useLayoutEffect(() => () => { generation.current++; }, []);

  useEffect(() => {
    let cancelled = false;
    if (!sessionCurrent()) return;
    fetchDashboardConfig().then(result => {
      if (cancelled || !sessionCurrent()) return;
      setDraft(draftOf(result.config));
      setResponse(result);
    }).catch((err: unknown) => {
      if (cancelled || !sessionCurrent()) return;
      if (err instanceof ApiResponseError && err.status === 401) onAuthError();
      else setError('Could not load saved dashboard settings.');
    });
    return () => { cancelled = true; };
  }, [refresh, onAuthError, sessionCurrent]);

  function reload() {
    setError('');
    setNotice('');
    setStale(false);
    setResetDraft(false);
    setResponse(undefined);
    setDraft(undefined);
    setRefresh(n => n + 1);
  }

  if (!response || !draft) {
    if (error) return <section className="config-section">
      <h3>Dashboard Display</h3>
      <div role="alert" className="error-msg">{error}</div>
      <button className="btn btn-outline" onClick={reload}>Reload saved settings</button>
    </section>;
    return <div className="settings-loading">Loading dashboard configuration…</div>;
  }

  const {config, defaults} = response;
  const updates: Partial<DashboardConfig> = {};
  const invalid = fields.some(field => !valid(draft[field.key], field));
  for (const { key } of fields) {
    if (Number(draft[key]) !== Number(config[key])) updates[key] = Number(draft[key]);
  }
  const dirty = Object.keys(updates).length > 0;
  const blocked = !canManage || stale || saving;

  async function save() {
    if (blocked || invalid || !dirty || !sessionCurrent()) return;
    setSaving(true);
    setNotice('');
    setError('');
    const revision = generation.current;
    const active = () => generation.current === revision && sessionCurrent();
    // Reset applies to every field, including values that matched the
    // defaults when the form opened. An intervening edit still matters.
    const desired: Partial<DashboardConfig> = { ...updates };
    // After a reset the operator may type an original value back. Verify
    // the actual draft, including this unchanged field, on both reads.
    if (resetDraft && draft) {
      for (const {key} of fields) desired[key] = Number(draft[key]);
    }
    const matches = (saved: DashboardConfig) => fields.every(({key}) =>
      desired[key] === undefined || Number(saved[key]) === desired[key]);
    let writing = false;
    try {
      // The API accepts partial edits. Recheck this draft before sending it,
      // and never resubmit a PUT just because its response was lost.
      let latest = await fetchDashboardConfig();
      if (!active()) return;
      if (!matches(latest.config)) {
        if (fields.some(({key}) => desired[key] !== undefined &&
            Number(latest.config[key]) !== Number(config[key]))) {
          setStale(true);
          setError('These settings changed elsewhere. Reload saved settings to discard the draft and review the new values.');
          return;
        }
        writing = true;
        try {
          await updateDashboardConfig(updates, latest.version);
        } catch (err) {
          if (!active()) return;
          if (err instanceof ApiResponseError && err.status === 409) {
            setStale(true);
            setError('These settings changed elsewhere. Reload saved settings to discard the draft and review the new values.');
            return;
          }
          if (err instanceof ApiResponseError && err.status < 500) throw err;
        }
        if (!active()) return;
        latest = await fetchDashboardConfig();
        if (!active()) return;
        if (!matches(latest.config)) {
          setStale(true);
          setError('The saved settings differ from this draft. Reload saved settings to review them.');
          return;
        }
      }
      setResetDraft(false);
      setResponse(latest);
      setDraft(draftOf(latest.config));
      setNotice('Dashboard configuration saved successfully.');
    } catch (err) {
      if (!active()) return;
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
      if (writing) setStale(true);
      setError(writing ? 'Could not verify the save. Reload saved settings before editing again.'
        : 'Could not check the current settings. Nothing was sent. Try again.');
    } finally {
      if (active()) setSaving(false);
    }
  }

  return (
    <section className="config-section">
      <h3>Dashboard Display</h3>
      <p className="config-section-desc">
        Score bars show the latest scheduled window. Historical peaks and manual analyses are separate.
        {!canManage && ' You have read-only access.'}
      </p>
      {error && <div className="error-msg" role="alert">{error}</div>}
      {notice && <div className="success-msg" role="status">{notice}</div>}
      {fields.map(field => {
        const { key, id, label, hint, min, max, unit } = field;
        const issue = !valid(draft[key], field);
        return <div key={id} className="config-form-group">
          <label className="config-label" htmlFor={id}>{label}
            <span className="config-hint">
              {hint} Range {min}–{max}. Default {defaults?.[key] ?? 'unavailable'}.
            </span>
          </label>
          <div className="config-input-row">
            <input id={id} type="text" inputMode="numeric" className="config-input config-input-short"
              value={draft[key]} disabled={blocked} aria-invalid={issue}
              aria-describedby={issue ? id + '-error' : undefined}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.repeat) {
                  event.preventDefault();
                  void save();
                }
              }}
              onChange={event => {
                setNotice('');
                setError('');
                setDraft({ ...draft, [key]: event.target.value });
              }} />
            <span className="config-unit">{unit}</span>
          </div>
          {issue && <span className="field-error" id={id + '-error'} role="alert">
            Enter a whole number from {min} to {max}.
          </span>}
        </div>;
      })}
      {canManage && <div className="config-actions">
        <button type="button" className="btn btn-primary" disabled={blocked || invalid || !dirty} onClick={save}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button type="button" className="btn btn-outline" disabled={blocked || !defaults}
          onClick={() => {
            setError('');
            setResetDraft(true);
            setDraft(draftOf(defaults));
            setNotice(fields.some(({key}) => Number(defaults[key]) !== Number(config[key]))
              ? 'Defaults loaded into the form. Save to apply.' : 'Saved settings already match the defaults.');
          }}>Reset to Default</button>
        {stale && <button type="button" onClick={reload} className="btn btn-outline">Reload saved settings</button>}
      </div>}
    </section>
  );
}
