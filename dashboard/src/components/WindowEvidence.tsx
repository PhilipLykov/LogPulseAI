import { EventHistoryButton } from './EventHistory';
import { useEffect, useState } from 'react';
import { ApiResponseError, fetchReportEvidence, type ReportEvidence } from '../api';

type Props = { systemId: string; windowId: string; onAuthError: () => void };

export function WindowEvidence(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <div className="window-evidence">
      <button type="button" className="btn btn-xs btn-outline" aria-expanded={open}
        onClick={() => setOpen(value => !value)}>
        {open ? 'Hide' : 'Show'} window evidence
      </button>
      {open && <EvidenceRows key={props.systemId + '/' + props.windowId} {...props} />}
    </div>
  );
}

function EvidenceRows({ systemId, windowId, onAuthError }: Props) {
  const [data, setData] = useState<ReportEvidence>();
  const [message, setMessage] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    fetchReportEvidence(systemId, windowId, ctrl.signal).then(result => {
      if (ctrl.signal.aborted) return;
      const rows = result.events;
      if (result.window_id !== windowId || result.system_id !== systemId || !Array.isArray(rows)
          || !Number.isSafeInteger(result.total) || result.total > 26 || rows.length > result.total
          || new Set(rows.map(row => row.id)).size !== rows.length
          || rows.some(row => row.system_id !== systemId || !row.id || typeof row.message !== 'string'
            || typeof row.timestamp !== 'string' || !Number.isFinite(Date.parse(row.timestamp)))) {
        throw new Error('Unexpected evidence');
      }
      setData(result);
    }).catch(err => {
      if (ctrl.signal.aborted) return;
      if (err instanceof ApiResponseError && err.status === 401) onAuthError();
      else setMessage(err instanceof ApiResponseError && [403, 404, 409].includes(err.status)
        ? 'Evidence unavailable for this report.' : 'Could not load evidence.');
    });
    return () => ctrl.abort();
  }, [systemId, windowId, onAuthError, attempt]);

  if (message) return (
    <p role="alert">{message}{' '}
      <button className="btn btn-xs btn-outline" type="button" onClick={() => {
        setMessage(''); setAttempt(n => n + 1);
      }}>Retry</button>
    </p>
  );
  if (!data) return <p role="status">Loading evidence…</p>;
  if (!data.total) return <p role="status">This report has no linked events.</p>;
  return (
    <section aria-label="Window evidence">
      <p className="assessment-note">
        {data.events.length} of {data.total} linked events · UTC · Selected examples and score peaks.
        {data.events.length < data.total && ' Some events are unavailable.'}
        {data.events.some(e => e.program === 'systemd' && /\bFinished /.test(e.message)) &&
          ' Finished confirms one run only.'}
      </p>
      <ol>
        {data.events.map(e => (
          <li key={e.id}>
            <div>
              <time dateTime={e.timestamp}>{e.timestamp.replace('T', ' ').replace(/(?:\.000000)?Z$/, '')}</time>
              <strong>{e.severity || 'Unknown'}</strong>
              <span>{[e.host, e.program].filter(Boolean).join(' · ')}</span>
            </div>
            <div className="window-evidence-log">{e.message}</div>
            <EventHistoryButton event={e}/>
          </li>
        ))}
      </ol>
    </section>
  );
}
