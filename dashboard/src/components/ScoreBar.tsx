import { Fragment, useId } from 'react';
import { ScoreImpact } from './ScoreImpact';
import { impactForScore, type DashboardSystem, type SystemScoreInfo } from '../api';
import { formatEuDateTime } from '../utils/dateTime';

const CRITERIA_LABELS: Record<string, string> = {
  it_security: 'IT Security',
  performance_degradation: 'Performance',
  failure_prediction: 'Failure Prediction',
  anomaly: 'Anomaly',
  compliance_audit: 'Compliance / Audit',
  operational_risk: 'Operational Risk',
};

const CRITERIA_ORDER = [
  'it_security',
  'performance_degradation',
  'failure_prediction',
  'anomaly',
  'compliance_audit',
  'operational_risk',
];

function scoreColor(value: number): string {
  if (value >= 0.75) return 'var(--red)';
  if (value >= 0.5) return 'var(--orange)';
  if (value >= 0.25) return 'var(--yellow)';
  return 'var(--green)';
}

function scoreLevel(value: number): string {
  if (value >= 0.75) return 'Critical';
  if (value >= 0.5) return 'High';
  if (value >= 0.25) return 'Medium';
  return 'Low';
}

interface ScoreBarsProps {
  scores: Record<string, SystemScoreInfo>;
  provisional?: boolean;
  /** If provided, bars become clickable. Called with criterion slug. */
  onCriterionClick?: (slug: string) => void;
  /** Currently selected criterion slug (for highlighting). */
  selectedCriterion?: string | null;
}

export function ScoreBars({ scores, provisional, onCriterionClick, selectedCriterion }: ScoreBarsProps) {
  const scoreId = useId();
  return (
    <div className="score-bars" role="list" aria-label="Latest window scores">
      {CRITERIA_ORDER.map((slug) => {
        const info = scores[slug];
        const raw = info?.effective;
        const label = CRITERIA_LABELS[slug] ?? slug;
        if (!validScore(raw)) {
          return (
            <div key={slug} className="score-row score-unavailable" role="listitem">
              <span className="score-label">{label}</span><span>Unavailable</span>
            </div>
          );
        }
        const value = Number(raw);
        const pct = Math.round(value * 100);
        const display = value > 0 && pct === 0 ? '<1' : pct;
        const adjustment = provisional ? undefined : impactForScore(slug, info);
        const review = adjustment?.kind === 'criterion';
        const color = review ? 'var(--orange)' : provisional && value < 0.25 ? 'var(--text-muted)' : scoreColor(value);
        const level = provisional ? 'Provisional event maximum' : review ? 'Review' : scoreLevel(value);
        const change = adjustment ? ' · raised for repeated observations' : '';
        const description = `${label}: ${display}% — ${level}${change}`;
        const isClickable = !!onCriterionClick;
        const isSelected = selectedCriterion === slug;

        return (
          <div
            className={`score-row${isClickable ? ' clickable' : ''}${isSelected ? ' selected' : ''}`}
            key={slug}
            role="listitem"
            onClick={isClickable ? () => onCriterionClick!(slug) : undefined}
            onKeyDown={isClickable ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onCriterionClick!(slug);
              }
            } : undefined}
            tabIndex={isClickable ? 0 : undefined}
            style={{ cursor: isClickable ? 'pointer' : undefined }}
          >
            <span className="score-label" id={`${scoreId}-${slug}`}>{label}</span>
            <div
              className="score-bar-bg"
              role="progressbar"
              aria-valuenow={value*100}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-labelledby={`${scoreId}-${slug}`}
              aria-valuetext={description}
              title={isClickable ? description + ' · Click to see scored events' : description}
            >
              <div
                className="score-bar-fill"
                style={{
                  width: `${value*100}%`,
                  backgroundColor: color,
                  minWidth: value === 0 ? 0 : undefined,
                }}
              />
            </div>
            <span className="score-value" style={{ color }} aria-hidden="true" title={description}>
              {adjustment && <span className="score-raised">↑</span>}{display}%
            </span>
          </div>
        );
      })}
    </div>
  );
}

function validScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

interface SystemScoresProps extends Omit<ScoreBarsProps, 'scores' | 'provisional'> {
  system: DashboardSystem;
  historyDays?: number;
}

export function SystemScores({ system, historyDays, ...barProps }: SystemScoresProps) {
  const status = system.score_status ?? (Object.keys(system.scores).length ? 'ready' : 'no_data');
  const end = system.latest_window?.to;
  const measured = status === 'ready' || status === 'provisional';
  const raised = status === 'ready' ? CRITERIA_ORDER.filter(slug => impactForScore(slug, system.scores[slug]))
    .sort((a, b) => system.scores[b].effective - system.scores[a].effective) : [];
  const headline = raised[0];
  const peaks = CRITERIA_ORDER.map(slug => ({ slug, score: system.peak_scores?.[slug] }))
    .filter(item => validScore(item.score?.effective));
  const highest = peaks.reduce((best, item) => item.score.effective > best.score.effective ? item : best, peaks[0]);
  return (
    <div className="system-scores">
      <div className={`assessment-status status-${status}`}>
        <strong>{system.event_only ? 'Event scores' : { ready: 'Latest scores', provisional: 'Provisional scores', pending: 'Analysis pending', no_data: 'No data' }[status]}</strong>
        {end && <time dateTime={end} title="Latest scheduled window end">{formatEuDateTime(end, { includeSeconds: false })}</time>}
      </div>
      {status === 'provisional' && <p className="assessment-note">{system.event_only
        ? 'Highest active event score per criterion. No scheduled assessment for this window.'
        : 'Event maxima only. Window analysis is pending.'}</p>}
      {status === 'pending' && <p className="assessment-note">The latest window has no complete scores yet.</p>}
      {status === 'no_data' && <p className="assessment-note">No eligible data is available for a current score.</p>}
      {measured && <ScoreBars scores={system.scores} provisional={status === 'provisional'} {...barProps} />}
      {status === 'ready' && system.active_findings && system.active_findings.total > 0 &&
        CRITERIA_ORDER.every(slug => system.scores[slug]?.effective === 0) &&
        <p className="assessment-note">All six scores were zero in this window. Earlier findings remain open until reviewed or recovery is confirmed.</p>}
      {headline && <ScoreImpact slug={headline} label={CRITERIA_LABELS[headline]}
        score={system.scores[headline]} extra={raised.length - 1} />}
      {highest && (historyDays != null ? (
        <details className="score-peaks">
          <summary>Peak scores over {historyDays} day{historyDays === 1 ? '' : 's'}</summary>
          <p className="assessment-note">Each date shows when that criterion’s peak window ended.</p>
          {peaks.map(({ slug, score }) => (
            <Fragment key={slug}>
              <div className="score-peak-row">
                <span>{CRITERIA_LABELS[slug]}</span>
                <strong>{Math.round(score.effective * 100)}%</strong>
                <time dateTime={score.to} title={formatEuDateTime(score.from) + ' – ' + formatEuDateTime(score.to)}>
                  {formatEuDateTime(score.to, { includeSeconds: false })}
                </time>
              </div>
              <ScoreImpact slug={slug} label={CRITERIA_LABELS[slug]} score={score} />
            </Fragment>
          ))}
        </details>
      ) : (
        <div className="score-peaks">
          <span>Period peak · {CRITERIA_LABELS[highest.slug]} <strong>{Math.round(highest.score.effective * 100)}%</strong></span>
          <time dateTime={highest.score.to}>{formatEuDateTime(highest.score.to, { includeSeconds: false })}</time>
          {(highest.slug !== headline || highest.score.window_id !== system.latest_window?.id) &&
            <ScoreImpact slug={highest.slug} label={CRITERIA_LABELS[highest.slug]} score={highest.score} />}
        </div>
      ))}
    </div>
  );
}

/** Exported for use by other components */
export { CRITERIA_LABELS, CRITERIA_ORDER };
