import { useEffect, useState, useRef } from 'react';
import {
  ApiResponseError,
  captureSession,
  type NormalBehaviorTemplate,
  fetchNormalBehaviorTemplates,
  updateNormalBehaviorTemplate,
  deleteNormalBehaviorTemplate,
} from '../api';
import { isLiteralRule, useRuleCheck, confirmRuleRisk, checkLabel, sampleMatches, emptyAlternativeField } from '../utils/normalBehavior';
import { RuleMode } from './AttentionSettings';
import { modeNames, useAttentionConfig } from './useAttentionConfig';
import { RuleAudit, RuleFinding } from './RuleAudit';
import { useRuleAudit } from './useRuleAudit';
import { RuleImpact } from './RuleImpact';

function ruleError(err: unknown) {
  if (err instanceof ApiResponseError && err.code === 'duplicate_rule') return 'This active rule already exists. Review the other enabled rules.';
  return err instanceof Error ? err.message : String(err);
}

type Changes = Pick<Parameters<typeof updateNormalBehaviorTemplate>[1],
  'pattern' | 'host_pattern' | 'program_pattern' | 'enabled' | 'notes'>;

interface NormalBehaviorPanelProps {
  canConfigure?: boolean;
  onAuthError: () => void;
  systems: ReadonlyArray<{ id: string; name: string }>;
}

export function NormalBehaviorPanel({ onAuthError, systems, canConfigure = false }: NormalBehaviorPanelProps) {
  const settings = useAttentionConfig(canConfigure, onAuthError, reload);
  const modes = new Map(settings.config?.policies.map(p => [p.rule_id, p.mode]));
  const [modeRule, setModeRule] = useState<NormalBehaviorTemplate>();
  const [receipt, setReceipt] = useState('');
  const systemNames = new Map(systems.map(s => [s.id, s.name]));
  const [sessionCurrent] = useState(() => captureSession());
  const [templates, setTemplates] = useState<NormalBehaviorTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // A draft and each confirmation stay pinned to the version the operator saw.
  const [original, setOriginal] = useState<NormalBehaviorTemplate | null>(null);
  const editingId = original?.id;
  const [editPattern, setEditPattern] = useState('');
  const [editHostPattern, setEditHostPattern] = useState('');
  const [editProgramPattern, setEditProgramPattern] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [conflict, setConflict] = useState<{ rule: NormalBehaviorTemplate; changes: Changes } | null>(null);
  const check = useRuleCheck(editPattern, editHostPattern, editProgramPattern, original?.original_message);
  const scopeChanged = original && (editPattern !== original.pattern || editHostPattern !== (original.host_pattern ?? '') ||
    editProgramPattern !== (original.program_pattern ?? ''));
  const checkBlocked = !!scopeChanged && !!(check.pending || check.invalid || check.unsafe);
  const [saving, setSaving] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<NormalBehaviorTemplate | null>(null);
  const [stale, setStale] = useState(false);
  const [revision, setRevision] = useState(0);
  const [impactId, setImpactId] = useState<string | null>(null);
  const writing = useRef(false);
  const impactErrors = useRef(0);
  const active = useRef(false);

  useEffect(() => {
    let current = true;
    active.current = true;
    if (sessionCurrent()) {
      fetchNormalBehaviorTemplates().then(data => {
        if (!current || !sessionCurrent()) return;
        setTemplates(data);
        setStale(false);
      }).catch(err => {
        if (!current || !sessionCurrent()) return;
        if (err instanceof ApiResponseError && err.status === 401) onAuthError();
        else { setStale(true); setError('Could not load the current rules. Reload before making changes.'); }
      }).finally(() => { if (current) setLoading(false); });
    }
    return () => { current = false; active.current = false; };
  }, [onAuthError, revision, sessionCurrent]);

  function resetPrompt() {
    setConflict(null);
    if (!stale) setError('');
  }

  function reload() {
    if (writing.current || !sessionCurrent()) return;
    setOriginal(null);
    setDeleteConfirm(null);
    setModeRule(undefined);
    setConflict(null);
    setError('');
    setLoading(true);
    setRevision(r => r + 1);
  }

  function startEdit(rule: NormalBehaviorTemplate) {
    if (!sessionCurrent() || stale || writing.current) return;
    resetPrompt();
    setOriginal(rule);
    setEditPattern(rule.pattern);
    setEditHostPattern(rule.host_pattern ?? '');
    setEditProgramPattern(rule.program_pattern ?? '');
    setEditNotes(rule.notes ?? '');
  }

  // Null denotes DELETE. A mismatch can only be confirmed with the unchanged
  // request and a version, and never by a second press of the original action.
  async function submit(rule: NormalBehaviorTemplate, changes: Changes | null, confirmMismatch = false) {
    if (writing.current || stale || !sessionCurrent() || !active.current) return;
    if (confirmMismatch && (!rule.version || conflict?.rule !== rule || conflict.changes !== changes)) return;
    if (!confirmMismatch && conflict) return;
    const activates = changes && (changes.enabled === true || (rule.enabled &&
      (changes.pattern !== undefined || changes.host_pattern !== undefined || changes.program_pattern !== undefined)));
    if (activates && impactId === rule.id && impactErrors.current > 0 && (modes.get(rule.id) || rule.attention_mode || 'ignore') === 'ignore') {
      const scope = rule.system_id === null ? 'all systems' : systemNames.get(rule.system_id) || rule.system_id;
      if (!confirmRuleRisk(scope, impactErrors.current) || !sessionCurrent()) return;
    }
    writing.current = true;
    setSaving(true);
    resetPrompt();
    try {
      if (!changes) {
        await deleteNormalBehaviorTemplate(rule.id, rule.version);
        if (!active.current || !sessionCurrent()) return;
        setTemplates(prev => prev.filter(t => t.id !== rule.id));
        if (canConfigure) settings.reload();
        setDeleteConfirm(null);
      } else {
        const updated = await updateNormalBehaviorTemplate(rule.id, {
          ...changes, expected_version: rule.version,
          confirm_sample_mismatch: confirmMismatch || undefined,
        });
        if (!active.current || !sessionCurrent()) return;
        if (updated?.id !== rule.id || updated.system_id !== rule.system_id || (rule.version && !updated.version)) {
          throw new Error('Unconfirmed rule update');
        }
        setTemplates(prev => prev.map(t => t.id === rule.id ? updated : t));
        if (canConfigure) settings.reload();
        setOriginal(null);
      }
    } catch (err) {
      if (!active.current || !sessionCurrent()) return;
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
      const code = err instanceof ApiResponseError && err.status === 409 ? err.code : undefined;
      if (code === 'sample_mismatch' && changes && rule.version && !confirmMismatch) {
        setConflict({ rule, changes });
      } else if (code === 'stale_version' || code === 'sample_mismatch' ||
          (err instanceof ApiResponseError && err.status === 404)) {
        setStale(true);
        setError('This rule changed or its version could not be verified. Reload the list and review the latest rule before continuing.');
      } else if (!(err instanceof ApiResponseError) || err.status >= 500 || err.status === 408) {
        setStale(true);
        setError('The change could not be confirmed. Reload and check the rule before retrying.');
      } else setError(ruleError(err));
    } finally {
      writing.current = false;
      if (active.current) setSaving(false);
    }
  }

  function saveEdit() {
    if (!original || checkBlocked || saving || stale) return;
    const changes: Changes = {};
    // Preserve surrounding spaces in nonblank expressions. The API treats
    // blank optional filters as null. Leave untouched legacy fields alone.
    if (editPattern !== original.pattern) changes.pattern = editPattern;
    if (editHostPattern !== (original.host_pattern ?? '')) changes.host_pattern = editHostPattern.trim() ? editHostPattern : null;
    if (editProgramPattern !== (original.program_pattern ?? '')) changes.program_pattern = editProgramPattern.trim() ? editProgramPattern : null;
    if (editNotes !== (original.notes ?? '')) changes.notes = editNotes.trim() || null;
    if (!Object.keys(changes).length) { setOriginal(null); return; }
    void submit(original, changes);
  }

  const blocked = saving || !!editingId || !!deleteConfirm || stale || !!conflict || (!!modeRule && !!settings.config);
  const audit = useRuleAudit(templates, !stale && !loading && templates.length > 0, blocked, sessionCurrent, onAuthError);

  if (!sessionCurrent()) return <p role="alert">Session changed. Reload to review rules.</p>;

  const safeDate = (ts: string): string => {
    try {
      const d = new Date(ts);
      if (isNaN(d.getTime())) return ts;
      const day = String(d.getDate()).padStart(2, '0');
      const month = String(d.getMonth() + 1).padStart(2, '0');
      const year = d.getFullYear();
      const hours = String(d.getHours()).padStart(2, '0');
      const minutes = String(d.getMinutes()).padStart(2, '0');
      return `${day}-${month}-${year} ${hours}:${minutes}`;
    } catch {
      return ts;
    }
  };

  return (
    <div className="normal-behavior-panel">
      <h3>Normal Behavior Templates</h3>
      <p className="nb-description">
        <strong>Ignore</strong> excludes matches from scoring. Other modes retain eligible events for analysis.
        The audit flags what saved rules can hide. Use <strong>Check history</strong> to test changes before saving.
      </p>
      <details className="nb-description">
        <summary>How Mark OK rules work</summary>
        New suggestions keep the full message,
        including numbers and IDs. Matching ignores case and the separate severity field.
        Existing rules keep their original scope. A broad regex can also hide failures.
        Disabling a rule restores saved scores, but skipped events may have no assessment.
        Past AI summaries stay unchanged. Global rules apply to all current and future systems.
        Leading and trailing spaces in patterns are significant. A blank host or program filter matches every value.
      </details>

      {settings.config && !modeRule && <p className="nb-description">
        Select a handling mode under a rule ID to change how matches are treated.
        Avoid ignoring just one side of an interruption and recovery pair.
      </p>}
      {receipt && <p role="status">{receipt}</p>}
      {modeRule && settings.config ? (
        <RuleMode key={modeRule.id} rule={modeRule} settings={settings}
          scope={modeRule.system_id ? systemNames.get(modeRule.system_id) || modeRule.system_id : 'All systems'}
          close={() => setModeRule(undefined)}
          saved={() => {
            setReceipt('Saved incident handling for rule ' + modeRule.id.slice(0, 8) + '.');
            reload();
          }} />
      ) : settings.error}

      {error && (
        <div className="error-msg" role="alert">
          {error}
          {!stale && <button className="error-dismiss" onClick={() => setError('')} aria-label="Dismiss">&times;</button>}
        </div>
      )}

      {stale && !loading && (
        <button className="btn btn-outline" onClick={() => { if (canConfigure) settings.reload(); reload(); }} disabled={saving}>
          {editingId ? 'Discard draft and reload rules' : 'Reload rules'}
        </button>
      )}

      {loading && (
        <div className="settings-loading"><div className="spinner" /> Loading templates…</div>
      )}

      {!loading && !error && templates.length === 0 && (
        <div className="nb-empty">
          <p>No normal behavior templates defined yet.</p>
          <p>
            Open any system&apos;s drill-down view, expand an event, and click{' '}
            <strong>Mark OK</strong> to create a template.
          </p>
        </div>
      )}

      <RuleAudit audit={audit} busy={blocked} reload={() => { if (canConfigure) settings.reload(); reload(); }} />

      {!loading && audit.filtered.length > 0 && (
        <div className="table-responsive">
          <table className="nb-table" aria-label="Normal behavior templates">
            <thead>
              <tr>
                <th>System / rule</th>
                <th>Message pattern</th>
                <th>Host</th>
                <th>Program</th>
                <th>Original Message</th>
                <th>Created</th>
                <th>Notes</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {audit.filtered.map((t) => {
                const editing = editingId === t.id;
                const scope = t.system_id === null ? 'All systems'
                  : systemNames.get(t.system_id) || t.system_id || 'Scope unavailable';
                const shortId = t.id.slice(0, 8);
                const pattern = editing ? editPattern : t.pattern_regex || t.pattern;
                const exact = isLiteralRule(pattern);
                const unsafe = editing ? check.unsafe : emptyAlternativeField(pattern, t.host_pattern, t.program_pattern);
                const cannotEnable = !!unsafe && !t.enabled;
                const mismatchPrompt = conflict?.rule.id === t.id ? conflict : null;
                const mode = modes.get(t.id) || t.attention_mode || 'ignore';
                const mismatch = editing ? !!check.mismatch : sampleMatches(pattern, t.original_message) === false;
                return (
                <tr key={t.id} id={'nb-rule-' + t.id} className={t.enabled ? '' : 'nb-row-disabled'}>
                  <td className="nb-filter-cell" style={{ overflowWrap: 'anywhere', minWidth: '125px' }}>
                    <strong title={t.system_id ?? undefined}>{scope}</strong>
                    {t.system_id === null && mode === 'ignore' && <div style={{ color: 'var(--yellow)' }}>
                      Global · can hide critical events on every system
                    </div>}
                    <div>
                      <input
                        type="checkbox"
                        aria-label={`Enable rule ${shortId} for ${scope}`}
                        checked={t.enabled}
                        disabled={blocked || cannotEnable}
                        onChange={() => submit(t, { enabled: !t.enabled })}
                        title={cannotEnable ? 'Fix the empty alternative or lone anchor before enabling this rule'
                          : t.enabled ? 'Click to disable this template' : 'Click to enable this template'}
                      />{' '}
                      <code title={t.id}>{shortId}</code>
                    </div>
                    {settings.config ? (
                      <button type="button" className="link-button attention-mode" disabled={blocked || settings.stale || settings.pending}
                        aria-label={'Change handling for ' + shortId + ' · ' + modeNames[mode]}
                        onClick={() => { resetPrompt(); setReceipt(''); setModeRule(t); }}>
                        {modeNames[mode]}
                      </button>
                    ) : t.attention_mode ? <div>{modeNames[mode]}</div> : null}
                    <RuleFinding finding={audit.findings?.get(t.id)} />
                  </td>
                  <td className="nb-pattern-cell" style={impactId === t.id ? { opacity: 1 } : undefined}>
                    <div style={{ color: exact ? 'var(--text-muted)' : 'var(--yellow)', marginBottom: 4 }}>
                      {exact ? (mismatch ? 'Literal differs from original' : 'Exact message') : 'Regex · may match other messages'}
                      {editing && <div role="status">{checkLabel(check, true)}</div>}
                      {!editing && unsafe && <div style={{ color: 'var(--yellow)' }}>
                        {checkLabel({ unsafe })}{cannotEnable && ' Edit before enabling.'}
                      </div>}
                    </div>
                    {editing ? (
                      <textarea
                        className="nb-edit-pattern"
                        aria-label="Message pattern"
                        disabled={saving}
                        value={editPattern}
                        onChange={(ev) => { resetPrompt(); setEditPattern(ev.target.value); }}
                        rows={2}
                      />
                    ) : (
                      <code className="nb-pattern-code" style={{ whiteSpace: 'pre-wrap' }}>{t.pattern}</code>
                    )}
                    {!stale && !saving && !deleteConfirm && (!editingId || editing) && (
                      <RuleImpact errorCount={impactErrors}
                        context={[t.id, t.version, t.enabled, editing, editing ? editNotes : null]}
                        scope={t.enabled ? scope : scope + ' (inactive rule)'} sessionCurrent={sessionCurrent} onAuthError={onAuthError}
                        selected={impactId === t.id} onSelect={() => setImpactId(t.id)}
                        disabled={editing && (!!check.pending || !!check.invalid)}
                        mask={{
                          system_id: t.system_id, pattern,
                          host_pattern: editing ? (editHostPattern.trim() ? editHostPattern : null) : t.host_pattern,
                          program_pattern: editing ? (editProgramPattern.trim() ? editProgramPattern : null) : t.program_pattern,
                        }}
                      />
                    )}
                  </td>
                  <td className="nb-filter-cell">
                    {editingId === t.id ? (
                      <input
                        type="text"
                        className="nb-edit-filter"
                        aria-label="Host pattern"
                        disabled={saving}
                        value={editHostPattern}
                        onChange={(ev) => { resetPrompt(); setEditHostPattern(ev.target.value); }}
                        placeholder="(any)"
                      />
                    ) : (
                      <RuleFilter pattern={t.host_pattern} fallback="All hosts" />
                    )}
                  </td>
                  <td className="nb-filter-cell">
                    {editingId === t.id ? (
                      <input
                        type="text"
                        className="nb-edit-filter"
                        aria-label="Program pattern"
                        disabled={saving}
                        value={editProgramPattern}
                        onChange={(ev) => { resetPrompt(); setEditProgramPattern(ev.target.value); }}
                        placeholder="(any)"
                      />
                    ) : (
                      <RuleFilter pattern={t.program_pattern} fallback="All programs" />
                    )}
                  </td>
                  <td className="nb-original-cell" title={t.original_message}>
                    <span className="nb-original-text">{t.original_message}</span>
                  </td>
                  <td>{t.created_by}<br /><small style={{ whiteSpace: 'nowrap' }}>{safeDate(t.created_at)}</small></td>
                  <td>
                    {editingId === t.id ? (
                      <input
                        type="text"
                        className="nb-edit-notes"
                        aria-label="Rule notes"
                        disabled={saving}
                        value={editNotes}
                        onChange={(ev) => { resetPrompt(); setEditNotes(ev.target.value); }}
                        placeholder="Optional notes…"
                      />
                    ) : (
                      t.notes ?? '—'
                    )}
                  </td>
                  <td className="nb-actions-cell">
                    {mismatchPrompt ? (
                      <>
                        <p role="alert">The original example did not match or its source could not be verified. This rule may hide different events on {scope}.</p>
                        <button className="btn btn-xs btn-danger" disabled={saving || stale}
                          onClick={() => submit(mismatchPrompt.rule, mismatchPrompt.changes, true)}>
                          {editing ? 'Save despite mismatch' : 'Enable despite mismatch'}
                        </button>
                        <button className="btn btn-xs btn-outline" onClick={resetPrompt} disabled={saving}>
                          {editing ? 'Review draft' : 'Cancel'}
                        </button>
                      </>
                    ) : editing ? (
                      <>
                        <button
                          className="btn btn-xs btn-primary"
                          onClick={saveEdit}
                          disabled={saving || stale || checkBlocked || !editPattern.trim()}
                        >
                          {saving ? 'Saving…' : 'Save'}
                        </button>
                        <button
                          className="btn btn-xs btn-outline"
                          onClick={() => { resetPrompt(); setOriginal(null); }}
                          disabled={saving}
                        >
                          Cancel
                        </button>
                      </>
                    ) : deleteConfirm?.id === t.id ? (
                      <>
                        <span className="nb-delete-confirm-text">Delete {shortId} for {scope}?</span>
                        <button
                          className="btn btn-xs btn-danger"
                          disabled={saving || stale}
                          onClick={() => submit(deleteConfirm, null)}
                        >
                          Yes
                        </button>
                        <button
                          className="btn btn-xs btn-outline"
                          disabled={saving}
                          onClick={() => setDeleteConfirm(null)}
                        >
                          No
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="btn btn-xs btn-outline"
                          disabled={blocked}
                          onClick={() => startEdit(t)}
                          title="Edit pattern and notes"
                        >
                          Edit
                        </button>
                        <button
                          className="btn btn-xs btn-danger-outline"
                          disabled={blocked}
                          onClick={() => { resetPrompt(); setDeleteConfirm(t); }}
                          title="Delete this template"
                        >
                          Delete
                        </button>
                      </>
                    )}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function RuleFilter({ pattern, fallback }: { pattern: string | null; fallback: string }) {
  if (!pattern) return <span className="nb-any">{fallback}</span>;
  return (
    <>
      {!isLiteralRule(pattern) && <div style={{ color: 'var(--yellow)' }}>Regex</div>}
      <code className="nb-filter-code" style={{ whiteSpace: 'pre-wrap' }}>{pattern}</code>
    </>
  );
}
