import type { NormalizedEvent } from '../../types/index.js';
import { textPrefix } from '../llm/textPrefix.js';

// In Unicode mode a valid surrogate pair is a single supplementary code point.
// Keep column lengths stable, including for varchar fields at their limits.
const invalidText = /[\u0000\uD800-\uDFFF]/u;
function text(value: string): string {
  if (!invalidText.test(value)) return value;
  return value.replace(/[\u0000\uD800-\uDFFF]/gu, c => c === '\0' ? '␀' : '�');
}

// JSON.stringify emits NUL and lone surrogates as escapes. JSONB decodes them
// even in object keys. Consume escaped backslashes in pairs to preserve literal
// \u0000 text. Choose an unused marker so different keys cannot collapse.
export function postgresJson(raw: Record<string, unknown>, onRepair?: () => void): string {
  const json = JSON.stringify(raw);
  if (!/\\u(?:0000|d[89a-f])/.test(json)) return json;
  let prefix = '⟦U+';
  if (json.includes(prefix)) {
    const used = new Set(Array.from(json.matchAll(/⟦U\d+\+/g), match => match[0]));
    let i = 0;
    do { prefix = '⟦U' + ++i + '+'; } while (used.has(prefix));
  }
  const result = json.replace(/\\\\|\\u(0000|d[89a-f][0-9a-f]{2})/g,
    (match, code) => code ? prefix + code.toUpperCase() + '⟧' : match);
  if (result !== json) onRepair?.();
  return result;
}

export function discoveryFields(event: NormalizedEvent) {
  return {
    host: event.host ? text(event.host) : null,
    source_ip: event.source_ip ? text(event.source_ip) : null,
    program: event.program ? text(event.program) : null,
    facility: event.facility ? text(event.facility) : null,
    severity: event.severity ? text(event.severity) : null,
    message_sample: text(textPrefix(event.message, 512)),
    received_at: event.timestamp,
  };
}

// Only project after routing, redaction and computing the original delivery
// digest. Never put a display replacement into a UUID or a connector identity.
export function storageFields(event: NormalizedEvent, stats: { unicode_repaired: number }) {
  let changed = false;
  const field = (value?: string) => {
    if (value == null) return null;
    const safe = text(value);
    if (value !== safe) changed = true;
    return safe;
  };
  let { raw, connector_id, external_id } = event;
  const badConnector = connector_id != null && invalidText.test(connector_id);
  const badExternal = external_id != null && invalidText.test(external_id);
  if (badConnector || badExternal) {
    let key = 'logpulse_invalid_ids';
    while (raw && Object.hasOwn(raw, key)) key += '_';
    raw = { ...raw, [key]: {
      connector_id: badConnector ? connector_id : undefined,
      external_id: badExternal ? external_id : undefined,
    } };
    if (badConnector) connector_id = undefined;
    if (badExternal) external_id = undefined;
  }
  const fields = {
    message: field(event.message), severity: field(event.severity), host: field(event.host),
    source_ip: field(event.source_ip), service: field(event.service), facility: field(event.facility),
    program: field(event.program), trace_id: field(event.trace_id), span_id: field(event.span_id),
    connector_id: connector_id ?? null, external_id: external_id ?? null,
    raw: raw ? postgresJson(raw, () => { changed = true; }) : null,
  };
  if (changed || badConnector || badExternal) stats.unicode_repaired++;
  return fields;
}
