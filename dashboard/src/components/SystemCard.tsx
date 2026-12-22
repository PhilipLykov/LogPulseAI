import { type DashboardSystem } from '../api';
import { SystemScores } from './ScoreBar';

interface SystemCardProps {
  system: DashboardSystem;
  scoresStale?: boolean;
  scoreBusy?: boolean;
  reviewUpdate?: boolean;
  onClick: () => void;
  onReview?: () => void;
  refreshedAt?: Date | null;
}

export function SystemCard({ system, scoresStale, scoreBusy, reviewUpdate, onClick, onReview, refreshedAt }: SystemCardProps) {
  const eventCount = Number.isFinite(system.event_count) ? system.event_count : 0;
  const open = system.active_findings;
  const states = system.finding_states;
  const end = system.latest_window?.to;
  const ageHours = refreshedAt && end ? Math.floor((refreshedAt.getTime()-Date.parse(end))/3600000) : 0;
  const ready = !scoreBusy && !scoresStale && system.score_status === 'ready' && !!end;
  const newlyOpened = ready ? open?.opened_in_window : undefined;
  const high = open ? open.critical + open.high : 0;

  return (
    <div className="system-card" role="listitem" aria-label={`View details for ${system.name}`} onClick={onClick}>
      <h3><button type="button" className="card-name">
        {system.name}
      </button></h3>
      <div className="meta">
        {system.source_count} source{system.source_count !== 1 ? 's' : ''}
        {' · '}{eventCount.toLocaleString()} events
        {system.score_display_window_days ? ` / ${system.score_display_window_days}d` : ''}
      </div>
      {scoreBusy ? <p role="status">Updating scores and events…</p> : (
        <>
          {reviewUpdate && <p role="status" className="assessment-note">Review the last update in system details.</p>}
          {scoresStale ? <p role="status">Waiting for updated scores.</p> : (
            <>
              {ageHours >= 1 && <p className="assessment-age">Last window ended {ageHours}h ago</p>}
              <SystemScores system={system} />
            </>
          )}
        </>
      )}
      {states && (open?.total || states.recovered) ? (
        <button type="button" className="active-findings-badge" onClick={event=>{
          event.stopPropagation();
          (onReview ?? onClick)();
        }} title="Review evidence by state. Open counts exclude acknowledged findings.">
          <span className="card-findings-count">
            <strong className={states.active_high > 0 ? 'findings-priority' : undefined}>
              {states.active} active finding{states.active !== 1 ? 's' : ''}
            </strong>
            {states.active_high > 0 && <span>{states.active_high} high or critical</span>}
            <span aria-hidden="true">→</span>
          </span>
          <span className="card-findings-detail">
            <span>{states.unconfirmed} unconfirmed</span>
            <span>{states.archived} archived</span>
          </span>
          <span className="card-findings-detail">
            {open && open.total > 0 && <span>{open.total} open finding{open.total !== 1 ? 's' : ''} overall</span>}
            {newlyOpened != null && <span className={newlyOpened > 0 ? 'opened-here' : ''}>
              {newlyOpened} new in latest window
            </span>}
            {states.recovered > 0 && <span>{states.recovered} recovered</span>}
          </span>
        </button>
      ) : open && open.total > 0 && (
        <button type="button" className="active-findings-badge" onClick={event=>{
          event.stopPropagation();
          (onReview ?? onClick)();
        }} title="Review open findings across all windows. Scores above cover one window only.">
          <span className="card-findings-count">
            <strong>{open.total} open finding{open.total !== 1 ? 's' : ''}</strong>
            <span>All time</span>
            <span aria-hidden="true">→</span>
          </span>
          <span className="card-findings-detail">
            {newlyOpened != null && <span className={newlyOpened > 0 ? 'opened-here' : ''}>
              {newlyOpened} new in latest window
            </span>}
            {high > 0 && <span>{high} high or critical overall</span>}
          </span>
        </button>
      )}
    </div>
  );
}
