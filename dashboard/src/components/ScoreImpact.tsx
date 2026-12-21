import { impactForScore, type ServiceImpact, type SystemScoreInfo } from '../api';

function duration(seconds: number) {
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return minutes ? [minutes + ' min', rest && rest + ' s'].filter(Boolean).join(' ') : rest + ' s';
}

function percent(score: number) {
  return (score * 100).toLocaleString(undefined, {maximumFractionDigits: 1}) + '%';
}

function previousScore({ base, floor }: ServiceImpact) {
  const previous = percent(base);
  return previous === percent(floor) ? '<' + previous : previous;
}

type Props = {
  score?: SystemScoreInfo;
  slug: string;
  label: string;
  details?: boolean;
  extra?: number;
};

export function ScoreImpact({ score, slug, label, details = false, extra = 0 }: Props) {
  const info = impactForScore(slug, score);
  if (!info) return null;

  const { failures, successes, subjects, instants, span_seconds, rate } = info;
  const review = info.kind === 'criterion';
  const fleet = info.kind === 'fleet';
  const subject = review ? (info.basis === 'emitters' ? 'sender' : 'object') : (fleet ? 'sender' : 'item');
  const unit = review ? 'observation' : fleet ? 'elevated event' : 'failure';
  const observations = failures.toLocaleString() + ' ' + unit + (failures === 1 ? '' : 's');
  const scope = review && info.basis === 'pattern' ? 'one pattern'
    : subjects ? subjects.toLocaleString() + ' ' + subject + (subjects === 1 ? '' : 's') : 'one operation';
  const change = <strong>{previousScore(info)} → {percent(info.floor)}</strong>;
  if (!details) {
    return (
      <div className="impact-note">
        <span>{review ? 'Review · ' + label : 'Risk raised'} {change}</span>
        <span>{observations} · {scope}</span>
        {extra > 0 && <span>+{extra} more {extra === 1 ? 'criterion' : 'criteria'} ↑</span>}
      </div>
    );
  }

  return (
    <section className="impact-details" aria-label={review ? label + ' adjustment' : 'Operational risk adjustment'}>
      <div className="impact-note">
        <span>{review ? 'Review · ' + label : 'Operational risk floor'} · {change}</span>
        <span>{info.reason}</span>
      </div>
      <p>{observations} · {scope} · {instants.toLocaleString()} distinct times over {duration(span_seconds)}</p>
      {!review && <p className="assessment-note">
        {fleet ? 'These observations alone cannot establish a service-wide outage.' : rate !== null
          ? <>{rate > .9995 && rate < 1 ? '>99.9%' : percent(rate)} of observed outcomes failed ({successes.toLocaleString()} successes).</>
          : 'Failure rate unavailable.'}
      </p>}
    </section>
  );
}
