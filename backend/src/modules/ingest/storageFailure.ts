const eventNames = new Set(['archive_fault', 'unhandled_exception', 'telegram_storage_fault']);

/** Require a current, structured write failure. A code, keyword or log level on its own
 * is insufficient. Never return arbitrary fields to an external notification channel. */
export function isStorageFailure(raw: string): boolean {
  if (raw.length > 16384) return false;
  const body = raw.trim().replace(/^-\s+-\s+/, '');
  if (!body.startsWith('{') || !body.endsWith('}')) return false;
  let data;
  try { data = JSON.parse(body); } catch { return false; }
  if (!eventNames.has(data?.event) || typeof data.summary !== 'string') return false;
  // The same record drives severity, scoring and Telegram. Ambiguous
  // producer flags belong to the normal analysis path, never the local floor.
  const off = (v:unknown) => v == null || v === false || v === 0 ||
    (typeof v === 'string' && /^(?:false|0|no|off)$/i.test(v.trim()));
  if ([data.success, data.resolved, data.recovered, data.simulated, data.dry_run,
    data.false_alarm, data.false_positive].some(v=>!off(v))) return false;
  if ([data.storage_full, data.disk_full].some(v=>v != null && off(v))) return false;
  const numbers = [data.errno, data.error_errno].filter(v => v != null);
  if (!numbers.length || numbers.some(n => n !== 28 && n !== '28')) return false;
  const fields = [data.summary, data.message, data.state, data.status];
  if (fields.some(v=>v != null && typeof v !== 'string')) return false;
  if ([data.state,data.status].some(v=>v && /\b(?:ok|normal|ready|available|online|up)\b/i.test(v))) return false;
  const context = fields.filter(v=>typeof v==='string').join(' ');
  if (/\b(?:resolved|recovered|restored|cleared|simulated?|simulation|test mode|previous(?:ly)?|historical|example|no longer|dry[ -]run|healthy|success(?:ful)?)\b/i.test(context)) return false;
  if (/\b(?:not|no|without|never)\s+(?:(?:a|any|an)\s+)?(?:storage|disk|no space left on device)\b/i.test(context)
      || /\b(?:storage|disk)\s+(?:is\s+)?(?:not|never)\s+full\b/i.test(context)
      || /\b(?:(?:storage|disk)\s+(?:is\s+)?full|no space left on device)\s*(?:[:=]\s*|\s+)(?:false|no|off|0)\b/i.test(context)) return false;
  const fault = /\b(?:storage (?:is )?full|no space left on device)\b/i;
  if (!fault.test(data.summary)) return false;
  // A producer can quote the original error in a retraction, including its
  // errno. Do not discard a real failure because an unrelated check was false.
  const denial = /\b(?:false[ _-]+(?:positive|alarm)|(?:did|does)(?:\s+not|n['’]t)\s+(?:occur|happen))\b/i;
  const retraction = /^(?:(?:it|this|that|the alert)\s+(?:is|was)\s+)?(?:a\s+)?false[ _-]+(?:positive|alarm)$/i;
  const absent = /^(?:it|this|that|(?:the )?(?:alert|fault|error))\s+(?:did|does)(?:\s+not|n['’]t)\s+(?:occur|happen)$/i;
  for (const field of fields) {
    if (!field || !denial.test(field)) continue;
    for (const part of field.split(/[.!?;,\r\n]+|\bbut\b/i)) {
      const clause = part.trim().replace(/\b(?:not|never)\s+(?:a\s+)?false[ _-]+(?:positive|alarm)\b/gi, '');
      if (denial.test(clause) && (fault.test(clause) || retraction.test(clause) || absent.test(clause))) return false;
    }
  }
  return true;
}
