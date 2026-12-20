// Isolate operator expressions from the UI. The caller terminates slow checks.
self.onmessage = (e: MessageEvent<[string, string, string | null][]>) => {
  for (const [field, pattern, sample] of e.data) {
    try {
      const re = new RegExp(pattern, 'i');
      if (sample != null && !re.test(sample)) {
        self.postMessage({ mismatch: field });
        return;
      }
    } catch {
      self.postMessage({ invalid: field });
      return;
    }
  }
  self.postMessage({});
};
