import {version as dashboardVersion} from '../package.json';
import { DashboardUpdate } from './components/DashboardUpdate';
import { useEffect, useState, useCallback, useRef } from 'react';
import {
  type DashboardSystem,
  type CurrentUser,
  fetchDashboardSystems,
  fetchDiscoverySuggestionCount,
  getStoredUser,
  setStoredUser,
  getStoredApiKey,
  captureSession,
  clearSession,
  logout as apiLogout,
  fetchCurrentUser,
} from './api';
import { EventHistoryProvider } from './components/EventHistory';
import { IncidentPanel } from './components/IncidentPanel';
import { SystemCard } from './components/SystemCard';
import { DrillDown, type ScoreNotice } from './components/DrillDown';
import { LoginForm } from './components/LoginForm';
import { SettingsView } from './components/SettingsView';
import { LlmUsageView } from './components/LlmUsageView';
import { EventExplorerView } from './components/EventExplorerView';
import { AskAiPanel } from './components/AskAiPanel';
import { hasPermission } from './utils/permissions';
import { canManageNormalRules } from './utils/normalBehavior';
import { FindTools } from './components/FindTools';
import './index.css';
import './navigation.css';

type View = 'dashboard' | 'settings' | 'ai-usage' | 'events' | 'history';

function dashboardSession(currentUser: CurrentUser | null, validating = false) {
  return { currentUser, validating, sessionCurrent: captureSession(currentUser?.id) };
}

export default function App() {
  const [session, setSession] = useState(() => {
    if (!getStoredApiKey()) return null;
    const user = getStoredUser();
    return dashboardSession(user, !user);
  });
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    if (!session || signingOut) return;
    // Another tab may have replaced the operator. Discard this view without
    // sending a logout or clearing credentials belonging to the new login.
    const checkSession = () => {
      if (!session.sessionCurrent()) setSession(previous => previous === session ? null : previous);
    };
    window.addEventListener('storage', checkSession);
    return () => window.removeEventListener('storage', checkSession);
  }, [session, signingOut]);

  useEffect(() => {
    if (!session?.validating) return;
    let active = true;
    void fetchCurrentUser().then(res => {
      if (!active || !session.sessionCurrent()) return;
      if (res.user) setStoredUser(res.user);
      setSession(dashboardSession(res.user ?? null));
    }).catch(() => {
      if (!active || !session.sessionCurrent()) return;
      clearSession();
      setSession(null);
    });
    return () => { active = false; };
  }, [session]);

  const handleLogout = useCallback(async () => {
    if (!session) return;
    if (!session.sessionCurrent()) {
      setSession(previous => previous === session ? null : previous);
      return;
    }
    setSigningOut(true);
    try {
      await apiLogout();
    } finally {
      setSession(previous => previous === session ? null : previous);
      setSigningOut(false);
    }
  }, [session]);

  if (signingOut || session?.validating) {
    return <div className="loading" role="status">{signingOut ? 'Signing out…' : 'Checking session…'}</div>;
  }
  if (!session) return <LoginForm onLogin={user => setSession(dashboardSession(user))} />;
  return <Dashboard session={session} handleLogout={handleLogout} />;
}

// All dashboard state belongs to one mounted login, including discovery,
// selection, stale scores, pending writes and refresh errors.
function Dashboard({ session, handleLogout }: {
  session: ReturnType<typeof dashboardSession>;
  handleLogout: () => void;
}) {
  const { currentUser, sessionCurrent } = session;
  const [view, setView] = useState<View>('dashboard');
  const [systems, setSystems] = useState<DashboardSystem[]>([]);
  const [reviewFindings, setReviewFindings] = useState(false);
  const [selectedSystem, setSelectedSystem] = useState<DashboardSystem | null>(null);
  // A committed ACK or recalculation invalidates both the card and the open
  // details. Only a successful, current dashboard response can restore them.
  const [staleScores, setStaleScores] = useState<ReadonlySet<string>>(new Set());
  // A group and a period can overlap. Keep each system's pending write here
  // so Back, tab changes and dashboard reads can't re-enable a conflicting one.
  const scoreWrites = useRef(new Set<string>());
  const [busySystems, setBusySystems] = useState<ReadonlySet<string>>(new Set());
  // Keep one receipt per system in this login. A GET only refreshes scores,
  // it cannot confirm whether an interrupted POST committed or reveal a failed recalculation.
  const [scoreNotices, setScoreNotices] = useState<ReadonlyMap<string, ScoreNotice>>(new Map());
  const updateScoreNotice = useCallback((id: string, notice?: ScoreNotice) => {
    if (!sessionCurrent()) return;
    setScoreNotices(previous => {
      const next = new Map(previous);
      if (notice) next.set(id, notice);
      else next.delete(id);
      return next;
    });
  }, [sessionCurrent]);
  const beginScoreWrite = useCallback((id: string) => {
    const active = scoreWrites.current;
    if (active.has(id)) return;
    active.add(id);
    setBusySystems(new Set(active));
    return () => {
      if (scoreWrites.current === active && active.delete(id)) setBusySystems(new Set(active));
    };
  }, []);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
  const [discoveryCount, setDiscoveryCount] = useState(0);
  const [settingsInitialTab, setSettingsInitialTab] = useState<string | undefined>(undefined);
  const fetchId = useRef(0);

  const systemsRef = useRef<DashboardSystem[]>([]);
  systemsRef.current = systems;

  const loadSystems = useCallback(async (isManual = false) => {
    if (!sessionCurrent()) return;
    const id = ++fetchId.current;
    if (systemsRef.current.length === 0) setLoading(true);
    if (isManual) {
      setRefreshing(true);
    }
    setError('');

    try {
      const [data, discCount] = await Promise.all([
        fetchDashboardSystems(),
        fetchDiscoverySuggestionCount().catch(() => ({ count: 0 })),
      ]);
      if (id !== fetchId.current || !sessionCurrent()) return;
      setSystems(data);
      setStaleScores(new Set());
      setDiscoveryCount(discCount.count);
      setLastRefreshed(new Date());
      setSelectedSystem((prev) => {
        if (!prev) return null;
        const updated = data.find((s) => s.id === prev.id);
        return updated ?? null;
      });
    } catch (err: unknown) {
      if (id !== fetchId.current || !sessionCurrent()) return;
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('Authentication')) {
        handleLogout();
      }
      setError(message || 'Unknown error');
    } finally {
      if (id === fetchId.current && sessionCurrent()) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [handleLogout, sessionCurrent]);

  useEffect(() => {
    const requests = fetchId;
    void loadSystems();
    const interval = setInterval(() => { void loadSystems(); }, 30_000);
    return () => {
      requests.current++;
      clearInterval(interval);
    };
  }, [loadSystems]);

  const switchToSettings = () => {
    setView('settings');
    setSelectedSystem(null);
  };

  const switchToDashboard = () => {
    setSelectedSystem(null);
    setView('dashboard');
    loadSystems(true);
  };

  const switchToAiUsage = () => {
    setView('ai-usage');
    setSelectedSystem(null);
  };

  const showSettings = (tab:string) => {
    setSettingsInitialTab(tab);
    switchToSettings();
  };
  const canSeeEvents = hasPermission(currentUser, 'events:view');

  // Permission checks for UI visibility
  // Include custom roles with only one of the tabs supported by SettingsView.
  const canViewSettings = [
    'systems:view', 'ai_config:view', 'notifications:view', 'database:view',
    'elasticsearch:view', 'privacy:view', 'users:manage', 'roles:manage',
    'api_keys:manage', 'audit:view',
  ].some(permission => hasPermission(currentUser, permission)) || canManageNormalRules(currentUser);
  const canViewAiUsage = hasPermission(currentUser, 'ai_usage:view');

  // Role label for display
  const roleLabel = currentUser?.role?.replace(/_/g, ' ') ?? '';

  return (
    <EventHistoryProvider allowed={hasPermission(currentUser, 'events:view')} sessionCurrent={sessionCurrent} onAuthError={handleLogout}>
    <div className="app">
      <header className="header">
        <div className="header-left">
          <h1>
            <span>Log</span>Pulse AI
            <span className="version-tag">v{dashboardVersion}</span>
          </h1>
          <nav className="header-nav" role="tablist" aria-label="Main navigation">
            <button
              className={`nav-tab${view === 'dashboard' ? ' active' : ''}`}
              onClick={switchToDashboard}
              role="tab"
              aria-selected={view === 'dashboard'}
            >
              Dashboard
            </button>
            {canSeeEvents && <>
              <button className={`nav-tab${view === 'events' ? ' active' : ''}`}
                onClick={() => setView('events')} role="tab" aria-selected={view === 'events'}>Events</button>
              <button className={`nav-tab${view === 'history' ? ' active' : ''}`}
                onClick={() => setView('history')} role="tab" aria-selected={view === 'history'}>Event history</button>
            </>}
            {canViewAiUsage && (
              <button
                className={`nav-tab${view === 'ai-usage' ? ' active' : ''}`}
                onClick={switchToAiUsage}
                role="tab"
                aria-selected={view === 'ai-usage'}
              >
                AI Usage
              </button>
            )}
            {canViewSettings && (
              <button
                className={`nav-tab${view === 'settings' ? ' active' : ''}`}
                onClick={switchToSettings}
                role="tab"
                aria-selected={view === 'settings'}
              >
                Settings
              </button>
            )}
          </nav>
          <FindTools links={[
            {title:'Event history', description:'Repeats, similar messages, timeline and heatmap', keywords:'frequency recurrence periodicity история периодичность повторы карта', show:canSeeEvents, open:()=>setView('history')},
            {title:'Search events', description:'Messages, filters and traces', keywords:'логи события поиск', show:canSeeEvents, open:()=>setView('events')},
            {title:'Incidents and service map', description:'Needs action, review and related systems', keywords:'инциденты связи',show:canSeeEvents && hasPermission(currentUser,'dashboard:view'),open:switchToDashboard},
            {title:'Systems and sources',description:'Add a system or edit its routing and description',keywords:'источники системы',show:hasPermission(currentUser,'systems:view'),open:()=>showSettings('systems')},
            {title:'System discovery',description:'Review new senders and their services',keywords:'source autodiscovery автообнаружение поиск источников',show:hasPermission(currentUser,'systems:view'),open:()=>showSettings('discovery')},
            {title:'Mark as OK',description:'Review normal behavior rules and their impact',keywords:'правила шум исключения',show:canManageNormalRules(currentUser),open:()=>showSettings('normal-behavior')},
            {title:'Notifications',description:'Alert thresholds and Telegram delivery',keywords:'тревоги уведомления телеграм',show:hasPermission(currentUser,'notifications:view'),open:()=>showSettings('notifications')},
            {title:'AI models',description:'Provider and analysis settings',keywords:'модели промпты',show:hasPermission(currentUser,'ai_config:view'),open:()=>showSettings('ai-model')},
            {title:'AI usage',description:'Requests, tokens and cost',keywords:'цена расходы стоимость',show:canViewAiUsage,open:switchToAiUsage},
          ]} />
        </div>
        <div className="header-actions">
          {view === 'dashboard' && lastRefreshed && (
            <span className="last-refreshed" aria-live="polite">
              {refreshing ? 'Refreshing…' : `Updated ${String(lastRefreshed.getHours()).padStart(2,'0')}:${String(lastRefreshed.getMinutes()).padStart(2,'0')}:${String(lastRefreshed.getSeconds()).padStart(2,'0')}`}
            </span>
          )}
          {view === 'dashboard' && (
            <button
              className="btn btn-sm btn-outline"
              onClick={() => loadSystems(true)}
              disabled={refreshing}
              aria-label="Refresh dashboard data"
            >
              {refreshing ? '↻' : 'Refresh'}
            </button>
          )}
          {currentUser && (
            <span className="user-info" style={{ fontSize: '0.85em', color: 'var(--muted)', marginRight: '0.5rem' }}>
              {currentUser.display_name || currentUser.username}
              <span style={{ fontSize: '0.75em', opacity: 0.7, marginLeft: '0.3rem' }}>
                ({roleLabel})
              </span>
            </span>
          )}
          <button className="btn btn-sm btn-outline" onClick={handleLogout}>
            Logout
          </button>
        </div>
      </header>
      <DashboardUpdate />

      {error && <div className="error-msg" role="alert">{error}</div>}

      {canSeeEvents && (view === 'events' || view === 'history') ? (
        <EventExplorerView onAuthError={handleLogout} historyMode={view === 'history'}
          initialSystem={selectedSystem?.event_source === 'postgresql' ? selectedSystem : undefined}
          onBack={selectedSystem ? () => setView('dashboard') : undefined} systems={systems} />
      ) : view === 'ai-usage' ? (
        <LlmUsageView onAuthError={handleLogout} />
      ) : view === 'settings' ? (
        <SettingsView onAuthError={handleLogout} currentUser={currentUser} dashboardSystems={systems}
          initialTab={settingsInitialTab} onTabConsumed={() => setSettingsInitialTab(undefined)} />
      ) : selectedSystem ? (
        <DrillDown
          system={selectedSystem}
          focusFindings={reviewFindings}
          onHistory={() => { setReviewFindings(false); setView('history'); }}
          onBack={() => setSelectedSystem(null)}
          onAuthError={handleLogout}
          currentUser={currentUser}
          scoresStale={staleScores.has(selectedSystem.id)}
          scoreBusy={busySystems.has(selectedSystem.id)}
          beginScoreWrite={beginScoreWrite}
          scoreNotice={scoreNotices.get(selectedSystem.id)}
          onScoreNotice={updateScoreNotice}
          onRefreshSystem={scoresChanged => {
            if (scoresChanged) setStaleScores(prev => new Set(prev).add(selectedSystem.id));
            void loadSystems();
          }}
        />
      ) : (
        <>
          {loading && systems.length === 0 && (
            <div className="loading" aria-live="polite">
              <div className="spinner" />
              Loading systems…
            </div>
          )}

          {!loading && systems.length === 0 && (
            <div className="empty-state">
              <h3>No monitored systems</h3>
              <p>
                Get started by going to{' '}
                <button className="link-button" onClick={switchToSettings}>
                  Settings
                </button>{' '}
                to create your first monitored system and log source.
              </p>
            </div>
          )}

          {lastRefreshed && systems.length > 0 && hasPermission(currentUser, 'dashboard:view') && hasPermission(currentUser, 'events:view') && (
            <IncidentPanel systems={systems} refreshed={lastRefreshed} onOpen={s=>{ setReviewFindings(false); setSelectedSystem(s); }}
              canViewMap={hasPermission(currentUser, 'systems:view')}
              canManageMap={hasPermission(currentUser, 'systems:manage') && hasPermission(currentUser, 'events:acknowledge')}
              sessionCurrent={sessionCurrent} onAuthError={handleLogout}
              canReadEvents={hasPermission(currentUser, 'events:view')}
              canAcknowledge={hasPermission(currentUser, 'events:acknowledge')} />
          )}

          {discoveryCount > 0 && hasPermission(currentUser, 'systems:view') && (
            <div className="discovery-banner" role="status">
              <span>
                <strong>{discoveryCount}</strong> new system{discoveryCount !== 1 ? 's' : ''} to review
              </span>
              <button className="btn btn-sm" onClick={() => { setSettingsInitialTab('discovery'); setView('settings'); }}>
                Review Suggestions
              </button>
            </div>
          )}

          <div className="system-grid" role="list">
            {systems.map((s) => (
              <SystemCard
                key={s.id}
                system={s}
                scoresStale={staleScores.has(s.id)}
                scoreBusy={busySystems.has(s.id)}
                reviewUpdate={scoreNotices.get(s.id)?.review}
                refreshedAt={lastRefreshed}
                onReview={() => { setReviewFindings(true); setSelectedSystem(s); }}
                onClick={() => { setReviewFindings(false); setSelectedSystem(s); }}
              />
            ))}
          </div>

          {systems.length > 0 && hasPermission(currentUser, 'rag:use') && (
            <AskAiPanel
              systems={systems}
              onAuthError={handleLogout}
            />
          )}
        </>
      )}
    </div>
    </EventHistoryProvider>
  );
}
