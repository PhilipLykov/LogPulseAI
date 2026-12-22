import { useEffect, useLayoutEffect, useState, useRef, useCallback, Fragment } from 'react';
import { skippedEventNote, useManualReport } from './useManualReport';
import { EventHistoryButton } from './EventHistory';
import { WindowEvidence } from './WindowEvidence';
import { RuleImpact } from './RuleImpact';
import {
  impactForScore,
  type DashboardSystem,
  type LogEvent,
  type MetaResult,
  type EventScoreRecord,
  type GroupEventDetail,
  type GroupedEventScoreRecord,
  type Finding,
  type FindingState,
  type ResolutionEvidence,
  fetchResolutionWindows,
  CRITERIA,
  fetchSystemEvents,
  fetchSystemMeta,
  fetchGroupedEventScores,
  fetchGroupedEventDetails,
  fetchFindings,
  captureSession,
  ApiResponseError,
  acknowledgeFinding,
  reopenFinding,
  acknowledgeEvents,
  previewNormalBehavior,
  fetchAttentionConfig,
  createNormalBehaviorTemplate,
  fetchNormalBehaviorTemplates,
  unacknowledgeEvents,
  unacknowledgeEventGroup,
  recalculateScores,
  type NormalBehaviorTemplate,
  type NormalBehaviorPreview,
  acknowledgeEventGroup,
  fetchEventsByIds,
  type EventDetail,
} from '../api';
import { SystemScores, CRITERIA_LABELS } from './ScoreBar';
import { ScoreImpact } from './ScoreImpact';
import { AskAiPanel } from './AskAiPanel';
import { hasPermission } from '../utils/permissions';
import { HandlingFields } from './AttentionSettings';
import { policyDraft, createPolicy, timingError } from '../utils/attention';
import { modeNames } from './useAttentionConfig';
import { canManageNormalRules, isLiteralRule, useRuleCheck, confirmRuleRisk, checkLabel } from '../utils/normalBehavior';

/** Auto-refresh interval for findings (ms). */
const FINDINGS_POLL_INTERVAL = 60_000; // 60 seconds
const FINDINGS_LIMIT = 500;
const SESSION_CHANGED = 'Your session changed. Reload the page before continuing.';

export interface ScoreNotice {
  kind: 'events' | 'scores';
  message: string;
  review: boolean;
}

interface DrillDownProps {
  onHistory: () => void;
  focusFindings?: boolean;
  system: DashboardSystem;
  onBack: () => void;
  onAuthError: () => void;
  currentUser?: import('../api').CurrentUser | null;
  scoresStale?: boolean;
  scoreBusy: boolean;
  scoreNotice?: ScoreNotice;
  onScoreNotice: (systemId: string, notice?: ScoreNotice) => void;
  beginScoreWrite: (systemId: string) => (() => void) | undefined;
  /** Invalidate scores for event changes. Finding ACKs only need a refresh. */
  onRefreshSystem?: (scoresChanged?: boolean) => void;
}

const NO_ASSESSMENT = 'No scheduled assessment is available for this period.';

// Acknowledging the last active event can hide a previously scored window.
// Never revive its old assessment, suggested action or proof. Scheduled reports
// currently expose exclusion counts only in the local empty-window message.
function emptyWindowNotice(meta: MetaResult) {
  const scores = meta.meta_scores;
  if (!scores || typeof scores !== 'object' || Array.isArray(scores) || Object.keys(scores).length ||
      typeof meta.summary !== 'string') return NO_ASSESSMENT;
  const match = /^Mark as OK previously excluded ([1-9]\d*) event\(s\) from scoring\. Only assessed events are included\. No risk assessment available\.$/.exec(meta.summary);
  const note = match && skippedEventNote(Number(match[1]));
  if (note) return note + ' No risk assessment was published for this window.';
  // The rule may still have been active when the empty report was published.
  return meta.summary === 'No eligible events in this window. No risk assessment available.'
    ? NO_ASSESSMENT + ' Removing a Mark as OK rule does not score previously skipped events.'
    : NO_ASSESSMENT;
}

function WindowSummary({ systemId, windowId, onAuthError, canReadEvidence, noData, sessionCurrent }: {
  systemId: string; windowId: string; onAuthError: () => void; canReadEvidence: boolean; noData?: boolean;
  sessionCurrent: () => boolean;
}) {
  const [meta, setMeta] = useState<MetaResult | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    if (!sessionCurrent()) return;
    fetchSystemMeta(systemId, windowId)
      .then(result => {
        if (!active || !sessionCurrent()) return;
        if (result.window_id !== windowId) throw new Error('Unexpected analysis window');
        setMeta(result);
      })
      .catch(err => {
        if (!active || !sessionCurrent()) return;
        if ((err instanceof ApiResponseError && err.status === 401) ||
            (err instanceof Error && err.message.includes('Authentication'))) onAuthError();
        else setError(true);
      });
    return () => { active = false; };
  }, [systemId, windowId, onAuthError, attempt, sessionCurrent]);

  if (error) return (
    <div className="error-msg" role="alert">
      Could not load this window’s summary.{' '}
      <button className="btn btn-xs btn-outline" onClick={() => { setError(false); setAttempt(n => n + 1); }}>
        Retry
      </button>
    </div>
  );
  if (!meta) return <div className="meta-summary-body" role="status">Loading summary…</div>;
  if (noData) return <div className="meta-summary-body" role="status">{emptyWindowNotice(meta)}</div>;
  return (
    <>
      <div className="meta-summary-body">{meta.summary}</div>
      {typeof meta.analysis_confidence === 'number' && (
        <div className="meta-summary-confidence">
          <strong>Analysis confidence:</strong> {Math.round(meta.analysis_confidence * 100)}%
        </div>
      )}
      {meta.recommended_action && (
        <div className="meta-summary-recommendation"><strong>Recommended:</strong> {meta.recommended_action}</div>
      )}
      {meta.created_at && <small>Report created {safeDate(meta.created_at)}</small>}
      {canReadEvidence && Array.isArray(meta.key_event_ids) && meta.key_event_ids.length > 0 &&
        <WindowEvidence systemId={systemId} windowId={windowId} onAuthError={onAuthError} />}
    </>
  );
}

function EventSeverity({ value }: { value?: string | null }) {
  const level = value?.trim();
  if (!level) return <span className="severity-badge unknown" title="The event has no assigned severity">Unknown</span>;
  return <span className={'severity-badge ' + level.toLowerCase()}>{level}</span>;
}

const truncateMsg = (msg: string, max = 500) =>
  msg.length > max ? msg.slice(0, max) + ' \u2026' : msg;

// Old servers may return other systems' external IDs. Never choose the
// first hit by order or guess which of two equally scoped hits is correct.
function ownedEvents<T extends { id: string; system_id: string }>(rows: T[], systemId: string, ids: string[]): T[] {
  const wanted = new Set(ids);
  const found = new Map<string, T | null>();
  for (const row of rows) {
    if (row.system_id === systemId && wanted.has(row.id)) {
      found.set(row.id, found.has(row.id) ? null : row);
    }
  }
  return [...found.values()].filter((row): row is T => row !== null);
}

// Paired resolution evidence comes from two runs on one PostgreSQL source.
// Check the entire set on either click. Never substitute the displayed window,
// the finding's original meta result or the first event returned by the API.
async function pairedResolutionEvent(
  system: DashboardSystem, finding: Finding, evidence: ResolutionEvidence, selected: string, active: () => boolean,
): Promise<LogEvent | undefined> {
  const prior = finding.key_event_ids;
  const primary = evidence.event_ids;
  const extra = evidence.corroborating_event_ids;
  const resolvedAt = finding.resolved_at;
  if (system.event_source !== 'postgresql' || finding.system_id !== system.id ||
      !finding.resolved_by_meta_id || !resolvedAt || !Number.isFinite(Date.parse(resolvedAt)) ||
      !Array.isArray(prior) || !prior.length || prior.length > 20 ||
      !Array.isArray(primary) || !primary.length || primary.length > 20 ||
      !Array.isArray(extra) || !extra.length || extra.length > 20) return;
  const proofs = [...primary, ...extra];
  const ids = [...prior, ...proofs];
  if (!proofs.includes(selected) || new Set(ids).size !== ids.length) return;
  const rows = await fetchSystemEvents(system.id, { event_ids: ids, limit: ids.length + 1 });
  if (!active() || rows.length !== ids.length || ownedEvents(rows, system.id, ids).length !== ids.length) return;
  const source = rows[0];
  if (![source.log_source_id, source.source_ip, source.host].every(value =>
    typeof value === 'string' && value.trim() && value.trim() !== '-')) return;
  if (rows.some(row => row.log_source_id !== source.log_source_id || row.source_ip !== source.source_ip ||
      row.host !== source.host || !Number.isFinite(Date.parse(row.timestamp)))) return;

  // Bound the read, then require one exact [from, to) interval and its meta ID.
  // Missing/overlapping windows and old APIs must fail closed.
  const windows = await fetchResolutionWindows(system.id, resolvedAt);
  if (!active()) return;
  const matching = windows.filter(w => {
    const from = Date.parse(w.from_ts), to = Date.parse(w.to_ts);
    return w.system_id === system.id && w.trigger === 'time' && to <= Date.parse(resolvedAt) &&
      rows.every(row => {
        const at = Date.parse(row.timestamp);
        return prior.includes(row.id) ? at < from : at >= from && at < to;
      });
  });
  if (matching.length !== 1 || typeof matching[0].id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(matching[0].id)) return;
  const windowId = matching[0].id;
  const meta = await fetchSystemMeta(system.id, windowId);
  if (!active() || meta.id !== finding.resolved_by_meta_id || meta.window_id !== windowId) return;
  return rows.find(row => row.id === selected);
}

const stateLabels: Record<FindingState, string> = {
  active: 'Active', unconfirmed: 'Unconfirmed', archived: 'Archived', recovered: 'Recovered',
};
const stateOrder: FindingState[] = ['active','unconfirmed','archived','recovered'];
type EvidenceFilter = FindingState | 'all';

function proofIdentity(f: Finding) {
  return JSON.stringify([f.id, f.system_id, f.status, f.resolved_by_meta_id, f.resolved_at, f.key_event_ids, f.resolution_evidence, f.lifecycle?.state, f.lifecycle?.event_ids]);
}

// Mounted only for the selected finding. Its key changes when a refresh
// replaces the evidence, even if the finding itself retains its ID.
function FindingEvidence({ systemId, ids, onAuthError }: {
  systemId: string; ids: string[]; onAuthError: () => void;
}) {
  const [requested] = useState(() => [...new Set(ids)].slice(0, 50));
  const [events, setEvents] = useState<EventDetail[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    fetchEventsByIds(requested, systemId).then(result => {
      if (active) setEvents(ownedEvents(result.events, systemId, requested));
    }).catch(err => {
      if (!active) return;
      if (err instanceof Error && err.message.includes('Authentication')) onAuthError();
      else setFailed(true);
    });
    return () => { active = false; };
  }, [requested, systemId, onAuthError]);

  if (failed) return <div role="alert" className="error-msg">Could not load source events. Close and reopen to retry.</div>;
  if (!events) return <div role="status">Loading source events…</div>;
  if (!events.length) return <div role="status">No source events available for this finding.</div>;
  return (
    <div className="finding-proof-events">
      <div className="finding-proof-events-list">
        <h5>Source Events</h5>
        {events.map(ev => (
          <div key={ev.id} className="finding-proof-event">
            <span className="proof-event-time">{safeDate(ev.timestamp)}</span>
            <EventSeverity value={ev.severity} />
            <span className="proof-event-host">{ev.host || '\u2014'}</span>
            <span className="proof-event-program">{ev.program || '\u2014'}</span>
            <span className="proof-event-message">{truncateMsg(ev.message ?? '')}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const GROUP_PAGE_SIZE = 100;

// Mounted for one expansion of one list snapshot. Keep only the current
// messages, plus cursor boundaries and IDs to reject overlapping pages.
function GroupEvents({ systemId, criterion, group, windowId, showAcknowledged, columns,
  sessionCurrent, onAuthError, onRefresh, renderRow }: {
  systemId: string; criterion: typeof CRITERIA[number]; group: GroupedEventScoreRecord;
  windowId?: string; showAcknowledged: boolean; columns: number;
  sessionCurrent: () => boolean; onAuthError: () => void; onRefresh: () => void;
  renderRow: (event: EventScoreRecord) => React.ReactNode;
}) {
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<{ page: number; rows: GroupEventDetail[]; error?: string }>();
  const history = useRef({ next: [] as string[], positions: new Map<string, number>() });
  const total = group.occurrence_count;
  const offset = page * GROUP_PAGE_SIZE;

  useEffect(() => {
    let active = true;
    const { next, positions } = history.current;
    const after = page ? next[page - 1] : undefined;
    const changed = 'The group changed or the page expired. Refresh groups to start again.';
    const fail = (error: string) => setResult({ page, rows: [], error });
    if (!sessionCurrent() || (page && !after)) return;
    fetchGroupedEventDetails(systemId, group.group_key, {
      criterion_id: criterion.id, limit: GROUP_PAGE_SIZE, show_acknowledged: showAcknowledged,
      window_id: windowId, min_score: 0.001, after,
    }).then(rows => {
      if (!active || !sessionCurrent()) return;
      const expected = Math.min(GROUP_PAGE_SIZE, total - offset);
      const cursor = rows.at(-1)?.page_cursor;
      // Legacy servers may cap the first response. Never request another
      // page without a continuation, or relabel a repeated first response.
      const revisiting = !!next[page];
      const wrongPage = rows.some((row, i) => {
        const position = positions.get(row.event_id);
        return !row.event_id || (row.group_key != null && row.group_key !== group.group_key) ||
          (row.criterion_slug && row.criterion_slug !== criterion.slug) ||
          ((revisiting || position !== undefined) && position !== offset + i);
      });
      if (!rows.length || rows.length > expected || (rows.length < expected && (page || cursor)) ||
          (page === 0 && cursor && group.event_id && rows[0].event_id !== group.event_id) ||
          new Set(rows.map(row => row.event_id)).size !== rows.length || wrongPage) {
        fail(changed);
        return;
      }
      if (typeof cursor === 'string' && cursor.trim()) {
        if (next.slice(0, page).includes(cursor)) { fail(changed); return; }
        next[page] = cursor;
      }
      rows.forEach((row, i) => positions.set(row.event_id, offset + i));
      setResult({ page, rows });
    }).catch(err => {
      if (!active || !sessionCurrent()) return;
      if (err instanceof ApiResponseError && err.status === 401) onAuthError();
      else if (err instanceof ApiResponseError && err.status === 409) fail(changed);
      else fail('Could not load this page. Refresh groups to try again.');
    });
    return () => { active = false; };
  }, [page, offset, total, group.group_key, group.event_id, criterion, systemId, showAcknowledged, windowId, sessionCurrent, onAuthError]);

  const current = sessionCurrent();
  const error = !current ? SESSION_CHANGED : result?.page === page ? result.error : undefined;
  const rows = result?.page === page && current ? result.rows : [];
  const end = offset + rows.length;
  const more = end < total;
  const cursor = rows.at(-1)?.page_cursor;
  const canContinue = typeof cursor === 'string' && !!cursor.trim();
  return (
    <>
      <tr className="criterion-detail-loading-row">
        <td colSpan={columns}>
          {error ? (
            <span role="alert">{error}{' '}
              {current && <button className="btn btn-xs btn-outline" onClick={onRefresh}>Refresh groups</button>}
            </span>
          ) : !rows.length ? (
            <span role="status">Loading event page {page + 1}…</span>
          ) : (
            <>
              <span role="status">Page {page + 1} · Events {offset + 1}–{end} of {total}</span>{' '}
              {total > GROUP_PAGE_SIZE && <>
                <button className="btn btn-xs btn-outline" disabled={!page} onClick={() => setPage(page - 1)}>Previous page</button>{' '}
                <button className="btn btn-xs btn-outline" disabled={!more || !canContinue} onClick={() => setPage(page + 1)}>Next page</button>
              </>}
              {more && !canContinue && <span role="status"> This server did not provide a next page.</span>}
            </>
          )}
        </td>
      </tr>
      {rows.map(renderRow)}
    </>
  );
}

export function DrillDown(props: DrillDownProps) {
  return <SystemDrillDown key={props.system.id + '/' + props.currentUser?.id} {...props} />;
}

function SystemDrillDown({ system, focusFindings, onBack, onHistory, onAuthError, currentUser, scoresStale, scoreBusy, scoreNotice, onScoreNotice, beginScoreWrite, onRefreshSystem }: DrillDownProps) {
  const [sessionCurrent] = useState(() => captureSession(currentUser?.id));
  const manual = useManualReport(system.id, currentUser, onAuthError, sessionCurrent);
  const manualReport = manual.report;
  const skipped = manualReport?.unassessed_count;
  // Report eligibility includes ACKs and normal-behavior rules across all criteria.
  const scoreBlocked = scoreBusy || !!scoresStale || manual.loading;
  const [days, setDays] = useState(system.reeval_window_days);
  const periodChanged = days !== system.reeval_window_days;
  const canUseHistory = system.event_source === 'postgresql' && hasPermission(currentUser ?? null, 'events:view');
  const [scopeHours, setScopeHours] = useState<1 | 24 | 168>(24);
  const [revision, refreshGroups] = useState(0);
  const [action, setAction] = useState<'report' | 'events' | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    if (action && node && !node.open) node.showModal();
    return () => node?.close();
  }, [action]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Criterion drill-down state (grouped view)
  const [selectedCriterion, setSelectedCriterion] = useState<string | null>(null);
  const [eventRange, setEventRange] = useState<'latest' | 'peak' | 'history'>('latest');
  const peak = selectedCriterion ? system.peak_scores?.[selectedCriterion] : undefined;
  const measured = system.score_status !== 'pending' && system.score_status !== 'no_data' &&
    !!system.latest_window && Object.keys(system.scores).length > 0;
  const hasLatest = measured && selectedCriterion && Number.isFinite(system.scores[selectedCriterion]?.effective);
  const range = eventRange === 'peak' && peak ? 'peak'
    : eventRange === 'history' || !hasLatest ? 'history' : 'latest';
  const windowId = range === 'peak' ? peak?.window_id : range === 'latest' ? system.latest_window?.id : undefined;
  const criterion = CRITERIA.find(c => c.slug === selectedCriterion);
  const [groupList, setGroupList] = useState<{ query: string; rows: GroupedEventScoreRecord[] }>();
  const [criterionLoading, setCriterionLoading] = useState(false);
  const [criterionError, setCriterionError] = useState('');
  const lastGroupQuery = useRef('');
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);

  // Findings state
  const [findings, setFindings] = useState<Finding[]>([]);
  const [findingsLoading, setFindingsLoading] = useState(true);
  const [findingsError, setFindingsError] = useState('');
  const [findingNotice, setFindingNotice] = useState('');
  const findingsRead = useRef(0);
  const findingWrite = useRef(false);
  const [findingsTab, setFindingsTab] = useState<Finding['status']>(() =>
    focusFindings && !system.active_findings?.total && system.finding_states?.recovered ? 'resolved' : 'open');
  const selectedFindingsTab = useRef<Finding['status']>(findingsTab);
  const [stateFilter,setStateFilter] = useState<EvidenceFilter>(() =>
    focusFindings && system.finding_states?.active ? 'active' : 'all');
  const [ackingId, setAckingId] = useState<string | null>(null);

  // ── "Mark as Normal Behavior" modal state ───────────────
  const [markOkModal, setMarkOkModal] = useState<{
    eventId?: string;
    message: string;
    severity: string | null;
  } | null>(null);
  const [markOkPreview, setMarkOkPreview] = useState<NormalBehaviorPreview | null>(null);
  const [markOkPattern, setMarkOkPattern] = useState('');
  const [markOkHostPattern, setMarkOkHostPattern] = useState('');
  const [markOkProgramPattern, setMarkOkProgramPattern] = useState('');
  const [markOkLoading, setMarkOkLoading] = useState(false);
  const [markOkError, setMarkOkError] = useState('');
  const [markOkSuccess, setMarkOkSuccess] = useState('');
  const canConfigurePolicy = hasPermission(currentUser ?? null, 'systems:view') && hasPermission(currentUser ?? null, 'systems:manage');
  const [policyEnabled, setPolicyEnabled] = useState(false);
  const [policyUnknown, setPolicyUnknown] = useState(false);
  const [policyDraftValue, setPolicyDraft] = useState(() => policyDraft());
  const excludes = !policyEnabled || policyDraftValue.mode === 'ignore';
  const policyBlocked = policyUnknown || (policyEnabled && (!canConfigurePolicy ||
    !!timingError(policyDraftValue) || (excludes && !policyDraftValue.confirmed)));

  // ── Recalculate scores state (fast, no LLM) ────────────
  const [recalcLoading, setRecalcLoading] = useState(false);
  const reportBlocked = scoreBusy || !!scoresStale || recalcLoading ||
    (manual.loading && !manual.retryable) || !hasPermission(currentUser ?? null, 'events:acknowledge');
  const [sessionWarning, setSessionWarning] = useState(false);
  const recalcMsg = scoreNotice?.kind === 'scores' ? scoreNotice.message : '';
  const bulkAckMsg = scoreNotice?.kind === 'events' ? scoreNotice.message : '';
  function recordUpdate(kind: ScoreNotice['kind'], message: string, pending = false) {
    if (sessionCurrent()) onScoreNotice(system.id, { kind, message, review: pending || message.startsWith('Error:') });
  }

  // ── Proof event modal (for events not in the loaded list) ──
  const proofRequest = useRef(0);
  const proofContext = useRef<string | null>(null);
  const detailRequest = useRef(0);
  const [proofEvent, setProofEvent] = useState<LogEvent | null>(null);
  const [proofEventLoading, setProofEventLoading] = useState(false);
  const closeProof = useCallback(() => {
    ++proofRequest.current;
    proofContext.current = null;
    setProofEvent(null);
    setProofEventLoading(false);
  }, []);

  // ── Event detail modal (from criterion drill-down) ──────
  const [detailEvent, setDetailEvent] = useState<EventDetail | null>(null);
  const [detailEventLoading, setDetailEventLoading] = useState(false);
  const [detailEventNotFound, setDetailEventNotFound] = useState(false);

  const [showAcknowledged, setShowAcknowledged] = useState(false);
  const query = JSON.stringify([system.id, system.event_source, selectedCriterion, showAcknowledged,
    range, windowId, range === 'history' ? system.score_display_window_days : null, scoresStale]);
  const criterionGroups = groupList?.query === query && sessionCurrent() ? groupList.rows : [];

  // ── Finding proof events (Show Events) ───────────────────
  const [findingProofShown, setFindingProofShown] = useState<string | null>(null);

  // ── Dashboard config (score display window label) ─────
  const scoreWindowDays = system.score_display_window_days;

  // ── Normal behavior templates (for hiding "Mark OK" on already-matched events) ──
  const canMarkOk = canManageNormalRules(currentUser);
  const [normalRegexes, setNormalRegexes] = useState<Array<{
    regex: RegExp; hostRegex: RegExp | null; programRegex: RegExp | null; id: string; mode?: NormalBehaviorTemplate['attention_mode'];
  }>>([]);
  const templateLoad = useRef(0);
  const loadNormalTemplates = useCallback(async () => {
    if (!canMarkOk || !sessionCurrent()) return;
    const request = ++templateLoad.current;
    try {
      const templates: NormalBehaviorTemplate[] = await fetchNormalBehaviorTemplates({ system_id: system.id, enabled: 'true' });
      if (request !== templateLoad.current || !sessionCurrent()) return;
      const compiled = [];
      for (const t of templates) {
        if (!t.enabled || !t.id || !t.pattern_regex || (t.system_id !== null && t.system_id !== system.id)) continue;
        // The server filters all rules. Only safe literal badges are computed in the browser.
        if ([t.pattern_regex, t.host_pattern, t.program_pattern].some(p => p && (p.length > 4000 || !isLiteralRule(p)))) continue;
        try {
          compiled.push({
            regex: new RegExp(t.pattern_regex, 'i'),
            hostRegex: t.host_pattern ? new RegExp(t.host_pattern, 'i') : null,
            programRegex: t.program_pattern ? new RegExp(t.program_pattern, 'i') : null,
            id: t.id, mode: t.attention_mode,
          });
        } catch { /* An invalid host or program must not turn into an unrestricted match. */ }
      }
      setNormalRegexes(compiled);
    } catch {
      if (request === templateLoad.current) setNormalRegexes([]);
    }
  }, [system.id, canMarkOk, sessionCurrent]);

  useEffect(() => {
    const requests = templateLoad;
    void loadNormalTemplates();
    return () => { requests.current++; };
  }, [loadNormalTemplates]);

  // A late mutation or auth failure belongs to the initiating user and system.
  const mounted = useRef(true);
  const onAuthErrorRef = useRef(onAuthError);
  useLayoutEffect(() => {
    mounted.current = true;
    onAuthErrorRef.current = onAuthError;
    return () => {
      mounted.current = false;
      onAuthErrorRef.current = () => {};
    };
  }, [onAuthError]);

  // ── Load findings ───────────────────────────────────────
  const loadFindings = useCallback(async () => {
    if (!mounted.current || findingWrite.current || selectedFindingsTab.current !== findingsTab) return;
    const read = ++findingsRead.current;
    const current = () => mounted.current && read === findingsRead.current;
    setFindingsLoading(true);
    try {
      if (!sessionCurrent()) throw new Error(SESSION_CHANGED);
      // Resolved history must never push an open incident out of the result.
      // Only request history when its tab is selected.
      const statuses: Finding['status'][] = findingsTab === 'open' ? ['open'] : ['open', findingsTab];
      const pages = await Promise.all(statuses.map(async status => {
        const rows = await fetchFindings(system.id, { status, limit: FINDINGS_LIMIT });
        if (rows.some(f => f.system_id !== system.id)) throw new Error('Mismatched findings.');
        return rows.filter(f => f.status === status);
      }));
      if (!current()) return;
      if (!sessionCurrent()) throw new Error(SESSION_CHANGED);
      const rows = pages.flat();
      if (new Set(rows.map(f => f.id)).size !== rows.length) throw new Error('Findings changed.');
      if (proofContext.current && !rows.some(f => proofIdentity(f) === proofContext.current)) closeProof();
      setFindings(rows);
      setFindingsError('');
    } catch (err) {
      if (!current()) return;
      if (sessionCurrent() && err instanceof ApiResponseError && err.status === 401) {
        onAuthErrorRef.current();
        return;
      }
      setFindingsError(sessionCurrent() ? 'Could not load findings. Refresh to retry.' : SESSION_CHANGED);
      setFindingProofShown(null);
    } finally {
      if (current()) setFindingsLoading(false);
    }
  }, [system.id, findingsTab, sessionCurrent, closeProof]);

  useEffect(() => {
    void loadFindings();
    const timer = setInterval(loadFindings, FINDINGS_POLL_INTERVAL);
    return () => clearInterval(timer);
  }, [loadFindings]);

  // Move focus to heading on mount for accessibility
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  /** Build plain-text from an EventScoreRecord (criterion drill-down row). */
  const scoreRecordToText = (ev: EventScoreRecord): string => {
    const lines: string[] = [
      `Event ID:    ${ev.event_id}`,
      `Timestamp:   ${safeDate(ev.timestamp)}`,
      `System:      ${system.name}`,
      `Criterion:   ${ev.criterion_name} (${ev.criterion_slug})`,
      `Score:       ${Math.round((Number(ev.score) || 0) * 100)}%`,
      `Severity:    ${ev.severity ?? '—'}`,
      `Host:        ${ev.host ?? '—'}`,
      `Source IP:   ${ev.source_ip ?? '—'}`,
      `Program:     ${ev.program ?? '—'}`,
    ];
    if (ev.reason_codes?.length) lines.push(`Reasons:     ${ev.reason_codes.join(', ')}`);
    lines.push('', '--- Message ---', ev.message);
    return lines.join('\n');
  };

  /** Build plain-text from a GroupedEventScoreRecord (criterion group row). */
  const groupRecordToText = (grp: GroupedEventScoreRecord): string => {
    const lines: string[] = [
      `System:      ${system.name}`,
      `Criterion:   ${grp.criterion_name} (${grp.criterion_slug})`,
      `Score:       ${Math.round((Number(grp.score) || 0) * 100)}%`,
      `Occurrences: ${grp.occurrence_count}`,
      `First seen:  ${safeDate(grp.first_seen)}`,
      `Last seen:   ${safeDate(grp.last_seen)}`,
      `Severity:    ${grp.severity ?? '—'}`,
      `Hosts:       ${grp.hosts.length > 0 ? grp.hosts.join(', ') : '—'}`,
      `Source IPs:  ${grp.source_ips.length > 0 ? grp.source_ips.join(', ') : '—'}`,
      `Program:     ${grp.program ?? '—'}`,
    ];
    if (grp.reason_codes?.length) lines.push(`Reasons:     ${grp.reason_codes.join(', ')}`);
    lines.push('', '--- Message Pattern ---', grp.message);
    return lines.join('\n');
  };

  /** Copy text to clipboard with fallback. */
  const copyToClipboard = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopiedId(id);
    setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
  };

  function closeDetail() {
    ++detailRequest.current;
    setDetailEvent(null);
    setDetailEventNotFound(false);
    setDetailEventLoading(false);
  }

  const openEventDetail = useCallback(async (record: EventScoreRecord | GroupedEventScoreRecord) => {
    const request = ++detailRequest.current;
    setDetailEventLoading(true);
    setDetailEvent(null);
    setDetailEventNotFound(false);
    try {
      // Use the exact representative clicked. Only old servers omit its ID.
      let target = record;
      if (!record.event_id && 'group_key' in record) {
        const criterion = CRITERIA.find(c => c.slug === record.criterion_slug);
        const rows = await fetchGroupedEventDetails(system.id, record.group_key, {
          criterion_id: criterion?.id,
          limit: 2, min_score: 0.001, show_acknowledged: showAcknowledged, window_id: windowId,
        });
        if (request !== detailRequest.current) return;
        if (rows.length !== 1) throw new Error('The group changed.');
        target = rows[0];
      }
      if (!target.event_id) throw new Error('Missing event reference.');
      const ids = [target.event_id];
      const res = await fetchEventsByIds(ids, system.id);
      if (request !== detailRequest.current) return;
      const [event] = ownedEvents(res.events, system.id, ids);
      if (!event || (target.timestamp && Date.parse(event.timestamp) !== Date.parse(target.timestamp))) {
        setDetailEventNotFound(true);
      } else {
        setDetailEvent(event);
      }
    } catch {
      if (request === detailRequest.current) setDetailEventNotFound(true);
    } finally {
      if (request === detailRequest.current) setDetailEventLoading(false);
    }
  }, [system.id, showAcknowledged, windowId]);

  async function openProof(finding: Finding, evidence: ResolutionEvidence, eid: string) {
    if (finding.system_id !== system.id || !sessionCurrent() || !hasPermission(currentUser ?? null, 'events:view')) return;
    const request = ++proofRequest.current;
    proofContext.current = proofIdentity(finding);
    const active = () => mounted.current && request === proofRequest.current && sessionCurrent();
    const paired = evidence.corroborating_event_ids !== undefined;
    setProofEventLoading(true);
    setProofEvent(null);
    try {
      const event = paired
        ? await pairedResolutionEvent(system, finding, evidence, eid, active)
        : ownedEvents(await fetchSystemEvents(system.id, { event_ids: [eid], limit: 2 }), system.id, [eid])[0];
      if (!active()) return;
      if (!event) throw new Error('No matching event.');
      setProofEvent(event);
    } catch (error) {
      if (!active()) return;
      if (error instanceof ApiResponseError && error.status === 401) { onAuthErrorRef.current(); return; }
      setProofEvent({
        id: eid, system_id: system.id, timestamp: '',
        message: paired ? 'Could not verify both events against the original source and resolution window. Close and retry.'
          : '(Could not verify this event for the selected system.)',
      } as LogEvent);
    } finally {
      if (request === proofRequest.current) setProofEventLoading(false);
    }
  }

  /** Build plain-text from an EventDetail for clipboard copy. */
  const eventDetailToText = (ev: EventDetail): string => {
    const lines: string[] = [
      `Event ID:    ${ev.id}`,
      `Timestamp:   ${safeDate(ev.timestamp)}`,
      `System:      ${system.name}`,
      `Severity:    ${ev.severity ?? '—'}`,
      `Host:        ${ev.host ?? '—'}`,
      `Source IP:   ${ev.source_ip ?? '—'}`,
      `Program:     ${ev.program ?? '—'}`,
    ];
    if (ev.acknowledged_at) lines.push(`Acknowledged: ${safeDate(ev.acknowledged_at)}`);
    lines.push('', '--- Message ---', ev.message);
    return lines.join('\n');
  };

  // Only the currently selected criterion and ACK filter may populate the table.
  const handleCriterionClick = (slug: string) => {
    setEventRange('latest');
    setSelectedCriterion(prev => prev === slug ? null : slug);
  };
  useEffect(() => {
    // Scores can arrive after a reopen without changing the window ID. Refresh
    // groups, retaining the reader's page if the open group did not change.
    if (query !== lastGroupQuery.current) {
      lastGroupQuery.current = query;
      setGroupList(undefined);
      setExpandedGroup(null);
      setCriterionError('');
      setCriterionLoading(true);
    }
    if (!sessionCurrent() || scoresStale || !criterion || (range !== 'history' && !windowId)) return;
    let active = true;
    fetchGroupedEventScores(system.id, {
      criterion_id: criterion.id, limit: 50, min_score: 0.001, show_acknowledged: showAcknowledged, window_id: windowId,
    }).then(data => {
      if (!active || !sessionCurrent()) return;
      setCriterionError('');
      setGroupList({ query, rows: data });
      setExpandedGroup(key => key && data.some(g => g.group_key === key && g.occurrence_count > 1) ? key : null);
    }).catch(err => {
      if (!active || !sessionCurrent()) return;
      const reason = err instanceof Error ? err.message : String(err);
      if ((err instanceof ApiResponseError && err.status === 401) || reason.includes('Authentication')) onAuthErrorRef.current();
      else {
        setCriterionError(reason);
        setGroupList(undefined);
        setExpandedGroup(null);
      }
    }).finally(() => { if (active) setCriterionLoading(false); });
    return () => { active = false; };
  }, [system, criterion, query, showAcknowledged, revision, range, windowId, scoresStale, sessionCurrent]);

  const handleExpandGroup = (key: string) => setExpandedGroup(prev => prev === key ? null : key);

  // Findings change separately from event ACKs. Invalidate reads that
  // predate a write and never continue a batch under a replacement login.
  const [batchFindingAck, setBatchFindingAck] = useState(false);

  async function changeFindings(rows: Finding[], reopen = false, batch = false) {
    if (!rows.length || findingWrite.current || batchFindingAck || findingsError) return;
    if (batch && !window.confirm(`Acknowledge the ${rows.length} displayed open findings for "${system.name}"?`)) return;
    findingWrite.current = true;
    ++findingsRead.current;
    setFindingsLoading(false);
    setFindingNotice('');
    if (batch) setBatchFindingAck(true);
    else setAckingId(rows[0].id);
    let changed = 0;
    try {
      for (const f of rows) {
        if (!mounted.current) return;
        if (!sessionCurrent() || f.system_id !== system.id) throw new Error(SESSION_CHANGED);
        const updated = await (reopen ? reopenFinding : acknowledgeFinding)(f.id);
        if (!mounted.current) return;
        if (!sessionCurrent()) throw new Error(SESSION_CHANGED);
        if (updated.id !== f.id || updated.system_id !== system.id ||
            updated.status !== (reopen ? 'open' : 'acknowledged')) throw new Error('Unexpected finding response.');
        setFindings(prev => prev.map(x => x.id === f.id ? updated : x));
        changed++;
      }
      if (batch) setFindingNotice(`${changed} findings acknowledged.`);
    } catch (err) {
      if (!mounted.current) return;
      if (!sessionCurrent()) setFindingsError(SESSION_CHANGED);
      else if (err instanceof ApiResponseError && err.status === 401) onAuthErrorRef.current();
      else setFindingNotice(`Error: Confirmed ${changed} of ${rows.length} changes. Refresh before retrying.`);
    } finally {
      findingWrite.current = false;
      if (mounted.current) {
        setAckingId(null);
        if (batch) setBatchFindingAck(false);
        if (sessionCurrent()) {
          if (changed) onRefreshSystem?.();
          void loadFindings();
        }
      }
    }
  }

  // A write can finish after Back. Invalidate that system's card even if
  // this screen closed, but never refresh on behalf of a different login.
  const refreshScores = useCallback(() => {
    if (!sessionCurrent()) return;
    if (onRefreshSystem) onRefreshSystem(true);
    else if (mounted.current) refreshGroups(n => n + 1);
  }, [sessionCurrent, onRefreshSystem]);

  async function changeScores<T extends Promise<unknown>>(send: () => T): Promise<Awaited<T>> {
    if (scoreBlocked || manual.inFlight()) throw new Error('Wait for the current operation on this system.');
    const finish = beginScoreWrite(system.id);
    if (!finish) throw new Error('Another event update is still in progress.');
    try {
      onScoreNotice(system.id);
      const result = await send();
      refreshScores();
      return result;
    } catch (err) {
      if (err instanceof ApiResponseError && err.status < 500 && err.status !== 408) throw err;
      // The transaction may already have committed. Read the result instead
      // of retrying a relative time range or leaving a stale group actionable.
      refreshScores();
      throw new Error('Could not confirm the change. Check the refreshed scores and events before retrying.');
    } finally {
      finish();
    }
  }

  // Acknowledge or reopen a bounded period, never the entire retention history.
  const handleEventPeriod = async (restore: boolean) => {
    if (scoreBlocked) return;
    if (!sessionCurrent()) { setSessionWarning(true); return; }
    setAction(null);
    try {
      const body = { system_id: system.id, period_hours: scopeHours };
      const result = await changeScores(() => restore ? unacknowledgeEvents(body) : acknowledgeEvents(body));
      if (!sessionCurrent()) return;
      const count = 'acknowledged' in result ? result.acknowledged : result.unacknowledged;
      const info = result.recalc_status === 'failed'
        ? 'Error: Changes saved. ' + result.message + ' Scores may be stale. Use Recalculate scores to retry.'
        : result.recalc_status === 'pending_scoring' ? 'Status at update · ' + result.message
        : `${count.toLocaleString()} events ${restore ? 'reopened' : 'acknowledged'} in the last ${scopeHours}h.` +
          (result.recalc_status === 'queued' ? ' Scores refresh after processing.' : '');
      recordUpdate('events', info, result.recalc_status === 'pending_scoring' || result.recalc_status === 'queued');
      if (mounted.current) loadFindings();
    } catch (err) {
      if (!sessionCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) { onAuthErrorRef.current(); return; }
      recordUpdate('events', 'Error: ' + msg);
    }
  };

  // ── Mark as Normal Behavior ────────────────────────────
  const markDialog = useRef<HTMLDialogElement>(null);
  const markBackdrop = useRef(false);
  const markRequest = useRef(0);
  const savingRule = useRef(false);
  const impactErrors = useRef(0);
  const closeMarkOk = useCallback(() => {
    if (savingRule.current) return;
    ++markRequest.current;
    setMarkOkModal(null);
  }, []);
  useLayoutEffect(() => {
    const node = markDialog.current;
    if (!node) return;
    node.showModal();
    return () => node.close();
  }, [markOkModal]);
  useEffect(() => {
    if (!markOkSuccess || !markOkModal) return;
    const timer = window.setTimeout(closeMarkOk, 2500);
    return () => window.clearTimeout(timer);
  }, [markOkSuccess, markOkModal, closeMarkOk]);

  const openMarkOkModal = useCallback(async (
    eventId: string | undefined,
    message: string,
    severity: string | null,
    host?: string,
    program?: string,
    group?: GroupedEventScoreRecord,
  ) => {
    if (!canMarkOk || scoreBlocked) return;
    const request = ++markRequest.current;
    const current = () => mounted.current && request === markRequest.current && sessionCurrent();
    // A UUID-shaped Elasticsearch _id can also exist in PostgreSQL.
    const storedId = system.event_source === 'postgresql' && eventId &&
      /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(eventId) ? eventId : undefined;
    setMarkOkModal({ eventId:storedId, message, severity });
    setMarkOkPreview(null);
    setMarkOkPattern('');
    setMarkOkHostPattern('');
    setMarkOkProgramPattern('');
    setMarkOkError('');
    setMarkOkSuccess('');
    setPolicyEnabled(false);
    setPolicyUnknown(false);
    setPolicyDraft(policyDraft());
    setMarkOkLoading(true);
    try {
      // A group's host list is alphabetical and excludes missing hosts. The
      // example instead comes from the strongest, most recent occurrence.
      if (group && (group.hosts.length > 1 || (group.event_id && group.occurrence_count > 1))) {
        const [row] = await fetchGroupedEventDetails(system.id, group.group_key, {
          criterion_id: CRITERIA.find(c => c.slug === group.criterion_slug)?.id,
          min_score: 0.001, limit: 1, show_acknowledged: showAcknowledged, window_id: windowId,
        });
        if (!current()) return;
        if (!row || (group.event_id && group.event_id !== row.event_id) ||
            row.message !== message || (row.program ?? '') !== (program ?? '')) {
          setMarkOkError('This group changed. Close the dialog and open the current example.');
          return;
        }
        host = row.host ?? undefined;
      }
      if (!sessionCurrent()) { setMarkOkError(SESSION_CHANGED); return; }
      // A pre-attention backend ignores unknown POST fields. Only offer scored modes
      // when the same installation exposes a complete, versioned attention configuration.
      const [preview, support] = await Promise.all([
        previewNormalBehavior(storedId
          ? { event_id: storedId, event_system_id: system.id, host, program }
          : { message, host, program }),
        canConfigurePolicy ? fetchAttentionConfig().then(() => true).catch(err => {
          if (err instanceof ApiResponseError && err.status === 404) return false;
          throw err;
        }) : false,
      ]);
      if (!current()) return;
      if (preview.original_message !== message) {
        setMarkOkError('This event changed. Close the dialog and select it again.');
        return;
      }
      if (support) {
        // Default to preserving evidence. Full exclusion is an explicit choice.
        setPolicyEnabled(true);
        setPolicyDraft({ ...policyDraft(), mode: 'expected' });
      }
      setMarkOkPreview(preview);
      setMarkOkPattern(preview.suggested_pattern);
      setMarkOkHostPattern(preview.suggested_host_pattern ?? '');
      setMarkOkProgramPattern(preview.suggested_program_pattern ?? '');
    } catch (err) {
      if (!current()) return;
      if ((err instanceof ApiResponseError && err.status === 401) ||
          (err instanceof Error && err.message.includes('Authentication'))) onAuthErrorRef.current();
      else setMarkOkError('Could not preview this event or verify incident handling. Close the dialog and try again.');
    } finally {
      if (current()) setMarkOkLoading(false);
    }
  }, [system.id, system.event_source, showAcknowledged, windowId, sessionCurrent, scoreBlocked, canMarkOk, canConfigurePolicy]);

  function markOkControl(eventId: string | undefined, message: string, severity: string | null, host?: string, program?: string, group?: GroupedEventScoreRecord) {
    if (!canMarkOk) return null;
    // A repeated group's first host may differ from that of its example.
    const match = (!group || group.occurrence_count === 1) && normalRegexes.find(rule =>
      rule.regex.test(message) && (!rule.hostRegex || rule.hostRegex.test(host ?? '')) &&
      (!rule.programRegex || rule.programRegex.test(program ?? '')));
    if (match) {
      if (match.mode && match.mode !== 'ignore') {
        return <span title={`Matches rule ${match.id}`}>{modeNames[match.mode]} · {match.id.slice(0, 8)}</span>;
      }
      return <span className="mark-ok-done" title={`Matches rule ${match.id}`}>✓ Normal · {match.id.slice(0, 8)}</span>;
    }
    return (
      <button className="btn btn-xs btn-mark-ok" disabled={scoreBlocked}
        onClick={ev => { ev.stopPropagation(); void openMarkOkModal(eventId, message, severity, host, program, group); }}
        title="Mark this event pattern as normal behavior">
        Mark OK
      </button>
    );
  }

  const draftCheck = useRuleCheck(markOkPattern, markOkHostPattern, markOkProgramPattern,
    markOkModal ? markOkPreview?.original_message : undefined, markOkPreview?.host, markOkPreview?.program);
  const draftBlocked = !!(draftCheck.pending || draftCheck.invalid || draftCheck.unsafe || draftCheck.mismatch);
  const handleMarkOkConfirm = async () => {
    if (draftBlocked || policyBlocked || !canMarkOk || scoreBlocked || !markOkModal || !markOkPreview || !markOkPattern.trim() || markOkSuccess || savingRule.current) return;
    if (!sessionCurrent()) { setMarkOkError(SESSION_CHANGED); return; }
    if (excludes && !confirmRuleRisk(system.name, impactErrors.current, markOkModal.severity)) return;
    const policy = policyEnabled ? createPolicy(policyDraftValue) : undefined;
    if (!sessionCurrent()) { setMarkOkError(SESSION_CHANGED); return; }
    savingRule.current = true;
    setMarkOkLoading(true);
    setMarkOkError('');
    try {
      const rule = await changeScores(() => createNormalBehaviorTemplate({
        event_id: markOkModal.eventId,
        event_system_id: markOkModal.eventId ? system.id : undefined,
        attention_policy: policy,
        system_id: system.id,
        pattern: markOkPattern,
        host_pattern: markOkHostPattern.trim() ? markOkHostPattern : null,
        program_pattern: markOkProgramPattern.trim() ? markOkProgramPattern : null,
        message: markOkModal.message,
        host: markOkPreview.host ?? undefined,
        program: markOkPreview.program ?? undefined,
      }));
      if (!mounted.current || !sessionCurrent()) return;
      const confirmed = rule?.id ? rule.system_id === system.id : rule && 'ok' in rule && rule.ok === true;
      if (policy && (!confirmed || !rule?.id || rule.attention_mode !== policy.mode)) {
        setPolicyUnknown(true);
        setMarkOkError('The selected handling mode was not confirmed. Matching events might be excluded. Check the rule in Settings → Normal Behavior before trying again.');
        void loadNormalTemplates();
        return;
      }
      if (!confirmed) {
        setMarkOkError('Creation could not be confirmed. Check Normal Behavior in Settings before retrying.');
        return;
      }
      setMarkOkSuccess(policy ? `Rule ${rule.id.slice(0, 8)} created · ${modeNames[policy.mode]}` : rule.id ? `Rule ${rule.id.slice(0, 8)} created. Check Normal Behavior in Settings.` : 'Template created.');
      void loadNormalTemplates();
    } catch (err: unknown) {
      if (!mounted.current || !sessionCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if ((err instanceof ApiResponseError && err.status === 401) || msg.includes('Authentication')) { onAuthErrorRef.current(); return; }
      if (policy && (!(err instanceof ApiResponseError) || err.status >= 500 || err.status === 408)) {
        setPolicyUnknown(true);
        setMarkOkError('Creation unconfirmed. Check Settings → Normal Behavior before trying again.');
        return;
      }
      if (err instanceof ApiResponseError && err.code === 'duplicate_rule') {
        setMarkOkError('This active rule already exists. Review Normal Behavior in Settings before retrying.');
      } else if (err instanceof ApiResponseError && err.code === 'sample_mismatch') {
        setMarkOkError('The server could not match the selected event. Check the source, message, host and program.');
      } else setMarkOkError(msg);
    } finally {
      savingRule.current = false;
      if (mounted.current) setMarkOkLoading(false);
    }
  };

  const handleRecalculate = async () => {
    if (recalcLoading || scoreBlocked) return;
    if (!sessionCurrent()) { setSessionWarning(true); return; }
    setRecalcLoading(true);
    try {
      const result = await changeScores(() => recalculateScores(system.id));
      if (!sessionCurrent()) return;
      if (!result.ok) throw new Error('Calculation did not complete.');
      const queued = result.recalc_status === 'queued';
      const count = result.updated_rows ? `Updated ${result.updated_rows.toLocaleString()} score records.` : 'No scores changed.';
      recordUpdate('scores', queued ? 'Calculation queued. Refresh to check progress.'
        : result.skipped_windows ? count + ' Skipped windows with pending events. Their scores may be stale.'
          : count, queued || result.skipped_windows);
    } catch (err) {
      if (!sessionCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) { onAuthErrorRef.current(); return; }
      recordUpdate('scores', 'Error: ' + msg);
    } finally {
      if (mounted.current) setRecalcLoading(false);
    }
  };

  const handleAckGroup = async (groupKey: string, restore = false) => {
    if (scoreBlocked) return;
    if (!window.confirm(`${restore ? 'Reopen' : 'Acknowledge'} all matching events for "${system.name}" across all criteria?\n\nThis affects the entire group in this system, including events outside this page, the selected period and the selected criterion.`)) return;
    if (!sessionCurrent()) { setSessionWarning(true); return; }
    try {
      const body = { system_id: system.id, group_key: groupKey };
      const result = await changeScores(() => restore ? unacknowledgeEventGroup(body) : acknowledgeEventGroup(body));
      if (!sessionCurrent()) return;
      const prefix = result.recalc_status === 'failed' ? 'Error: ' : result.recalc_status === 'pending_scoring' ? 'Status at update · ' : '';
      const retry = result.recalc_status === 'failed' ? ' Scores may be stale. Use Recalculate scores to retry.' : '';
      recordUpdate('events', prefix + result.message + retry,
        result.recalc_status === 'pending_scoring' || result.recalc_status === 'queued');
      if (mounted.current) loadFindings();
    } catch (err) {
      if (!sessionCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) { onAuthErrorRef.current(); return; }
      recordUpdate('events', 'Error: ' + msg);
    }
  };

  const dismissNotice = scoreNotice && (
    <button type="button" className="btn btn-xs btn-outline" aria-label="Dismiss last update"
      onClick={() => onScoreNotice(system.id)}>Dismiss</button>
  );

  const selectFindingsTab = (tab: Finding['status']) => {
    if (tab === findingsTab || findingWrite.current) return;
    closeProof();
    ++findingsRead.current;
    setFindingsLoading(true);
    setFindingProofShown(null);
    setFindingNotice('');
    setStateFilter('all');
    selectedFindingsTab.current = tab;
    setFindingsTab(tab);
  };

  // ── Compute filtered findings ───────────────────────────
  const openFindings = findings.filter((f) => f.status === 'open');
  const ackedFindings = findings.filter((f) => f.status === 'acknowledged');
  const resolvedFindings = findings.filter((f) => f.status === 'resolved');
  const tabFindings =
    findingsTab === 'open' ? openFindings :
    findingsTab === 'acknowledged' ? ackedFindings :
    resolvedFindings;
  const stateCounts: Record<FindingState,number> = {active:0,unconfirmed:0,archived:0,recovered:0};
  for (const f of tabFindings) {
    if (f.lifecycle && stateOrder.includes(f.lifecycle.state)) stateCounts[f.lifecycle.state]++;
  }
  const hasStates = stateOrder.some(state => stateCounts[state] > 0);
  // Keep all available rows visible on older servers. Activity requires explicit evidence.
  const selectedState = hasStates ? stateFilter : 'all';
  const displayedFindings = tabFindings.filter(f => selectedState === 'all' || f.lifecycle?.state === selectedState);
  if (hasStates && findingsTab === 'open' && selectedState === 'all') {
    const order = (f:Finding) => f.lifecycle ? stateOrder.indexOf(f.lifecycle.state) : 1;
    displayedFindings.sort((a,b) => order(a)-order(b));
  }
  const assessed = openFindings.some(f => f.lifecycle);
  const activeRows = openFindings.filter(f => f.lifecycle?.state === 'active');
  const chooseState = (state:EvidenceFilter) => {
    if (findingWrite.current) return;
    closeProof();
    setFindingProofShown(null);
    setFindingNotice('');
    setStateFilter(state);
  };

  const findingsPanelRef = useRef<HTMLDivElement>(null);
  const jumpPending = useRef(focusFindings);
  useEffect(() => {
    if (findingsLoading || !jumpPending.current || !findingsPanelRef.current) return;
    jumpPending.current = false;
    findingsPanelRef.current.focus({preventScroll:true});
    findingsPanelRef.current.scrollIntoView({block:'start'});
  }, [findingsLoading]);

  // Older servers only expose the backlog. Never present that severity mix as current.
  const severityBreakdown = (assessed ? activeRows : openFindings).reduce<Record<string, number>>((acc, f) => {
    const sev = (f.severity ?? 'info').toLowerCase();
    acc[sev] = (acc[sev] ?? 0) + 1;
    return acc;
  }, {});

  // Flapping detection removed — resolved findings are never reopened.
  // Recurring issues create new findings with "Recurring:" prefix.

  return (
    <div className="drill-down">
      <button
        className="back-btn"
        onClick={onBack}
        aria-label="Back to systems overview"
      >
        ← Back to overview
      </button>

      <div className="dd-top-row">
        <div>
          <h2 ref={headingRef} tabIndex={-1} className="drill-down-heading">
            {system.name}
          </h2>
          {system.description && (
            <p className="drill-down-description">{system.description}</p>
          )}
        </div>
        <div className="review-actions">
          {canUseHistory && <button type="button" className="btn btn-sm btn-outline" onClick={onHistory}>Event history</button>}
          {hasPermission(currentUser ?? null, 'events:acknowledge') && <>
            <button className="btn btn-sm btn-outline" onClick={handleRecalculate}
              disabled={scoreBlocked || recalcLoading} title="Refresh the system using stored event and AI scores. No AI call.">
              {recalcLoading ? 'Recalculating…' : 'Recalculate scores'}
            </button>
            <button className="btn btn-sm btn-primary" onClick={() => {
              setDays(system.reeval_window_days);
              setAction('report');
            }} disabled={reportBlocked}>
              {manual.denied ? 'Report access denied' : manual.retryable ? 'Run AI report'
                : manual.paused || manual.sessionChanged ? 'Report status unknown' : manual.loading ? 'Report in progress…' : 'Run AI report'}
            </button>
            <button className="btn btn-sm btn-outline" onClick={() => setAction('events')}
              disabled={scoreBlocked || recalcLoading}>
              Manage events
            </button>
          </>}
        </div>
      </div>
      {action && (
        <dialog ref={dialog} className="review-dialog" aria-labelledby="review-title"
          onCancel={() => setAction(null)}>
          <h3 id="review-title">{action === 'events' ? 'Manage events' : 'Run a manual AI report'}</h3>
          <p className="review-scope">{system.name}</p>
          {action === 'events' ? (
            <>
              <label htmlFor="event-range">Event period</label>
              <select id="event-range" value={scopeHours} className="config-input"
                onChange={e => setScopeHours(Number(e.target.value) as 1 | 24 | 168)}>
                <option value={1}>Last hour</option>
                <option value={24}>Last 24 hours</option>
                <option value={168}>Last 7 days</option>
              </select>
              <p>Acknowledge excludes events in this period from scoring. Reopen clears all acknowledgements in the period, including earlier ones. Events recorded as skipped by Mark as OK stay unassessed.</p>
              <p>The period uses server time. All criteria are included. Logs are retained. Reopened events may incur AI costs.</p>
              <div className="review-actions">
                <button type="button" className="btn btn-outline" onClick={() => setAction(null)}>Cancel</button>
                <button type="button" className="btn btn-outline" disabled={scoreBlocked} onClick={() => handleEventPeriod(true)}>Reopen events</button>
                <button type="button" className="btn btn-danger" disabled={scoreBlocked} onClick={() => handleEventPeriod(false)}>Acknowledge events</button>
              </div>
            </>
          ) : (
            <>
              <p>{days ? `Last ${days} day${days === 1 ? '' : 's'}` : 'Configured reporting period'} · Excludes acknowledged events.</p>
              <p>This report excludes events recorded as skipped by Mark as OK, even after rule removal.</p>
              {periodChanged && <p role="alert">The reporting period changed. Cancel and reopen this dialog to confirm the new period.</p>}
              {manual.retryable
                ? <p>Retries the same request. An existing report will be reused. If it was never received, starting it may incur charges.</p>
                : <p>Creates a separate report. Scheduled scores and alerts stay unchanged. AI charges may apply if there are eligible events.</p>}
              {system.event_source === 'postgresql' && (
                <p>Before analysis starts, the report may wait up to three minutes for scheduled event scoring.</p>
              )}
              <p>Until the report finishes, event changes and score recalculation are unavailable for this system. You can still review events and manage findings.</p>
              <div className="review-actions">
                <button type="button" className="btn btn-outline" onClick={() => setAction(null)}>Cancel</button>
                <button type="button" className="btn btn-primary" disabled={periodChanged || reportBlocked}
                  onClick={() => {
                    if (reportBlocked || periodChanged) return;
                    setAction(null);
                    if (!sessionCurrent()) { setSessionWarning(true); return; }
                    // Hand the per-system guard to the report synchronously, before React commits the new state.
                    const release = beginScoreWrite(system.id);
                    if (!release) return;
                    try { manual.start(days); } finally { release(); }
                  }}>Start report</button>
              </div>
            </>
          )}
        </dialog>
      )}
      {sessionWarning && <div role="alert" className="error-msg">{SESSION_CHANGED}</div>}
      {scoreBusy && <div role="status" className="reeval-msg">
        {recalcLoading ? 'Recalculating saved scores…' : 'Updating scores and events…'}
      </div>}
      {recalcMsg && <div role="status" className={recalcMsg.startsWith('Error') ? 'error-msg' : 'reeval-msg'}>
        Last recalculation · <span>{recalcMsg}</span>{' '}
        {dismissNotice}
      </div>}
      {manual.message && (
        <div role="status" className={manual.message.startsWith('Error') ? 'error-msg' : 'reeval-msg'}>
          {manual.message}{' '}
          {manual.loading && !manual.sessionChanged && !manual.denied && (
            <span>
              {manual.paused
                ? 'Report status is unknown. Check it before changing events or recalculating scores.'
                : 'Event changes and recalculation for this system will be available when the report finishes.'}{' '}
            </span>
          )}
          {manual.paused && <button type="button" className="btn btn-xs btn-outline" onClick={manual.resume}>Check status</button>}
          {manualReport?.window_id && <a href="#manual-report">{manual.previous ? 'View previous report' : 'View report'}</a>}
        </div>
      )}
      {/* ── Bulk ack status message ── */}
      {bulkAckMsg && (
        <div role="status" className={`bulk-ack-msg${bulkAckMsg.startsWith('Error') ? ' bulk-ack-error' : ''}`}>
          Last event update · <span>{bulkAckMsg}</span>{' '}
          {dismissNotice}
        </div>
      )}

      {/* Backlog across all windows. ACK and recovery remain separate. */}
      {!findingsLoading && !findingsError && openFindings.length > 0 && (
        <div
          className="active-issues-banner"
          onClick={() => { selectFindingsTab('open'); chooseState('all'); findingsPanelRef.current?.focus(); }}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              selectFindingsTab('open');
              chooseState('all');
              findingsPanelRef.current?.focus();
            }
          }}
          title="Click to scroll to findings"
        >
          <span className="active-issues-count">
            {assessed && <strong>{activeRows.length} active · </strong>}
            {openFindings.length}{openFindings.length >= FINDINGS_LIMIT ? '+' : ''} open finding{openFindings.length !== 1 ? 's' : ''} · all time
            {ackedFindings.length > 0 && (
              <span className="active-issues-detail">
                {' '}(+ {ackedFindings.length} ack'd)
              </span>
            )}
          </span>
          <span className="active-issues-breakdown">
            {assessed && activeRows.length > 0 && <span>Active only</span>}
            {(['critical', 'high', 'medium', 'low', 'info'] as const)
              .filter((sev) => severityBreakdown[sev])
              .map((sev) => (
                <span key={sev} className={`active-issues-sev active-issues-sev-${sev}`}>
                  <span className={`active-issues-dot severity-dot-${sev}`} />
                  {severityBreakdown[sev]} {sev}
                </span>
              ))}
          </span>
        </div>
      )}

      {/* Current scores — clickable for criterion drill-down */}
      {scoresStale ? (
        <div className="drill-down-scores" role="status">
          Waiting for updated scores. Use Refresh dashboard data to retry if the update fails.
        </div>
      ) : (
        <div className="drill-down-scores">
          <SystemScores
            system={system}
            historyDays={scoreWindowDays}
            onCriterionClick={handleCriterionClick}
            selectedCriterion={selectedCriterion}
          />
          {(system.score_status === 'ready' || system.score_status === 'provisional') && (
            <p className="drill-down-score-hint">Select a score to see events from that window. Switch to the peak or full period for context.</p>
          )}
          {!measured && hasPermission(currentUser ?? null, 'events:acknowledge') && (
            <label className="drill-down-score-hint">
              Review acknowledged events{' '}
              <select className="event-range" value={showAcknowledged ? selectedCriterion ?? '' : ''}
                onChange={e => {
                  setEventRange('history');
                  setShowAcknowledged(true);
                  setSelectedCriterion(e.target.value);
                }}>
                <option value="" disabled>Choose a criterion</option>
                {CRITERIA.map(c => <option key={c.slug} value={c.slug}>{CRITERIA_LABELS[c.slug]}</option>)}
              </select>
            </label>
          )}
        </div>
      )}

      {/* ── Criterion drill-down panel ── */}
      {!scoresStale && selectedCriterion && (() => {
        const scoreInfo = range === 'peak' ? peak : system.scores[selectedCriterion];
        const bounds = range === 'peak' ? peak : system.latest_window;
        if (range !== 'history' && !Number.isFinite(scoreInfo?.effective)) return null;
        const review = range !== 'history' && impactForScore(selectedCriterion, scoreInfo)?.kind === 'criterion';
        const effectivePct = scoreInfo && Math.round(scoreInfo.effective * 100);
        const metaPct = scoreInfo?.meta == null ? null : Math.round(scoreInfo.meta * 100);
        const maxEventPct = scoreInfo && Math.round(scoreInfo.max_event * 100);
        const criterionLabel = CRITERIA_LABELS[selectedCriterion] ?? selectedCriterion;

        return (
          <div className="criterion-drilldown">
            <div className="criterion-drilldown-header">
              <h4>
                Events scored for: <span className="criterion-drilldown-name">{criterionLabel}</span>
              </h4>
              <div className="criterion-drilldown-actions">
                <select className="event-range" aria-label="Scored event period" value={range}
                  onChange={e => setEventRange(e.target.value as typeof eventRange)}>
                  {hasLatest && <option value="latest">Latest window</option>}
                  {peak && <option value="peak">Peak window</option>}
                  <option value="history">{scoreWindowDays
                    ? `Last ${scoreWindowDays} day${scoreWindowDays === 1 ? '' : 's'}` : 'Configured history'}</option>
                </select>
                {hasPermission(currentUser ?? null, 'events:acknowledge') && (
                  <>
                    <label className="show-acked-toggle" title="Show acknowledged events (muted)">
                      <input
                        type="checkbox"
                        checked={showAcknowledged}
                        onChange={e => setShowAcknowledged(e.target.checked)}
                      />
                      Include acknowledged
                    </label>
                  </>
                )}
                <button
                  className="btn btn-xs btn-outline"
                  onClick={() => { setSelectedCriterion(null); setGroupList(undefined); setExpandedGroup(null); }}
                >
                  Close
                </button>
              </div>
            </div>

            {/* Score breakdown: meta vs event components */}
            {range === 'history' ? (
              <p className="assessment-note">Showing up to 50 groups over the entire display period. Large histories may take longer.</p>
            ) : scoreInfo && (
            <div className="criterion-score-breakdown">
              {bounds && <span>{safeDate(bounds.from)} – {safeDate(bounds.to)}</span>}
              <span className="breakdown-item">
                <strong>{range === 'peak' ? 'Peak score' : 'Latest score'}</strong>{' '}
                <span style={{ color: review ? 'var(--orange)' : scoreColorFromValue(scoreInfo.effective) }}>{effectivePct}%</span>
              </span>
              <span className="breakdown-item">
                Meta-analysis{' '}
                {metaPct == null ? (system.event_only ? 'unavailable' : 'pending') : <span style={{ color: scoreColorFromValue(scoreInfo.meta!) }}>{metaPct}%</span>}
              </span>
              <span className="breakdown-item">
                Max event <span style={{ color: scoreColorFromValue(scoreInfo.max_event) }}>{maxEventPct}%</span>
              </span>
            </div>)}

            {range !== 'history' && <ScoreImpact slug={selectedCriterion} label={criterionLabel} score={scoreInfo} details />}

            {criterionLoading && (
              <div className="settings-loading"><div className="spinner" /> Loading scored events…</div>
            )}
            {criterionError && <div className="error-msg" role="alert">{criterionError}</div>}

            {!criterionLoading && !criterionError && criterionGroups.length === 0 && (
              <div className="criterion-drilldown-empty">
                {range !== 'history' && effectivePct != null && effectivePct > 0 && metaPct != null && metaPct > 0 && maxEventPct === 0 ? (
                  <>
                    No scored events match the current filters for <strong>{criterionLabel}</strong>.
                    The saved meta-analysis for this window scored {metaPct}%.
                    {!showAcknowledged && <> Select <strong>Include acknowledged</strong> to check excluded events.</>}
                  </>
                ) : (
                  <>
                    No scored events match these filters. Try a different period{showAcknowledged ? '.' : ' or include acknowledged events.'}
                  </>
                )}
              </div>
            )}

            {!criterionLoading && criterionGroups.length > 0 && (
              <div className="table-responsive">
                <table className="criterion-events-table criterion-grouped-table" aria-label={`Event patterns scored for ${criterionLabel}`}>
                  <thead>
                    <tr>
                      <th style={{ width: '32px' }}></th>
                      <th>Score</th>
                      <th>Count</th>
                      <th>Severity</th>
                      <th>Time Range</th>
                      <th>Hosts</th>
                      <th>Program</th>
                      <th>Message</th>
                      {hasPermission(currentUser ?? null, 'events:acknowledge') && <th style={{ width: '160px' }}>Actions</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {criterionGroups.map((grp) => {
                      const score = Number(grp.score) || 0;
                      const pct = Math.round(score * 100);
                      const isExpanded = expandedGroup === grp.group_key;
                      const hasMultiple = grp.occurrence_count > 1;
                      return (
                        <Fragment key={grp.group_key}>
                          <tr
                            className={`criterion-event-row criterion-group-row${isExpanded ? ' criterion-group-expanded' : ''}${hasMultiple ? ' criterion-group-clickable' : ''}${grp.acknowledged ? ' group-acknowledged' : ''}`}
                            onClick={hasMultiple ? () => handleExpandGroup(grp.group_key) : undefined}
                            style={hasMultiple ? { cursor: 'pointer' } : undefined}
                            title={hasMultiple ? (isExpanded ? 'Click to collapse' : 'View events in this group') : undefined}
                          >
                            <td className="criterion-expand-cell">
                              {hasMultiple && (
                                <span className={`criterion-expand-icon${isExpanded ? ' expanded' : ''}`}>&#9656;</span>
                              )}
                            </td>
                            <td className="criterion-score-cell">
                              <span
                                className="criterion-score-badge"
                                style={{ color: scoreColorFromValue(score) }}
                              >
                                {pct}%
                              </span>
                            </td>
                            <td className="criterion-count-cell">
                              {hasMultiple ? (
                                <span className="criterion-count-badge">&times;{grp.occurrence_count}</span>
                              ) : (
                                <span className="criterion-count-single">1</span>
                              )}
                              {canUseHistory && grp.event_id &&
                                <EventHistoryButton event={{id:grp.event_id, system_id:system.id, timestamp:grp.timestamp}}/>}
                            </td>
                            <td>
                              <EventSeverity value={grp.severity} />
                            </td>
                            <td style={{ whiteSpace: 'nowrap' }}>
                              {grp.first_seen === grp.last_seen
                                ? safeDate(grp.first_seen)
                                : `${safeDate(grp.first_seen)} — ${safeDate(grp.last_seen)}`
                              }
                            </td>
                            <td>{grp.hosts.length > 0 ? grp.hosts.join(', ') : '—'}</td>
                            <td>{grp.program ?? '—'}</td>
                            <td
                              className={`criterion-message-cell${!hasMultiple ? ' criterion-message-clickable' : ''}`}
                              onClick={!hasMultiple ? (ev) => { ev.stopPropagation(); openEventDetail(grp); } : undefined}
                              title={!hasMultiple ? 'Click to view full event details' : undefined}
                            >
                              {truncateMsg(grp.message)}
                            </td>
                            {hasPermission(currentUser ?? null, 'events:acknowledge') && (
                              <td className="criterion-actions-cell">
                                {grp.acknowledged ? (
                                  <>
                                    <button className="btn btn-xs btn-outline"
                                      onClick={ev => { ev.stopPropagation(); void handleAckGroup(grp.group_key, true); }}
                                      disabled={scoreBlocked}>Reopen group</button>
                                    <button
                                      className={`btn btn-xs ${copiedId === grp.group_key ? 'btn-success-outline' : 'btn-outline'}`}
                                      onClick={(ev) => { ev.stopPropagation(); copyToClipboard(groupRecordToText(grp), grp.group_key); }}
                                      title="Copy event group details to clipboard"
                                    >
                                      {copiedId === grp.group_key ? '✓' : 'Copy'}
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    {!!grp.acknowledged_count && <button className="btn btn-xs btn-outline"
                                      onClick={ev => { ev.stopPropagation(); void handleAckGroup(grp.group_key, true); }}
                                      disabled={scoreBlocked}>Reopen ({grp.acknowledged_count})</button>}
                                    {markOkControl(grp.event_id, grp.message, grp.severity, grp.hosts?.[0], grp.program ?? undefined, grp)}
                                    <button
                                      className="btn btn-xs btn-ack-group"
                                      onClick={(ev) => { ev.stopPropagation(); handleAckGroup(grp.group_key); }}
                                      disabled={scoreBlocked}
                                      title="Exclude this group from score calculation"
                                    >
                                      Ack
                                    </button>
                                    <button
                                      className={`btn btn-xs ${copiedId === grp.group_key ? 'btn-success-outline' : 'btn-outline'}`}
                                      onClick={(ev) => { ev.stopPropagation(); copyToClipboard(groupRecordToText(grp), grp.group_key); }}
                                      title="Copy event group details to clipboard"
                                    >
                                      {copiedId === grp.group_key ? '✓' : 'Copy'}
                                    </button>
                                  </>
                                )}
                              </td>
                            )}
                          </tr>

                          {/* Expanded detail rows */}
                          {isExpanded && hasMultiple && criterion && (
                            <GroupEvents
                              key={JSON.stringify([query, revision, grp.event_id, grp.score, grp.occurrence_count,
                                grp.first_seen, grp.last_seen, grp.acknowledged_count, grp.acknowledged])}
                              systemId={system.id} criterion={criterion} group={grp}
                              showAcknowledged={showAcknowledged} windowId={windowId}
                              columns={hasPermission(currentUser ?? null, 'events:acknowledge') ? 9 : 8}
                              sessionCurrent={sessionCurrent} onAuthError={onAuthError}
                              onRefresh={() => { setCriterionLoading(true); refreshGroups(n => n + 1); }}
                              renderRow={ev => (
                                <tr key={ev.event_id} className="criterion-event-row criterion-detail-row">
                                  <td></td>
                                  <td className="criterion-score-cell">
                                    <span className="criterion-score-badge" style={{ color: scoreColorFromValue(Number(ev.score) || 0) }}>
                                      {Math.round((Number(ev.score) || 0) * 100)}%
                                    </span>
                                  </td>
                                  <td className="criterion-count-cell">
                                    {canUseHistory && <EventHistoryButton event={{id:ev.event_id, system_id:system.id, timestamp:ev.timestamp}}/>}
                                  </td>
                                  <td>
                                    <EventSeverity value={ev.severity} />
                                  </td>
                                  <td style={{ whiteSpace: 'nowrap' }}>{safeDate(ev.timestamp)}</td>
                                  <td>{ev.host ?? '—'}</td>
                                  <td>{ev.program ?? '—'}</td>
                                  <td
                                    className="criterion-message-cell criterion-message-clickable"
                                    onClick={() => openEventDetail(ev)}
                                    title="Click to view full event details"
                                  >
                                    {truncateMsg(ev.message)}
                                  </td>
                                  {hasPermission(currentUser ?? null, 'events:acknowledge') && (
                                    <td className="criterion-actions-cell">
                                      {markOkControl(ev.event_id, ev.message, ev.severity, ev.host ?? undefined, ev.program ?? undefined)}
                                      <button
                                        className={`btn btn-xs ${copiedId === ev.event_id ? 'btn-success-outline' : 'btn-outline'}`}
                                        onClick={() => copyToClipboard(scoreRecordToText(ev), ev.event_id)}
                                        title="Copy event details to clipboard"
                                      >
                                        {copiedId === ev.event_id ? '✓' : 'Copy'}
                                      </button>
                                    </td>
                                  )}
                                </tr>
                              )}
                            />
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
                {(() => {
                  const totalEvents = criterionGroups.reduce((sum, g) => sum + g.occurrence_count, 0);
                  return (
                    <p className="truncation-notice">
                      {criterionGroups.length} unique pattern{criterionGroups.length !== 1 ? 's' : ''} across {totalEvents} total event{totalEvents !== 1 ? 's' : ''}.
                    </p>
                  );
                })()}
              </div>
            )}
          </div>
        );
      })()}

      <div className="meta-summary">
        <div className="meta-summary-header">
          <h4>Scheduled analysis</h4>
        </div>
        {system.latest_window && (
          <p className="assessment-note">{safeDate(system.latest_window.from)} – {safeDate(system.latest_window.to)}</p>
        )}
        {scoresStale ? (
          <div className="meta-summary-body" role="status">Waiting for the latest assessment status.</div>
        ) : system.latest_window?.id && (system.score_status === 'ready' || system.score_status === 'no_data') ? (
          <WindowSummary key={system.id + '/' + system.latest_window.id + '/' + system.score_status} systemId={system.id}
            noData={system.score_status === 'no_data'} sessionCurrent={sessionCurrent}
            canReadEvidence={system.event_source === 'postgresql' && hasPermission(currentUser ?? null, 'events:view')}
            windowId={system.latest_window.id} onAuthError={onAuthError} />
        ) : (
          <div className="meta-summary-body">
            {system.event_only
              ? 'No eligible events were available at analysis time. Run AI report to review currently active events.'
              : system.score_status === 'pending' || system.score_status === 'provisional'
              ? 'Analysis is pending for this window.'
              : NO_ASSESSMENT}
          </div>
        )}
      </div>

      {manualReport?.window_id && (
        <details id="manual-report" className="meta-summary" open key={manualReport.window_id}>
          <summary style={{ cursor: 'pointer' }}>
            <strong>{manual.previous ? 'Previous manual report' : 'Manual report'}</strong>
            {manualReport.event_count != null && ` · ${manualReport.event_count.toLocaleString()} assessed`}
            {skipped != null && Number.isSafeInteger(skipped) && skipped > 0 &&
              ` · ${skipped.toLocaleString()} unassessed (Mark as OK)`}
          </summary>
          <p className="assessment-note">{manualReport.window_from && manualReport.window_to
            ? safeDate(manualReport.window_from) + ' – ' + safeDate(manualReport.window_to) + ' · ' : ''}
            Scheduled scores are unchanged.</p>
          {manualReport.summary ? <div className="meta-summary-body">{manualReport.summary}</div>
            : <WindowSummary systemId={system.id} windowId={manualReport.window_id} canReadEvidence={false}
                sessionCurrent={sessionCurrent} onAuthError={onAuthError} />}
          {system.event_source === 'postgresql' && hasPermission(currentUser ?? null, 'events:view') &&
            <WindowEvidence systemId={system.id} windowId={manualReport.window_id} onAuthError={onAuthError} />}
          {manualReport.scores && Object.keys(manualReport.scores).length > 0 && (
            <table className="criterion-events-table" aria-label="Manual report scores">
              <thead><tr><th>Criterion</th><th>Effective</th><th>Meta</th><th>Max event</th></tr></thead>
              <tbody>
                {CRITERIA.map(({ slug, name }) => {
                  const row = manualReport.scores?.[slug];
                  return <tr key={slug}>
                    <td>{name}</td>
                    {(['effective', 'meta', 'max_event'] as const).map(field => (
                      <td key={field}>{row && Number.isFinite(row[field]) ? Math.round(row[field] * 100) + '%' : '—'}</td>
                    ))}
                  </tr>;
                })}
              </tbody>
            </table>
          )}
        </details>
      )}

      {/* ── Persistent Findings panel ── */}
        <div className="findings-panel" ref={findingsPanelRef} tabIndex={-1} role="region" aria-label="AI findings">
          <div className="findings-panel-header">
            <h4>AI Findings</h4>
            <div className="findings-tabs">
              <button
                className={`findings-tab${findingsTab === 'open' ? ' active' : ''}`}
                disabled={ackingId !== null || batchFindingAck}
                onClick={() => selectFindingsTab('open')}
              >
                Open{openFindings.length > 0 && <span className="findings-tab-count">{openFindings.length}{openFindings.length >= FINDINGS_LIMIT ? '+' : ''}</span>}
              </button>
              <button
                className={`findings-tab${findingsTab === 'acknowledged' ? ' active' : ''}`}
                disabled={ackingId !== null || batchFindingAck}
                onClick={() => selectFindingsTab('acknowledged')}
              >
                Ack&apos;d{ackedFindings.length > 0 && <span className="findings-tab-count">{ackedFindings.length}</span>}
              </button>
              <button
                className={`findings-tab${findingsTab === 'resolved' ? ' active' : ''}`}
                disabled={ackingId !== null || batchFindingAck}
                onClick={() => selectFindingsTab('resolved')}
              >
                Closed{resolvedFindings.length > 0 && <span className="findings-tab-count">{resolvedFindings.length}</span>}
              </button>
            </div>
            {!findingsError && findingsTab === 'open' && displayedFindings.length > 0 && hasPermission(currentUser ?? null, 'events:acknowledge') && (
              <button
                className="btn btn-xs btn-ack"
                onClick={() => void changeFindings(displayedFindings, false, true)}
                disabled={batchFindingAck || ackingId !== null || findingsLoading}
                title="Acknowledge displayed open findings"
              >
                {batchFindingAck ? '...' : selectedState !== 'all' || openFindings.length >= FINDINGS_LIMIT ? 'Ack shown' : 'Ack All'}
              </button>
            )}
            <button className="btn btn-xs btn-outline" disabled={ackingId !== null || batchFindingAck}
              onClick={loadFindings} title="Refresh findings">
              ↻ Refresh
            </button>
          </div>

          <p className="assessment-note">The scores above cover the latest window only. Silence, a zero score or an acknowledgement cannot confirm recovery.</p>
          {!findingsError && hasStates && (
            <div className="finding-state-filters" role="group" aria-label="Filter findings by evidence state">
              {(['all',...stateOrder] as const).map(state => {
                const count = state === 'all' ? tabFindings.length : stateCounts[state];
                if (count === 0 && selectedState !== state && (findingsTab === 'resolved'
                  ? state !== 'recovered' : state === 'recovered')) return null;
                return <button key={state} type="button" className="btn btn-sm btn-outline"
                  aria-pressed={selectedState === state}
                  onClick={() => chooseState(state)}
                  disabled={batchFindingAck || ackingId !== null}>
                  {state === 'all' ? 'All' : stateLabels[state]} <span>{count}</span>
                </button>;
              })}
            </div>
          )}
          {findingsTab === 'resolved' && hasStates && <p className="assessment-note">Closed records include past decisions. Only Recovered has verified recovery evidence.</p>}
          {findingsError && <div className="error-msg" role="alert">{findingsError}</div>}
          {findingNotice && <div role="status">{findingNotice}</div>}
          {!findingsError && tabFindings.length >= FINDINGS_LIMIT && (
            <p className="assessment-note">Counts and filters use the latest {FINDINGS_LIMIT} findings in this tab. Older findings may exist.</p>
          )}
          {findingsLoading && (
            <div className="settings-loading"><div className="spinner" /> Loading findings…</div>
          )}

          {!findingsError && displayedFindings.length === 0 && !findingsLoading && (
            <div className="findings-empty">
              {selectedState !== 'all' ? 'No matching findings. Choose All to clear the filter.' :
                findingsTab === 'open' ? 'No open findings for this system.' :
                  findingsTab === 'acknowledged' ? 'No acknowledged findings.' : 'No closed findings yet.'}
            </div>
          )}

          {!findingsError && displayedFindings.length > 0 && (
            <div className="findings-list-new">
              {displayedFindings.map((f) => {
                const occurrences = Number(f.occurrence_count) || 1;
                // Robust check: PostgreSQL boolean may arrive as true, 't', or 1 over JSON
                const hasDecay = f.original_severity && f.original_severity !== f.severity;
                const life = f.lifecycle;
                const showLastSeen = !life && occurrences > 1 && f.last_seen_at;
                const observed = Array.isArray(life?.event_ids) && f.status !== 'resolved'
                  && hasPermission(currentUser ?? null,'events:view')
                  ? [...new Set(life.event_ids.filter(id => typeof id === 'string' && id && !f.key_event_ids?.includes(id)))].slice(0,20)
                  : [];
                const observationKey = 'observation-' + f.id;
                return (
                  <div key={f.id} className={`finding-card finding-status-${f.status}`} data-state={life?.state}>
                    <div className="finding-card-top">
                      {life && <strong className="finding-state">{stateLabels[life.state]}</strong>}
                      <span className={`finding-severity finding-severity-${f.severity}`}>
                        {hasDecay && (
                          <span className="finding-severity-decay" title={`Originally ${f.original_severity}, decayed due to ${occurrences} occurrences`}>
                            <s>{f.original_severity}</s>&rarr;
                          </span>
                        )}
                        {f.severity}
                      </span>
                      {occurrences > 1 && (
                        <span
                          className="finding-occurrence-badge"
                          title={`Detected ${occurrences} times across analysis windows`}
                        >
                          &times;{occurrences}
                        </span>
                      )}
                      {f.criterion_slug && (
                        <span className="finding-criterion">
                          {CRITERIA_LABELS[f.criterion_slug] ?? f.criterion_slug}
                        </span>
                      )}
                      {typeof f.confidence === 'number' && (
                        <span className="finding-confidence" title="AI confidence for this finding">
                          {Math.round(f.confidence * 100)}% conf.
                        </span>
                      )}
                      <span className="finding-time">
                        {f.opened_window_id && f.opened_window_id === system.latest_window?.id && 'New in latest window · '}
                        {f.opened_window_end ? 'First window ended ' + safeDate(f.opened_window_end) : 'Recorded ' + safeDate(f.created_at)}
                        {showLastSeen && (
                          <span className="finding-last-seen" title="Last seen at">
                            {' '}| last: {safeDate(f.last_seen_at!)}
                          </span>
                        )}
                      </span>
                    </div>
                    <p className="finding-text">{f.text}</p>
                    {life && (
                      <div className="finding-observation">
                        <p>{life.reason}</p>
                        {life.state === 'archived' && <strong>Archived without confirmed recovery.</strong>}
                        {life.observed_at && <span>Observed {safeDate(life.observed_at)}</span>}
                        {life.checked_at && <span>Checked {safeDate(life.checked_at)}</span>}
                      </div>
                    )}
                    {Array.isArray(f.mitre_techniques) && f.mitre_techniques.length > 0 && (
                      <div className="finding-mitre">
                        <span className="finding-mitre-label">MITRE:</span>
                        {f.mitre_techniques.slice(0, 8).map((tech) => (
                          <span key={`${f.id}-${tech}`} className="finding-mitre-technique">
                            {tech}
                          </span>
                        ))}
                        {f.mitre_techniques.length > 8 && (
                          <span className="finding-mitre-technique finding-mitre-more" title={f.mitre_techniques.slice(8).join(', ')}>
                            +{f.mitre_techniques.length - 8} more
                          </span>
                        )}
                      </div>
                    )}
                    {/* Resolution evidence for resolved findings — with clickable event links */}
                    {f.status === 'resolved' && (!life || life.state === 'recovered') && f.resolution_evidence && (() => {
                      let evidence: ResolutionEvidence;
                      try {
                        evidence = typeof f.resolution_evidence === 'string'
                          ? JSON.parse(f.resolution_evidence) : f.resolution_evidence;
                      } catch {
                        return <p className="finding-resolution-evidence">Resolution: {String(f.resolution_evidence)}</p>;
                      }
                      if (!evidence || typeof evidence.text !== 'string' || !evidence.text) {
                        return <p className="finding-resolution-evidence">Resolution details unavailable.</p>;
                      }
                      const showLinks = (refs: string[] | undefined, extra: boolean) => {
                        if (!hasPermission(currentUser ?? null, 'events:view') || !Array.isArray(refs)) return null;
                        const ids = [...new Set(refs.filter(id => typeof id === 'string' && id.length > 0))].slice(0, 20);
                        if (!ids.length) return null;
                        return (
                          <div className="resolution-event-links">
                            <span className="resolution-links-label">{extra ? 'Additional evidence:' : 'Proof events:'}</span>
                            {ids.map((eid, idx) => (
                              <button
                                key={eid}
                                className="resolution-event-link"
                                title={`View ${extra ? 'corroborating ' : ''}event ${eid}`}
                                onClick={ev => {
                                  ev.stopPropagation();
                                  void openProof(f, evidence, eid);
                                }}
                              >
                                {extra ? 'Corroborating event' : 'Event'} #{idx + 1}
                              </button>
                            ))}
                          </div>
                        );
                      };
                      return (
                        <div className="finding-resolution-evidence" title="Evidence for resolution">
                          <strong>Resolution:</strong> {evidence.text}
                          {showLinks(evidence.event_ids, false)}
                          {showLinks(evidence.corroborating_event_ids, true)}
                        </div>
                      );
                    })()}
                    <div className="finding-card-actions">
                      {f.status === 'open' && hasPermission(currentUser ?? null, 'events:acknowledge') && (
                        <button
                          className="btn btn-xs btn-ack"
                          onClick={() => void changeFindings([f])}
                          disabled={ackingId !== null || batchFindingAck}
                        >
                          {ackingId === f.id ? 'Acknowledging…' : '✓ Acknowledge'}
                        </button>
                      )}
                      {f.status === 'acknowledged' && (
                        <>
                          <span className="finding-acked-info">
                            Ack&apos;d {f.acknowledged_at ? safeDate(f.acknowledged_at) : ''}
                          </span>
                          {hasPermission(currentUser ?? null, 'events:acknowledge') && (
                            <button
                              className="btn btn-xs btn-outline"
                              onClick={() => void changeFindings([f], true)}
                              disabled={ackingId !== null || batchFindingAck}
                            >
                              Reopen
                            </button>
                          )}
                        </>
                      )}
                      {f.status === 'resolved' && f.resolved_at && (
                        <span className="finding-resolved-info">
                          Closed {safeDate(f.resolved_at)}
                        </span>
                      )}
                      {observed.length > 0 && (
                        <button type="button" className="btn btn-xs btn-outline"
                          aria-expanded={findingProofShown === observationKey}
                          onClick={() => setFindingProofShown(prev => prev === observationKey ? null : observationKey)}>
                          {findingProofShown === observationKey ? 'Hide observation' : 'View observation'}
                        </button>
                      )}
                      {/* Original evidence stays separately accessible. */}
                      {f.system_id === system.id && Array.isArray(f.key_event_ids) && f.key_event_ids.length > 0 && (
                        <button
                          className={`btn btn-xs btn-outline${findingProofShown === f.id ? ' btn-active' : ''}`}
                          onClick={() => setFindingProofShown(prev => prev === f.id ? null : f.id)}
                          aria-expanded={findingProofShown === f.id}
                          title={findingProofShown === f.id ? 'Hide source events' : 'Show the source events that contributed to this finding'}
                        >
                          {findingProofShown === f.id ? 'Hide Events' : `Show Events (${f.key_event_ids.length})`}
                        </button>
                      )}
                    </div>
                    {findingProofShown === observationKey && observed.length > 0 && (
                      <FindingEvidence key={JSON.stringify([f.id,observed])}
                        systemId={system.id} ids={observed} onAuthError={onAuthError} />
                    )}
                    {/* Proof events panel — scoped to this finding only */}
                    {findingProofShown === f.id && f.system_id === system.id && Array.isArray(f.key_event_ids) && f.key_event_ids.length ? (
                      <FindingEvidence key={JSON.stringify([f.meta_result_id, f.key_event_ids])}
                        systemId={system.id} ids={f.key_event_ids} onAuthError={onAuthError} />
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>

      {/* ── Section divider ── */}
      <hr className="drilldown-section-divider" />

      {/* ── Ask AI (system-scoped) ── */}
      {hasPermission(currentUser ?? null, 'rag:use') && (
        <AskAiPanel
          fixedSystemId={system.id}
          fixedSystemName={system.name}
          onAuthError={onAuthError}
        />
      )}

      {/* ── Mark as Normal Behavior Modal ── */}
      {/* ── Proof Event Detail Modal ── */}
      {(proofEvent || proofEventLoading) && (
        <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !proofEventLoading) closeProof(); }}>
          <div className="modal-content proof-event-modal" onClick={(ev) => ev.stopPropagation()}>
            <h3>Proof Event</h3>
            {proofEventLoading ? (
              <div className="settings-loading"><div className="spinner" /> Loading event…</div>
            ) : proofEvent ? (
              <div className="proof-event-detail">
                <table className="proof-event-table">
                  <tbody>
                    <tr><th>ID</th><td><code className="proof-event-id">{proofEvent.id}</code></td></tr>
                    {proofEvent.timestamp && <tr><th>Time</th><td>{safeDate(proofEvent.timestamp)}</td></tr>}
                    <tr><th>Severity</th><td><EventSeverity value={proofEvent.severity} /></td></tr>
                    {proofEvent.host && <tr><th>Host</th><td>{proofEvent.host}</td></tr>}
                    {proofEvent.source_ip && <tr><th>Source IP</th><td>{proofEvent.source_ip}</td></tr>}
                    {proofEvent.program && <tr><th>Program</th><td>{proofEvent.program}</td></tr>}
                    {proofEvent.service && <tr><th>Service</th><td>{proofEvent.service}</td></tr>}
                    {proofEvent.facility && <tr><th>Facility</th><td>{proofEvent.facility}</td></tr>}
                  </tbody>
                </table>
                <div className="proof-event-message-block">
                  <strong>Message:</strong>
                  <pre className="proof-event-message">{proofEvent.message}</pre>
                </div>
              </div>
            ) : null}
            <div className="modal-actions">
              {proofEvent?.timestamp && system.event_source==='postgresql' && <EventHistoryButton event={proofEvent}/>}
              <button className="btn btn-outline" onClick={closeProof}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Event Detail Modal (from criterion drill-down) ── */}
      {(detailEvent || detailEventLoading || detailEventNotFound) && (
        <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !detailEventLoading) closeDetail(); }}>
          <div className="modal-content event-detail-modal" onClick={(ev) => ev.stopPropagation()}>
            <h3>Event Details</h3>
            {detailEventLoading ? (
              <div className="settings-loading"><div className="spinner" /> Loading event…</div>
            ) : detailEvent ? (
              <div className="proof-event-detail">
                <table className="proof-event-table">
                  <tbody>
                    <tr><th>ID</th><td><code className="proof-event-id">{detailEvent.id}</code></td></tr>
                    {detailEvent.timestamp && <tr><th>Time</th><td>{safeDate(detailEvent.timestamp)}</td></tr>}
                    <tr><th>Severity</th><td><EventSeverity value={detailEvent.severity} /></td></tr>
                    {detailEvent.host && <tr><th>Host</th><td>{detailEvent.host}</td></tr>}
                    {detailEvent.source_ip && <tr><th>Source IP</th><td>{detailEvent.source_ip}</td></tr>}
                    {detailEvent.program && <tr><th>Program</th><td>{detailEvent.program}</td></tr>}
                    {detailEvent.acknowledged_at && <tr><th>Acknowledged</th><td>{safeDate(detailEvent.acknowledged_at)}</td></tr>}
                  </tbody>
                </table>
                <div className="proof-event-message-block">
                  <strong>Message:</strong>
                  <pre className="proof-event-message">{detailEvent.message}</pre>
                </div>
              </div>
            ) : (
              <p className="text-secondary">Could not verify this event for the selected system.</p>
            )}
            <div className="modal-actions">
              {detailEvent && system.event_source==='postgresql' && <EventHistoryButton event={detailEvent}/>}
              {detailEvent && (
                <button
                  className={`btn ${copiedId === `detail-${detailEvent.id}` ? 'btn-success-outline' : 'btn-outline'}`}
                  onClick={() => copyToClipboard(eventDetailToText(detailEvent), `detail-${detailEvent.id}`)}
                  title="Copy full event details to clipboard"
                >
                  {copiedId === `detail-${detailEvent.id}` ? 'Copied!' : 'Copy Event'}
                </button>
              )}
              <button className="btn btn-outline" onClick={closeDetail}>Close</button>
            </div>
          </div>
        </div>
      )}

      {markOkModal && (
        <dialog ref={markDialog} className="modal-overlay mark-ok-overlay" aria-labelledby="mark-ok-title"
          onCancel={e => { e.preventDefault(); closeMarkOk(); }}
          onMouseDown={e => { markBackdrop.current = e.target === e.currentTarget; }}
          onClick={e => { if (markBackdrop.current && e.target === e.currentTarget) closeMarkOk(); }}>
          <div className="modal-content mark-ok-modal" onClick={(ev) => ev.stopPropagation()}>
            <h3 id="mark-ok-title">{policyEnabled ? 'Create event rule' : 'Mark as Normal Behavior'}</h3>
            <p id="mark-ok-scope" className="mark-ok-description" style={{ overflowWrap: 'anywhere' }}>
              {policyEnabled ? 'Choose how to handle matches on ' : 'Exclude matches from AI scoring and analysis on '}
              <strong>{system.name}</strong>. Matching ignores case and the separate <strong>severity</strong> field.
              Even a critical event with the same text can match.
              {excludes && ' Turning the rule off will not score events already skipped.'}
            </p>

            {policyEnabled && <div className="attention-edit">
              <HandlingFields draft={policyDraftValue} setDraft={setPolicyDraft} excluding={excludes}
                pending={markOkLoading || !!markOkSuccess || policyUnknown} />
            </div>}

            <div className="mark-ok-original">
              <label>Original message · <EventSeverity value={markOkModal.severity} /></label>
              <pre className="mark-ok-message">{markOkModal.message}</pre>
            </div>

            {markOkLoading && !markOkPreview && (
              <div className="settings-loading" role="status"><div className="spinner" /> Generating pattern…</div>
            )}

            {markOkPreview && (
              <div className="mark-ok-pattern-section">
                <label htmlFor="mark-ok-pattern-input">
                  Message pattern (regex):
                </label>
                <textarea
                  id="mark-ok-pattern-input"
                  className="mark-ok-pattern-input"
                  aria-describedby="mark-ok-scope mark-ok-match"
                  value={markOkPattern}
                  onChange={(ev) => setMarkOkPattern(ev.target.value)}
                  rows={3}
                  disabled={markOkLoading || !!markOkSuccess}
                />

                <div className="mark-ok-filter-row">
                  <div className="mark-ok-filter-field">
                    <label htmlFor="mark-ok-host-input">Host pattern (regex, empty = any):</label>
                    <input
                      id="mark-ok-host-input"
                      type="text"
                      className="mark-ok-filter-input"
                      value={markOkHostPattern}
                      onChange={(ev) => setMarkOkHostPattern(ev.target.value)}
                      disabled={markOkLoading || !!markOkSuccess}
                      placeholder="e.g. ^myserver$"
                    />
                  </div>
                  <div className="mark-ok-filter-field">
                    <label htmlFor="mark-ok-program-input">Program pattern (regex, empty = any):</label>
                    <input
                      id="mark-ok-program-input"
                      type="text"
                      className="mark-ok-filter-input"
                      value={markOkProgramPattern}
                      onChange={(ev) => setMarkOkProgramPattern(ev.target.value)}
                      disabled={markOkLoading || !!markOkSuccess}
                      placeholder="e.g. ^postgres$"
                    />
                  </div>
                </div>

                <p id="mark-ok-match" className="mark-ok-hint" role="status">
                  <span style={{ color: draftCheck.invalid || draftCheck.unsafe || draftCheck.mismatch ? 'var(--yellow)' : undefined }}>
                    {checkLabel(draftCheck)}
                  </span><br />
                  {isLiteralRule(markOkPattern) ? (draftBlocked ? 'Literal message' : 'Exact message') : (
                    <strong style={{ color: 'var(--yellow)' }}>Regex may match other messages{excludes && ' and hide failures'}</strong>
                  )} · {!markOkHostPattern.trim() ? 'All hosts' : isLiteralRule(markOkHostPattern) ? (draftBlocked ? 'Literal host' : 'Exact host') : 'Host regex'} ·{' '}
                  {!markOkProgramPattern.trim() ? 'All programs' : isLiteralRule(markOkProgramPattern) ? (draftBlocked ? 'Literal program' : 'Exact program') : 'Program regex'}
                </p>
                {!markOkLoading && !markOkSuccess && canMarkOk && (
                  <RuleImpact errorCount={impactErrors}
                    context={[query, markOkModal.eventId, system.event_source, revision]}
                    scope={system.name} sessionCurrent={sessionCurrent} onAuthError={onAuthError}
                    disabled={!!draftCheck.pending || !!draftCheck.invalid}
                    mask={{
                      system_id: system.id, pattern: markOkPattern,
                      host_pattern: markOkHostPattern.trim() ? markOkHostPattern : null,
                      program_pattern: markOkProgramPattern.trim() ? markOkProgramPattern : null,
                    }}
                  />
                )}
                <details className="mark-ok-regex-ref">
                  <summary>Regex quick reference</summary>
                  <table className="regex-ref-table">
                    <tbody>
                      <tr><td><code>{'.*'}</code></td><td>zero or more characters</td></tr>
                      <tr><td><code>{'.+'}</code></td><td>one or more characters</td></tr>
                      <tr><td><code>{'[^ ]+'}</code></td><td>one or more characters except spaces</td></tr>
                      <tr><td><code>{'[0-9]+'}</code></td><td>one or more digits</td></tr>
                      <tr><td><code>{'[0-9a-f]+'}</code></td><td>hex value</td></tr>
                      <tr><td><code>{'[a-zA-Z]+'}</code></td><td>one or more letters</td></tr>
                      <tr><td><code>{'\\.'}</code></td><td>literal dot (unescaped <code>.</code> = any character)</td></tr>
                      <tr><td><code>{'^...$'}</code></td><td>anchors: match entire string from start to end</td></tr>
                      <tr><td><code>{'(a|b)'}</code></td><td>either "a" or "b"</td></tr>
                      <tr><td><code>{'?'}</code></td><td>previous element is optional</td></tr>
                    </tbody>
                  </table>
                  <p className="mark-ok-hint" style={{ marginTop: '0.3rem' }}>
                    New suggestions keep the full message, including numbers, IPs and IDs.
                    Editing a regex can widen its scope. Existing rules stay unchanged.
                    For a line break use <code>{'\\n'}</code>. A dot can match line breaks in PostgreSQL but skip them in this view.
                  </p>
                </details>
              </div>
            )}

            {markOkError && <div className="error-msg" role="alert">{markOkError}</div>}
            {markOkSuccess && <div className="success-msg" role="status">{markOkSuccess}</div>}

            <div className="mark-ok-actions">
              <button
                className="btn btn-outline"
                onClick={closeMarkOk}
                disabled={markOkLoading && !!markOkPreview}
              >
                {markOkSuccess ? 'Close' : 'Cancel'}
              </button>
              <button
                className="btn btn-primary"
                onClick={handleMarkOkConfirm}
                disabled={draftBlocked || policyBlocked || scoreBlocked || markOkLoading || !markOkPreview || !markOkPattern.trim() || !!markOkSuccess}
              >
                {markOkLoading && markOkPreview ? 'Saving…' : !policyEnabled ? 'Confirm — Mark as Normal'
                  : excludes ? 'Confirm exclusion' : 'Create rule'}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </div>
  );
}

/** Safely format a date as DD-MM-YYYY HH:MM:SS (EU format). */
function safeDate(ts: string): string {
  try {
    const d = new Date(ts);
    if (isNaN(d.getTime())) return ts;
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    const seconds = String(d.getSeconds()).padStart(2, '0');
    return `${day}-${month}-${year} ${hours}:${minutes}:${seconds}`;
  } catch {
    return ts;
  }
}

/** Score colour matching ScoreBar's logic. */
function scoreColorFromValue(value: number): string {
  if (value >= 0.75) return 'var(--red)';
  if (value >= 0.5) return 'var(--orange)';
  if (value >= 0.25) return 'var(--yellow)';
  return 'var(--green)';
}
