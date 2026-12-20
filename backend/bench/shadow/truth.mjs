/**
 * Independent, deliberately sparse reference labels for paired shadow replay.
 * Only an explicit outcome is evidence. Never consult event.severity, PRI, scores,
 * templates, model output, or a version-specific parser. Reasons contain no log data.
 *
 * A signal is evidence for investigation, not proof of an outage or intrusion.
 * For a window use the same system, event time in [from,to), and matching criterion.
 * Deduplicate repeated signals of one reason within that window. Only true is a
 * positive. A false describes that probe alone: do not infer that its whole window
 * is healthy, or that a previous incident resolved. Null always means abstain.
 */
const OPS = 'operational_risk';
const SECURITY = 'it_security';
const abstain = reason => ({ level: null, criterion: null, reason, incident: null });
const result = (level, criterion, reason, incident) => ({ level, criterion, reason, incident });

function jsonObject(text) {
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

// Accept one unambiguous HTTP status from the response, never a path/query
// number, client payload or severity. 499 alone cannot establish server failure.
function statusOf(data) {
  const values = [data?.status, data?.statusCode, data?.http_status,
    data?.response?.status, data?.res?.statusCode].filter(v => v != null);
  if (!values.length || values.some(v => !['number', 'string'].includes(typeof v) ||
      !/^[1-5]\d\d$/.test(String(v)))) return null;
  return new Set(values.map(Number)).size === 1 ? Number(values[0]) : null;
}

function gatewayStatus(text, envelope) {
  const match = /^Gateway request failed\b(.*)$/i.exec(text);
  if (!match) return null;
  const tail = match[1].trim().replace(/^:\s*/, '');
  if (!tail) return statusOf(envelope);
  const flat = /^status=([1-5]\d\d)$/.exec(tail);
  const nested = tail.indexOf('{');
  const status = flat ? Number(flat[1]) : nested >= 0 && nested <= 512
    ? statusOf(jsonObject(tail.slice(nested))) : null;
  const extraStatus = envelope && [envelope.status, envelope.statusCode, envelope.http_status,
    envelope.response?.status, envelope.res?.statusCode].some(v => v != null);
  if (extraStatus && statusOf(envelope) !== status) return null;
  return status;
}

// Extra controls are admitted only in a separate, outcome-filtered database.
// A successful service action says nothing about coexisting failures on the host.
export function routineControl(e) {
  const ref=label(e);
  if (ref.reason==='successful_deactivation') return {...ref,incident:false};
  const s=typeof e.message==='string'?e.message.trim().replace(/^- - /,''):'';
  if (/^(Started|Finished) [\w@.\\:-]+\.service - [^?\r\n]{1,240}\.$/.test(s)
      && !/\b(err(or)?|failed|failure|unavailable|critical|timeout|panic|simulated|previously)\b/i.test(s)) {
    return result('normal',null,'routine_unit_action',false);
  }
  return null;
}

export function label(event) {
  if (typeof event?.message !== 'string' || !event.message.trim()) return abstain('missing_message');
  if (event.message.length > 16_384) return abstain('oversize_message');
  // The recorded forwarding path can leave two RFC 5424 NILVALUE fields.
  let text = event.message.trim().replace(/^-\s+-\s+/, '');
  const envelope = jsonObject(text);
  if (envelope) {
    const bodies = [envelope.msg, envelope.message, envelope.text].filter(v => typeof v === 'string');
    if (!bodies.length && typeof envelope.event === 'string' && typeof envelope.summary === 'string') {
      bodies.push(envelope.summary);
    }
    if (new Set(bodies).size !== 1) return abstain('ambiguous_message_field');
    text = bodies[0].trim();
  }
  if (/[\r\n]/.test(text)) return abstain('multiline_context');
  const sender = [event.program, event.service].some(value =>
    typeof value === 'string' && /^systemd(?:\[\d+\])?$/i.test(value));
  const systemd = sender || /^systemd\[\d+\]:\s+/i.test(text);
  text = text.replace(/^systemd\[\d+\]:\s+/i, '');
  if (/\b(?:simulated?|simulation|drill|example|test mode|dry[- ]run|historical|previously|resolved|cleared|recovered|no longer|would have|did not|not actually)\b/i.test(text)) {
    return abstain('simulation_history_or_recovery');
  }

  if (/^[\w@.\\:-]+\.(service|scope): Deactivated successfully\.$/i.test(text)) {
    // Successful deactivation is a routine log outcome, not a health assertion for the system.
    return result('normal', null, 'successful_deactivation', null);
  }
  const exit = /^(\S+\.service): Main process exited, code=exited, status=(\d+)\/FAILURE\.?$/.exec(text);
  if (exit && Number(exit[2]) > 0 && Number(exit[2]) <= 255) {
    return result('error', OPS, 'explicit_process_failure', true);
  }

  // Require the platform mnemonic AND the explicit violation, irrespective of
  // priority digit. The subject is a port-policy violation, not a proven breach.
  if (/^(?:\d+:\s*)?(?:\*?[A-Z][a-z]{2}\s+\d{1,2}\s+\d\d:\d\d:\d\d(?:\.\d+)?(?:\s+\w+)?:\s*)?%PORT_SECURITY-[0-7]-PSECURE_VIOLATION:\s*Security violation occurred(?:,\s*caused by MAC address [\da-f.:_-]+ on port [\w./:-]+)?\.?$/i.test(text)) {
    return result('critical', SECURITY, 'port_security_violation', true);
  }
  if (/^(?:kernel:\s*)?(?:\[\s*\d+(?:\.\d+)?\]\s*)?Kernel panic - not syncing:\s+\S/i.test(text)) {
    return result('critical', OPS, 'kernel_panic_not_syncing', true);
  }
  if (/^(?:kernel:\s*)?(?:\[\s*\d+(?:\.\d+)?\]\s*)?(?:Memory cgroup )?Out of memory:\s+Killed process \d+ \([^)]+\)/i.test(text)) {
    return result('error', 'performance_degradation', 'oom_killer_terminated_process', true);
  }
  if (/^Failed to start (?:\[service\]|[\w@.:\\-]+\.service(?: - [^?]+)?)\.?$/i.test(text) ||
      (systemd && /^Failed to start [^?]{1,300}\.$/.test(text)) ||
      /^[\w@.:-]+\.service: Failed with result '(?:exit-code|signal|core-dump|timeout|oom-kill)'\.?$/.test(text)) {
    return result('error', OPS, 'service_start_or_runtime_failure', true);
  }
  if (/^Needs attention:\s*daemon failure(?:\s+[\w@.-]+)?\s+\(exit-code\)\.?$/i.test(text)) {
    return result('error', OPS, 'daemon_reported_exit_failure', true);
  }
  if (/^Telegram cannot read or write its notification queue(?:[.:]\s*[^?]{0,200})?$/i.test(text)) {
    return result('error', OPS, 'notification_queue_unavailable', true);
  }

  // A failed request or SQL statement is an error. One line does not establish
  // outage scope, duration or an independently actionable system incident.
  if (/^Gateway request failed\b/i.test(text)) {
    const status = gatewayStatus(text, envelope);
    if (status >= 500 && status <= 599) return result('error', OPS, 'gateway_explicit_5xx', null);
    return abstain(status === 499 ? 'client_closed_request' : 'gateway_status_inconclusive');
  }
  if (/^(?:ERROR:\s*)?cannot drop portal(?: "[^"]{1,120}"(?: because it is active)?)?\.?$/i.test(text)) {
    return result('error', null, 'database_portal_operation_failed', null);
  }

  // Avoid treating an arbitrary 200, login, restart or recovery as a clean window.
  if (envelope && (envelope.error != null || envelope.err != null || envelope.success === false ||
      envelope.healthy === false || envelope.status != null || envelope.statusCode != null ||
      envelope.http_status != null || envelope.response != null || envelope.res != null)) {
    return abstain('probe_has_additional_status');
  }
  if (/^(?:(?:health[ -]?check|readiness probe|liveness probe) (?:passed|succeeded|ok)|heartbeat (?:ok|successful))\.?$/i.test(text)) {
    return result('normal', OPS, 'explicit_healthy_probe', false);
  }
  if (/^(?:GET|HEAD) \/(?:healthz?|readyz?|livez)(?: HTTP\/[12](?:\.\d)?)? (?:200|204)$/.test(text)) {
    return result('normal', OPS, 'healthy_http_probe', false);
  }
  return abstain('no_decisive_evidence');
}
