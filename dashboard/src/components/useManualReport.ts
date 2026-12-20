import { useCallback, useEffect, useRef, useState } from 'react';
import { hasPermission } from '../utils/permissions';
import { ApiResponseError, checkReEvaluateStatus, reEvaluateSystem, type CurrentUser, type ReEvaluateResponse } from '../api';

// The drill-down remounts on navigation. Share an in-flight POST within this tab
// until its job ID is known, never between different users or systems.
type Start = Promise<ReEvaluateResponse>;
const starts = new Map<string, Start>();
const jobs = new Map<string, string>();
// Keep the last few completed snapshots only in memory and only for this login.
// The app replaces the user object on logout. No report content goes to storage.
const snapshots = new WeakMap<CurrentUser, Map<string, ReEvaluateResponse>>();
const snapshotLimit = 8;
const receiptPrefix = 'request-';
const retryMessage = 'Report start was not confirmed. Check status or use Run AI report to retry the same request.';

function requestId(pending: string | null) {
  if (pending && /^request-[a-f0-9]{32}$/.test(pending)) return pending.slice(receiptPrefix.length);
  // getRandomValues also works on a local HTTP installation.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function saved(key: string): string | null {
  if (jobs.has(key)) return jobs.get(key)!;
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function remember(key: string, id: string | null) {
  if (id) jobs.set(key, id);
  else jobs.delete(key);
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
  } catch { /* Polling still works when session storage is disabled. */ }
}

export function skippedEventNote(count?: number) {
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return '';
  return `Mark as OK previously excluded ${count.toLocaleString()} event${count === 1 ? '' : 's'} from scoring.`;
}

export function useManualReport(
  system: string, user: CurrentUser | null | undefined, onAuthError: () => void, sessionCurrent: () => boolean,
) {
  const permitted = hasPermission(user ?? null, 'events:acknowledge');
  const [denied, setDenied] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const allowed = permitted && !denied;
  const owner = user?.id;
  const key = 'logpulse.report.' + owner + '.' + system;
  const [request, setRequest] = useState<Start | undefined>(() => allowed ? starts.get(key) : undefined);
  const [job, setJob] = useState(() => allowed && owner && !request ? saved(key) : null);
  const [paused, setPaused] = useState(false);
  const [sessionChanged, setSessionChanged] = useState(false);
  const [report, setReport] = useState<ReEvaluateResponse | null>(() =>
    allowed && user && sessionCurrent() ? snapshots.get(user)?.get(system) ?? null : null);
  const [previous, setPrevious] = useState(!!report);
  const [message, setMessage] = useState(report ? 'Last completed manual report.' : '');
  const auth = useRef(onAuthError);
  useEffect(() => { auth.current = onAuthError; }, [onAuthError]);
  const sameSession = useCallback(() => {
    if (sessionCurrent()) return true;
    setSessionChanged(true);
    return false;
  }, [sessionCurrent]);

  const finish = useCallback((result: ReEvaluateResponse) => {
    if (job && saved(key) === job) remember(key, null);
    setJob(null);
    setUnconfirmed(false);
    if (result.status === 'error') {
      setMessage('Error: ' + (result.error ?? 'Report failed.'));
    } else if (result.status === 'done') {
      if (user && result.window_id) {
        const reports = snapshots.get(user) ?? new Map<string, ReEvaluateResponse>();
        reports.set(system, result);
        if (reports.size > snapshotLimit) reports.delete(reports.keys().next().value!);
        snapshots.set(user, reports);
      }
      if (result.window_id) {
        setReport(result);
        setPrevious(false);
      }
      const skipped = !result.window_id && result.event_count === 0 && skippedEventNote(result.unassessed_count);
      setMessage(skipped ? 'No risk assessment for this report. ' + skipped
        : result.message || (result.window_id ? 'Report ready.' : 'No eligible events.'));
    } else {
      setMessage('Error: Missing job identifier.');
    }
  }, [key, job, user, system]);

  useEffect(() => {
    if (!allowed || !request) return;
    let active = true;
    request.then(result => {
      if (!active || !sameSession()) return;
      setRequest(undefined);
      if (result.status === 'processing' && result.jobId) setJob(result.jobId);
      else {
        remember(key, null);
        finish(result);
      }
    }, e => {
      if (!active || !sameSession()) return;
      setRequest(undefined);
      if (e instanceof ApiResponseError && e.status === 403) { setDenied(true); return; }
      const reason = e instanceof Error ? e.message : String(e);
      if ((e instanceof ApiResponseError && e.status === 401) || /Authentication/i.test(reason)) auth.current();
      else setMessage('Error: ' + reason);
    });
    return () => { active = false; };
  }, [request, finish, key, sameSession, allowed]);

  useEffect(() => {
    if (!allowed || !job || paused) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    let misses = 0;
    const poll = async () => {
      if (!active || !sameSession()) return;
      try {
        const result = await checkReEvaluateStatus(system, job);
        if (!active || !sameSession()) return;
        failures = 0;
        misses = 0;
        if (result.status !== 'processing') {
          finish(result);
          return;
        }
        const elapsed = result.elapsed_seconds;
        const timing = elapsed != null && Number.isFinite(elapsed) && elapsed >= 0 ? ` · ${elapsed}s elapsed` : '';
        setMessage(`Preparing manual report${timing}. The server has not reported the current step.`);
        timer = setTimeout(poll, 3000);
      } catch (e) {
        if (!active || !sameSession()) return;
        if (e instanceof ApiResponseError && e.status === 403) { setDenied(true); return; }
        const reason = e instanceof Error ? e.message : String(e);
        if ((e instanceof ApiResponseError && e.status === 401) || /Authentication/i.test(reason)) { auth.current(); return; }
        if ((e instanceof ApiResponseError && e.status === 404) || /job not found|expired/i.test(reason)) {
          if (job.startsWith(receiptPrefix)) {
            // An uncommitted reservation is invisible to GET. Never let a
            // transient 404 unlock ACK or invalidate a possibly paid report.
            if (++misses < 3) {
              setMessage('Waiting for the server to confirm the report…');
              timer = setTimeout(poll, 500 * misses);
              return;
            }
            setUnconfirmed(true);
            setPaused(true);
            setMessage(retryMessage);
            return;
          }
          finish({status: 'error', error: 'The previous report has expired or is unavailable.'});
          return;
        }
        if (++failures >= 3) {
          setMessage('Error: Cannot check the report. Retry the status check without starting a new request.');
          setPaused(true);
          return;
        }
        setMessage('Connection interrupted. Checking the same report again…');
        timer = setTimeout(poll, 3000 * failures);
      }
    };
    setMessage('Checking manual report…');
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [job, system, paused, finish, sameSession, allowed]);

  // The start map covers the same turn, before the request state reaches the UI.
  const inFlight = () => !!request || !!job || starts.has(key) || denied || sessionChanged;
  const retryable = allowed && !sessionChanged && unconfirmed && paused &&
    !!job?.startsWith(receiptPrefix) && saved(key) === job && !request;

  function start(expectedDays?: number) {
    if (!owner || !user || !allowed || !sessionCurrent() || starts.has(key)) return;
    if (inFlight() && !(retryable && saved(key) === job)) return;
    setPaused(false);
    setUnconfirmed(false);
    setJob(null);
    setPrevious(!!report);
    setMessage('');
    const pending = saved(key);
    const id = requestId(pending);
    const receipt = receiptPrefix + id;
    // Persist before fetch. Reloads use a read-only lookup, never a paid POST.
    remember(key, receipt);
    const post = reEvaluateSystem(system, id, expectedDays).then(result => {
      if (result.status === 'processing' && result.jobId) {
        remember(key, result.jobId);
      }
      return result;
    }).catch((error: unknown): ReEvaluateResponse => {
      // Authorization is checked before reserveReport. A rejection of the
      // first POST cannot leave a job. A rejected retry or status lookup
      // says nothing about an earlier POST whose response was lost.
      const deniedStart = error instanceof ApiResponseError && (error.status === 401 || error.status === 403);
      if (deniedStart && pending !== receipt && saved(key) === receipt) {
        remember(key, null);
        // A new login with the same user may be waiting for this Promise.
        // Report the old rejection without expiring the new session.
        if (!sessionCurrent()) return {status:'error', error:'The previous session could not start the report.'};
      }
      if (!sessionCurrent()) return {status:'processing', jobId: receipt};
      if (error instanceof ApiResponseError && [400, 401, 403, 404, 409].includes(error.status)) {
        if (!deniedStart && saved(key) === receipt) remember(key, null);
        throw error;
      }
      // A broken connection or proxy error can mask a successful reservation.
      return {status:'processing', jobId: receipt};
    }).finally(() => starts.delete(key));
    starts.set(key, post);
    setRequest(post);
  }
  return { start, inFlight, loading: permitted && (!!request || !!job || denied || sessionChanged),
    report: allowed && !sessionChanged ? report : null, previous, retryable, denied, sessionChanged,
    message: !permitted ? '' : denied ? 'Error: Report access denied. Refresh your permissions to continue.'
      : sessionChanged ? 'Error: Your session changed. Reload the page to check the report.'
      : request ? 'Starting manual report…' : message,
    paused: allowed && paused && !sessionChanged,
    resume: () => { setUnconfirmed(false); setPaused(false); } };
}
