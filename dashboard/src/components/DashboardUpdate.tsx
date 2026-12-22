import { useEffect, useState } from 'react';

// A tab can outlive several container replacements. Never reload an edit or
// a pending write automatically. Check only the public same-origin shell.
export function DashboardUpdate() {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    const current = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]');
    if (!current || available) return;
    const loaded = new URL(current.src).pathname;
    const controller = new AbortController();
    let checking = false;
    let last = 0;
    async function check() {
      if (document.hidden || checking || Date.now()-last < 60000) return;
      checking = true;
      last = Date.now();
      try {
        const r = await fetch('./index.html', {
          signal: controller.signal, cache:'no-store', credentials:'omit', redirect:'error',
        });
        if (!r.ok || !r.headers.get('content-type')?.includes('text/html')) return;
        const script = /<script\b[^>]*\bsrc=["'](\/assets\/index-[\w-]+\.js)["']/.exec(await r.text())?.[1];
        if (script && script !== loaded && !controller.signal.aborted) setAvailable(true);
      } catch { /* A temporary outage is not a new version. */ }
      finally { checking = false; }
    }
    void check();
    const timer = window.setInterval(check, 5*60000);
    document.addEventListener('visibilitychange',check);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',check);
    };
  }, [available]);
  if (!available) return null;
  return <div className="discovery-banner" role="status">
    <span>Dashboard update available. Save your changes before reloading.</span>
    <button type="button" className="btn btn-sm" onClick={()=>location.reload()}>Reload dashboard</button>
  </div>;
}
