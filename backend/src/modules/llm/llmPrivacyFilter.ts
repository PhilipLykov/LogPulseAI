/**
 * LLM Privacy Filter
 *
 * Applies configurable PII/sensitive data masking to event data
 * BEFORE it is sent to the LLM for analysis.
 *
 * This is separate from the ingest-time redaction (redact.ts) which
 * handles secrets/passwords at persistence time.  This filter focuses
 * on user-configurable privacy patterns applied at LLM-call time so
 * that stored events keep the original data but the LLM never sees it.
 *
 * Supported built-in pattern categories:
 *  - IPv4 / IPv6 addresses
 *  - Email addresses
 *  - Phone numbers (international formats)
 *  - URLs / URIs
 *  - User / home-directory paths
 *  - MAC addresses
 *  - Credit card numbers (basic Luhn-irrelevant pattern match)
 *  - Passwords / secrets (key=value patterns)
 *  - API keys / tokens (key=value and common key formats)
 *  - Usernames / login identifiers
 *  - Custom user-defined regex patterns
 */

import { undecodableOutput, OUTPUT_NOTICE } from '../pipeline/outputQuality.js';
import type { Knex } from 'knex';
import { configCache } from './aiConfig.js';

// ── Types ──────────────────────────────────────────────────────

export interface PrivacyFilterConfig {
  /** Master switch for the LLM privacy filter. */
  llm_filter_enabled: boolean;

  /** Individual built-in category toggles. */
  filter_ipv4: boolean;
  filter_ipv6: boolean;
  filter_email: boolean;
  filter_phone: boolean;
  filter_urls: boolean;
  filter_user_paths: boolean;
  filter_mac_addresses: boolean;
  filter_credit_cards: boolean;
  filter_passwords: boolean;
  filter_api_keys: boolean;
  filter_usernames: boolean;

  /** Whether to strip the `host` field from events sent to LLM. */
  strip_host_field: boolean;

  /** Whether to strip the `program` field from events sent to LLM. */
  strip_program_field: boolean;

  /** Custom regex patterns (array of { pattern, replacement } objects). */
  custom_patterns: Array<{ pattern: string; replacement: string }>;

  /** Whether to log LLM request content to llm_usage (disabled = only tokens/cost). */
  log_llm_requests: boolean;

  /** Auto-delete RAG history older than N days (0 = never). */
  rag_history_retention_days: number;
}

export const PRIVACY_FILTER_DEFAULTS: PrivacyFilterConfig = {
  llm_filter_enabled: false,
  filter_ipv4: true,
  filter_ipv6: true,
  filter_email: true,
  filter_phone: true,
  filter_urls: false,
  filter_user_paths: true,
  filter_mac_addresses: true,
  filter_credit_cards: true,
  filter_passwords: true,
  filter_api_keys: true,
  filter_usernames: true,
  strip_host_field: false,
  strip_program_field: false,
  custom_patterns: [],
  log_llm_requests: true,
  rag_history_retention_days: 0,
};

// ── Built-in Patterns ──────────────────────────────────────────

// Match the key prefix forward and retain it via $1. Avoid scanning back over
// an entire whitespace run at every position in a long log line.
// Quoted values may include escaped quotes. A JSON scalar ends before the next key.
const fieldValue = String.raw`(?:"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|(?<="\s*:\s*)(?:null|false|true|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?=\s*[,}])|\S+)`;

const PATTERN_MAP: Record<string, { regex: RegExp; placeholder: string }> = {
  filter_ipv4: {
    regex: /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\/\d{1,2})?\b/g,
    placeholder: '<IPv4>',
  },
  filter_ipv6: {
    regex: /\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b/g,
    placeholder: '<IPv6>',
  },
  filter_email: {
    regex: /\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g,
    placeholder: '<EMAIL>',
  },
  filter_phone: {
    regex: /(?:\+?\d{1,3}[\s.-]?)?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}\b/g,
    placeholder: '<PHONE>',
  },
  filter_urls: {
    regex: /https?:\/\/[^\s"'<>]+/gi,
    placeholder: '<URL>',
  },
  filter_user_paths: {
    regex: /(?:\/home\/|\/Users\/|C:\\Users\\)[^\s"'<>:;|]+/gi,
    placeholder: '<USER_PATH>',
  },
  filter_mac_addresses: {
    regex: /\b(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}\b/g,
    placeholder: '<MAC>',
  },
  filter_credit_cards: {
    regex: /\b(?:\d[ -]*?){13,19}\b/g,
    placeholder: '<CARD>',
  },
  filter_passwords: {
    // Include quoted JSON keys. Escaped quotes are data inside the value.
    regex: new RegExp(String.raw`((?:password|passwd|pwd|secret|pass_?phrase)["']?\s*[=:]\s*)` + fieldValue, 'gi'),
    placeholder: '$1<PASSWORD>',
  },
  filter_api_keys: {
    // Matches api_key/api-key/access_key/secret_key/auth_token/bearer followed by = or : and a value
    regex: new RegExp(String.raw`((?:api[_-]?key|access[_-]?key|secret[_-]?key|auth[_-]?token|bearer)(?:["']?\s*[=:]\s*|\s+))(?![=:\s])` + fieldValue, 'gi'),
    placeholder: '$1<API_KEY>',
  },
  filter_usernames: {
    // Matches user/username/login/uid/account followed by = or : and a value
    regex: new RegExp(String.raw`((?:user(?:name)?|login|uid|account)["']?\s*[=:]\s*)` + fieldValue, 'gi'),
    placeholder: '$1<USERNAME>',
  },
};

// ── Config Cache ───────────────────────────────────────────────

// A successful empty lookup keeps the installation defaults. A read error,
// malformed setting or overtaken snapshot must not disable the user's policy.
const privacy = configCache<PrivacyFilterConfig>(async db => {
  try {
    const row = await db('app_config').where({ key: 'privacy_config' }).first('value');
    const raw = !row ? {} : typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error();
    const current: PrivacyFilterConfig = { ...PRIVACY_FILTER_DEFAULTS, ...raw };
    for (const [key,value] of Object.entries(PRIVACY_FILTER_DEFAULTS)) {
      if (typeof value === 'boolean' && typeof raw[key] !== 'undefined' && typeof raw[key] !== 'boolean') throw Error();
    }
    if (!Array.isArray(current.custom_patterns)) throw Error();
    for (const cp of current.custom_patterns) {
      if (!cp || typeof cp.pattern !== 'string' || !cp.pattern ||
        (cp.replacement !== undefined && typeof cp.replacement !== 'string')) throw Error();
      new RegExp(cp.pattern,'gi');
    }
    return current;
  } catch {
    // Config values and query errors can contain sensitive literals.
    throw new Error('Privacy settings unavailable or invalid. Analysis deferred.');
  }
}, 60_000);

export function invalidatePrivacyFilterCache(): void {
  privacy.clear();
}

export async function loadPrivacyFilterConfig(db: Knex): Promise<PrivacyFilterConfig> {
  return privacy.resolve(db);
}

// ── Filter Function ────────────────────────────────────────────

// Mosquitto logs both clients and bridges with (pN, cN, kN, u'username').
// Require the tuple. An isolated u'...' is also common in unrelated code.
const brokerLogin = /\(p\d{1,3},[ \t]*c[01],[ \t]*k\d{1,5},[ \t]*u'/i;

export function hasBrokerLogin(text: string, config: PrivacyFilterConfig): boolean {
  return config.llm_filter_enabled && config.filter_usernames && brokerLogin.test(text);
}

function maskBrokerLogins(text: string): string {
  // Usernames may include spaces, quotes and even the terminator. Bound the
  // reverse search to this record, not the rest of a possibly large batch.
  // A prefix truncated by discovery may have no closing delimiter.
  const parts: string[] = [];
  let start = 0;
  const finish = (end: number) => {
    const rest = text.slice(start,end);
    const lineBreak = rest.search(/[\r\n]/);
    const line = lineBreak < 0 ? rest : rest.slice(0,lineBreak);
    let close = line.lastIndexOf("').");
    if (close < 0 && lineBreak >= 0) close = rest.lastIndexOf("').");
    parts.push('<USERNAME>');
    // Do not release a tail such as "').suffix" from a clipped name.
    // Preserve separate records and evidence following an actual boundary.
    if (close >= 0 && (close + 3 === rest.length || /[\s;,]/.test(rest[close+3]))) {
      parts.push(rest.slice(close));
    }
  };
  for (const marker of text.matchAll(new RegExp(brokerLogin.source, 'gi'))) {
    if (start) finish(marker.index!);
    else parts.push(text.slice(0,marker.index));
    parts.push(marker[0]);
    start = marker.index! + marker[0].length;
  }
  finish(text.length);
  return parts.join('');
}

/**
 * Apply privacy filter to a single text string.
 * Returns the filtered string with PII replaced by placeholders.
 */
export function filterText(text: string, config: PrivacyFilterConfig): string {
  if (!config.llm_filter_enabled || !text) return text;

  if (!hasBrokerLogin(text, config)) return applyPatterns(text, config);
  // Mask before another filter rewrites punctuation inside a quoted name.
  const filtered = applyPatterns(maskBrokerLogins(text), config);
  if (config.custom_patterns.length) {
    // An existing rule may use the unmasked name to hide other fields, e.g.
    // the MQTT client. If the two orders disagree on a custom match, suppress
    // the field rather than silently disclosing what the old rule removed.
    const previous = applyPatterns(text,config,false);
    const custom = applyCustom(previous,config);
    if (custom !== previous && (!hasBrokerLogin(custom,config) || maskBrokerLogins(custom) !== filtered)) {
      return '<FILTERED>';
    }
  }
  return filtered;
}

function applyPatterns(text:string, config:PrivacyFilterConfig, custom = true): string {
  let result = text;

  // Apply built-in patterns
  for (const [key, { regex, placeholder }] of Object.entries(PATTERN_MAP)) {
    if ((config as any)[key]) {
      // Reset lastIndex for global regexes
      regex.lastIndex = 0;
      result = result.replace(regex, placeholder);
    }
  }

  return custom ? applyCustom(result,config) : result;
}

function applyCustom(text:string,config:PrivacyFilterConfig): string {
  let result = text;
  for (const cp of config.custom_patterns) {
    if (!cp.pattern) continue;
    try {
      const re = new RegExp(cp.pattern, 'gi');
      result = result.replace(re, cp.replacement || '<FILTERED>');
    } catch {
      // Invalid regex — skip silently
    }
  }

  return result;
}

/**
 * Apply privacy filter to an event object prepared for LLM scoring.
 * Returns a new object with filtered fields.
 */
export function filterEventForLlm(
  event: { message: string; severity?: string; host?: string; source_ip?: string; program?: string },
  config: PrivacyFilterConfig,
): { message: string; severity?: string; host?: string; source_ip?: string; program?: string } {
  const message = undecodableOutput(event.message) ? OUTPUT_NOTICE : event.message;
  if (!config.llm_filter_enabled) return message === event.message ? event : { ...event, message };

  return {
    message: filterText(message, config),
    severity: event.severity,
    host: config.strip_host_field ? undefined : (event.host ? filterText(event.host, config) : event.host),
    source_ip: event.source_ip ? filterText(event.source_ip, config) : event.source_ip,
    program: config.strip_program_field ? undefined : (event.program ? filterText(event.program, config) : event.program),
  };
}

/**
 * Apply privacy filter to a meta-analysis event object.
 * Returns a new object with filtered message field.
 * Uses a generic to preserve the exact shape of the input object.
 */
export function filterMetaEventForLlm<T extends { message: string }>(
  event: T,
  config: PrivacyFilterConfig,
): T {
  const message = undecodableOutput(event.message) ? OUTPUT_NOTICE : event.message;
  if (!config.llm_filter_enabled) return message === event.message ? event : { ...event, message };

  return {
    ...event,
    message: filterText(message, config),
  };
}
