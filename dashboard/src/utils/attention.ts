import type { AttentionMode, AttentionPolicy } from '../api';

export interface PolicyDraft {
  mode: AttentionMode;
  grace: string;
  count: string;
  period: string;
  confirmed: boolean;
}

export function policyDraft(initial?: AttentionPolicy): PolicyDraft {
  return {
    mode: initial?.mode || 'ignore',
    grace: String(initial?.grace_seconds ?? 120),
    count: String(initial?.repeat_count ?? 3),
    period: String(initial?.repeat_seconds ?? 600),
    confirmed: false,
  };
}

export function timingError({ mode, grace, count, period }: PolicyDraft) {
  const between = (text: string, low: number, high: number) =>
    /^[0-9]+$/.test(text) && Number(text) >= low && Number(text) <= high;
  if (mode === 'transient' && !between(grace, 1, 86400)) return 'Enter a whole number from 1 to 86,400 seconds.';
  if (mode === 'repeat') {
    if (!between(count, 2, 1000)) return 'Choose a whole number from 2 to 1,000 occurrences.';
    if (!between(period, 1, 604800)) return 'Enter a whole number from 1 to 604,800 seconds.';
  }
  return '';
}

export function createPolicy({ mode, grace, count, period }: PolicyDraft) {
  if (mode === 'ignore') return undefined;
  if (mode === 'transient') return { mode, grace_seconds: Number(grace) };
  if (mode === 'repeat') return { mode, repeat_count: Number(count), repeat_seconds: Number(period) };
  return { mode };
}
