import { useLayoutEffect, useEffect, useState, useCallback, useRef } from 'react';
import {
  ApiResponseError,
  captureSession,
  type MonitoredSystem,
  type LogSource,
  type CurrentUser,
  fetchSystems,
  fetchSources,
  createSystem,
  updateSystem,
  deleteSystem,
  createSource,
  updateSource,
  deleteSource,
} from '../api';
import { SystemForm, type SystemFormData } from './SystemForm';
import { SourceForm } from './SourceForm';
import { ConfirmDialog } from './ConfirmDialog';
import { AiConfigSection } from './AiConfigSection';
import { NotificationsSection } from './NotificationsSection';
import { DatabaseMaintenanceSection } from './DatabaseMaintenanceSection';
import { PrivacySection } from './PrivacySection';
import { UserManagementSection } from './UserManagementSection';
import { ApiKeyManagementSection } from './ApiKeyManagementSection';
import { AuditLogSection } from './AuditLogSection';
import { RoleManagementSection } from './RoleManagementSection';
import { ElasticsearchSettings } from './ElasticsearchSettings';
import { AnalysisModules } from './AnalysisModules';
import { CustomModules } from './CustomModules';
import { SystemDependencies } from './AttentionSettings';
import { NormalBehaviorPanel } from './NormalBehaviorPanel';
import { DashboardConfigSection } from './DashboardConfigSection';
import { DiscoveryPanel } from './DiscoveryPanel';
import { hasPermission } from '../utils/permissions';
import { canManageNormalRules } from '../utils/normalBehavior';

interface SettingsViewProps {
  onAuthError: () => void;
  currentUser?: CurrentUser | null;
  dashboardSystems: ReadonlyArray<Pick<MonitoredSystem, 'id' | 'name'>>;
  initialTab?: string;
  onTabConsumed?: () => void;
}

type SettingsTab = 'systems' | 'ai-model' | 'dashboard' | 'notifications' | 'normal-behavior' | 'discovery' | 'database' | 'elasticsearch' | 'privacy' | 'users' | 'roles' | 'api-keys' | 'audit-log';

const VALID_TABS: ReadonlySet<string> = new Set<SettingsTab>(['systems', 'ai-model', 'dashboard', 'notifications', 'normal-behavior', 'discovery', 'database', 'elasticsearch', 'privacy', 'users', 'roles', 'api-keys', 'audit-log']);
function isValidTab(t: string): t is SettingsTab { return VALID_TABS.has(t); }

// randomUUID requires a secure context. Internal deployments may use HTTP.
function sourceRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

type SourceList = { systemId: string; rows: LogSource[]; error?: string };

function systemChanges(original: MonitoredSystem, data: SystemFormData): Partial<SystemFormData> {
  // Older deployments expect a complete form. Current deployments can avoid
  // writing fields that the operator never edited, including hidden mappings.
  if (!original.version) return data;
  const changes: Partial<SystemFormData> = {};
  if (original.name !== data.name) changes.name = data.name;
  if ((original.description ?? '') !== data.description) changes.description = data.description;
  if (original.retention_days !== data.retention_days) changes.retention_days = data.retention_days;
  if ((original.tz_name ?? null) !== data.tz_name ||
      (!data.tz_name && (original.tz_offset_minutes ?? null) !== data.tz_offset_minutes)) {
    changes.tz_name = data.tz_name;
    changes.tz_offset_minutes = data.tz_offset_minutes;
  }
  if ((original.event_source ?? 'postgresql') !== data.event_source) {
    changes.event_source = data.event_source;
    changes.es_connection_id = data.es_connection_id;
    changes.es_config = data.es_config;
  } else if (data.event_source === 'elasticsearch') {
    if (original.es_connection_id !== data.es_connection_id) changes.es_connection_id = data.es_connection_id;
    if (original.es_config !== data.es_config) changes.es_config = data.es_config;
  }
  return changes;
}

// Compatibility with old servers lacking atomic version checks. Refuse an
// already changed record instead of silently submitting a stale full form.
async function checkLegacyVersion(original: MonitoredSystem | LogSource) {
  const source = 'system_id' in original;
  const rows = source ? await fetchSources(original.system_id) : await fetchSystems();
  const current = rows.find(s => s.id === original.id);
  if (JSON.stringify(current) !== JSON.stringify(original)) {
    throw new ApiResponseError(`The ${source ? 'source' : 'system'} changed since it was opened.`, 409);
  }
}

type Modal =
  | { kind: 'create-system' }
  | { kind: 'edit-system'; system: MonitoredSystem; sourceConflict?: string }
  | { kind: 'delete-system'; system: MonitoredSystem }
  | { kind: 'create-source'; systemId: string; requestId: string }
  | { kind: 'edit-source'; source: LogSource }
  | { kind: 'delete-source'; source: LogSource }
  | null;

function getDefaultTab(user: CurrentUser | null | undefined): SettingsTab {
  const hp = (perm: string) => hasPermission(user ?? null, perm);
  if (hp('systems:view')) return 'systems';
  if (hp('ai_config:view')) return 'ai-model';
  if (hp('notifications:view')) return 'notifications';
  if (hp('database:view')) return 'database';
  if (hp('elasticsearch:view')) return 'elasticsearch';
  if (hp('privacy:view')) return 'privacy';
  if (hp('users:manage')) return 'users';
  if (hp('roles:manage')) return 'roles';
  if (hp('api_keys:manage')) return 'api-keys';
  if (hp('audit:view')) return 'audit-log';
  if (canManageNormalRules(user)) return 'normal-behavior';
  return 'systems'; // fallback
}

export function SettingsView({ onAuthError, currentUser, dashboardSystems, initialTab, onTabConsumed }: SettingsViewProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(() =>
    initialTab && isValidTab(initialTab) ? initialTab as SettingsTab : getDefaultTab(currentUser),
  );
  const [systems, setSystems] = useState<MonitoredSystem[]>([]);
  const [selectedSystemId, setSelectedSystemId] = useState<string | null>(null);
  const [sourceList, setSourceList] = useState<SourceList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [modal, setModal] = useState<Modal>(null);
  const [saving, setSaving] = useState(false);
  const uncertainSource = useRef<Modal>(null);
  const sourceFetchId = useRef(0);
  const systemFetchId = useRef(0);
  const [sessionCurrent] = useState(() => captureSession(currentUser?.id));
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const activeSession = useCallback(() => {
    if (!mounted.current) return false;
    if (sessionCurrent()) return true;
    setError('Session changed. Reload the page before making changes.');
    return false;
  }, [sessionCurrent]);

  const selectedSystem = systems.find((s) => s.id === selectedSystemId) ?? null;
  const staleEdit = modal?.kind === 'edit-system' && !!modal.system.version &&
    modal.system.version !== selectedSystem?.version;
  // The selection changes before its effect starts the next request.
  // Never expose another system's rows or actions during that render.
  const currentList = sourceList?.systemId === selectedSystemId ? sourceList : null;
  const sources = currentList?.rows ?? [];
  const canConfigureAttention = ['systems:view', 'systems:manage', 'events:view', 'events:acknowledge']
    .every(perm => hasPermission(currentUser ?? null, perm));
  const canManageSystems = hasPermission(currentUser ?? null, 'systems:manage');

  // Navigate to requested tab when initialTab prop changes
  useEffect(() => {
    if (initialTab && isValidTab(initialTab)) {
      setActiveTab(initialTab as SettingsTab);
      onTabConsumed?.();
    }
  }, [initialTab, onTabConsumed]);

  // ── Load systems ────────────────────────────────────────────
  const loadSystems = useCallback(async (preserveError = false) => {
    const requestId = ++systemFetchId.current;
    try {
      setLoading(true);
      const data = await fetchSystems();
      if (requestId === systemFetchId.current && activeSession()) setSystems(data);
    } catch (err: unknown) {
      if (requestId !== systemFetchId.current || !activeSession()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ApiResponseError && err.status === 401) {
        onAuthError();
        return;
      }
      setError(prev => preserveError && prev ? prev + ' Could not refresh the systems list.' : msg);
    } finally {
      if (requestId === systemFetchId.current) setLoading(false);
    }
  }, [onAuthError, activeSession]);

  // ── Load sources for selected system ────────────────────────
  const loadSources = useCallback(async (systemId: string) => {
    const requestId = ++sourceFetchId.current;
    setSourceList(null);
    try {
      const data = await fetchSources(systemId);
      if (requestId !== sourceFetchId.current || !activeSession()) return;
      if (data.some(source => source.system_id !== systemId)) {
        throw new Error('The returned log sources belong to a different system.');
      }
      setSourceList({ systemId, rows: sortSourcesByPriority(data) });
    } catch (err: unknown) {
      if (requestId !== sourceFetchId.current || !activeSession()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ApiResponseError && err.status === 401) {
        onAuthError();
        return;
      }
      setSourceList({ systemId, rows: [], error: msg || 'Could not load log sources.' });
    }
  }, [onAuthError, activeSession]);

  useEffect(() => {
    if (activeTab === 'systems') loadSystems();
  }, [loadSystems, activeTab]);

  useEffect(() => {
    setModal(prev => prev?.kind === 'create-source' || prev?.kind === 'edit-source' || prev?.kind === 'delete-source'
      ? null : prev);
    if (selectedSystemId && activeTab === 'systems') {
      loadSources(selectedSystemId);
    } else {
      sourceFetchId.current++;
      setSourceList(null);
    }
  }, [selectedSystemId, loadSources, activeTab]);

  // ── System CRUD handlers ────────────────────────────────────
  function saveFailed(err: unknown, switchingSource = false) {
    if (!activeSession()) return;
    if (err instanceof ApiResponseError && err.status === 401) {
      onAuthError();
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    const deleting = modal?.kind === 'delete-source' || modal?.kind === 'delete-system';
    if (deleting) setModal(prev => prev === modal ? null : prev);
    if (err instanceof ApiResponseError && (err.status === 409 || err.status === 404) &&
        (deleting || modal?.kind === 'edit-system')) {
      const switchBlocked = err.code === 'SYSTEM_HAS_HISTORY' || err.code === 'SYSTEM_HAS_SOURCES';
      if (switchingSource && modal.kind === 'edit-system' && err.status === 409 && switchBlocked) {
        // History or local rules can block this switch. Keep the draft and
        // let a changed version take precedence when the new list arrives.
        setModal(prev => prev?.kind === 'edit-system' && prev.system === modal.system
          ? { ...prev, sourceConflict: msg } : prev);
      } else {
        // Event ownership conflicts need investigation, not another DELETE.
        setError(deleting ? msg : msg + ' Cancel and reopen the system to review the latest settings.');
      }
      const id = modal.kind === 'delete-source' ? modal.source.system_id : modal.system.id;
      if (modal.kind !== 'delete-source') void loadSystems(true);
      void loadSources(id);
      return;
    }
    if (err instanceof ApiResponseError && (err.status === 409 || err.status === 404) &&
        (modal?.kind === 'edit-source' || modal?.kind === 'create-source')) {
      uncertainSource.current = null;
      setError(msg + ' Cancel and reopen the source to review the latest settings.');
      void loadSources(modal.kind === 'edit-source' ? modal.source.system_id : modal.systemId);
      return;
    }
    if (!(err instanceof ApiResponseError) || err.status === 408 || err.status >= 500) {
      if (modal?.kind === 'delete-source') {
        // The dialog has closed. Never keep a potentially deleted rule actionable.
        setError(msg + ' Deletion was not confirmed. Check the source list before retrying.');
        void loadSources(modal.source.system_id);
        return;
      }
      if (modal?.kind === 'create-source' || modal?.kind === 'edit-source') {
        // Keep the draft and request ID intact. Defer the read until close so
        // a delayed GET cannot race a retry of Save in this same dialog.
        uncertainSource.current = modal;
        setError(msg + (modal.kind === 'create-source'
          ? ' The source may already be saved. Retry Save with the same details or cancel to refresh the list.'
          : ' The change may already be saved. Cancel to refresh the list.'));
        return;
      }
    }
    setError(msg);
  }

  const handleCreateSystem = async (data: SystemFormData) => {
    if (saving || !activeSession()) return;
    setSaving(true);
    setError('');
    try {
      const created = await createSystem({
        name: data.name,
        description: data.description,
        retention_days: data.retention_days,
        tz_offset_minutes: data.tz_offset_minutes,
        tz_name: data.tz_name,
        event_source: data.event_source,
        es_connection_id: data.es_connection_id,
        es_config: data.es_config,
      });
      if (!activeSession()) return;
      setSystems((prev) => [...prev, created]);
      setSelectedSystemId(created.id);
      setModal(null);
    } catch (err: unknown) {
      saveFailed(err);
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateSystem = async (id: string, data: SystemFormData) => {
    if (saving || staleEdit || !activeSession() || modal?.kind !== 'edit-system' || modal.system.id !== id) return;
    setSaving(true);
    setError('');
    if (modal.sourceConflict) setModal({ kind: 'edit-system', system: modal.system });
    try {
      if (!modal.system.version) await checkLegacyVersion(modal.system);
      if (!activeSession()) return;
      const updated = await updateSystem(id, {
        ...systemChanges(modal.system, data),
        expected_version: modal.system.version,
      });
      if (!activeSession()) return;
      if (updated.id !== id) throw new Error('Unexpected system returned.');
      // The operator may have kept the current source and saved other fields
      // before the conflict refresh completed. Ignore its older snapshot.
      systemFetchId.current++;
      setLoading(false);
      setSystems((prev) => prev.map((s) => (s.id === id ? updated : s)));
      setModal(null);
    } catch (err: unknown) {
      saveFailed(err, data.event_source !== (modal.system.event_source ?? 'postgresql'));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteSystem = async (id: string) => {
    if (saving || !activeSession() || modal?.kind !== 'delete-system' || modal.system.id !== id) return;
    setSaving(true);
    setError('');
    try {
      if (!modal.system.version) await checkLegacyVersion(modal.system);
      if (!activeSession()) return;
      await deleteSystem(id, modal.system.version);
      if (!activeSession()) return;
      setSystems((prev) => prev.filter((s) => s.id !== id));
      if (selectedSystemId === id) {
        setSelectedSystemId(null);
        setSourceList(null);
      }
      setModal(null);
    } catch (err: unknown) {
      saveFailed(err);
    } finally {
      setSaving(false);
    }
  };

  // ── Source CRUD handlers ────────────────────────────────────
  const closeSourceForm = () => {
    if (saving || (modal?.kind !== 'create-source' && modal?.kind !== 'edit-source')) return;
    setModal(null);
    if (modal !== uncertainSource.current || !activeSession()) return;
    uncertainSource.current = null;
    const id = modal.kind === 'create-source' ? modal.systemId : modal.source.system_id;
    if (selectedSystemId !== id) return;
    setError('Save was not confirmed. Check the source list before making another change.');
    void loadSources(id);
  };
  const updateSourceRows = (change: (rows: LogSource[]) => LogSource[]) => {
    uncertainSource.current = null;
    // A write can complete after a switch or a newer load of the same system.
    setSourceList(prev => prev && prev === currentList && !prev.error
      ? { ...prev, rows: change(prev.rows) } : prev);
    setModal(prev => prev === modal ? null : prev);
  };

  const handleCreateSource = async (
    systemId: string,
    label: string,
    selector: Record<string, string> | Record<string, string>[],
    priority: number,
    parseProfile: string | null | undefined,
    description: string | null | undefined,
  ) => {
    if (saving || !activeSession() || modal?.kind !== 'create-source' || modal.systemId !== systemId) return;
    setSaving(true);
    setError('');
    try {
      const created = await createSource({
        request_id: modal.requestId,
        system_id: systemId,
        label,
        selector,
        priority,
        parse_profile: parseProfile,
        description,
      });
      if (!activeSession()) return;
      if (created.system_id !== systemId) throw new Error('Unexpected source owner.');
      if (description && created.description !== description) {
        uncertainSource.current = modal;
        setError('The source was created, but the server did not save its description. Copy your text, then cancel to refresh.');
        return;
      }
      updateSourceRows((prev) => sortSourcesByPriority([...prev.filter(s => s.id !== created.id), created]));
    } catch (err: unknown) {
      saveFailed(err);
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateSource = async (
    id: string,
    label: string,
    selector: Record<string, string> | Record<string, string>[],
    priority: number,
    parseProfile: string | null | undefined,
    description: string | null | undefined,
  ) => {
    if (saving || !activeSession() || modal?.kind !== 'edit-source' || modal.source.id !== id) return;
    if (!modal.source.version) {
      setError('Cannot verify the source version. Reload the page and check that the server is up to date.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const updated = await updateSource(id, {
        expected_version: modal.source.version,
        label,
        selector,
        priority,
        parse_profile: parseProfile,
        description,
      });
      if (!activeSession()) return;
      if (updated.system_id !== modal.source.system_id || updated.id !== id) throw new Error('Unexpected source returned.');
      if (description !== undefined && (updated.description || null) !== description) {
        uncertainSource.current = modal;
        setError('The server did not save the source description. Copy your text, then cancel to refresh.');
        return;
      }
      updateSourceRows((prev) => sortSourcesByPriority(prev.map((s) => (s.id === id ? updated : s))));
    } catch (err: unknown) {
      saveFailed(err);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteSource = async (id: string) => {
    if (saving || !activeSession() || modal?.kind !== 'delete-source' || modal.source.id !== id) return;
    const generation = sourceFetchId.current;
    setSaving(true);
    setError('');
    try {
      if (!modal.source.version) await checkLegacyVersion(modal.source);
      if (!activeSession()) return;
      await deleteSource(id, modal.source.version);
      if (!activeSession()) return;
      updateSourceRows((prev) => prev.filter((s) => s.id !== id));
    } catch (err: unknown) {
      if (generation === sourceFetchId.current) saveFailed(err);
    } finally {
      setSaving(false);
    }
  };

  // ── Render ──────────────────────────────────────────────────
  return (
    <div className="settings-view">
      {/* ── Sub-navigation tabs ── */}
      <div className="settings-tabs" role="tablist" aria-label="Settings sections">
        {hasPermission(currentUser ?? null, 'systems:view') && (
          <button
            className={`settings-tab${activeTab === 'systems' ? ' active' : ''}`}
            onClick={() => setActiveTab('systems')}
            role="tab"
            aria-selected={activeTab === 'systems'}
          >
            Systems &amp; Sources
          </button>
        )}
        {hasPermission(currentUser ?? null, 'ai_config:view') && (
          <button
            className={`settings-tab${activeTab === 'ai-model' ? ' active' : ''}`}
            onClick={() => setActiveTab('ai-model')}
            role="tab"
            aria-selected={activeTab === 'ai-model'}
          >
            AI Model
          </button>
        )}
        {hasPermission(currentUser ?? null, 'ai_config:view') && (
          <button
            className={`settings-tab${activeTab === 'dashboard' ? ' active' : ''}`}
            onClick={() => setActiveTab('dashboard')}
            role="tab"
            aria-selected={activeTab === 'dashboard'}
          >
            Dashboard
          </button>
        )}
        {hasPermission(currentUser ?? null, 'notifications:view') && (
          <button
            className={`settings-tab${activeTab === 'notifications' ? ' active' : ''}`}
            onClick={() => setActiveTab('notifications')}
            role="tab"
            aria-selected={activeTab === 'notifications'}
          >
            Notifications
          </button>
        )}
        {hasPermission(currentUser ?? null, 'database:view') && (
          <button
            className={`settings-tab${activeTab === 'database' ? ' active' : ''}`}
            onClick={() => setActiveTab('database')}
            role="tab"
            aria-selected={activeTab === 'database'}
          >
            Database
          </button>
        )}
        {hasPermission(currentUser ?? null, 'elasticsearch:view') && (
          <button
            className={`settings-tab${activeTab === 'elasticsearch' ? ' active' : ''}`}
            onClick={() => setActiveTab('elasticsearch')}
            role="tab"
            aria-selected={activeTab === 'elasticsearch'}
          >
            Elasticsearch
          </button>
        )}
        {hasPermission(currentUser ?? null, 'privacy:view') && (
          <button
            className={`settings-tab${activeTab === 'privacy' ? ' active' : ''}`}
            onClick={() => setActiveTab('privacy')}
            role="tab"
            aria-selected={activeTab === 'privacy'}
          >
            Privacy
          </button>
        )}
        {canManageNormalRules(currentUser) && (
          <button
            className={`settings-tab${activeTab === 'normal-behavior' ? ' active' : ''}`}
            onClick={() => setActiveTab('normal-behavior')}
            role="tab"
            aria-selected={activeTab === 'normal-behavior'}
          >
            Normal Behavior
          </button>
        )}
        {hasPermission(currentUser ?? null, 'systems:view') && (
          <button
            className={`settings-tab${activeTab === 'discovery' ? ' active' : ''}`}
            onClick={() => setActiveTab('discovery')}
            role="tab"
            aria-selected={activeTab === 'discovery'}
          >
            Discovery
          </button>
        )}
        {hasPermission(currentUser ?? null, 'users:manage') && (
          <button
            className={`settings-tab${activeTab === 'users' ? ' active' : ''}`}
            onClick={() => setActiveTab('users')}
            role="tab"
            aria-selected={activeTab === 'users'}
          >
            Users
          </button>
        )}
        {hasPermission(currentUser ?? null, 'roles:manage') && (
          <button
            className={`settings-tab${activeTab === 'roles' ? ' active' : ''}`}
            onClick={() => setActiveTab('roles')}
            role="tab"
            aria-selected={activeTab === 'roles'}
          >
            Roles
          </button>
        )}
        {hasPermission(currentUser ?? null, 'api_keys:manage') && (
          <button
            className={`settings-tab${activeTab === 'api-keys' ? ' active' : ''}`}
            onClick={() => setActiveTab('api-keys')}
            role="tab"
            aria-selected={activeTab === 'api-keys'}
          >
            API Keys
          </button>
        )}
        {hasPermission(currentUser ?? null, 'audit:view') && (
          <button
            className={`settings-tab${activeTab === 'audit-log' ? ' active' : ''}`}
            onClick={() => setActiveTab('audit-log')}
            role="tab"
            aria-selected={activeTab === 'audit-log'}
          >
            Audit Log
          </button>
        )}
      </div>

      {/* ── Tab content ── */}
      {activeTab === 'ai-model' ? (
        <AiConfigSection
          onAuthError={onAuthError}
          canManage={hasPermission(currentUser ?? null, 'ai_config:manage')}
        />
      ) : activeTab === 'dashboard' ? (
        <DashboardConfigSection onAuthError={onAuthError}
          canManage={hasPermission(currentUser ?? null, 'ai_config:manage')} />
      ) : activeTab === 'notifications' ? (
        <NotificationsSection onAuthError={onAuthError} />
      ) : activeTab === 'database' ? (
        <DatabaseMaintenanceSection onAuthError={onAuthError} />
      ) : activeTab === 'elasticsearch' ? (
        <ElasticsearchSettings onAuthError={onAuthError} />
      ) : activeTab === 'privacy' ? (
        <PrivacySection onAuthError={onAuthError} />
      ) : activeTab === 'normal-behavior' ? (
        canManageNormalRules(currentUser) && (
          <NormalBehaviorPanel onAuthError={onAuthError} canConfigure={canConfigureAttention} systems={systems.length ? systems : dashboardSystems} />
        )
      ) : activeTab === 'discovery' ? (
        <DiscoveryPanel
          ownerId={currentUser?.id}
          canManage={canManageSystems}
          onAuthError={onAuthError}
          onNavigateToSystem={(systemId) => {
            setSelectedSystemId(systemId);
            setActiveTab('systems');
          }}
        />
      ) : activeTab === 'users' ? (
        <UserManagementSection onAuthError={onAuthError} currentUser={currentUser} />
      ) : activeTab === 'roles' ? (
        <RoleManagementSection onAuthError={onAuthError} />
      ) : activeTab === 'api-keys' ? (
        <ApiKeyManagementSection onAuthError={onAuthError} />
      ) : activeTab === 'audit-log' ? (
        <AuditLogSection onAuthError={onAuthError} />
      ) : (
        /* ── Systems & Sources tab (existing content) ── */
        <>
          {error && (
            <div className="error-msg" role="alert">
              {error}
              <button className="error-dismiss" onClick={() => setError('')} aria-label="Dismiss error">
                &times;
              </button>
            </div>
          )}

          <div className="settings-layout">
            {/* ── Left panel: systems list ── */}
            <aside className="settings-sidebar">
              <div className="settings-sidebar-header">
                <h3>Monitored Systems</h3>
                <button
                  className="btn btn-sm"
                  onClick={() => { setError(''); setModal({ kind: 'create-system' }); }}
                  aria-label="Add monitored system"
                  disabled={!canManageSystems || loading}
                >
                  + Add
                </button>
              </div>

              {loading ? (
                <div className="settings-loading">
                  <div className="spinner" />
                  Loading…
                </div>
              ) : systems.length === 0 ? (
                <div className="settings-empty">
                  <p>No systems configured yet.</p>
                  <p className="settings-empty-hint">Click "+ Add" to create your first monitored system.</p>
                </div>
              ) : (
                <ul className="settings-system-list" role="listbox" aria-label="Monitored systems">
                  {systems.map((s) => (
                    <li
                      key={s.id}
                      className={`settings-system-item${selectedSystemId === s.id ? ' active' : ''}`}
                      onClick={() => setSelectedSystemId(s.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedSystemId(s.id);
                        }
                      }}
                      role="option"
                      aria-selected={selectedSystemId === s.id}
                      tabIndex={0}
                    >
                      <span className="settings-system-name">
                        {s.name}
                        {s.event_source === 'elasticsearch' && (
                          <span className="badge badge-info" style={{ marginLeft: '6px', fontSize: '0.7rem' }}>ES</span>
                        )}
                      </span>
                      {s.description && (
                        <span className="settings-system-desc">{s.description}</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </aside>

            {/* ── Right panel: system detail & sources ── */}
            <main className="settings-main">
              {!selectedSystem ? (
                <div className="settings-placeholder">
                  <div className="settings-placeholder-icon" aria-hidden="true">&#9881;</div>
                  <h3>Select a system</h3>
                  <p>Choose a monitored system from the left panel to view and manage its log sources.</p>
                </div>
              ) : (
                <>
                  {/* System info header */}
                  <div className="settings-system-header">
                    <div className="settings-system-info">
                      <h3>{selectedSystem.name}</h3>
                      {selectedSystem.description && (
                        <p className="settings-system-header-desc">{selectedSystem.description}</p>
                      )}
                      <span className="settings-system-id">ID: {selectedSystem.id}</span>
                    </div>
                    {canManageSystems && (
                      <div className="settings-system-actions">
                        <button
                          className="btn btn-sm btn-outline"
                          disabled={loading}
                          onClick={() => { setError(''); setModal({ kind: 'edit-system', system: selectedSystem }); }}
                        >
                          Edit
                        </button>
                        <button
                          className="btn btn-sm btn-danger"
                          disabled={loading}
                          onClick={() => { setError(''); setModal({ kind: 'delete-system', system: selectedSystem }); }}
                        >
                          Delete
                        </button>
                      </div>
                    )}
                  </div>

                  {selectedSystem.event_source !== 'elasticsearch' &&
                    ['systems:view', 'events:view'].every(perm => hasPermission(currentUser ?? null, perm)) && (
                    <>
                      <AnalysisModules key={'modules/'+selectedSystem.id} system={selectedSystem} canManage={canConfigureAttention}
                        sessionCurrent={sessionCurrent} onAuthError={onAuthError} />
                      <CustomModules canDraft={hasPermission(currentUser ?? null, 'rag:use')}
                        key={'custom/'+selectedSystem.id+'/'+canConfigureAttention} system={selectedSystem} canManage={canConfigureAttention}
                        sessionCurrent={sessionCurrent} onAuthError={onAuthError} />
                    </>
                  )}

                  {['systems:view', 'events:view'].every(perm => hasPermission(currentUser ?? null, perm)) && (
                    <SystemDependencies key={selectedSystem.id + '/' + canConfigureAttention} system={selectedSystem}
                      systems={systems} canManage={canConfigureAttention} onAuthError={onAuthError} />
                  )}

                  {/* Sources section */}
                  <div className="settings-sources-section">
                    <div className="settings-sources-header">
                      <h4>Log Sources</h4>
                      {canManageSystems && selectedSystem.event_source !== 'elasticsearch' && currentList && !currentList.error && (
                        <button
                          className="btn btn-sm"
                          onClick={() => { setError(''); setModal({ kind: 'create-source', systemId: selectedSystem.id, requestId: sourceRequestId() }); }}
                        >
                          + Add Source
                        </button>
                      )}
                    </div>

                    {!currentList ? (
                      <div className="settings-loading">
                        <div className="spinner" />
                        Loading sources…
                      </div>
                    ) : currentList.error ? (
                      <div className="error-msg" role="alert">
                        {currentList.error}
                        <button type="button" className="btn btn-sm btn-outline" onClick={() => loadSources(selectedSystem.id)}>
                          Retry
                        </button>
                      </div>
                    ) : selectedSystem.event_source === 'elasticsearch' && !sources.length ? (
                      <p>Events are read from the external index configured in Edit System.</p>
                    ) : sources.length === 0 ? (
                      <div className="settings-sources-empty">
                        <p>No log sources configured for this system.</p>
                        <p className="settings-empty-hint">
                          Log sources define which incoming events belong to this system.
                          Each source has a selector (field-matching rules) and a priority (lower = matched first).
                        </p>
                      </div>
                    ) : (
                      <div className="table-responsive">
                        {selectedSystem.event_source === 'elasticsearch' ? (
                          <p id="source-order" role="status">These local rules are inactive while this system reads from Elasticsearch.</p>
                        ) : (
                          <p id="source-order" className="settings-empty-hint">
                            Priority applies across all PostgreSQL systems. Lower numbers run first.
                            Ties are resolved by source ID in ascending order. Only this system’s rules are shown.
                          </p>
                        )}
                        <table className="settings-sources-table" aria-label="Log sources" aria-describedby="source-order">
                          <thead>
                            <tr>
                              <th>Label</th>
                              <th>Selector</th>
                              <th>Priority</th>
                              {canManageSystems && <th className="col-actions">Actions</th>}
                            </tr>
                          </thead>
                          <tbody>
                            {sources.map((src) => (
                              <tr key={src.id}>
                                <td className="source-label-cell" title={'Source ID ' + src.id}>
                                  {src.label}
                                  {src.description && (
                                    <details className="source-description">
                                      <summary>Description</summary>
                                      {src.description}
                                    </details>
                                  )}
                                </td>
                                <td className="source-selector-cell">
                                  <code className="selector-code">
                                    {formatSelector(src.selector)}
                                  </code>
                                </td>
                                <td>{src.priority}</td>
                                {canManageSystems && (
                                  <td className="col-actions">
                                    <button
                                      className="btn btn-xs btn-outline"
                                      onClick={() => { setError(''); setModal({ kind: 'edit-source', source: src }); }}
                                    >
                                      Edit
                                    </button>
                                    <button
                                      className="btn btn-xs btn-danger-outline"
                                      onClick={() => { setError(''); setModal({ kind: 'delete-source', source: src }); }}
                                    >
                                      Delete
                                    </button>
                                  </td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {/* Selector help */}
                    <details className="settings-help">
                      <summary>How selectors work</summary>
                      <div className="settings-help-content">
                        <p>
                          A <strong>selector</strong> is a set of field-matching rules. Each key is a log event field
                          (e.g. <code>host</code>, <code>source_ip</code>, <code>service</code>, <code>program</code>, <code>facility</code>)
                          and its value is a <strong>regex pattern</strong> that must match.
                        </p>
                        <p>Examples:</p>
                        <ul>
                          <li><code>{'host: ".*"'}</code> — matches all hosts (catch-all)</li>
                          <li><code>{'source_ip: "^192\\.168\\.32\\."'}</code> — matches events from 192.168.32.* subnet</li>
                          <li><code>{'host: "^web-[0-9]+"'}</code> — matches hosts like web-01, web-02</li>
                          <li><code>{'service: "nginx" AND host: "prod-.*"'}</code> — matches nginx on prod servers</li>
                        </ul>
                        <p>
                          The first matching rule normally wins. A catch-all follows the same order and can
                          take events from a more specific rule. Give it a higher number than every specific rule.
                          A catch-all at priority 0 prevents Discovery from adding rules ahead of it.
                        </p>
                        <p>
                          With Discovery enabled, catch-all matches can still generate suggestions.
                          For some syslog messages, a specific match using the legacy header format can override a catch-all.
                        </p>
                      </div>
                    </details>
                  </div>
                </>
              )}
            </main>
          </div>

          {/* ── Modals ── */}
          {modal?.kind === 'create-system' && canManageSystems && (
            <SystemForm
              title="Create Monitored System"
              initialTzName={null}
              onSave={(data) => handleCreateSystem(data)}
              onCancel={() => setModal(null)}
              saveError={error}
              saving={saving}
            />
          )}

          {modal?.kind === 'edit-system' && canManageSystems && (
            <SystemForm
              title="Edit System"
              sourceConflict={staleEdit ? undefined : modal.sourceConflict}
              conflicted={staleEdit || (loading && !modal.sourceConflict)}
              systemId={modal.system.id}
              initialName={modal.system.name}
              initialDescription={modal.system.description}
              initialRetentionDays={modal.system.retention_days}
              initialTzOffsetMinutes={modal.system.tz_offset_minutes ?? null}
              initialTzName={modal.system.tz_name ?? null}
              hasLocalSources={currentList?.systemId === modal.system.id && sources.length > 0}
              initialEventSource={modal.system.event_source ?? 'postgresql'}
              initialEsConnectionId={modal.system.es_connection_id ?? null}
              initialEsConfig={modal.system.es_config ?? null}
              onSave={(data) => handleUpdateSystem(modal.system.id, data)}
              onCancel={() => setModal(null)}
              saveError={staleEdit && modal.sourceConflict
                ? modal.sourceConflict + ' Cancel and reopen the system to review the latest settings.'
                : error}
              saving={saving}
            />
          )}

          {modal?.kind === 'delete-system' && canManageSystems && (
            <ConfirmDialog
              title="Delete System"
              message={`Are you sure you want to delete "${modal.system.name}"? This will permanently remove all its log sources, events, scores, and analysis data. This action cannot be undone.`}
              confirmLabel="Delete System"
              danger
              onConfirm={() => handleDeleteSystem(modal.system.id)}
              onCancel={() => { if (!saving) setModal(null); }}
              saving={saving}
            />
          )}

          {modal?.kind === 'create-source' && canManageSystems && (
            <SourceForm
              title="Add Log Source"
              onSave={(label, selector, priority, parseProfile, description) =>
                handleCreateSource(modal.systemId, label, selector, priority, parseProfile, description)
              }
              onCancel={closeSourceForm}
              saveError={error}
              saving={saving}
            />
          )}

          {modal?.kind === 'edit-source' && canManageSystems && (
            <SourceForm
              title="Edit Log Source"
              initialLabel={modal.source.label}
              initialDescription={modal.source.description}
              initialSelector={modal.source.selector}
              initialPriority={modal.source.priority}
              initialParseProfile={modal.source.parse_profile ?? null}
              onSave={(label, selector, priority, parseProfile, description) =>
                handleUpdateSource(modal.source.id, label, selector, priority, parseProfile, description)
              }
              onCancel={closeSourceForm}
              saveError={error}
              saving={saving}
            />
          )}

          {modal?.kind === 'delete-source' && canManageSystems && (
            <ConfirmDialog
              title="Delete Log Source"
              message={`Are you sure you want to delete the source "${modal.source.label}"? Events already collected will remain, but new events will no longer match this source.`}
              confirmLabel="Delete Source"
              danger
              onConfirm={() => handleDeleteSource(modal.source.id)}
              onCancel={() => { if (!saving) setModal(null); }}
              saving={saving}
            />
          )}
        </>
      )}
    </div>
  );
}

function sortSourcesByPriority(sources: LogSource[]): LogSource[] {
  return [...sources].sort((a, b) => {
    const byPriority = a.priority - b.priority;
    if (byPriority !== 0) return byPriority;
    // PostgreSQL orders UUIDs by bytes. Canonical UUID strings have the same
    // order under a plain string comparison, regardless of the browser locale.
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** Format selector object (or array of groups) for display. */
function formatSelector(selector: Record<string, string> | Record<string, string>[]): string {
  const formatGroup = (group: Record<string, string>): string => {
    const entries = Object.entries(group);
    if (entries.length === 0) return '{}';
    return entries.map(([k, v]) => `${k}: "${v}"`).join(' AND ');
  };
  if (Array.isArray(selector)) {
    if (selector.length === 0) return '{}';
    return selector.map(formatGroup).join(' OR ');
  }
  return formatGroup(selector);
}
