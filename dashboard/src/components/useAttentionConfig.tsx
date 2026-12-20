import { useEffect, useRef, useState } from 'react';
import {
  ApiResponseError, captureSession, fetchAttentionConfig, saveAttentionConfig,
  type AttentionConfig, type AttentionMode,
} from '../api';

export const modeNames: Record<AttentionMode, string> = {
  ignore: 'Ignore completely',
  expected: 'Expected behavior',
  transient: 'Allow a short interruption',
  repeat: 'Watch for repeats',
  important: 'Always important',
};

export function useAttentionConfig(allowed: boolean, onAuthError: () => void, reset?: () => void) {
  const [session] = useState(() => captureSession());
  const [config, setConfig] = useState<AttentionConfig>();
  const [status, setStatus] = useState('');
  const [pending, setPending] = useState(false);
  const [stale, setStale] = useState(false);
  const [revision, setRevision] = useState(0);
  const serial = useRef(0);
  const lock = useRef(false);
  useEffect(() => {
    if (!allowed || !session()) return;
    const read = ++serial.current;
    const ctrl = new AbortController();
    const current = () => read === serial.current && !ctrl.signal.aborted && session();
    void fetchAttentionConfig(ctrl.signal).then(data => {
      if (!current()) return;
      setConfig(data);
      setStale(false);
      setStatus('');
    }).catch(err => {
      if (!current()) return;
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
      setConfig(undefined);
      if (err instanceof ApiResponseError && (err.status === 404 || err.status === 403)) return;
      setStale(true);
      setStatus('Could not load incident settings.');
    });
    const generation = serial;
    return () => { generation.current++; ctrl.abort(); };
  }, [allowed, session, revision, onAuthError]);

  function reload() {
    if (lock.current || !session()) return;
    serial.current++;
    setStatus('');
    setConfig(undefined);
    setStale(false);
    setRevision(n => n + 1);
  }

  async function save(next: AttentionConfig, confirmed: (response: AttentionConfig) => boolean) {
    if (!allowed || !session() || stale || !config || next.version !== config.version || lock.current) return false;
    const write = ++serial.current;
    lock.current = true;
    setPending(true);
    setStatus('');
    try {
      const response = await saveAttentionConfig(next);
      if (write !== serial.current || !session()) return false;
      if (!confirmed(response)) throw new Error('Unconfirmed update');
      setConfig(response);
      return true;
    } catch (err) {
      if (write !== serial.current || !session()) return false;
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return false; }
      if (err instanceof ApiResponseError && err.status === 400) {
        setStatus('Invalid settings. Check the selected rules, timing and dependencies.');
        return false;
      }
      setStale(true);
      setStatus(err instanceof ApiResponseError && err.status === 409
        ? 'Settings changed. Reload and compare before saving.'
        : 'Save unconfirmed. Reload to check the latest settings.');
      return false;
    } finally {
      lock.current = false;
      if (write === serial.current && session()) setPending(false);
    }
  }

  const error = status && <p role="alert" className="attention-warning">{status}{' '}
    {stale && <button className="link-button" type="button" onClick={() => { reload(); reset?.(); }}>Reload incident settings</button>}</p>;
  return { config: allowed && session() ? config : undefined, pending, stale, error, reload, save };
}
