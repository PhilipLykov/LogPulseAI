import { type DashboardSystem } from '../api';
import { SystemScores } from './ScoreBar';

interface SystemCardProps {
  system: DashboardSystem;
  scoresStale?: boolean;
  scoreBusy?: boolean;
  reviewUpdate?: boolean;
  onClick: () => void;
}

export function SystemCard({ system, scoresStale, scoreBusy, reviewUpdate, onClick }: SystemCardProps) {
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onClick();
    }
  };

  const eventCount = Number.isFinite(system.event_count) ? system.event_count : 0;

  return (
    <div
      className="system-card"
      onClick={onClick}
      onKeyDown={handleKeyDown}
      role="listitem"
      tabIndex={0}
      aria-label={`View details for ${system.name}`}
    >
      <h3>{system.name}</h3>
      <div className="meta">
        {system.source_count} source{system.source_count !== 1 ? 's' : ''}
        {' · '}
        {eventCount.toLocaleString()} events
      </div>
      {/* Active findings badge */}
      {system.active_findings && system.active_findings.total > 0 && (
        <div className="active-findings-badge">
          <span className="active-findings-count">{system.active_findings.total} active issue{system.active_findings.total !== 1 ? 's' : ''}</span>
          <span className="active-findings-breakdown">
            {system.active_findings.critical > 0 && <span className="af-critical">{system.active_findings.critical} critical</span>}
            {system.active_findings.high > 0 && <span className="af-high">{system.active_findings.high} high</span>}
            {system.active_findings.medium > 0 && <span className="af-medium">{system.active_findings.medium} medium</span>}
            {(system.active_findings.low > 0 || system.active_findings.info > 0) && (
              <span className="af-low">{(system.active_findings.low || 0) + (system.active_findings.info || 0)} low/info</span>
            )}
          </span>
        </div>
      )}
      {scoreBusy ? <p role="status">Updating scores and events…</p> : (
        <>
          {reviewUpdate && <p role="status" className="assessment-note">Review the last update in system details.</p>}
          {scoresStale ? <p role="status">Waiting for updated scores.</p> : <SystemScores system={system} />}
        </>
      )}
    </div>
  );
}
