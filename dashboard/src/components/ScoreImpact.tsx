import type { SystemScoreInfo } from '../api';

function duration(seconds: number) {
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return minutes ? [minutes + ' min', rest && rest + ' s'].filter(Boolean).join(' ') : rest + ' s';
}

function percent(score: number) {
  return (score * 100).toLocaleString(undefined, {maximumFractionDigits: 1}) + '%';
}

export function ScoreImpact({ score, details = false }: { score?: SystemScoreInfo; details?: boolean }) {
  const info = score?.impact;
  if (!score || !info || info.version !== 1 || !['operation', 'fleet'].includes(info.kind) ||
      !Number.isFinite(info.floor) || !Number.isFinite(info.base) || info.floor <= info.base ||
      Math.fround(info.floor) !== Math.fround(score.effective) || typeof info.reason !== 'string' ||
      ![info.failures,info.successes,info.subjects,info.instants,info.span_seconds].every(n => Number.isFinite(n) && n >= 0)) return null;

  const { failures, successes, subjects, instants, span_seconds, rate } = info;
  const fleet = info.kind === 'fleet';
  const subject = fleet ? 'sender' : 'item';
  const observations = failures.toLocaleString() + (fleet ? ' elevated events' : ' failures');
  const scope = subjects ? subjects.toLocaleString() + ' ' + subject + (subjects === 1 ? '' : 's') : 'one operation';
  const change = <strong>{percent(info.base)} → {percent(info.floor)}</strong>;
  const knownRate = rate !== null && Number.isFinite(rate) && rate >= 0 && rate <= 1;
  if (!details) {
    return (
      <div className="impact-note">
        <span>Risk raised {change}</span>
        <span>{observations} · {scope}</span>
      </div>
    );
  }

  return (
    <section className="impact-details" aria-label="Operational risk adjustment">
      <div className="impact-note">
        <span>Operational risk floor · {change}</span>
        <span>{info.reason}</span>
      </div>
      <p>{observations} · {scope} · {instants.toLocaleString()} distinct times over {duration(span_seconds)}</p>
      <p className="assessment-note">
        {fleet ? 'These observations alone cannot establish a service-wide outage.' : knownRate
          ? <>{rate > .9995 && rate < 1 ? '>99.9%' : percent(rate)} of observed outcomes failed ({successes.toLocaleString()} successes).</>
          : 'Failure rate unavailable.'}
      </p>
    </section>
  );
}
