import { logger } from '../../config/logger.js';
import { localTimestamp } from '../../config/index.js';
import { resolveEnvRef } from '../connectors/envRef.js';
import { validateUrl } from '../connectors/urlValidation.js';

/**
 * Channel adapter interface and implementations.
 * Each adapter sends a notification via its provider's API.
 *
 * OWASP A10: All URLs validated via shared SSRF-preventing validateUrl().
 */

export interface AlertPayload {
  title: string;
  body: string;
  severity: string;
  variant: 'firing' | 'resolved';
  link?: string;
  system_name?: string;
  criterion?: string;
  observation?: { score: number; threshold: number; windowEnd: string; storageFull: boolean; impact?: string; origin?: string; delayedAt?: string; returnObserved?: boolean };
}

export interface ChannelConfig {
  type: string;
  [key: string]: unknown;
}

// ── Webhook ──────────────────────────────────────────────────

async function sendWebhook(config: ChannelConfig, payload: AlertPayload, deliveryId?: string): Promise<void> {
  const url = config.url as string;
  if (!url) throw new Error('Webhook URL not configured');

  validateUrl(url);

  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json', ...(deliveryId ? { 'Idempotency-Key': deliveryId } : {}) },
    body: JSON.stringify(payload),
    redirect: 'error', // SSRF: prevent redirects to internal IPs
  });

  if (!res.ok) {
    throw new Error(`Webhook ${res.status}: ${await res.text()}`);
  }
}

// ── Pushover ─────────────────────────────────────────────────

async function sendPushover(config: ChannelConfig, payload: AlertPayload): Promise<void> {
  const token = resolveEnvRef(config.token_ref as string);
  const userKey = resolveEnvRef(config.user_key as string);

  if (!token || !userKey) throw new Error('Pushover token or user_key not configured');

  const priority = payload.variant === 'firing'
    ? (payload.severity === 'critical' ? 2 : 1)
    : -1;

  const body: Record<string, any> = {
    token,
    user: userKey,
    title: payload.title,
    message: payload.body,
    priority,
    url: payload.link,
  };

  // Priority 2 requires retry and expire
  if (priority === 2) {
    body.retry = 300;
    body.expire = 3600;
  }

  const res = await fetch('https://api.pushover.net/1/messages.json', {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error', // Prevent redirects
  });

  if (!res.ok) {
    throw new Error(`Pushover ${res.status}: ${await res.text()}`);
  }
}

// ── NTfy ─────────────────────────────────────────────────────

async function sendNtfy(config: ChannelConfig, payload: AlertPayload): Promise<void> {
  const configuredUrl = config.base_url as string | undefined;
  const resolvedUrl = configuredUrl ? resolveEnvRef(configuredUrl) : '';
  // Only fall back to public ntfy.sh if NO base_url was configured at all.
  // If one was configured but resolved empty, throw — don't silently send to public server.
  let baseUrl: string;
  if (resolvedUrl) {
    baseUrl = resolvedUrl;
  } else if (configuredUrl) {
    throw new Error('NTfy base_url is configured but resolved to empty. Check your env var.');
  } else {
    baseUrl = 'https://ntfy.sh';
  }
  const topic = config.topic as string;

  if (!topic) throw new Error('NTfy topic not configured');
  validateUrl(baseUrl);

  // Validate topic doesn't contain path traversal
  if (topic.includes('/') || topic.includes('..') || topic.includes('\\')) {
    throw new Error('NTfy topic contains invalid characters');
  }

  const priority = payload.variant === 'firing'
    ? (payload.severity === 'critical' ? '5' : '4')
    : '2';

  const headers: Record<string, string> = {
    // Strip newlines to prevent HTTP header injection (system names come from DB)
    Title: payload.title.replace(/[\r\n]/g, ' '),
    Priority: priority,
  };

  if (payload.variant === 'resolved') {
    headers.Tags = 'white_check_mark';
  } else if (payload.severity === 'critical') {
    headers.Tags = 'rotating_light';
  } else {
    headers.Tags = 'warning';
  }

  // Optional auth
  const authRef = config.auth_header_ref as string | undefined;
  if (authRef) {
    const authValue = resolveEnvRef(authRef);
    if (authValue) headers.Authorization = authValue;
  }

  const res = await fetch(`${baseUrl}/${encodeURIComponent(topic)}`, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers,
    body: payload.body,
    redirect: 'error', // SSRF: prevent redirects to internal IPs
  });

  if (!res.ok) {
    throw new Error(`NTfy ${res.status}: ${await res.text()}`);
  }
}

// ── Gotify ───────────────────────────────────────────────────

async function sendGotify(config: ChannelConfig, payload: AlertPayload): Promise<void> {
  const baseUrl = resolveEnvRef(config.base_url as string);
  const token = resolveEnvRef(config.token_ref as string);

  if (!baseUrl || !token) throw new Error('Gotify base_url or token not configured');
  validateUrl(baseUrl);

  const priority = payload.variant === 'firing'
    ? (payload.severity === 'critical' ? 10 : 7)
    : 2;

  // Use X-Gotify-Key header instead of query parameter (avoids token in logs)
  const res = await fetch(`${baseUrl}/message`, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      'Content-Type': 'application/json',
      'X-Gotify-Key': token,
    },
    body: JSON.stringify({
      title: payload.title,
      message: payload.body,
      priority,
    }),
    redirect: 'error', // SSRF: prevent redirects to internal IPs
  });

  if (!res.ok) {
    throw new Error(`Gotify ${res.status}: ${await res.text()}`);
  }
}

// ── Telegram ─────────────────────────────────────────────────

async function sendTelegram(config: ChannelConfig, payload: AlertPayload): Promise<void> {
  const token = resolveEnvRef(config.token_ref as string);
  const chatId = resolveEnvRef(config.chat_id as string);

  if (!token || !chatId) throw new Error('Telegram token or chat_id not configured');

  // Validate Telegram token format: digits:alphanumeric (no path traversal)
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
    throw new Error('Invalid Telegram bot token format');
  }

  const text = formatTelegramMessage(payload);

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
      redirect: 'error',
    });
    const reply = await res.json().catch(() => null) as {
      ok?: boolean; result?: { message_id?: number }; parameters?: { retry_after?: number };
    } | null;
    if (!res.ok || reply?.ok !== true || !Number.isSafeInteger(reply.result?.message_id)) {
      throw new TelegramDeliveryError(res.status, reply?.parameters?.retry_after);
    }
  } catch (err) {
    // Fetch and provider errors can include the token-bearing URL or chat details.
    if (err instanceof TelegramDeliveryError) throw err;
    throw new TelegramDeliveryError();
  }
}

export class TelegramDeliveryError extends Error {
  readonly retryAfter: number;
  constructor(status?: number, seconds?: number) {
    super(status ? `Telegram did not confirm delivery (HTTP ${status})` : 'Telegram transport failure');
    this.retryAfter = typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0
      ? Math.min(86400, seconds) : 0;
  }
}

export function deliveryDelay(attempt: number, err: unknown): number {
  const backoff = Math.min(900, 10 * 2 ** Math.min(7, Math.max(0, attempt - 1)));
  return err instanceof TelegramDeliveryError ? Math.max(backoff, err.retryAfter) : backoff;
}

function oneLine(s: string, max: number): string {
  const chars = Array.from(s.replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim());
  return chars.length <= max ? chars.join('') : chars.slice(0, max - 1).join('') + '…';
}

// Equality opens an alert. For a strict drop, show enough digits to keep
// the values distinct. Beyond six decimals omit the score, not the threshold.
export function alertPercentages(score: number, threshold: number, style: 'body' | 'telegram') {
  const format = (percent: number) =>
    (style === 'body' && Number.isInteger(percent) ? percent.toFixed(1) : String(percent)) + '%';
  for (let digits = style === 'body' ? 1 : 2; digits <= 6; digits++) {
    const value = Number((100 * score).toFixed(digits));
    const limit = Number((100 * threshold).toFixed(digits));
    if (score >= threshold || value < limit) return { score: format(value), threshold: format(limit) };
  }
  // Keep 0.29 readable as 29%, without implying a tiny positive limit is zero.
  const limit = 100 * threshold;
  return { score: '', threshold: format(Number(limit.toFixed(6)) || limit) };
}

// No markup, separators or repeated titles. Use the observed window time on retries.
export function formatTelegramMessage(payload: AlertPayload): string {
  const info = payload.observation;
  if (!info) return [oneLine(payload.title, 96), oneLine(payload.body, 220)].filter(Boolean).join('\n');
  const firing = payload.variant === 'firing';
  const time = new Date(info.windowEnd);
  const stamp = Number.isFinite(time.getTime()) ? ' · ' + time.toISOString().slice(0, 16).replace('T',' ') + ' UTC' : '';
  const pct = alertPercentages(info.score, info.threshold, 'telegram');
  const state = firing ? oneLine(payload.severity, 18).toUpperCase() : 'BELOW THRESHOLD';
  const name = oneLine(payload.system_name || 'LogPulse', 64);
  const criterion = oneLine(payload.criterion || 'Score', 48);
  const lines = [
    `${state} · ${name}` + (info.origin ? ' · ' + oneLine(info.origin,96) : ''),
    `${criterion}${pct.score ? ' ' + pct.score : ''} · threshold ${pct.threshold}${stamp}`,
  ];
  if (info.returnObserved) lines.push('Matching return observed. Verify service health.');
  if (info.delayedAt) lines.push('Delayed observation · '+oneLine(info.delayedAt,32));
  if (firing && info.impact) lines.push(oneLine(info.impact, 110));
  else if (firing && info.storageFull) lines.push('Repeated storage-full reports (errno 28) in this window. Check sender space and quotas.');
  return lines.join('\n');
}

// ── Dispatcher ───────────────────────────────────────────────

const ADAPTERS: Record<string, (config: ChannelConfig, payload: AlertPayload, deliveryId?: string) => Promise<void>> = {
  webhook: sendWebhook,
  pushover: sendPushover,
  ntfy: sendNtfy,
  gotify: sendGotify,
  telegram: sendTelegram,
};

export async function sendNotification(
  channelType: string,
  config: ChannelConfig,
  payload: AlertPayload,
  deliveryId?: string,
): Promise<void> {
  const adapter = ADAPTERS[channelType];
  if (!adapter) throw new Error(`Unknown channel type: ${channelType}`);

  try {
    await adapter(config, payload, deliveryId);
    logger.debug(`[${localTimestamp()}] Notification sent via ${channelType}: "${payload.title}" (${payload.variant})`);
  } catch (err) {
    logger.error(`[${localTimestamp()}] Notification failed via ${channelType}:`, err);
    throw err;
  }
}
