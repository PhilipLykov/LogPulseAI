const BASE_URL = import.meta.env.VITE_API_URL ?? 'http://localhost:3000';

// ── Session / Auth token management ──────────────────────────

// A multi-step action may outlive its screen or a logout in this or another tab.
// Keep only a predicate in React. Never continue using a replacement login.
let logoutRevision = 0;
export function captureSession(owner = getStoredUser()?.id) {
  const token = getStoredApiKey();
  const revision = logoutRevision;
  return () => !!token && revision === logoutRevision && getStoredApiKey() === token && getStoredUser()?.id === owner;
}

function getSessionToken(): string {
  return localStorage.getItem('sessionToken') ?? '';
}

export function setSessionToken(token: string): void {
  localStorage.setItem('sessionToken', token);
}

export function clearSession(): void {
  localStorage.removeItem('sessionToken');
  localStorage.removeItem('currentUser');
  // Also clear legacy API key if present
  localStorage.removeItem('apiKey');
}

export function getStoredApiKey(): string {
  // Backward compat: check for session token first, then legacy API key
  return getSessionToken() || (localStorage.getItem('apiKey') ?? '');
}

export function setApiKey(key: string): void {
  // Now stores as session token
  setSessionToken(key);
}

/** Current user info stored in localStorage for quick access. */
export interface CurrentUser {
  id: string;
  username: string;
  display_name: string | null;
  email: string | null;
  role: string;
  must_change_password: boolean;
  permissions: string[];
}

export function getStoredUser(): CurrentUser | null {
  try {
    const raw = localStorage.getItem('currentUser');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setStoredUser(user: CurrentUser): void {
  localStorage.setItem('currentUser', JSON.stringify(user));
}

export class ApiResponseError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getSessionToken();
  const headers: Record<string, string> = {
    ...(init?.headers as Record<string, string>),
  };

  // Use Bearer token for session auth, X-API-Key for legacy
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  // Only set Content-Type when there is actually a body to send.
  if (init?.body) {
    headers['Content-Type'] = 'application/json';
  }

  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      ...init,
      headers,
    });
  } catch {
    throw new Error('Network error — check your connection and try again.');
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new ApiResponseError(body?.error ?? `API ${res.status}`, res.status,
      typeof body?.code === 'string' ? body.code : undefined);
  }

  // Handle 204 No Content (e.g., DELETE responses)
  if (res.status === 204 || res.headers.get('content-length') === '0') {
    return undefined as unknown as T;
  }

  return res.json() as Promise<T>;
}

// ── Authentication API ───────────────────────────────────────

export interface LoginResponse {
  token: string;
  expires_at: string;
  user: CurrentUser;
}

export async function login(username: string, password: string): Promise<LoginResponse> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
  } catch {
    throw new Error('Network error — check your connection and try again.');
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error ?? `Login failed (${res.status})`);
  }

  return res.json();
}

export async function logout(): Promise<void> {
  ++logoutRevision;
  // Invalidate previous requests first. A login in another tab can replace
  // the token while this POST is pending, including for the same user.
  const stillLoggingOut = captureSession();
  try {
    await apiFetch('/api/v1/auth/logout', { method: 'POST' });
  } catch {
    // Ignore errors — we're logging out anyway
  }
  if (stillLoggingOut()) clearSession();
}

export async function fetchCurrentUser(): Promise<{ user?: CurrentUser; api_key?: { id: string; name: string; scope: string; permissions: string[] } }> {
  return apiFetch('/api/v1/auth/me');
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<{ message: string }> {
  return apiFetch('/api/v1/auth/change-password', {
    method: 'PUT',
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
  });
}

// ── User Management API ──────────────────────────────────────

export interface UserInfo {
  id: string;
  username: string;
  display_name: string | null;
  email: string | null;
  role: string;
  is_active: boolean;
  must_change_password: boolean;
  last_login_at: string | null;
  failed_login_count: number;
  locked_until: string | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
}

export async function fetchUsers(): Promise<UserInfo[]> {
  return apiFetch('/api/v1/users');
}

export async function createUser(data: {
  username: string;
  password: string;
  display_name?: string;
  email?: string;
  role?: string;
  must_change_password?: boolean;
}): Promise<UserInfo> {
  return apiFetch('/api/v1/users', { method: 'POST', body: JSON.stringify(data) });
}

export async function updateUser(id: string, data: {
  display_name?: string;
  email?: string;
  role?: string;
}): Promise<UserInfo> {
  return apiFetch(`/api/v1/users/${id}`, { method: 'PUT', body: JSON.stringify(data) });
}

export async function resetUserPassword(id: string, newPassword: string): Promise<{ message: string }> {
  return apiFetch(`/api/v1/users/${id}/reset-password`, { method: 'PUT', body: JSON.stringify({ new_password: newPassword }) });
}

export async function toggleUserActive(id: string): Promise<UserInfo> {
  return apiFetch(`/api/v1/users/${id}/toggle-active`, { method: 'PUT' });
}

export async function deleteUser(id: string): Promise<void> {
  return apiFetch(`/api/v1/users/${id}`, { method: 'DELETE' });
}

// ── Role Management API ─────────────────────────────────────

export interface RoleInfo {
  name: string;
  display_name: string;
  description: string;
  is_system: boolean;
  permissions: string[];
  created_at: string;
  updated_at: string;
}

export interface PermissionInfo {
  permission: string;
  label: string;
  category: string;
}

export async function fetchRoles(): Promise<RoleInfo[]> {
  return apiFetch('/api/v1/roles');
}

export async function fetchAllPermissions(): Promise<PermissionInfo[]> {
  return apiFetch('/api/v1/roles/permissions');
}

export async function createRole(data: {
  name: string;
  display_name: string;
  description?: string;
  permissions?: string[];
}): Promise<RoleInfo> {
  return apiFetch('/api/v1/roles', { method: 'POST', body: JSON.stringify(data) });
}

export async function updateRole(name: string, data: {
  display_name?: string;
  description?: string;
  permissions?: string[];
}): Promise<RoleInfo> {
  return apiFetch(`/api/v1/roles/${name}`, { method: 'PUT', body: JSON.stringify(data) });
}

export async function deleteRole(name: string): Promise<void> {
  return apiFetch(`/api/v1/roles/${name}`, { method: 'DELETE' });
}

// ── API Key Management API ───────────────────────────────────

export interface ApiKeyInfo {
  id: string;
  name: string;
  scope: string;
  description: string | null;
  created_by: string | null;
  created_by_username: string | null;
  expires_at: string | null;
  last_used_at: string | null;
  is_active: boolean;
  created_at: string;
}

export interface CreateApiKeyResponse {
  id: string;
  name: string;
  scope: string;
  plain_key: string;
  description: string | null;
  expires_at: string | null;
  created_at: string;
  message: string;
}

export async function fetchApiKeys(): Promise<ApiKeyInfo[]> {
  return apiFetch('/api/v1/api-keys');
}

export async function createApiKey(data: {
  name: string;
  scope: string;
  description?: string;
  expires_at?: string;
}): Promise<CreateApiKeyResponse> {
  return apiFetch('/api/v1/api-keys', { method: 'POST', body: JSON.stringify(data) });
}

export async function updateApiKey(id: string, data: {
  name?: string;
  scope?: string;
  description?: string;
  expires_at?: string | null;
  is_active?: boolean;
}): Promise<ApiKeyInfo> {
  return apiFetch(`/api/v1/api-keys/${id}`, { method: 'PUT', body: JSON.stringify(data) });
}

export async function revokeApiKey(id: string): Promise<{ message: string }> {
  return apiFetch(`/api/v1/api-keys/${id}`, { method: 'DELETE' });
}

// ── Audit Log API ────────────────────────────────────────────

export interface AuditLogEntry {
  id: string;
  at: string;
  actor: string | null;
  /** Human-readable username (from users table JOIN). */
  username: string | null;
  /** Display name (from users table JOIN). */
  display_name: string | null;
  user_id: string | null;
  session_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
}

export interface AuditLogResponse {
  items: AuditLogEntry[];
  page: number;
  limit: number;
  total: number;
  total_pages: number;
}

export async function fetchAuditLog(params?: {
  page?: number;
  limit?: number;
  action?: string;
  resource_type?: string;
  actor?: string;
  user_id?: string;
  from?: string;
  to?: string;
  search?: string;
}): Promise<AuditLogResponse> {
  const qs = new URLSearchParams();
  if (params?.page !== undefined) qs.set('page', String(params.page));
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.action) qs.set('action', params.action);
  if (params?.resource_type) qs.set('resource_type', params.resource_type);
  if (params?.actor) qs.set('actor', params.actor);
  if (params?.user_id) qs.set('user_id', params.user_id);
  if (params?.from) qs.set('from', params.from);
  if (params?.to) qs.set('to', params.to);
  if (params?.search) qs.set('search', params.search);
  return apiFetch(`/api/v1/audit-log?${qs}`);
}

export async function fetchAuditLogActions(): Promise<{ actions: string[]; resource_types: string[]; actors: string[] }> {
  return apiFetch('/api/v1/audit-log/actions');
}

export function getAuditExportUrl(params?: { format?: string; from?: string; to?: string }): string {
  const qs = new URLSearchParams();
  if (params?.format) qs.set('format', params.format);
  if (params?.from) qs.set('from', params.from);
  if (params?.to) qs.set('to', params.to);
  return `${BASE_URL}/api/v1/audit-log/export?${qs}`;
}

// ── Types ────────────────────────────────────────────────────

type ImpactFields = {
  version: 1;
  base: number;
  floor: number;
  /** Criterion evidence counts observations. It has no failure denominator. */
  failures: number;
  subjects: number;
  instants: number;
  span_seconds: number;
  reason: string;
};

export type ServiceImpact = ImpactFields & (
  | { kind: 'operation' | 'fleet'; successes: number; rate: number | null }
  | { kind: 'criterion'; axis: number; basis: 'objects' | 'emitters' | 'pattern'; successes: 0; rate: null }
);

/** Keep the stored assessment and its explanation linked when changing
 * windows or reading a response during a rolling upgrade. */
export function impactForScore(slug: string, score?: SystemScoreInfo): ServiceImpact | undefined {
  const data = score?.impact;
  if (!score || score.meta == null || !data || data.version !== 1 ||
      !Number.isFinite(data.floor) || !Number.isFinite(data.base) || data.floor <= data.base || data.base < 0 || data.floor > 1 ||
      Math.fround(data.floor) !== Math.fround(score.effective) || typeof data.reason !== 'string' || data.reason.length > 256 ||
      !Number.isFinite(data.span_seconds) || data.span_seconds < 0 ||
      ![data.failures,data.successes,data.subjects,data.instants].every(n => Number.isSafeInteger(n) && n >= 0)) return;
  if (data.kind === 'criterion') {
    if (data.axis < 1 || data.axis > 5 || !CRITERIA.some(c => c.id === data.axis && c.slug === slug) ||
        ![.65,.70,.75].includes(data.floor) || !['objects','emitters','pattern'].includes(data.basis) ||
        (data.basis === 'pattern' ? data.subjects !== 1 : data.subjects < 1) || data.rate !== null || data.successes !== 0) return;
    return data;
  }
  if (slug === 'operational_risk' && (data.kind === 'operation' || data.kind === 'fleet') &&
      (data.rate === null || (Number.isFinite(data.rate) && data.rate >= 0 && data.rate <= 1))) return data;
}

export interface SystemScoreInfo {
  impact?: ServiceImpact;
  effective: number;
  meta: number | null;
  max_event: number;
}

/** Counts of open (unhandled) findings by severity for the dashboard overview. */
export interface ActiveFindingsCounts {
  /** Subset created by the exact latest scheduled window. Repeats keep their original owner. */
  opened_in_window?: number;
  total: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

export interface DashboardSystem {
  id: string;
  event_source?: string;
  /** Snapshot periods are also available to operators without AI settings access. */
  score_display_window_days?: number;
  reeval_window_days?: number;
  name: string;
  description: string;
  source_count: number;
  event_count: number;
  latest_window: { id: string; from: string; to: string } | null;
  scores: Record<string, SystemScoreInfo>;
  score_status: 'ready' | 'provisional' | 'pending' | 'no_data';
  /** Active event maxima became available after an empty scheduled report. */
  event_only?: boolean;
  peak_scores: Record<string, SystemScoreInfo & { window_id: string; from: string; to: string }>;
  /** Open findings by evidence state, plus recovered findings in closed history. */
  finding_states?: {
    active: number;
    unconfirmed: number;
    archived: number;
    recovered: number;
    active_high: number;
  };
  /** Operator backlog including findings with no recent evidence. */
  active_findings?: ActiveFindingsCounts;
  updated_at: string;
}

export interface MonitoredSystem {
  version?: string;
  id: string;
  name: string;
  description: string;
  retention_days: number | null;
  tz_offset_minutes?: number | null;
  tz_name?: string | null;
  event_source?: 'postgresql' | 'elasticsearch';
  es_config?: Record<string, unknown> | null;
  es_connection_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface LogSource {
  version: string;
  id: string;
  system_id: string;
  label: string;
  description?: string | null;
  selector: Record<string, string> | Record<string, string>[];
  priority: number;
  parse_profile?: string | null;
  created_at: string;
  updated_at: string;
}

export interface LogEvent {
  id: string;
  system_id: string;
  system_name?: string;
  log_source_id: string;
  timestamp: string;
  received_at?: string;
  message: string;
  severity?: string;
  host?: string;
  source_ip?: string;
  service?: string;
  program?: string;
  facility?: string;
  trace_id?: string;
  span_id?: string;
  external_id?: string;
  raw?: Record<string, unknown> | string;
  acknowledged_at?: string | null;
}

export interface MetaResult {
  id: string;
  window_id: string;
  meta_scores: Record<string, number>;
  analysis_confidence?: number | null;
  summary: string;
  findings: string[];
  recommended_action?: string;
  key_event_ids?: string[] | null;
  created_at?: string;
}

// ── Findings (persistent, per-system) ────────────────────────

export interface ResolutionEvidence {
  text: string;
  event_ids: string[];
  corroborating_event_ids?: string[];
}

export type FindingState = 'active' | 'unconfirmed' | 'archived' | 'recovered';
export interface Finding {
  lifecycle?: {
    state: FindingState;
    reason: string;
    observed_at: string | null;
    checked_at: string | null;
    event_ids: string[];
  };
  opened_window_id?: string | null;
  opened_window_end?: string | null;
  id: string;
  system_id: string;
  meta_result_id: string;
  text: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  criterion_slug: string | null;
  confidence: number | null;
  mitre_techniques: string[] | null;
  status: 'open' | 'acknowledged' | 'resolved';
  acknowledged_at: string | null;
  acknowledged_by: string | null;
  resolved_at: string | null;
  resolved_by_meta_id: string | null;
  created_at: string;
  // Lifecycle fields (from migration 015)
  last_seen_at: string | null;
  occurrence_count: number;
  original_severity: string | null;
  consecutive_misses: number;
  // Lifecycle fields (from migration 022)
  resolution_evidence: string | ResolutionEvidence | null;
  /** @deprecated Flapping eliminated by design — resolved findings are never reopened. Kept for backward compat. */
  reopen_count: number;
  /** @deprecated Flapping eliminated by design — resolved findings are never reopened. Kept for backward compat. */
  is_flapping: boolean;
  /** IDs of source events that contributed to this finding (from migration 024). */
  key_event_ids: string[] | null;
}

export async function fetchFindings(
  systemId: string,
  opts?: { status?: 'open' | 'acknowledged' | 'resolved' | 'active'; limit?: number },
): Promise<Finding[]> {
  const params = new URLSearchParams();
  if (opts?.status) params.set('status', opts.status);
  if (opts?.limit) params.set('limit', String(opts.limit));
  return apiFetch(`/api/v1/systems/${systemId}/findings?${params}`);
}

export async function acknowledgeFinding(findingId: string): Promise<Finding> {
  return apiFetch(`/api/v1/findings/${findingId}/acknowledge`, { method: 'PUT' });
}

export async function reopenFinding(findingId: string): Promise<Finding> {
  return apiFetch(`/api/v1/findings/${findingId}/reopen`, { method: 'PUT' });
}

// ── Dashboard API calls ──────────────────────────────────────

export async function fetchDashboardSystems(): Promise<DashboardSystem[]> {
  return apiFetch('/api/v1/dashboard/systems');
}

export interface ReEvaluateResponse {
  jobId?: string;
  window_from?: string;
  window_to?: string;
  summary?: string;
  status: 'processing' | 'done' | 'error';
  message?: string;
  window_id?: string | null;
  event_count?: number;
  unassessed_count?: number;
  scores?: Record<string, { effective: number; meta: number; max_event: number }>;
  error?: string;
  elapsed_seconds?: number;
}

// Both endpoints only return a receipt or a status. Limit the HTTP wait,
// never the analysis itself. useManualReport recovers an uncertain start
// with a read-only receipt lookup and retries interrupted status reads.
async function reportRequest(path: string, init?: RequestInit): Promise<ReEvaluateResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    return await apiFetch<ReEvaluateResponse>(path, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function reEvaluateSystem(systemId: string, requestId: string, expectedDays?: number): Promise<ReEvaluateResponse> {
  return reportRequest(`/api/v1/systems/${systemId}/re-evaluate`, {
    method: 'POST', body: JSON.stringify({request_id: requestId, expected_days: expectedDays}),
  });
}

export async function checkReEvaluateStatus(systemId: string, jobId: string): Promise<ReEvaluateResponse> {
  return reportRequest(`/api/v1/systems/${systemId}/re-evaluate-status/${encodeURIComponent(jobId)}`);
}

export interface RecalculateScoresResponse {
  ok: boolean;
  /** Older servers can report queued before committing the update. */
  recalc_status?: 'queued' | 'done';
  updated_rows?: number;
  skipped_windows?: boolean;
}

export async function recalculateScores(systemId: string): Promise<RecalculateScoresResponse> {
  return apiFetch(`/api/v1/systems/${systemId}/recalculate-scores`, { method: 'POST' });
}

export interface SystemEventsOpts {
  from?: string;
  to?: string;
  limit?: number;
  severity?: string[];
  host?: string[];
  program?: string[];
  service?: string[];
  facility?: string[];
  event_ids?: string[];
}

export async function fetchSystemEvents(
  systemId: string,
  opts?: SystemEventsOpts,
): Promise<LogEvent[]> {
  const params = new URLSearchParams();
  if (opts?.from) params.set('from', opts.from);
  if (opts?.to) params.set('to', opts.to);
  if (opts?.limit) params.set('limit', String(opts.limit));
  // Multi-value filters sent as comma-separated strings
  if (opts?.severity?.length) params.set('severity', opts.severity.join(','));
  if (opts?.host?.length) params.set('host', opts.host.join(','));
  if (opts?.program?.length) params.set('program', opts.program.join(','));
  if (opts?.service?.length) params.set('service', opts.service.join(','));
  if (opts?.facility?.length) params.set('facility', opts.facility.join(','));
  if (opts?.event_ids !== undefined) {
    if (!opts.event_ids.length || opts.event_ids.some(id => typeof id !== 'string' || !/^[0-9a-zA-Z_-]{1,128}$/.test(id))) {
      throw new Error('Invalid event reference.');
    }
    params.set('event_ids', opts.event_ids.join(','));
  }
  return apiFetch(`/api/v1/systems/${systemId}/events?${params}`);
}

export interface ReportEvidence {
  system_id: string;
  window_id: string;
  total: number;
  events: Array<Pick<LogEvent, 'id' | 'system_id' | 'timestamp' | 'message' | 'severity' | 'host' | 'program'>>;
}

export function fetchReportEvidence(systemId: string, windowId: string, signal: AbortSignal): Promise<ReportEvidence> {
  return apiFetch(`/api/v1/systems/${encodeURIComponent(systemId)}/meta/evidence?window_id=${encodeURIComponent(windowId)}`, { signal });
}

// Only for an explicit resolution proof lookup. The resolving analysis may
// belong to an older window than the one currently selected in the panel.
export function fetchResolutionWindows(systemId: string, resolvedAt: string): Promise<Array<{
  id: string; system_id: string; trigger: string; from_ts: string; to_ts: string;
}>> {
  const params = new URLSearchParams({ system_id: systemId, to: resolvedAt, limit: '100' });
  return apiFetch(`/api/v1/windows?${params}`);
}

export async function fetchSystemMeta(
  systemId: string,
  windowId?: string,
): Promise<MetaResult> {
  const params = windowId ? `?window_id=${windowId}` : '';
  return apiFetch(`/api/v1/systems/${systemId}/meta${params}`);
}

// ── Systems CRUD ─────────────────────────────────────────────

export async function fetchSystems(): Promise<MonitoredSystem[]> {
  return apiFetch('/api/v1/systems');
}

export async function createSystem(data: {
  name: string;
  description?: string;
  retention_days?: number | null;
  tz_offset_minutes?: number | null;
  tz_name?: string | null;
  event_source?: string;
  es_connection_id?: string | null;
  es_config?: Record<string, unknown> | null;
}): Promise<MonitoredSystem> {
  return apiFetch('/api/v1/systems', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateSystem(
  id: string,
  data: {
    expected_version?: string;
    name?: string;
    description?: string;
    retention_days?: number | null;
    tz_offset_minutes?: number | null;
    tz_name?: string | null;
    event_source?: string;
    es_connection_id?: string | null;
    es_config?: Record<string, unknown> | null;
  },
): Promise<MonitoredSystem> {
  return apiFetch(`/api/v1/systems/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function deleteSystem(id: string, version?: string): Promise<void> {
  const check = version === undefined ? '' : `?expected_version=${encodeURIComponent(version)}`;
  return apiFetch(`/api/v1/systems/${id}${check}`, { method: 'DELETE' });
}

export interface TimezoneDetectionResult {
  detected: boolean;
  reason?: string;
  offset_minutes?: number;
  offset_label?: string;
  suggested_tz_name?: string | null;
  sample_count?: number;
  span_hours?: number;
  median_drift_minutes?: number;
  iqr_minutes?: number;
  current_tz_name?: string | null;
  current_tz_offset?: number | null;
}

export async function detectTimezone(systemId: string): Promise<TimezoneDetectionResult> {
  return apiFetch(`/api/v1/systems/${systemId}/detect-timezone`);
}

// ── Log Sources CRUD ─────────────────────────────────────────

export interface ParseProfileSummary {
  id: string;
  label: string;
  description: string;
  category: 'database' | 'webserver' | 'network' | 'system' | 'security' | 'messaging' | 'general';
  multiline_mode: 'none' | 'indent_only' | 'timestamp_head';
  multiline_start_pattern?: string;
  extracted_fields: string[];
  under_the_hood: string[];
  result_changes: string[];
}

export async function fetchParseProfiles(): Promise<ParseProfileSummary[]> {
  return apiFetch('/api/v1/parse-profiles');
}

export async function fetchSources(systemId?: string): Promise<LogSource[]> {
  const params = systemId ? `?system_id=${systemId}` : '';
  return apiFetch(`/api/v1/sources${params}`);
}

export async function createSource(data: {
  request_id: string;
  system_id: string;
  label: string;
  description?: string | null;
  selector: Record<string, string> | Record<string, string>[];
  priority?: number;
  parse_profile?: string | null;
}): Promise<LogSource> {
  return apiFetch('/api/v1/sources', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateSource(
  id: string,
  data: {
    expected_version: string;
    label?: string;
    description?: string | null;
    selector?: Record<string, string> | Record<string, string>[];
    priority?: number;
    parse_profile?: string | null;
  },
): Promise<LogSource> {
  return apiFetch(`/api/v1/sources/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function deleteSource(id: string, version?: string): Promise<void> {
  const check = version === undefined ? '' : `?expected_version=${encodeURIComponent(version)}`;
  return apiFetch(`/api/v1/sources/${id}${check}`, { method: 'DELETE' });
}

// ── AI Configuration ─────────────────────────────────────────

export interface AiProviderHealth {
  state: 'ok' | 'paused';
  reason: 'quota' | 'rate_limit' | 'auth' | 'timeout' | 'transient' | 'unknown' | null;
  message: string;
  pause_until: string | null;
  last_error_at: string | null;
  consecutive_failures: number;
  recovered_at: string | null;
}

export interface ReasoningEffortOption {
  value: string;
  label: string;
  hint: string;
}

export interface ModelProfile {
  id: string;
  label: string;
  model: string;
  scoring_model: string;
  meta_model: string;
  rag_model: string;
}

export interface ModelPricing {
  input: number;
  cachedInput?: number;
  output: number;
  long?: { input: number; cachedInput: number; output: number };
}

export interface AiConfigResponse {
  model_pricing?: Record<string, ModelPricing>;
  model_profiles?: ModelProfile[];
  recommended_profile?: string;
  model: string;
  base_url: string;
  reasoning_effort: string;
  reasoning_effort_applied: boolean;
  reasoning_effort_options: ReasoningEffortOption[];
  api_key_set: boolean;
  api_key_hint: string;
  api_key_source: 'database' | 'environment' | 'none';
  provider_health?: AiProviderHealth;
}

export async function fetchAiConfig(): Promise<AiConfigResponse> {
  return apiFetch('/api/v1/ai-config');
}

/** Profile changes always use the saved connection. Never send form values or credentials here. */
export async function applyModelProfile(profile: string): Promise<{ ok: true }> {
  return apiFetch('/api/v1/ai-config/profile', {
    method: 'POST',
    body: JSON.stringify({ profile }),
  });
}

export async function updateAiConfig(data: {
  model?: string;
  base_url?: string;
  api_key?: string;
  reasoning_effort?: string;
}): Promise<AiConfigResponse> {
  return apiFetch('/api/v1/ai-config', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function resumeAiProvider(): Promise<{
  provider_health: AiProviderHealth;
  cleared_templates: number;
  events_reopened?: number;
  es_events_reopened?: number;
  windows_reopened?: number;
  repair_skipped?: boolean;
}> {
  return apiFetch('/api/v1/ai-config/resume-provider', { method: 'POST' });
}

// ── AI System Prompts ────────────────────────────────────────

export interface AiPromptsResponse {
  scoring_system_prompt: string | null;
  meta_system_prompt: string | null;
  rag_system_prompt: string | null;
  scoring_is_custom: boolean;
  meta_is_custom: boolean;
  rag_is_custom: boolean;
  default_scoring_system_prompt: string;
  default_meta_system_prompt: string;
  default_rag_system_prompt: string;
}

export async function fetchAiPrompts(): Promise<AiPromptsResponse> {
  return apiFetch('/api/v1/ai-prompts');
}

export async function updateAiPrompts(data: {
  scoring_system_prompt?: string | null;
  meta_system_prompt?: string | null;
  rag_system_prompt?: string | null;
}): Promise<AiPromptsResponse> {
  return apiFetch('/api/v1/ai-prompts', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

// ── Per-Criterion Scoring Guidelines ─────────────────────────

export interface CriterionGuidelineInfo {
  current: string;
  default_value: string;
  is_custom: boolean;
}

export interface CriterionGuidelinesResponse {
  guidelines: Record<string, CriterionGuidelineInfo>;
  assembled_prompt_preview: string;
}

export async function fetchCriterionGuidelines(): Promise<CriterionGuidelinesResponse> {
  return apiFetch('/api/v1/ai-prompts/criterion-guidelines');
}

export async function updateCriterionGuidelines(
  data: Record<string, string | null>,
): Promise<CriterionGuidelinesResponse> {
  return apiFetch('/api/v1/ai-prompts/criterion-guidelines', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

// ── Notification Channels ────────────────────────────────────

export type ChannelType = 'webhook' | 'pushover' | 'ntfy' | 'gotify' | 'telegram';

export interface NotificationChannel {
  id: string;
  type: ChannelType;
  name: string;
  config: Record<string, unknown>;
  enabled: boolean;
  scope: string;
  created_at: string;
  updated_at: string;
}

export async function fetchNotificationChannels(): Promise<NotificationChannel[]> {
  return apiFetch('/api/v1/notification-channels');
}

export async function createNotificationChannel(data: {
  type: ChannelType;
  name: string;
  config: Record<string, unknown>;
  enabled?: boolean;
}): Promise<NotificationChannel> {
  return apiFetch('/api/v1/notification-channels', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateNotificationChannel(
  id: string,
  data: {
    name?: string;
    config?: Record<string, unknown>;
    enabled?: boolean;
  },
): Promise<NotificationChannel> {
  return apiFetch(`/api/v1/notification-channels/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function deleteNotificationChannel(id: string): Promise<void> {
  return apiFetch(`/api/v1/notification-channels/${id}`, { method: 'DELETE' });
}

export async function testNotificationChannel(id: string): Promise<{ status: string; message: string }> {
  return apiFetch(`/api/v1/notification-channels/${id}/test`, { method: 'POST' });
}

// ── Scheduled Reports ─────────────────────────────────────────

export interface ScheduledReportFilters {
  system_ids?: string[];
  lookback_hours?: number;
}

export interface ScheduledReport {
  id: string;
  name: string;
  channel_id: string | null;
  channel_name?: string | null;
  schedule: string;
  report_type: 'summary' | 'json' | 'csv';
  filters: ScheduledReportFilters | null;
  last_run_at: string | null;
  next_run_at: string | null;
  enabled: boolean;
  created_at: string;
}

export async function fetchScheduledReports(): Promise<ScheduledReport[]> {
  return apiFetch('/api/v1/scheduled-reports');
}

export async function createScheduledReport(data: {
  name: string;
  channel_id?: string | null;
  schedule: string;
  report_type?: 'summary' | 'json' | 'csv';
  filters?: ScheduledReportFilters | null;
  enabled?: boolean;
}): Promise<ScheduledReport> {
  return apiFetch('/api/v1/scheduled-reports', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateScheduledReport(
  id: string,
  data: Partial<{
    name: string;
    channel_id: string | null;
    schedule: string;
    report_type: 'summary' | 'json' | 'csv';
    filters: ScheduledReportFilters | null;
    enabled: boolean;
  }>,
): Promise<ScheduledReport> {
  return apiFetch(`/api/v1/scheduled-reports/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function deleteScheduledReport(id: string): Promise<void> {
  return apiFetch(`/api/v1/scheduled-reports/${id}`, { method: 'DELETE' });
}

export async function runScheduledReportNow(id: string): Promise<{ ok: boolean; message: string; report: ScheduledReport }> {
  return apiFetch(`/api/v1/scheduled-reports/${id}/run-now`, { method: 'POST' });
}

// ── Notification Rules ───────────────────────────────────────

export interface NotificationRule {
  id: string;
  channel_id: string;
  trigger_type: string;
  trigger_config: Record<string, unknown>;
  filters: Record<string, unknown> | null;
  throttle_interval_seconds: number | null;
  send_recovery: boolean;
  notify_only_on_state_change: boolean;
  template_title: string | null;
  template_body: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export async function fetchNotificationRules(): Promise<NotificationRule[]> {
  return apiFetch('/api/v1/notification-rules');
}

export async function createNotificationRule(data: {
  channel_id: string;
  trigger_type: string;
  trigger_config: Record<string, unknown>;
  filters?: Record<string, unknown>;
  throttle_interval_seconds?: number;
  send_recovery?: boolean;
  notify_only_on_state_change?: boolean;
  template_title?: string | null;
  template_body?: string | null;
  enabled?: boolean;
}): Promise<NotificationRule> {
  return apiFetch('/api/v1/notification-rules', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateNotificationRule(
  id: string,
  data: Partial<{
    trigger_config: Record<string, unknown>;
    filters: Record<string, unknown> | null;
    throttle_interval_seconds: number | null;
    send_recovery: boolean;
    notify_only_on_state_change: boolean;
    template_title: string | null;
    template_body: string | null;
    enabled: boolean;
  }>,
): Promise<NotificationRule> {
  return apiFetch(`/api/v1/notification-rules/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function deleteNotificationRule(id: string): Promise<void> {
  return apiFetch(`/api/v1/notification-rules/${id}`, { method: 'DELETE' });
}

// ── Alert History ────────────────────────────────────────────

export interface AlertHistoryRecord {
  id: string;
  rule_id: string;
  channel_id: string;
  system_id: string;
  window_id: string | null;
  criterion_id: number | null;
  state: 'firing' | 'resolved';
  severity: string | null;
  created_at: string;
}

export async function fetchAlertHistory(opts?: {
  system_id?: string;
  rule_id?: string;
  state?: string;
  from?: string;
  to?: string;
  limit?: number;
}): Promise<AlertHistoryRecord[]> {
  const params = new URLSearchParams();
  if (opts?.system_id) params.set('system_id', opts.system_id);
  if (opts?.rule_id) params.set('rule_id', opts.rule_id);
  if (opts?.state) params.set('state', opts.state);
  if (opts?.from) params.set('from', opts.from);
  if (opts?.to) params.set('to', opts.to);
  if (opts?.limit) params.set('limit', String(opts.limit));
  return apiFetch(`/api/v1/alerts?${params}`);
}

// ── Silences ─────────────────────────────────────────────────

export interface Silence {
  id: string;
  name: string | null;
  starts_at: string;
  ends_at: string;
  scope: { global?: boolean; system_ids?: string[]; rule_ids?: string[] };
  comment: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export async function fetchSilences(): Promise<Silence[]> {
  return apiFetch('/api/v1/silences');
}

export async function createSilence(data: {
  name?: string;
  starts_at: string;
  ends_at: string;
  scope: { global?: boolean; system_ids?: string[]; rule_ids?: string[] };
  comment?: string;
}): Promise<Silence> {
  return apiFetch('/api/v1/silences', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function deleteSilence(id: string): Promise<void> {
  return apiFetch(`/api/v1/silences/${id}`, { method: 'DELETE' });
}

// ── Event Scores (criterion drill-down) ──────────────────────

export interface EventScoreRecord {
  event_id: string;
  timestamp: string;
  message: string;
  severity: string | null;
  host: string | null;
  source_ip: string | null;
  program: string | null;
  criterion_slug: string;
  criterion_name: string;
  score: number;
  severity_label: string | null;
  reason_codes: string[] | null;
}

export async function fetchEventScores(
  systemId: string,
  opts?: { criterion_id?: number; limit?: number; min_score?: number },
): Promise<EventScoreRecord[]> {
  const params = new URLSearchParams();
  if (opts?.criterion_id) params.set('criterion_id', String(opts.criterion_id));
  if (opts?.limit) params.set('limit', String(opts.limit));
  if (opts?.min_score !== undefined) params.set('min_score', String(opts.min_score));
  return apiFetch(`/api/v1/systems/${systemId}/event-scores?${params}`);
}

/** A grouped row — one entry per unique event pattern (template). */
export interface GroupedEventScoreRecord {
  group_key: string;
  /** ID and time of the event chosen to represent this group, if supplied. */
  event_id?: string;
  timestamp?: string;
  message: string;
  severity: string | null;
  program: string | null;
  criterion_slug: string;
  criterion_name: string;
  score: number;
  severity_label: string | null;
  reason_codes: string[] | null;
  occurrence_count: number;
  first_seen: string;
  last_seen: string;
  hosts: string[];
  source_ips: string[];
  /** Present when acknowledged events are included. */
  acknowledged_count?: number;
  acknowledged?: boolean;
}

export async function fetchGroupedEventScores(
  systemId: string,
  opts?: { window_id?: string; criterion_id?: number; limit?: number; min_score?: number; show_acknowledged?: boolean },
): Promise<GroupedEventScoreRecord[]> {
  const params = new URLSearchParams();
  if (opts?.window_id) params.set('window_id', opts.window_id);
  if (opts?.criterion_id) params.set('criterion_id', String(opts.criterion_id));
  if (opts?.limit) params.set('limit', String(opts.limit));
  if (opts?.min_score !== undefined) params.set('min_score', String(opts.min_score));
  if (opts?.show_acknowledged) params.set('show_acknowledged', 'true');
  return apiFetch(`/api/v1/systems/${systemId}/event-scores/grouped?${params}`);
}

/** Page cursors are opaque and valid only for the same group, criterion and filters. */
export type GroupEventDetail = EventScoreRecord & { group_key?: string; page_cursor?: string };

export async function fetchGroupedEventDetails(
  systemId: string,
  groupKey: string,
  opts?: { window_id?: string; criterion_id?: number; limit?: number; show_acknowledged?: boolean; min_score?: number; after?: string },
): Promise<GroupEventDetail[]> {
  const params = new URLSearchParams();
  if (opts?.after) params.set('after', opts.after);
  if (opts?.window_id) params.set('window_id', opts.window_id);
  if (opts?.show_acknowledged) params.set('show_acknowledged', 'true');
  if (opts?.min_score !== undefined) params.set('min_score', String(opts.min_score));
  if (opts?.criterion_id) params.set('criterion_id', String(opts.criterion_id));
  if (opts?.limit) params.set('limit', String(opts.limit));
  return apiFetch(`/api/v1/systems/${systemId}/event-scores/grouped/${encodeURIComponent(groupKey)}/events?${params}`);
}

// ── Scoring Criteria (static, matches backend CRITERIA) ──────

export const CRITERIA = [
  { id: 1, slug: 'it_security', name: 'IT Security' },
  { id: 2, slug: 'performance_degradation', name: 'Performance Degradation' },
  { id: 3, slug: 'failure_prediction', name: 'Failure Prediction' },
  { id: 4, slug: 'anomaly', name: 'Anomaly / Unusual Patterns' },
  { id: 5, slug: 'compliance_audit', name: 'Compliance / Audit Relevance' },
  { id: 6, slug: 'operational_risk', name: 'Operational Risk / Service Health' },
] as const;

// ── LLM Usage ────────────────────────────────────────────────

export interface LlmUsageRecord {
  id: string;
  run_type: string;
  system_id: string | null;
  system_name: string | null;
  window_id: string | null;
  model: string;
  event_count: number;
  token_input: number;
  token_output: number;
  request_count: number;
  cost_estimate: number | null;
  created_at: string;
}

export interface LlmUsageTotals {
  total_input: number | null;
  total_output: number | null;
  total_requests: number | null;
  total_runs?: number | null;
  total_cost: number | null;
}

export interface LlmUsageResponse {
  records: LlmUsageRecord[];
  totals: LlmUsageTotals;
  current_model: string;
  pricing: { input: number; output: number } | null;
}

export async function fetchLlmUsage(opts?: {
  from?: string;
  to?: string;
  system_id?: string;
}): Promise<LlmUsageResponse> {
  const params = new URLSearchParams();
  if (opts?.from) params.set('from', opts.from);
  if (opts?.to) params.set('to', opts.to);
  if (opts?.system_id) params.set('system_id', opts.system_id);
  return apiFetch(`/api/v1/llm-usage?${params}`);
}

// ── Event Search / Explorer ──────────────────────────────────

export interface SearchEventsParams {
  received_through?: string;
  include_total?: boolean;
  q?: string;
  q_mode?: 'fulltext' | 'contains';
  system_id?: string;
  severity?: string;        // comma-separated
  host?: string;
  source_ip?: string;
  program?: string;
  service?: string;
  trace_id?: string;
  from?: string;
  to?: string;
  sort_by?: string;
  sort_dir?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}

export interface SearchEventsResponse {
  received_through?: string;
  events: LogEvent[];
  total: number | null;
  applied_from?: string;
  page: number;
  limit: number;
  has_more: boolean;
}

export async function searchEvents(params: SearchEventsParams, signal?: AbortSignal): Promise<SearchEventsResponse> {
  const qs = new URLSearchParams();
  if (params.received_through) qs.set('received_through', params.received_through);
  if (params.include_total !== undefined) qs.set('include_total', String(params.include_total));
  if (params.q) qs.set('q', params.q);
  if (params.q_mode) qs.set('q_mode', params.q_mode);
  if (params.system_id) qs.set('system_id', params.system_id);
  if (params.severity) qs.set('severity', params.severity);
  if (params.host) qs.set('host', params.host);
  if (params.source_ip) qs.set('source_ip', params.source_ip);
  if (params.program) qs.set('program', params.program);
  if (params.service) qs.set('service', params.service);
  if (params.trace_id) qs.set('trace_id', params.trace_id);
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  if (params.sort_by) qs.set('sort_by', params.sort_by);
  if (params.sort_dir) qs.set('sort_dir', params.sort_dir);
  if (params.page) qs.set('page', String(params.page));
  if (params.limit) qs.set('limit', String(params.limit));
  return apiFetch(`/api/v1/events/search?${qs}`, { signal });
}

export interface EventFacets {
  severities: string[];
  hosts: string[];
  source_ips: string[];
  programs: string[];
  systems: Array<{ id: string; name: string }>;
}

export async function fetchEventFacets(opts?: {
  system_id?: string;
  days?: number;
}): Promise<EventFacets> {
  const qs = new URLSearchParams();
  if (opts?.system_id) qs.set('system_id', opts.system_id);
  if (opts?.days) qs.set('days', String(opts.days));
  return apiFetch(`/api/v1/events/facets?${qs}`);
}

export interface TraceSystemGroup {
  system_id: string;
  system_name: string;
  events: LogEvent[];
}

export interface TraceEventsResponse {
  value: string;
  field: string;
  window: { from: string; to: string };
  total: number;
  systems: TraceSystemGroup[];
  events: LogEvent[];
}

export async function traceEvents(params: {
  value: string;
  field?: 'trace_id' | 'message' | 'all';
  anchor_time?: string;
  window_hours?: number;
  limit?: number;
}): Promise<TraceEventsResponse> {
  const qs = new URLSearchParams();
  qs.set('value', params.value);
  if (params.field) qs.set('field', params.field);
  if (params.anchor_time) qs.set('anchor_time', params.anchor_time);
  if (params.window_hours) qs.set('window_hours', String(params.window_hours));
  if (params.limit) qs.set('limit', String(params.limit));
  return apiFetch(`/api/v1/events/trace?${qs}`);
}

// ── Ask AI (RAG) ─────────────────────────────────────────────

export interface AskAiParams {
  question: string;
  system_id?: string;
  from?: string;
  to?: string;
}

export interface AskAiResponse {
  answer: string;
  context_used: number;
  /** Absent for legacy servers or if the history write failed. */
  history_id?: string;
  created_at?: string;
}

export async function askAi(params: AskAiParams): Promise<AskAiResponse> {
  return apiFetch('/api/v1/ask', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export interface RagHistoryEntry {
  id: string;
  question: string;
  answer: string;
  system_id: string | null;
  system_name: string | null;
  from_filter: string | null;
  to_filter: string | null;
  context_used: number;
  created_at: string;
}

export async function fetchRagHistory(opts?: {
  system_id?: string;
  limit?: number;
}): Promise<RagHistoryEntry[]> {
  const qs = new URLSearchParams();
  if (opts?.system_id) qs.set('system_id', opts.system_id);
  if (opts?.limit) qs.set('limit', String(opts.limit));
  return apiFetch(`/api/v1/ask/history?${qs}`);
}

export async function clearRagHistory(systemId?: string): Promise<{ deleted: number }> {
  const qs = systemId ? `?system_id=${systemId}` : '';
  return apiFetch(`/api/v1/ask/history${qs}`, { method: 'DELETE' });
}

// ── Event Acknowledgement ────────────────────────────────────

export interface AckEventsParams {
  period_hours?: 1 | 24 | 168;
  system_id?: string;
  from?: string;
  to?: string;
}

export interface AckEventsResponse {
  acknowledged: number;
  message: string;
  recalc_status?: 'queued' | 'completed' | 'pending_scoring' | 'failed';
}

export async function acknowledgeEvents(params: AckEventsParams): Promise<AckEventsResponse> {
  return apiFetch('/api/v1/events/acknowledge', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function unacknowledgeEvents(params: AckEventsParams): Promise<{ unacknowledged: number; pending_scoring?: number; outside_scoring_horizon?: number; recalc_status?: 'queued' | 'completed' | 'pending_scoring' | 'failed'; message: string }> {
  return apiFetch('/api/v1/events/unacknowledge', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

// ── Per-group Acknowledgement ─────────────────────────────────

export interface AckGroupParams {
  system_id: string;
  group_key: string;
}

export interface AckGroupResponse {
  acknowledged: number;
  recalc_status?: 'queued' | 'completed' | 'pending_scoring' | 'failed';
  message: string;
}

export async function acknowledgeEventGroup(params: AckGroupParams): Promise<AckGroupResponse> {
  return apiFetch('/api/v1/events/acknowledge-group', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function unacknowledgeEventGroup(params: AckGroupParams): Promise<{ unacknowledged: number; pending_scoring?: number; outside_scoring_horizon?: number; recalc_status?: 'queued' | 'completed' | 'pending_scoring' | 'failed'; message: string }> {
  return apiFetch('/api/v1/events/unacknowledge-group', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

// ── Fetch events by IDs ───────────────────────────────────────

// Read-only event comparison. The server obtains reference text from the
// selected event, never from a free-form pattern or a shortened display row.
export const historyPeriods = ['24h', '7d', 'month', 'year'] as const;
export type HistoryPeriod = typeof historyPeriods[number];
export interface HistoryQuery {
  event_id: string;
  system_id: string;
  systems?: string[];
  sources?: string[];
  period: HistoryPeriod;
  threshold: number;
  timezone: string;
  clock: 'event' | 'received';
  as_of?: string;
  offset?: number;
  bucket?: string;
  weekday?: number;
  hour?: number;
}

export type HistoryCounts = { total: number; exact: number };
export interface HistoryExample {
  id: string;
  system_id: string;
  log_source_id: string | null;
  timestamp: string;
  received_at: string;
  message: string;
  host: string | null;
  program: string | null;
  service: string | null;
  severity: string | null;
  changes: number;
  percent: number;
}

export interface HistoryResult {
  as_of: string;
  anchor: Pick<LogEvent, 'id' | 'system_id' | 'timestamp' | 'message'>;
  periods: Array<HistoryCounts & { period: HistoryPeriod; from: string }>;
  timeline: Array<HistoryCounts & { start: string; end: string }>;
  heatmap: Array<HistoryCounts & { weekday: number; hour: number }>;
  breakdown: Array<HistoryCounts & { system_id: string; name: string }>;
  systems: Array<{ id: string; name: string }>;
  sources: Array<{ id: string; system_id: string; name: string }>;
  examples: HistoryExample[];
  filtered: number;
  partial: boolean;
  reason?: string;
  coverage_from: string | null;
  scanned: number;
  running?: boolean;
  progress?: number;
}

export async function fetchEventHistory(query: HistoryQuery, signal: AbortSignal) {
  const data = await apiFetch<HistoryResult>('/api/v1/events/history', {
    method: 'POST', body: JSON.stringify(query), signal,
  });
  const numeric = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const stamp = (s: string) => typeof s === 'string' && Number.isFinite(Date.parse(s));
  const counts = (r: HistoryCounts) => numeric(r?.total) && numeric(r?.exact) && r.exact <= r.total;
  const permitted = query.systems ?? [query.system_id];
  const owner = (id: string) => typeof id === 'string' && !!id && (!permitted.length || permitted.includes(id));
  if (!data || data.anchor?.id !== query.event_id || data.anchor.system_id !== query.system_id ||
      !stamp(data.anchor.timestamp) || typeof data.anchor.message !== 'string' ||
      !stamp(data.as_of) || (query.as_of && Date.parse(data.as_of) !== Date.parse(query.as_of)) ||
      !numeric(data.filtered) || !numeric(data.scanned) || typeof data.partial !== 'boolean' ||
      (data.running !== undefined && typeof data.running !== 'boolean') ||
      (data.progress !== undefined && (!Number.isFinite(data.progress) || data.progress<0 || data.progress>100)) ||
      (data.coverage_from != null && !stamp(data.coverage_from)) ||
      !Array.isArray(data.systems) || !Array.isArray(data.sources) ||
      [...data.systems, ...data.sources].some(row => !row?.id || typeof row.name !== 'string') ||
      !Array.isArray(data.periods) || data.periods.length !== 4 ||
      !historyPeriods.every(id => data.periods.some(p => p?.period === id && stamp(p.from) && counts(p))) ||
      !Array.isArray(data.timeline) || data.timeline.some(t => !counts(t) || !stamp(t.start) || !stamp(t.end)) ||
      !Array.isArray(data.heatmap) || data.heatmap.some(h => !counts(h) || !numeric(h.weekday) ||
        h.weekday < 1 || h.weekday > 7 || !numeric(h.hour) || h.hour > 23) ||
      !Array.isArray(data.breakdown) || data.breakdown.some(b => !counts(b) || !owner(b.system_id) || typeof b.name !== 'string') ||
      !Array.isArray(data.examples) || data.examples.length > 20 ||
      data.examples.some(row => !row?.id || !owner(row.system_id) || !stamp(row.timestamp) ||
        typeof row.message !== 'string' || !numeric(row.changes) || !Number.isFinite(row.percent) ||
        row.percent < 0 || row.percent > query.threshold || (query.clock==='received' && !stamp(row.received_at)) ||
        (query.sources?.length && (!row.log_source_id || !query.sources.includes(row.log_source_id))))) {
    throw new Error('Unverified event history');
  }
  return data;
}

export interface EventDetail {
  id: string;
  timestamp: string;
  host: string | null;
  source_ip: string | null;
  severity: string | null;
  program: string | null;
  message: string;
  system_id: string;
  acknowledged_at: string | null;
}

export async function fetchEventsByIds(ids: string[], systemId: string, signal?: AbortSignal): Promise<{ events: EventDetail[] }> {
  return apiFetch('/api/v1/events/by-ids', {
    signal,
    method: 'POST',
    body: JSON.stringify({ ids, system_id: systemId }),
  });
}

export interface AckConfigResponse {
  mode: 'skip' | 'context_only';
  prompt: string;
  default_prompt: string;
}

export async function fetchAckConfig(): Promise<AckConfigResponse> {
  return apiFetch('/api/v1/events/ack-config');
}

export async function updateAckConfig(data: {
  mode?: 'skip' | 'context_only';
  prompt?: string;
}): Promise<AckConfigResponse> {
  return apiFetch('/api/v1/events/ack-config', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

// ── Token Optimization ──────────────────────────────────────

export interface TokenOptimizationConfig {
  score_cache_enabled: boolean;
  score_cache_ttl_minutes: number;
  severity_filter_enabled: boolean;
  severity_skip_levels: string[];
  severity_default_score: number;
  message_max_length: number;
  scoring_batch_size: number;
  low_score_auto_skip_enabled: boolean;
  low_score_threshold: number;
  low_score_min_scorings: number;
  meta_max_events: number;
  meta_prioritize_high_scores: boolean;
  /** O1: Skip meta-analysis LLM call when all events scored 0. */
  skip_zero_score_meta: boolean;
  /** O2: Filter zero-score events from meta-analysis prompt. */
  filter_zero_score_meta_events: boolean;
}

export interface TokenOptResponse {
  config: TokenOptimizationConfig;
  defaults: TokenOptimizationConfig;
  cache_stats?: {
    cached_templates: number;
    average_score: number | null;
  };
}

export async function fetchTokenOptConfig(): Promise<TokenOptResponse> {
  return apiFetch('/api/v1/token-optimization');
}

export async function updateTokenOptConfig(data: Partial<TokenOptimizationConfig>): Promise<TokenOptResponse> {
  return apiFetch('/api/v1/token-optimization', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function invalidateScoreCache(): Promise<{ cleared: number }> {
  return apiFetch('/api/v1/token-optimization/invalidate-cache', {
    method: 'POST',
  });
}

// ── Meta-Analysis Config ────────────────────────────────────

export interface MetaAnalysisConfig {
  finding_dedup_enabled: boolean;
  finding_dedup_threshold: number;
  max_new_findings_per_window: number;
  auto_resolve_after_misses: number;
  severity_decay_enabled: boolean;
  severity_decay_after_occurrences: number;
  max_open_findings_per_system: number;
  /** Number of previous window summaries included as LLM context. */
  context_window_size: number;
  /** How far back (days) to check for recently resolved findings when detecting recurring issues. */
  recurring_lookback_days: number;
}

export interface MetaAnalysisConfigResponse {
  config: MetaAnalysisConfig;
  defaults: MetaAnalysisConfig;
  stats: {
    total_open_findings: number;
    avg_occurrence_count: number;
    max_occurrence_count: number;
    avg_consecutive_misses: number;
  };
}

export async function fetchMetaAnalysisConfig(): Promise<MetaAnalysisConfigResponse> {
  return apiFetch('/api/v1/meta-analysis-config');
}

export async function updateMetaAnalysisConfig(data: Partial<MetaAnalysisConfig>): Promise<{ config: MetaAnalysisConfig; defaults: MetaAnalysisConfig }> {
  return apiFetch('/api/v1/meta-analysis-config', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

// ── Dashboard Config ─────────────────────────────────────────

export interface DashboardConfig {
  score_display_window_days: number;
  reeval_window_days: number;
  reeval_max_events: number;
}

export interface DashboardConfigResponse {
  version?: string;
  config: DashboardConfig;
  defaults: DashboardConfig;
}

export async function fetchDashboardConfig(): Promise<DashboardConfigResponse> {
  return apiFetch('/api/v1/dashboard-config');
}

export async function updateDashboardConfig(data: Partial<DashboardConfig>, expectedVersion?: string): Promise<DashboardConfigResponse> {
  return apiFetch('/api/v1/dashboard-config', {
    method: 'PUT',
    body: JSON.stringify({ ...data, expected_version: expectedVersion }),
  });
}

// ── Pipeline Config ──────────────────────────────────────────

export interface PipelineConfig {
  pipeline_min_interval_minutes: number;
  pipeline_max_interval_minutes: number;
  window_minutes: number;
  scoring_chunk_size: number;
  /** @deprecated Use scoring_chunk_size. Kept for backward compat reading. */
  scoring_limit_per_run?: number;
  effective_score_meta_weight: number;
  effective_score_mode: 'guarded' | 'blend';
  multiline_reassembly: boolean;
  max_future_drift_seconds: number;
  max_event_message_length: number;
  normalize_sql_statements: boolean;
}

export interface VectorIndexDiagnostics {
  state: 'disabled' | 'starting' | 'idle' | 'indexing' | 'retrying' | 'stalled' | 'unknown';
  failures: number;
  since: string | null;
  last_success_at: string | null;
  recovered_at: string | null;
  reason: 'encoding' | 'timeout' | 'database' | null;
}

export interface PipelineConfigResponse {
  config: PipelineConfig;
  defaults: PipelineConfig;
  config_version?: string;
  forced_mode?: PipelineConfig['effective_score_mode'] | null;
  queue?: {
    ready: number;
    deferred: number;
    leased: number;
    legacy_held: number;
    diagnostics?: {
      observed_at?: string;
      vector_index?: VectorIndexDiagnostics;
      provider_pause?: { reason: 'quota' | 'auth' | 'unknown'; until: string | null } | null;
      postgres?: {
        systems: number;
        input: 'events_in_period' | 'no_events_in_period' | 'not_applicable';
        latest_event_at: string | null;
        oldest_pending_event_at: string | null;
        oldest_pending_event_age_seconds: number | null;
      };
      progress?: {
        last_template_score_at: string | null;
        last_meta_at: string | null;
        last_meta_window_end: string | null;
      };
      scoring_retries?: { templates: number; systems: number; next_at: string | null };
    } | null;
    failed: number;
    oldest_window_end: string | null;
    next_due: string | null;
  };
}

export async function fetchPipelineConfig(): Promise<PipelineConfigResponse> {
  return apiFetch('/api/v1/pipeline-config');
}

export async function updatePipelineConfig(data: Partial<PipelineConfig> & { config_version?: string }): Promise<{ config: PipelineConfig; defaults: PipelineConfig }> {
  return apiFetch('/api/v1/pipeline-config', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

// ── Per-Task Model Config (O3) ──────────────────────────────

export interface TaskModelConfig {
  scoring_model: string;
  meta_model: string;
  rag_model: string;
  scoring_reasoning_effort?: string;
  meta_reasoning_effort?: string;
  rag_reasoning_effort?: string;
}

export interface TaskModelConfigResponse {
  config: TaskModelConfig;
  defaults: TaskModelConfig;
}

export async function fetchTaskModelConfig(): Promise<TaskModelConfigResponse> {
  return apiFetch('/api/v1/task-model-config');
}

export async function updateTaskModelConfig(data: Partial<TaskModelConfig>): Promise<{ config: TaskModelConfig; defaults: TaskModelConfig }> {
  return apiFetch('/api/v1/task-model-config', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

// ── Database Maintenance ─────────────────────────────────────

export interface MaintenanceConfig {
  default_retention_days: number;
  maintenance_interval_hours: number;
}

export interface MaintenanceSystemInfo {
  id: string;
  name: string;
  retention_days: number | null;
  effective_retention_days: number;
}

export interface MaintenanceConfigResponse {
  config: MaintenanceConfig;
  defaults: MaintenanceConfig;
  systems: MaintenanceSystemInfo[];
  db_stats: Record<string, unknown>;
}

export interface MaintenanceRunResult {
  started_at: string;
  finished_at: string;
  duration_ms: number;
  events_deleted: number;
  event_scores_deleted: number;
  systems_cleaned: Array<{ system_id: string; system_name: string; retention_days: number; events_deleted: number }>;
  vacuum_ran: boolean;
  reindex_ran: boolean;
  errors: string[];
}

export interface MaintenanceLogEntry {
  id: number;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  events_deleted: number;
  event_scores_deleted: number;
  status: string;
  details: MaintenanceRunResult | null;
}

export async function fetchMaintenanceConfig(): Promise<MaintenanceConfigResponse> {
  return apiFetch('/api/v1/maintenance-config');
}

export async function updateMaintenanceConfig(data: Partial<MaintenanceConfig>): Promise<{ config: MaintenanceConfig; defaults: MaintenanceConfig }> {
  return apiFetch('/api/v1/maintenance-config', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function triggerMaintenanceRun(): Promise<MaintenanceRunResult> {
  return apiFetch('/api/v1/maintenance/run', {
    method: 'POST',
  });
}

export async function fetchMaintenanceHistory(limit?: number): Promise<MaintenanceLogEntry[]> {
  const qs = limit ? `?limit=${limit}` : '';
  return apiFetch(`/api/v1/maintenance/history${qs}`);
}

// ── Database Backup ──────────────────────────────────────────

export interface BackupConfig {
  backup_enabled: boolean;
  backup_interval_hours: number;
  backup_retention_count: number;
  backup_format: 'custom' | 'plain';
}

export interface BackupConfigResponse {
  config: BackupConfig;
  defaults: BackupConfig;
  backups_count: number;
  total_size_bytes: number;
}

export interface BackupFileInfo {
  filename: string;
  size_bytes: number;
  size_human: string;
  created_at: string;
}

export interface BackupRunResult {
  success: boolean;
  filename: string | null;
  size_bytes: number | null;
  duration_ms: number;
  error: string | null;
}

export async function fetchBackupConfig(): Promise<BackupConfigResponse> {
  return apiFetch('/api/v1/maintenance/backup/config');
}

export async function updateBackupConfig(data: Partial<BackupConfig>): Promise<{ config: BackupConfig; defaults: BackupConfig }> {
  return apiFetch('/api/v1/maintenance/backup/config', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function triggerBackup(): Promise<BackupRunResult> {
  return apiFetch('/api/v1/maintenance/backup/trigger', {
    method: 'POST',
  });
}

export async function fetchBackupList(): Promise<BackupFileInfo[]> {
  return apiFetch('/api/v1/maintenance/backup/list');
}

export function getBackupDownloadUrl(filename: string): string {
  return `${BASE_URL}/api/v1/maintenance/backup/download/${encodeURIComponent(filename)}`;
}

export function getDownloadAuthHeaders(): Record<string, string> {
  const sessionToken = getSessionToken();
  if (sessionToken) {
    return { Authorization: `Bearer ${sessionToken}` };
  }
  // Legacy fallback for old API-key-only sessions.
  const legacyApiKey = localStorage.getItem('apiKey') ?? '';
  if (legacyApiKey) {
    return { 'X-API-Key': legacyApiKey };
  }
  return {};
}

export async function deleteBackup(filename: string): Promise<{ deleted: boolean; filename: string }> {
  return apiFetch(`/api/v1/maintenance/backup/${encodeURIComponent(filename)}`, {
    method: 'DELETE',
  });
}

// ── Privacy Settings ─────────────────────────────────────────

export interface CustomFilterPattern {
  pattern: string;
  replacement: string;
}

export interface PrivacyFilterConfig {
  llm_filter_enabled: boolean;
  filter_ipv4: boolean;
  filter_ipv6: boolean;
  filter_email: boolean;
  filter_phone: boolean;
  filter_urls: boolean;
  filter_user_paths: boolean;
  filter_mac_addresses: boolean;
  filter_credit_cards: boolean;
  filter_passwords: boolean;
  filter_api_keys: boolean;
  filter_usernames: boolean;
  strip_host_field: boolean;
  strip_program_field: boolean;
  custom_patterns: CustomFilterPattern[];
  log_llm_requests: boolean;
  rag_history_retention_days: number;
}

export interface PrivacyConfigResponse {
  config: PrivacyFilterConfig;
  defaults: PrivacyFilterConfig;
}

export async function fetchPrivacyConfig(): Promise<PrivacyConfigResponse> {
  return apiFetch('/api/v1/privacy-config');
}

export async function updatePrivacyConfig(data: Partial<PrivacyFilterConfig>): Promise<PrivacyConfigResponse> {
  return apiFetch('/api/v1/privacy-config', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export interface FilterTestResult {
  original: string;
  filtered: string;
  filter_enabled: boolean;
  changes_made: boolean;
}

export async function testPrivacyFilter(message: string): Promise<FilterTestResult> {
  return apiFetch('/api/v1/privacy/test-filter', {
    method: 'POST',
    body: JSON.stringify({ message }),
  });
}

export interface BulkDeleteResult {
  deleted_events: number;
  deleted_scores: number;
  deleted_windows?: number;
  message: string;
}

export async function bulkDeleteEvents(params: {
  confirmation: string;
  from?: string;
  to?: string;
  system_id?: string;
}): Promise<BulkDeleteResult> {
  return apiFetch('/api/v1/events/bulk-delete', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function purgeRagHistory(confirmation: string): Promise<{ deleted: number; message: string }> {
  return apiFetch('/api/v1/privacy/purge-rag-history', {
    method: 'POST',
    body: JSON.stringify({ confirmation }),
  });
}

export async function purgeLlmUsage(confirmation: string): Promise<{ deleted: number; message: string }> {
  return apiFetch('/api/v1/privacy/purge-llm-usage', {
    method: 'POST',
    body: JSON.stringify({ confirmation }),
  });
}

// ── Elasticsearch Connections ─────────────────────────────────

export interface EsConnection {
  id: string;
  name: string;
  url: string;
  auth_type: 'none' | 'basic' | 'api_key' | 'cloud_id';
  tls_reject_unauthorized: boolean;
  ca_cert?: string | null;
  request_timeout_ms: number;
  max_retries: number;
  pool_max_connections: number;
  is_default: boolean;
  status: 'unknown' | 'connected' | 'error';
  last_error?: string | null;
  last_health_check_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface EsConnectionCreatePayload {
  name: string;
  url: string;
  auth_type?: string;
  credentials?: Record<string, string>;
  tls_reject_unauthorized?: boolean;
  ca_cert?: string;
  request_timeout_ms?: number;
  max_retries?: number;
  pool_max_connections?: number;
  is_default?: boolean;
}

export async function fetchEsConnections(): Promise<EsConnection[]> {
  return apiFetch('/api/v1/elasticsearch/connections');
}

export async function fetchEsConnection(id: string): Promise<EsConnection> {
  return apiFetch(`/api/v1/elasticsearch/connections/${encodeURIComponent(id)}`);
}

export async function createEsConnection(data: EsConnectionCreatePayload): Promise<EsConnection> {
  return apiFetch('/api/v1/elasticsearch/connections', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateEsConnection(id: string, data: Partial<EsConnectionCreatePayload>): Promise<EsConnection> {
  return apiFetch(`/api/v1/elasticsearch/connections/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function deleteEsConnection(id: string): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/v1/elasticsearch/connections/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function testEsConnection(id: string): Promise<{ ok: boolean; cluster_name?: string; version?: string; error?: string }> {
  return apiFetch(`/api/v1/elasticsearch/connections/${encodeURIComponent(id)}/test`, {
    method: 'POST',
  });
}

export async function testEsConnectionRaw(data: Partial<EsConnectionCreatePayload>): Promise<{ ok: boolean; cluster_name?: string; version?: string; error?: string }> {
  return apiFetch('/api/v1/elasticsearch/test', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export interface EsIndex {
  index: string;
  health?: string;
  status?: string;
  'docs.count'?: string;
  'store.size'?: string;
  'creation.date.string'?: string;
}

export async function fetchEsIndices(connectionId: string, pattern?: string): Promise<EsIndex[]> {
  const qs = pattern ? `?pattern=${encodeURIComponent(pattern)}` : '';
  return apiFetch(`/api/v1/elasticsearch/connections/${encodeURIComponent(connectionId)}/indices${qs}`);
}

export interface EsFieldMapping {
  path: string;
  type: string;
}

export async function fetchEsIndexMapping(connectionId: string, index: string): Promise<{ index: string; fields: EsFieldMapping[] }> {
  return apiFetch(`/api/v1/elasticsearch/connections/${encodeURIComponent(connectionId)}/mapping?index=${encodeURIComponent(index)}`);
}

export async function fetchEsIndexPreview(connectionId: string, index: string, size?: number): Promise<{
  index: string;
  total: number;
  sample: Array<{ _id: string; _index: string; _source: Record<string, unknown> }>;
}> {
  const sizeQ = size ? `&size=${size}` : '';
  return apiFetch(`/api/v1/elasticsearch/connections/${encodeURIComponent(connectionId)}/preview?index=${encodeURIComponent(index)}${sizeQ}`);
}

// ── Database Info ────────────────────────────────────────────

export interface DatabaseInfo {
  postgresql: {
    version?: string;
    database?: string;
    size?: string;
    host?: string;
    port?: string;
    partitioned?: boolean;
    top_tables?: Array<{ table_name: string; total_size: string }>;
    error?: string;
  };
  elasticsearch: {
    connections: Array<{
      id: string;
      name: string;
      url: string;
      status: string;
      last_health_check_at?: string;
      is_default: boolean;
    }>;
    total: number;
  };
}

export async function fetchDatabaseInfo(): Promise<DatabaseInfo> {
  return apiFetch('/api/v1/database/info');
}

/**
 * Validate a session token by calling /auth/me.
 * Returns true if valid, false if 401/403.
 */
export async function validateSession(): Promise<boolean> {
  const token = getSessionToken();
  if (!token) return false;
  try {
    const res = await fetch(`${BASE_URL}/api/v1/auth/me`, {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Create an SSE connection for real-time score updates.
 * EventSource does not support custom headers, so we pass the session token
 * as a query parameter. The backend accepts both `key=` (API key) and Bearer tokens.
 */
export function createScoreStream(onMessage: (data: unknown) => void): EventSource {
  const url = `${BASE_URL}/api/v1/scores/stream`;
  const token = getSessionToken();
  const es = new EventSource(`${url}?key=${encodeURIComponent(token)}`);
  es.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      onMessage(data);
    } catch { /* ignore parse errors */ }
  };
  return es;
}

// ── Normal Behavior Templates ──────────────────────────────────

export interface NormalBehaviorTemplate {
  attention_mode?: AttentionMode | null;
  id: string;
  version?: string;
  system_id: string | null;
  pattern: string;
  pattern_regex: string;
  host_pattern: string | null;
  program_pattern: string | null;
  original_message: string;
  original_event_id: string | null;
  created_by: string;
  created_at: string;
  enabled: boolean;
  notes: string | null;
}

export interface NormalBehaviorPreview {
  original_message: string;
  suggested_pattern: string;
  suggested_host_pattern: string | null;
  suggested_program_pattern: string | null;
  host: string | null;
  program: string | null;
}

export type NormalRuleMask = Pick<NormalBehaviorTemplate, 'system_id' | 'pattern' | 'host_pattern' | 'program_pattern'>;

export interface NormalRuleFinding {
  id: string;
  version: string;
  status: 'checked' | 'unsupported' | 'disabled' | 'retained';
  matches: number;
  overlap: number;
  critical: number;
  failures: number;
  recoveries: number;
  starts: number;
  warnings: number;
  paired: number;
  high_level: number;
  last_signal: string | null;
  category: string | null;
}

export interface NormalRuleAudit {
  from: string;
  to: string;
  checked_at: string | null;
  scanned: number;
  completed: number;
  total: number;
  partial: number;
  unsupported: number;
  rules: NormalRuleFinding[];
}

export function fetchNormalRuleAudit(signal: AbortSignal) {
  return apiFetch<NormalRuleAudit>('/api/v1/normal-behavior-templates/audit', { signal, cache: 'no-store' });
}

export interface NormalRuleImpact {
  from: string;
  to: string;
  /** Oldest event in a truncated sample, absent on earlier servers. */
  oldest?: string;
  examined: number;
  matched: number;
  error_plus: number;
  systems: number;
  truncated: boolean;
  external: boolean;
}

export async function fetchNormalRuleImpact(
  { system_id, pattern, host_pattern, program_pattern }: NormalRuleMask, signal: AbortSignal,
): Promise<NormalRuleImpact> {
  // This read-only action is restricted to an authenticated user session.
  if (!getSessionToken()) throw new ApiResponseError('User session required.', 403);
  return apiFetch('/api/v1/normal-behavior-templates/impact', {
    method: 'POST', signal,
    body: JSON.stringify({ system_id, pattern, host_pattern, program_pattern, pattern_format: 'regex' }),
  });
}

export async function previewNormalBehavior(
  params: { event_id?: string; event_system_id?: string; message?: string; host?: string; program?: string },
): Promise<NormalBehaviorPreview> {
  return apiFetch('/api/v1/normal-behavior-templates/preview', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function createNormalBehaviorTemplate(
  params: {
    event_id?: string;
    event_system_id?: string;
    system_id?: string | null;
    pattern?: string;
    host_pattern?: string | null;
    program_pattern?: string | null;
    message?: string;
    host?: string;
    program?: string;
    notes?: string;
    attention_policy?: { mode: Exclude<AttentionMode, 'ignore'>; grace_seconds?: number; repeat_count?: number; repeat_seconds?: number };
  },
): Promise<NormalBehaviorTemplate> {
  return apiFetch('/api/v1/normal-behavior-templates', {
    method: 'POST',
    body: JSON.stringify({ ...params, pattern_format: params.pattern === undefined ? undefined : 'regex' }),
  });
}

export async function fetchNormalBehaviorTemplates(
  opts?: { system_id?: string; enabled?: string },
): Promise<NormalBehaviorTemplate[]> {
  const params = new URLSearchParams();
  if (opts?.system_id) params.set('system_id', opts.system_id);
  if (opts?.enabled) params.set('enabled', opts.enabled);
  const qs = params.toString();
  return apiFetch(`/api/v1/normal-behavior-templates${qs ? '?' + qs : ''}`, { cache: 'no-store' });
}

export async function updateNormalBehaviorTemplate(
  id: string,
  updates: {
    expected_version?: string;
    confirm_sample_mismatch?: true;
    pattern?: string;
    host_pattern?: string | null;
    program_pattern?: string | null;
    enabled?: boolean;
    notes?: string | null;
    system_id?: string | null;
  },
): Promise<NormalBehaviorTemplate> {
  return apiFetch(`/api/v1/normal-behavior-templates/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ ...updates, pattern_format: updates.pattern === undefined ? undefined : 'regex' }),
  });
}

export async function deleteNormalBehaviorTemplate(id: string, version?: string): Promise<void> {
  const query = version ? '?' + new URLSearchParams({ expected_version: version }) : '';
  await apiFetch(`/api/v1/normal-behavior-templates/${id}${query}`, {
    method: 'DELETE',
  });
}

// ── Discovery ─────────────────────────────────────────────────

export interface DiscoveryConfig {
  enabled: boolean;
  group_by_host: boolean;
  group_by_ip: boolean;
  split_by_program: boolean;
  min_events_threshold: number;
  min_rate_per_hour: number;
  buffer_ttl_hours: number;
  auto_accept: boolean;
  ignore_patterns: string[];
}

export interface DiscoverySuggestion {
  id: string;
  group_key: string;
  suggested_name: string;
  host_pattern: string | null;
  ip_pattern: string | null;
  program_patterns: string[];
  sample_messages: string[];
  event_count: number;
  first_seen_at: string;
  last_seen_at: string;
  status: 'pending' | 'accepted' | 'dismissed' | 'merged';
  dismissed_until: string | null;
  merge_target_id: string | null;
  created_at: string;
  updated_at: string;
}

export async function fetchDiscoveryConfig(): Promise<DiscoveryConfig> {
  return apiFetch('/api/v1/discovery/config');
}

export async function updateDiscoveryConfig(config: Partial<DiscoveryConfig>): Promise<DiscoveryConfig> {
  return apiFetch('/api/v1/discovery/config', {
    method: 'PUT',
    body: JSON.stringify(config),
  });
}

export async function fetchDiscoverySuggestions(status?: string): Promise<DiscoverySuggestion[]> {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  const qs = params.toString();
  return apiFetch(`/api/v1/discovery/suggestions${qs ? '?' + qs : ''}`);
}

export async function fetchDiscoverySuggestionCount(): Promise<{ count: number }> {
  return apiFetch('/api/v1/discovery/suggestions/count');
}

export async function acceptDiscoverySuggestion(
  id: string,
  opts: { name?: string; replay_events?: boolean; expected_split_by_program: boolean },
): Promise<{ system_id: string; name: string }> {
  return apiFetch(`/api/v1/discovery/suggestions/${id}/accept`, {
    method: 'POST',
    body: JSON.stringify(opts),
  });
}

export async function mergeDiscoverySuggestion(
  id: string,
  systemId: string,
  expectedSplitByProgram: boolean,
): Promise<{ system_id: string; name: string }> {
  return apiFetch(`/api/v1/discovery/suggestions/${id}/merge`, {
    method: 'POST',
    body: JSON.stringify({ system_id: systemId, expected_split_by_program: expectedSplitByProgram }),
  });
}

export async function dismissDiscoverySuggestion(
  id: string,
  duration?: '24h' | '7d' | 'forever',
): Promise<{ ok: boolean }> {
  return apiFetch(`/api/v1/discovery/suggestions/${id}/dismiss`, {
    method: 'POST',
    body: JSON.stringify({ duration: duration ?? 'forever' }),
  });
}

// Incident acknowledgement and event acknowledgement have different semantics.
export const ATTENTION_MODES = ['ignore', 'expected', 'transient', 'repeat', 'important'] as const;
export type AttentionMode = typeof ATTENTION_MODES[number];
export interface AttentionPolicy {
  rule_id: string;
  mode: AttentionMode;
  grace_seconds: number;
  repeat_count: number;
  repeat_seconds: number;
}
export interface Dependency {
  system_id: string;
  depends_on: string;
}
interface ObservedInterval {
  observations: number;
  first_seen: string;
  last_seen: string;
}

export interface DependencySuggestion extends ObservedInterval {
  depends_on: string;
  basis: 'trace' | 'target' | 'host';
  client_refs: string[];
  provider_refs: string[];
}

export interface DependencySnapshot {
  system_id: string;
  from: string;
  as_of: string;
  status: 'ready' | 'partial' | 'unavailable' | 'unsupported';
  suggestions: DependencySuggestion[];
  shared: (ObservedInterval & { system_id: string })[];
}

export async function fetchDependencySuggestions(systemId: string, signal: AbortSignal) {
  const data = await apiFetch<DependencySnapshot>(
    attentionBase + '/dependency-suggestions?system_id=' + encodeURIComponent(systemId),
    { signal, cache: 'no-store' },
  );
  const id = (s: string) => typeof s === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s);
  const time = (s: string) => typeof s === 'string' ? Date.parse(s) : NaN;
  const participants = new Set([systemId]);
  function observed(peer: string, row: ObservedInterval) {
    if (!id(peer) || participants.has(peer) || !Number.isSafeInteger(row.observations) || row.observations < 3) return false;
    participants.add(peer);
    return time(data.from) <= time(row.first_seen) && time(row.first_seen) <= time(row.last_seen)
      && time(row.last_seen) <= time(data.as_of);
  }
  const refs = (v: string[]) => Array.isArray(v) && v.length > 0 && v.length <= 50 && v.every(id);
  if (!data || data.system_id !== systemId || !(time(data.from) < time(data.as_of)) ||
      !['ready','partial','unavailable','unsupported'].includes(data.status) ||
      !Array.isArray(data.suggestions) || !Array.isArray(data.shared) ||
      data.suggestions.length > 12 || data.shared.length > 12 ||
      data.suggestions.some(s => !s || !observed(s.depends_on, s) || !['trace','target','host'].includes(s.basis)
        || !refs(s.client_refs) || !refs(s.provider_refs)
        || s.client_refs.length !== 3 || s.provider_refs.length !== (s.basis === 'host' ? 2 : 3)
        || time(s.last_seen) - time(s.first_seen) < (s.basis === 'host' ? 300000 : 120000)
        || new Set([...s.client_refs, ...s.provider_refs]).size !== s.client_refs.length + s.provider_refs.length) ||
      data.shared.some(s => !s || !observed(s.system_id, s))) {
    throw new Error('Invalid dependency suggestions.');
  }
  return data;
}

export interface AttentionConfig {
  version: string;
  policies: AttentionPolicy[];
  dependencies: Dependency[];
}
export interface Incident {
  observed_host?: string;
  id: string;
  system_id: string;
  incident_key: string;
  resource: string;
  kind: string;
  level: 'action' | 'review' | 'history';
  state: 'open' | 'acknowledged' | 'resolved';
  title: string;
  detail: string;
  count: number;
  first_seen: string;
  last_seen: string;
  updated_at: string;
  acknowledged_at: string | null;
  resolved_at: string | null;
  evidence: string[];
  parent_id: string | null;
}

const attentionBase = '/api/attention';

export type ProviderRole = 'unspecified' | 'required' | 'optional' | 'standby';
export type RoleSetting = { depends_on: string; role: ProviderRole; pool: string | null };
export interface ProviderLink extends RoleSetting {
  system_id: string;
  review_roles?: boolean;
  history: {
    days7: number; days30: number; checks7: number; checks30: number;
    observed7: number; observed30: number; last_seen: string | null;
    basis: 'host' | 'target' | 'trace' | null; review: boolean;
  };
}
export interface TopologyIncident {
  id: string; cause_system_id: string; affected: string[]; observations: number;
  first_seen: string; last_seen: string; confirmed: boolean; token: string;
}
export interface Topology {
  version: string; as_of: string; status: 'ready' | 'partial';
  systems: { id: string; name: string }[];
  edges: ProviderLink[];
  incidents: TopologyIncident[];
}
export type TopologyWrite =
  | { expected_version: string; system_id: string; providers: RoleSetting[] }
  | { id: string; token: string; confirmed: boolean };

const topologyBase = attentionBase + '/topology';
export const poolName = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function verifiedTopology(data: Topology) {
  const id = (v: string) => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
  const digest = (v: string) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
  const time = (v: string) => typeof v === 'string' ? Date.parse(v) : NaN;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const invalid = () => new Error('Invalid service map.');
  if (!data || !digest(data.version) || !Number.isFinite(time(data.as_of)) ||
      !['ready','partial'].includes(data.status) || !Array.isArray(data.systems) ||
      !Array.isArray(data.edges) || !Array.isArray(data.incidents)) throw invalid();
  const systems = new Set<string>(), edges = new Set<string>(), incidents = new Set<string>();
  for (const s of data.systems) {
    if (!s || !id(s.id) || systems.has(s.id) || typeof s.name !== 'string' || !s.name.trim()) throw invalid();
    systems.add(s.id);
  }
  for (const e of data.edges) {
    const h = e?.history;
    if (!h || (e.review_roles !== undefined && typeof e.review_roles !== 'boolean') ||
        !systems.has(e.system_id) || !systems.has(e.depends_on) || e.system_id === e.depends_on ||
        edges.has(e.system_id+'/'+e.depends_on) || !['unspecified','required','optional','standby'].includes(e.role) ||
        (e.pool !== null && (typeof e.pool !== 'string' || (data.status === 'ready' && !poolName.test(e.pool)))) ||
        ![h.days7,h.days30,h.checks7,h.checks30,h.observed7,h.observed30].every(count) ||
        h.days7 > 7 || h.days30 > 30 || h.checks7 > 84 || h.checks30 > 360 ||
        h.days7 > h.days30 || h.observed7 > h.observed30 || h.checks7 > h.checks30 ||
        h.observed7 > h.checks7 || h.observed30 > h.checks30 || h.days7 > h.observed7 || h.days30 > h.observed30 ||
        (h.last_seen !== null && !Number.isFinite(time(h.last_seen))) ||
        (h.basis !== null && !['trace','target','host'].includes(h.basis)) || typeof h.review !== 'boolean') throw invalid();
    edges.add(e.system_id+'/'+e.depends_on);
  }
  for (const i of data.incidents) {
    if (!i || !id(i.id) || incidents.has(i.id) || !systems.has(i.cause_system_id) ||
        !digest(i.token) || typeof i.confirmed !== 'boolean' || !count(i.observations) || !i.observations ||
        !(time(i.first_seen) <= time(i.last_seen)) || !Array.isArray(i.affected) || !i.affected.length ||
        new Set(i.affected).size !== i.affected.length ||
        i.affected.some(s => !systems.has(s) || !edges.has(s+'/'+i.cause_system_id))) throw invalid();
    incidents.add(i.id);
  }
  return data;
}

export async function fetchTopology(signal: AbortSignal) {
  return verifiedTopology(await apiFetch<Topology>(topologyBase, { signal, cache: 'no-store' }));
}
export async function changeTopology(change: TopologyWrite) {
  const roles = 'providers' in change;
  const saved = await apiFetch<{ok: boolean}>(topologyBase + (roles ? '/roles' : '/confirmation'), {
    method: roles ? 'PUT' : 'POST', body: JSON.stringify(change),
  });
  if (saved?.ok !== true) throw new Error('Save not confirmed.');
}


export type AnalysisModuleAction = 'enable' | 'dismiss' | 'reset';
export interface AnalysisModule {
  id: string;
  name: string;
  description: string;
  inputs: string;
  state: 'available' | 'suggested' | 'enabled' | 'dismissed';
  matches: number;
  examined: number;
  last_seen: string | null;
  reason: string;
}
export interface ModuleSnapshot {
  system_id: string;
  version: number;
  modules: AnalysisModule[];
  sampled_at: string;
}

export async function fetchAnalysisModules(systemId: string, signal: AbortSignal) {
  const data = await apiFetch<ModuleSnapshot>(
    attentionBase + '/modules?system_id=' + encodeURIComponent(systemId), { signal, cache: 'no-store' },
  );
  const stamp = (value: string) => typeof value === 'string' && Number.isFinite(Date.parse(value));
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const states = ['available', 'suggested', 'enabled', 'dismissed'];
  if (!data || data.system_id !== systemId || !count(data.version) || !stamp(data.sampled_at) ||
      !Array.isArray(data.modules) ||
      data.modules.some(m => !m?.id || !m.name || !states.includes(m.state) ||
        [m.id, m.name, m.description, m.inputs, m.reason].some(value => typeof value !== 'string') ||
        !count(m.examined) || !count(m.matches) || m.matches > m.examined ||
        (m.last_seen !== null && !stamp(m.last_seen))) ||
      new Set(data.modules.map(m => m.id)).size !== data.modules.length) {
    throw new Error('Invalid analysis module response.');
  }
  return data;
}

export async function changeAnalysisModule(snapshot: ModuleSnapshot, moduleId: string, action: AnalysisModuleAction) {
  const { system_id, version } = snapshot;
  const receipt = await apiFetch<{ok: boolean; version: number}>(attentionBase + '/modules', {
    method: 'POST', body: JSON.stringify({ system_id, version, module_id: moduleId, action }),
  });
  if (receipt?.ok !== true || !Number.isSafeInteger(receipt.version) || receipt.version <= version) {
    throw new Error('Unverified analysis module change.');
  }
  return receipt.version;
}


export interface CustomDraft {
  name: string;
  source_id: string;
  program: string;
  axis: number;
  opening: string;
  closing: string;
}
export interface CustomRule extends CustomDraft { id: string; enabled: boolean }
export interface CustomCatalog {
  system_id: string;
  version: number;
  sources: { id: string; name: string }[];
  rules: CustomRule[];
}
interface Sample { id: string; message: string; timestamp: string }
export interface CustomSample extends Sample { system_id: string; log_source_id: string; program: string }
export interface CustomPreview {
  system_id: string;
  examined: number;
  openings: number;
  returns: number;
  matched: number;
  unresolved: number;
  unmatched_returns: number;
  excluded_openings?: number;
  excluded_returns?: number;
  conflicts: number;
  truncated: boolean;
  token: string;
  examples: (Sample & { kind: 'opening' | 'return' | 'conflict' })[];
}
export type CustomChange = { action: 'save'; draft: CustomDraft; token: string; id?: string }
  | { action: 'disable' | 'delete'; id: string };

const customBase = attentionBase + '/custom';
const validCount = (n: number) => Number.isSafeInteger(n) && n >= 0;
const nonempty = (s: string) => typeof s === 'string' && !!s.trim();
const validSample = (s: Sample) => nonempty(s?.id) && nonempty(s.message) &&
  nonempty(s.timestamp) && Number.isFinite(Date.parse(s.timestamp));
const validDraft = (d: CustomDraft) => nonempty(d?.name) && nonempty(d.source_id) &&
  typeof d.program === 'string' && nonempty(d.opening) && nonempty(d.closing) &&
  CRITERIA.some(c => c.id === d.axis);

export async function fetchCustomCatalog(systemId: string, signal: AbortSignal) {
  const data = await apiFetch<CustomCatalog>(customBase + '?system_id=' + encodeURIComponent(systemId),
    { signal, cache: 'no-store' });
  if (data?.system_id !== systemId || !validCount(data.version) ||
      !Array.isArray(data.sources) || data.sources.some(s => !nonempty(s?.id) || !nonempty(s.name)) ||
      !Array.isArray(data.rules) || data.rules.some(r => !validDraft(r) || !nonempty(r.id) || typeof r.enabled !== 'boolean') ||
      new Set(data.sources.map(s => s.id)).size !== data.sources.length ||
      new Set(data.rules.map(r => r.id)).size !== data.rules.length) throw new Error('Invalid module list.');
  return data;
}

export async function fetchCustomSamples(catalog: CustomCatalog, query: string, draft: CustomDraft, signal: AbortSignal) {
  const params = new URLSearchParams({ system_id: catalog.system_id, query });
  if (draft.source_id) params.set('source_id', draft.source_id);
  if (draft.program) params.set('program', draft.program);
  const data = await apiFetch<{ system_id: string; events: CustomSample[] }>(
    customBase + '/examples?' + params, { signal, cache: 'no-store' });
  if (data?.system_id !== catalog.system_id || !Array.isArray(data.events) || data.events.some(e =>
    !validSample(e) || e.system_id !== catalog.system_id || typeof e.program !== 'string' ||
    !catalog.sources.some(s => s.id === e.log_source_id) || (draft.source_id && e.log_source_id !== draft.source_id) ||
    (draft.program && e.program !== draft.program))) throw new Error('Invalid module examples.');
  return data.events;
}

function customPost<T>(path: string, data: object, signal: AbortSignal) {
  return apiFetch<T>(customBase + path, { method: 'POST', body: JSON.stringify(data), signal });
}

export async function suggestCustomDraft(system_id: string, opening: CustomSample, closing: CustomSample,
  instructions: string, signal: AbortSignal) {
  const data = await customPost<{ system_id: string; draft: CustomDraft }>('/draft',
    { system_id, opening_id: opening.id, closing_id: closing.id, instructions }, signal);
  if (data?.system_id !== system_id || !validDraft(data.draft) ||
      data.draft.source_id !== opening.log_source_id || data.draft.program !== opening.program) {
    throw new Error('Invalid module suggestion.');
  }
  return data.draft;
}

export async function previewCustomDraft(system_id: string, draft: CustomDraft, signal: AbortSignal) {
  const data = await customPost<CustomPreview>('/preview', { system_id, draft }, signal);
  if (data?.system_id !== system_id || ![data.examined, data.openings, data.returns, data.matched, data.unresolved,
    data.unmatched_returns, data.conflicts, data.excluded_openings ?? 0, data.excluded_returns ?? 0].every(validCount) || typeof data.truncated !== 'boolean' ||
    typeof data.token !== 'string' || !Array.isArray(data.examples) || data.examples.some(e =>
      !validSample(e) || !['opening', 'return', 'conflict'].includes(e.kind))) throw new Error('Invalid module preview.');
  return data;
}

export async function changeCustomRule(catalog: CustomCatalog, change: CustomChange, signal: AbortSignal) {
  const { system_id, version } = catalog;
  const receipt = await customPost<{ ok: boolean; version: number }>('', { system_id, version, ...change }, signal);
  if (receipt?.ok !== true || !validCount(receipt.version) || receipt.version <= version) {
    throw new Error('Invalid module change.');
  }
  return receipt.version;
}

function verifiedConfig(data: AttentionConfig) {
  // PUT replaces both arrays. Never allow a partial response to become the baseline.
  if (!data || typeof data.version !== 'string' || !data.version ||
      !Array.isArray(data.dependencies) || !Array.isArray(data.policies) ||
      data.dependencies.some(d => typeof d?.system_id !== 'string' || typeof d?.depends_on !== 'string') ||
      data.policies.some(p => typeof p?.rule_id !== 'string' || !ATTENTION_MODES.includes(p?.mode) ||
        ![p.grace_seconds, p.repeat_count, p.repeat_seconds].every(Number.isSafeInteger))) {
    throw new Error('Incomplete attention configuration.');
  }
  return data;
}
export async function fetchAttentionConfig(signal?: AbortSignal) {
  return verifiedConfig(await apiFetch<AttentionConfig>(attentionBase + '/config', { signal }));
}
export async function saveAttentionConfig({ version, policies, dependencies }: AttentionConfig) {
  return verifiedConfig(await apiFetch<AttentionConfig>(attentionBase + '/config', {
    method: 'PUT', body: JSON.stringify({ expected_version: version, policies, dependencies }),
  }));
}
function isIncident(i: Incident) {
  return !!i && typeof i.id === 'string' && !!i.id && typeof i.system_id === 'string' &&
    ['action','review','history'].includes(i.level) && ['open','acknowledged','resolved'].includes(i.state) &&
    [i.title, i.detail, i.kind, i.resource, i.incident_key].every(v => typeof v === 'string') &&
    [i.updated_at, i.first_seen, i.last_seen].every(v => typeof v === 'string' && Number.isFinite(Date.parse(v))) &&
    Array.isArray(i.evidence) && i.evidence.every(v => typeof v === 'string') &&
    Number.isSafeInteger(i.count) && i.count >= 0;
}
export interface IncidentMember {
  system_id: string;
  incident_ids: string[];
  evidence: string[];
  role: 'observer' | 'affected' | 'cause';
}

export interface IncidentGroup {
  confirmed?: boolean;
  id: string;
  http_status?: number;
  basis: 'mirror' | 'dependency';
  cause_system_id: string | null;
  reason: string;
  first_seen: string;
  last_seen: string;
  observations: number;
  systems: IncidentMember[];
}

export interface IncidentFeed {
  incidents: Incident[];
  groups?: IncidentGroup[];
  correlation_status?: 'ready' | 'partial' | 'unavailable';
}

export async function fetchIncidents(signal?: AbortSignal): Promise<IncidentFeed> {
  const data = await apiFetch<IncidentFeed>(attentionBase + '/incidents', { signal, cache: 'no-store' });
  if (!Array.isArray(data?.incidents) || !data.incidents.every(isIncident)) throw new Error('Incomplete incident list.');
  return data;
}
export async function acknowledgeIncident(row: Incident, close=false) {
  const data = await apiFetch<Incident>(attentionBase + '/incidents/' + encodeURIComponent(row.id) + (close ? '/resolve' : '/ack'), {
    method: 'POST', body: JSON.stringify({ expected_version: row.updated_at }),
  });
  if (!isIncident(data) || data.id !== row.id || data.system_id !== row.system_id ||
      data.incident_key !== row.incident_key || data.state !== (close ? 'resolved' : 'acknowledged')) {
    throw new Error(close ? 'Unconfirmed closure.' : 'Unconfirmed acknowledgement.');
  }
  return data;
}
