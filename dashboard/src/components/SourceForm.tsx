import { useState, useEffect } from 'react';
import { fetchParseProfiles, type ParseProfileSummary } from '../api';
import { SystemSettingsDialog } from './SystemSettingsDialog';

const MAX_DESCRIPTION = 2000;

interface SourceFormProps {
  title: string;
  initialLabel?: string;
  initialDescription?: string | null;
  initialSelector?: Record<string, string> | Record<string, string>[];
  initialPriority?: number;
  // Omitted when creating a source. An existing generic source passes null.
  initialParseProfile?: string | null;
  onSave: (
    label: string,
    selector: Record<string, string> | Record<string, string>[],
    priority: number,
    parseProfile: string | null | undefined,
    description: string | null | undefined,
  ) => void;
  onCancel: () => void;
  saving: boolean;
  saveError?: string;
}

/** Known event fields that can be used in selectors. */
const SELECTOR_FIELDS = ['host', 'source_ip', 'service', 'program', 'facility', 'severity'] as const;

interface SelectorRow {
  field: string;
  pattern: string;
  regex?: boolean;
  saved?: string;
}

interface SelectorGroup {
  rows: SelectorRow[];
}

function selectorToGroups(selector: Record<string, string> | Record<string, string>[]): SelectorGroup[] {
  const groups = Array.isArray(selector) ? selector : [selector];
  if (!groups.length) return [{ rows: [{ field: 'host', pattern: '' }] }];
  return groups.map(group => {
    const rows = Object.entries(group).map(([field, pattern]): SelectorRow => {
      // The API stores only regex strings. Decode an exact name only when
      // saving that name again produces byte-for-byte the same expression.
      if (field === 'source_ip') return { field, pattern, saved: pattern };
      const name = pattern.slice(1, -1).replace(/\\(.)/g, '$1');
      if (name && name === name.trim() && !hasSourcePort(name) &&
          !(field === 'program' && /\[\d+\]$/.test(name)) &&
          submittedPattern({ field, pattern: name }) === pattern) {
        return { field, pattern: name };
      }
      return { field, pattern, regex: true };
    });
    return { rows: rows.length ? rows : [{ field: 'host', pattern: '' }] };
  });
}

function isLiteralIpv6(value: string): boolean {
  const m = /^([\da-f:.]+)(?:%[\w.-]+)?$/i.exec(value);
  if (!m || !m[1].includes(':')) return false;
  try {
    new URL('http://[' + m[1] + ']/');
    return true;
  } catch { return false; }
}

// Only recognize literal endpoints. An unbracketed IPv6 ending in :514 is
// still an address, and an explicit regex may contain a similar substring.
function hasSourcePort(value: string): boolean {
  const endpoint = value.replace(/^(?:tcp|udp):\/\//i, '');
  if (/^(?:\d{1,3}\.){3}\d{1,3}:\d+$/.test(endpoint)) return true;
  const bracketed = /^\[([^\]]+)\]:\d+$/.exec(endpoint);
  return !!bracketed && isLiteralIpv6(bracketed[1]);
}

// A pasted network or transport endpoint looks plausible as a regex but
// cannot match the normalized IP. Keep existing stored expressions intact.
function invalidAddressFormat(row: SelectorRow): string | undefined {
  const value = row.pattern.trim();
  if (row.saved === value || row.regex || (row.field !== 'source_ip' && row.field !== 'host')) return;
  if (/^(?:tcp|udp):\/\//i.test(value)) return 'Enter the address without the transport prefix or port.';
  const network = /^(.+)\/\d+$/.exec(value)?.[1];
  if (network && (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(network) ||
      isLiteralIpv6(/^\[([^\]]+)\]$/.exec(network)?.[1] ?? network))) {
    return 'CIDR is not supported here. Enter an individual address or a matching regex.';
  }
}

function exactPattern(name: string): string {
  return '^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
}

function submittedPattern(row: SelectorRow): string {
  const value = row.pattern.trim();
  if (!value || value.length > 512 || row.regex || row.saved === value) return value;
  if ((row.field === 'source_ip' || row.field === 'host') && value.includes(':')) {
    const ip = /^\[([^\]]+)\]$/.exec(value)?.[1] ?? value;
    if (isLiteralIpv6(ip)) return exactPattern(ip);
  }
  if (row.field !== 'source_ip') return exactPattern(value);

  // The address field also supports existing IP prefixes and explicit regex.
  if (/^[\p{L}\p{N}_][\p{L}\p{N}_.:/-]*$/u.test(value) && !value.endsWith('.')) return exactPattern(value);
  if (/^\d{1,3}(\.\d{1,3})*\.$/.test(value)) return '^' + value.replace(/\./g, '\\.');
  return value;
}

// Keep in sync with the selector validation in backend/src/modules/sources.
function hasEmptyAlternative(pattern: string): boolean {
  let inClass = false;
  let start = 0;
  let afterBar = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') { i++; continue; }
    if (inClass) { if (char === ']') inClass = false; continue; }
    if (char === '[') { inClass = true; continue; }
    if (char === '(') {
      const prefix = /^\?(?:[:=!]|<[=!]|<[^>]+>)/.exec(pattern.slice(i + 1));
      i += prefix?.[0].length ?? 0;
      start = i + 1;
      afterBar = false;
    } else if (char === '|' || char === ')') {
      if ((afterBar || char === '|') && /^[\^$]*$/.test(pattern.slice(start, i))) return true;
      afterBar = char === '|';
      start = afterBar ? i + 1 : i;
    }
  }
  return afterBar && /^[\^$]*$/.test(pattern.slice(start));
}

function groupsToSelector(groups: SelectorGroup[], keepArray = false): Record<string, string> | Record<string, string>[] {
  const validGroups = groups
    .map(g => {
      const result: Record<string, string> = {};
      for (const row of g.rows) {
        const field = row.field.trim();
        const pattern = row.pattern.trim();
        if (field && pattern) result[field] = submittedPattern(row);
      }
      return result;
    })
    .filter(g => Object.keys(g).length > 0);

  if (validGroups.length === 0) return {};
  if (validGroups.length === 1 && !keepArray) return validGroups[0];
  return validGroups;
}

function profileCategoryLabel(category: ParseProfileSummary['category']): string {
  switch (category) {
    case 'database': return 'Database';
    case 'webserver': return 'Web Server';
    case 'network': return 'Network';
    case 'system': return 'System';
    case 'security': return 'Security';
    case 'messaging': return 'Messaging';
    case 'general': return 'General';
    default: return category;
  }
}

export function SourceForm({
  title,
  initialLabel = '',
  initialDescription,
  initialSelector,
  initialPriority = 0,
  initialParseProfile,
  onSave,
  onCancel,
  saving, saveError,
}: SourceFormProps) {
  const [label, setLabel] = useState(initialLabel);
  const [description, setDescription] = useState(initialDescription ?? '');
  const cleanDescription = description.trim();
  // PostgreSQL and the API count Unicode code points, including supplementary characters.
  const descriptionLength = [...cleanDescription].length;
  const tooLong = descriptionLength > MAX_DESCRIPTION;
  const [groups, setGroups] = useState<SelectorGroup[]>(
    selectorToGroups(initialSelector ?? {}),
  );
  const [priority, setPriority] = useState(String(initialPriority));
  const [parseProfile, setParseProfile] = useState<string>(initialParseProfile ?? '');
  const [catalog, setCatalog] = useState<ParseProfileSummary[] | 'failed' | null>(null);
  const profilesLoading = catalog === null;
  const parseProfiles = Array.isArray(catalog) ? catalog : [];
  const [errors, setErrors] = useState<Record<string, string>>({});
  const selectedProfile = parseProfiles.find((p) => p.id === parseProfile) ?? null;
  const missingSavedProfile = initialParseProfile && !parseProfiles.some(p => p.id === initialParseProfile);
  const profileWarning = catalog === 'failed'
    ? 'Could not load parse profiles.'
    : !profilesLoading && missingSavedProfile && parseProfile === initialParseProfile
      ? 'The saved profile is missing from the current list.'
      : '';
  const groupedProfiles = parseProfiles.reduce<Record<string, ParseProfileSummary[]>>((acc, profile) => {
    const key = profile.category;
    if (!acc[key]) acc[key] = [];
    acc[key].push(profile);
    return acc;
  }, {});

  useEffect(() => {
    if (!profilesLoading) return;
    let mounted = true;
    fetchParseProfiles().then(
      profiles => { if (mounted) setCatalog(Array.isArray(profiles) ? profiles : 'failed'); },
      () => { if (mounted) setCatalog('failed'); },
    );
    return () => { mounted = false; };
  }, [profilesLoading]);

  const updateGroupRow = (gi: number, ri: number, field: Partial<SelectorRow>) => {
    const key = `pattern-${gi}-${ri}`;
    if (errors[key]) setErrors(prev => ({ ...prev, [key]: '' }));
    setGroups(prev => prev.map((g, i) => i === gi
      ? { rows: g.rows.map((r, j) => j === ri ? { ...r, ...field, saved: undefined } : r) }
      : g
    ));
  };

  const addRowToGroup = (gi: number) => {
    setGroups(prev => prev.map((g, i) => i === gi
      ? { rows: [...g.rows, { field: SELECTOR_FIELDS.find(f => !g.rows.some(row => row.field === f)) ?? 'host', pattern: '' }] }
      : g
    ));
  };

  const removeGroupRow = (gi: number, ri: number) => {
    setGroups(prev => {
      const newGroups = prev.map((g, i) => {
        if (i !== gi) return g;
        if (g.rows.length <= 1) return g;
        return { rows: g.rows.filter((_, j) => j !== ri) };
      });
      return newGroups;
    });
  };

  const addGroup = () => {
    setGroups(prev => [...prev, { rows: [{ field: 'host', pattern: '' }] }]);
  };

  const removeGroup = (gi: number) => {
    setGroups(prev => prev.length <= 1 ? prev : prev.filter((_, i) => i !== gi));
  };

  const validate = (): boolean => {
    const errs: Record<string, string> = {};
    if (!label.trim()) errs.label = 'Label is required.';
    else if (label.trim().length > 255) errs.label = 'Use a label of up to 255 characters.';

    const selector = groupsToSelector(groups);
    const selectorEmpty = Array.isArray(selector) ? selector.length === 0 : Object.keys(selector).length === 0;
    if (selectorEmpty) {
      errs.selector = 'At least one selector rule with a non-empty pattern is required.';
    }

    for (let gi = 0; gi < groups.length; gi++) {
      const usedFields = new Set<string>();
      for (let ri = 0; ri < groups[gi].rows.length; ri++) {
        const fieldName = groups[gi].rows[ri].field.trim();
        if (fieldName) {
          if (usedFields.has(fieldName)) {
            errs[`group-${gi}-duplicate`] =
              `Field "${fieldName}" is duplicated in this AND group. Use one condition per field.`;
          } else {
            usedFields.add(fieldName);
          }
        }

        const row = groups[gi].rows[ri];
        const pattern = row.pattern.trim();
        const submitted = submittedPattern(row);
        const invalidAddress = invalidAddressFormat(row);
        const key = 'pattern-' + gi + '-' + ri;
        if (!pattern) errs[key] = 'Enter a pattern or remove this condition.';
        else if (submitted.length > 512) {
          errs[key] = 'The saved pattern must fit in 512 characters, including anchors and escapes. Split it into OR groups.';
        } else if (hasEmptyAlternative(submitted)) {
          errs[key] = 'Remove the empty alternative next to |. It can match unrelated events.';
        } else if ((fieldName === 'source_ip' || fieldName === 'host') && hasSourcePort(pattern)) {
          errs[key] = fieldName === 'source_ip'
            ? 'Enter the source IP address without a port.'
            : 'Enter the host IP address without a port.';
        } else if (invalidAddress) {
          errs[key] = invalidAddress;
        } else if (fieldName === 'program' && /^\^?\d+\$?$/.test(pattern)) {
          errs[key] = 'A numeric process ID can change. Match the host or source IP instead.';
        } else if (fieldName === 'program' && /^[\p{L}\p{N}_.@:-]+\[\d+\]$/u.test(pattern)) {
          errs[key] = 'Enter the program name without its [PID]. For an intentional character class, use an anchored regex.';
        } else {
          try { new RegExp(submitted, 'i'); } catch { errs[key] = 'Invalid regex pattern.'; }
        }
      }
    }

    const parsedPriority = Number(priority);
    if (!/^\d+$/.test(priority.trim()) || parsedPriority > 2147483647) {
      errs.priority = 'Use a whole number from 0 to 2147483647.';
    }

    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || !validate()) return;
    if (tooLong) {
      e.currentTarget.querySelector<HTMLTextAreaElement>('#source-description')?.focus();
      return;
    }
    // A one-branch OR is valid. Flattening it on a label-only edit also
    // changes the server's content version on an otherwise unchanged Save.
    const selector = groupsToSelector(groups, Array.isArray(initialSelector));
    const fallback = (Array.isArray(selector) ? selector : [selector]).some(group =>
      Object.values(group).every(value => ['.*', '^.*$', '.+', '^.+$'].includes(value)));
    if (fallback && !window.confirm('This rule can match every incoming event. Use it as a fallback source?')) return;
    // Omit an unchanged profile from PUT, even if its saved ID is no longer
    // recognized. Only an explicit switch to generic parsing clears the ID.
    const unchanged = initialParseProfile !== undefined && parseProfile === (initialParseProfile ?? '');
    // An omitted description preserves the stored context. Only an explicit clear sends null.
    const context = cleanDescription === (initialDescription ?? '').trim() ? undefined : cleanDescription || null;
    onSave(label.trim(), selector, Number(priority), unchanged ? undefined : parseProfile || null, context);
  };

  return (
    <SystemSettingsDialog title={title} wide saving={saving} onCancel={onCancel} onSubmit={handleSubmit}>
          {/* Label */}
          <div className="form-group">
            <label htmlFor="source-label">Label *</label>
            <input
              id="source-label"
              type="text"
              value={label}
              onChange={(e) => {
                setLabel(e.target.value);
                if (errors.label) setErrors((prev) => ({ ...prev, label: '' }));
              }}
              placeholder="e.g. Nginx logs, All syslog, Auth events"
              aria-required="true"
              aria-invalid={!!errors.label}
            />
            {errors.label && <span className="field-error">{errors.label}</span>}
          </div>

          <div className="form-group">
            <label htmlFor="source-description">Source description (optional)</label>
            <textarea
              id="source-description"
              value={description}
              onChange={e => setDescription(e.target.value)}
              rows={3}
              placeholder="Ports 1–23 serve individual desks. Port 24 is the only uplink to the warehouse."
              aria-describedby={tooLong ? 'source-description-help source-description-error' : 'source-description-help'}
              aria-invalid={tooLong}
            />
            <span id="source-description-help" className="field-hint">
              Describe what this source covers, expected changes and who a failure affects.
              New AI requests may include this text. Keep secrets out. {descriptionLength} / {MAX_DESCRIPTION}
            </span>
            {tooLong && (
              <span id="source-description-error" role="alert" className="field-error">
                Shorten the description to {MAX_DESCRIPTION} characters before saving.
              </span>
            )}
          </div>

          {/* Selector rules */}
          <div className="form-group">
            <label>Selector Rules *</label>
            <span className="field-hint">Exact matches the whole name, including punctuation. Choose Regex for patterns such as <code>^web-.*$</code> or <code>.*</code>. Regex can match part of a name. Matching ignores case. Each group requires all its conditions. Limit per saved pattern is 512 characters.</span>
            <div className="selector-editor" role="group" aria-label="Selector rules">
              {groups.map((group, gi) => (
                <div key={gi}>
                  {gi > 0 && (
                    <div className="selector-or-divider">
                      <span>OR</span>
                    </div>
                  )}
                  <div className="selector-group">
                    {group.rows.map((row, ri) => (
                      <div key={ri} className="selector-row">
                        {ri > 0 && <span className="selector-and-label">AND</span>}
                        <select
                          value={row.field}
                          onChange={e => updateGroupRow(gi, ri, {
                            field: e.target.value,
                            regex: e.target.value === 'source_ip' ? false : row.regex,
                          })}
                          aria-label={`Field for group ${gi + 1} rule ${ri + 1}`}
                          className="selector-field"
                        >
                          {!SELECTOR_FIELDS.some(f => f === row.field) && <option value={row.field}>{row.field}</option>}
                          {SELECTOR_FIELDS.map((f) => (
                            <option
                              key={f}
                              value={f}
                              disabled={group.rows.some((r, idx) => idx !== ri && r.field === f)}
                            >
                              {f}
                            </option>
                          ))}
                        </select>
                        {row.field === 'source_ip' ? <span className="selector-operator">IP / regex</span> : (
                          <select
                            className="selector-field"
                            aria-label={`Match mode for group ${gi + 1} rule ${ri + 1}`}
                            value={row.regex ? 'regex' : 'exact'}
                            onChange={e => updateGroupRow(gi, ri, { regex: e.target.value === 'regex' })}
                          >
                            <option value="exact">Exact</option>
                            <option value="regex">Regex</option>
                          </select>
                        )}
                        {/* HTML maxLength can silently clip a paste at a pipe. Validate the complete pattern on Save. */}
                        <input
                          type="text"
                          value={row.pattern}
                          onChange={e => updateGroupRow(gi, ri, { pattern: e.target.value })}
                          placeholder={row.field === 'source_ip'
                            ? 'IPv4 or IPv6 without a port, or a regex'
                            : row.regex ? 'Regex, e.g. ^web-[0-9]+$' : 'Exact value'}
                          className={`selector-pattern${errors[`pattern-${gi}-${ri}`] ? ' input-error' : ''}`}
                          aria-label={`Pattern for group ${gi + 1} rule ${ri + 1}`}
                          aria-invalid={!!errors[`pattern-${gi}-${ri}`]}
                          aria-describedby={errors[`pattern-${gi}-${ri}`] ? `source-error-${gi}-${ri}` : undefined}
                        />
                        <button
                          type="button"
                          className="btn btn-xs btn-icon btn-outline"
                          onClick={() => removeGroupRow(gi, ri)}
                          disabled={group.rows.length <= 1}
                          aria-label={`Remove rule`}
                          title="Remove condition"
                        >
                          &times;
                        </button>
                        {errors[`pattern-${gi}-${ri}`] && (
                          <span id={`source-error-${gi}-${ri}`} role="alert" className="field-error selector-row-error">
                            {errors[`pattern-${gi}-${ri}`]}
                          </span>
                        )}
                      </div>
                    ))}
                    <div className="selector-group-actions">
                      <button type="button" className="btn btn-xs btn-outline" onClick={() => addRowToGroup(gi)} disabled={SELECTOR_FIELDS.every(f => group.rows.some(row => row.field === f))}>
                        + AND condition
                      </button>
                      {groups.length > 1 && (
                        <button type="button" className="btn btn-xs btn-outline btn-danger-outline" onClick={() => removeGroup(gi)}>
                          Remove group
                        </button>
                      )}
                    </div>
                    {errors[`group-${gi}-duplicate`] && (
                      <span className="field-error" style={{ marginTop: '6px', display: 'block' }}>
                        {errors[`group-${gi}-duplicate`]}
                      </span>
                    )}
                  </div>
                </div>
              ))}
              <button type="button" className="btn btn-xs btn-outline selector-add-btn" disabled={groups.length >= 10} onClick={addGroup} style={{ marginTop: '0.5rem' }}>
                + OR group
              </button>
            </div>
            {errors.selector && <span className="field-error">{errors.selector}</span>}
          </div>

          {/* Priority */}
          <div className="form-group">
            <label htmlFor="source-priority">Priority</label>
            <input
              id="source-priority"
              type="text"
              inputMode="numeric"
              value={priority}
              onChange={(e) => {
                setPriority(e.target.value);
                if (errors.priority) setErrors((prev) => ({ ...prev, priority: '' }));
              }}
              className="input-short"
              aria-describedby="priority-help"
              aria-invalid={!!errors.priority}
            />
            <span id="priority-help" className="field-hint">
              Lower priority = evaluated first. Use 0 for specific rules, 100 for catch-all rules.
            </span>
            {errors.priority && <span className="field-error">{errors.priority}</span>}
          </div>

          {/* Parse Profile */}
          <div className="form-group">
            <label htmlFor="source-parse-profile">Parse Profile</label>
            <select
              id="source-parse-profile"
              value={parseProfile}
              onChange={(e) => setParseProfile(e.target.value)}
              className="form-input"
              aria-describedby="source-profile-help"
              disabled={profilesLoading || saving}
            >
              <option value="">None (generic parsing)</option>
              {missingSavedProfile && (
                <option value={initialParseProfile}>{initialParseProfile} (saved profile)</option>
              )}
              {Object.entries(groupedProfiles)
                .sort(([a], [b]) =>
                  profileCategoryLabel(a as ParseProfileSummary['category'])
                    .localeCompare(profileCategoryLabel(b as ParseProfileSummary['category'])),
                )
                .map(([category, items]) => (
                <optgroup key={category} label={profileCategoryLabel(category as ParseProfileSummary['category'])}>
                  {items
                    .slice()
                    .sort((a, b) => a.label.localeCompare(b.label))
                    .map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <div id="source-profile-help">
              {profileWarning && (
                <div role="alert" className="field-error">
                  {profileWarning}{' '}
                  <button type="button" className="btn btn-sm btn-outline" disabled={saving} onClick={() => setCatalog(null)}>
                    Retry
                  </button>
                </div>
              )}
              <span className="field-hint">
                {profilesLoading
                  ? 'Loading parse profiles...'
                  : selectedProfile?.description ?? (parseProfile
                    ? 'Saving keeps the current profile. Choose None to switch to generic parsing.'
                    : 'Use generic parsing (backward-compatible default).')}
              </span>
            </div>
            {selectedProfile && (
              <div
                style={{
                  marginTop: '8px',
                  padding: '10px 12px',
                  border: '1px solid var(--border-color)',
                  borderRadius: '8px',
                  background: 'var(--bg-tertiary)',
                }}
              >
                <div style={{ fontSize: '0.82rem', marginBottom: '6px' }}>
                  <strong>Under the hood</strong>
                </div>
                <ul style={{ margin: '0 0 8px 18px', padding: 0, fontSize: '0.82rem' }}>
                  {selectedProfile.under_the_hood.map((line, idx) => (
                    <li key={`uth-${idx}`}>{line}</li>
                  ))}
                </ul>
                <div style={{ fontSize: '0.82rem', marginBottom: '6px' }}>
                  <strong>What changes in result</strong>
                </div>
                <ul style={{ margin: '0 0 8px 18px', padding: 0, fontSize: '0.82rem' }}>
                  {selectedProfile.result_changes.map((line, idx) => (
                    <li key={`chg-${idx}`}>{line}</li>
                  ))}
                </ul>
                <span className="field-hint" style={{ display: 'block' }}>
                  Multiline mode: <code>{selectedProfile.multiline_mode}</code>
                  {selectedProfile.extracted_fields.length > 0 && (
                    <> | Extracted fields: <code>{selectedProfile.extracted_fields.join(', ')}</code></>
                  )}
                </span>
              </div>
            )}
          </div>

          {saveError && <div className="error-msg" role="alert">{saveError}</div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-outline" onClick={onCancel} disabled={saving}>
              Cancel
            </button>
            <button type="submit" className="btn" disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
    </SystemSettingsDialog>
  );
}
