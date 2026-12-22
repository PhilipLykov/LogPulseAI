import type { NormalRuleFinding } from '../api';
import { auditFilters, type AuditFilter, type useRuleAudit } from './useRuleAudit';

const date = new Intl.DateTimeFormat(undefined, {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function RuleAudit({ audit, busy, reload }: {
  audit: ReturnType<typeof useRuleAudit>; busy: boolean; reload: () => void;
}) {
  if (!audit.current) return null;
  const { report, findings, filter, select, filtered, error } = audit;
  const incomplete = report && (report.completed < report.total || report.partial > 0);
  // Focus only. The operator starts the separate, bounded history check explicitly.
  function jump() {
    const button = document.getElementById('nb-rule-' + filtered[0].id)?.querySelector<HTMLButtonElement>('.mark-ok-hint button');
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  return <section className="nb-audit" aria-label="Mark OK audit">
    <div className="nb-audit-head">
      <strong>Mark OK audit · 24h</strong>
      {report && <span className={incomplete ? 'nb-caution' : ''}>
        {report.completed} of {report.total} slices checked{report.partial > 0 && ' · ' + report.partial + ' partial'}
      </span>}
      <button className="btn btn-xs btn-outline" type="button" disabled={busy || (!report && !error)}
        onClick={error === 'changed' ? reload : audit.refresh}>
        {error === 'changed' ? 'Reload rules and audit' : 'Refresh audit'}
      </button>
    </div>
    {error ? <p role="status" className="nb-caution">
      {error === 'changed' ? 'Saved rules and audit versions differ. Reload the rules to compare the same versions.'
        : error === 'denied' ? 'You do not have permission to view the audit.'
          : 'The audit is unavailable. You can still check individual rules.'}
    </p> : !report ? <p>{busy ? 'Audit paused during changes.' : 'Loading the latest audit…'}</p> : <>
      <p>{report.scanned.toLocaleString()} PostgreSQL events · {date.formatRange(Date.parse(report.from), Date.parse(report.to))} local event time
        {report.checked_at && <> · Checked {date.format(Date.parse(report.checked_at))}</>}
        {report.unsupported > 0 && <span className="nb-caution"> · External systems excluded · {report.unsupported}</span>}
      </p>
      {!findings ? <p role="status">No slices checked yet. Results are pending.</p> : <>
        <div role="group" aria-label="Filter saved rules" className="nb-audit-filters">
          {(Object.keys(auditFilters) as AuditFilter[]).map(key => {
            const n = report.rules.filter(auditFilters[key]).length;
            return <button key={key} type="button" className={key === 'Review first' && n ? 'nb-priority' : ''}
              aria-pressed={filter === key} disabled={busy || (!n && filter !== key)}
              onClick={() => select(key)}>{key} <b>{n}</b></button>;
          })}
        </div>
        {report.rules.some(auditFilters['Review first']) && <p>
          <strong className="nb-caution">Review first</strong> flags critical changes and hidden recoveries within 30 minutes of a visible failure on the same resource.
        </p>}
        <p>Filters count saved rules and may overlap. A quiet sample cannot prove a rule is safe.
          {' '}Source severity alone does not establish impact.</p>
        {filter !== 'All rules' && (filtered.length
          ? <button type="button" className="link-button" disabled={busy} onClick={jump}>Go to first rule · Check history</button>
          : <p role="status">No rules in this filter. Select All rules to reset.</p>)}
      </>}
      {busy && <p>Updates paused. Audit findings apply only to saved rules.</p>}
    </>}
  </section>;
}

function label(n: number, noun: string, plural = noun + 's') {
  return n.toLocaleString() + ' ' + (n === 1 ? noun : plural);
}

export function RuleFinding({ finding: r }: { finding?: NormalRuleFinding }) {
  if (!r) return null;
  if (r.status !== 'checked') return <div className="nb-finding">
    {{ disabled: 'Disabled', retained: 'Retains events', unsupported: 'Outside audit scope' }[r.status]}
  </div>;
  return <div className="nb-finding">
    <strong>{r.matches ? label(r.matches, 'match', 'matches') : 'No matches in sample'}</strong>
    {r.critical > 0 && <div className="nb-critical">{label(r.critical, 'critical change')}</div>}
    {r.failures > 0 && <div className="nb-caution">{label(r.failures, 'failure')}</div>}
    {r.recoveries > 0 && <div className="nb-caution">{label(r.recoveries, 'recovery', 'recoveries')}</div>}
    {r.paired > 0 && <div className="nb-critical">{r.paired} after visible failure on the same resource</div>}
    {r.starts > 0 && <div>{label(r.starts, 'start')}</div>}
    {r.warnings > 0 && <div>{label(r.warnings, 'warning')}</div>}
    {r.high_level > 0 && <div>{r.high_level} error or higher</div>}
    {r.overlap > 0 && <div>{r.overlap} also ignored by other rules</div>}
    {r.last_signal && <div title={r.last_signal}>Last signal · {date.format(Date.parse(r.last_signal))}</div>}
    {r.category && <div>{r.category.replaceAll('_', ' ')}</div>}
  </div>;
}
