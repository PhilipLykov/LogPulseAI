function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Fluent Bit HTTP JSON output puts a string OTLP body in log and its levels
 * under __internal__. Keep the outer ISO timestamp (nanoseconds lose precision
 * in JS) and never copy arbitrary attributes or duplicate the body into raw.
 */
export function adaptFluentOtlp(entry: unknown): unknown {
  if (!record(entry) || entry.collector !== 'fluent-bit' ||
      typeof entry.log !== 'string' || !record(entry.__internal__)) return entry;
  const meta = entry.__internal__.log_metadata;
  if (!record(meta) || !record(meta.otlp)) return entry;

  const otlp = meta.otlp;
  const result = { ...entry };
  result.message ??= result.msg ?? result.short_message ?? result.body ?? entry.log;
  const level = otlp.severity_number;
  if (typeof level === 'number' && Number.isInteger(level) && level >= 1 && level <= 24) {
    result.severity_number ??= level;
  }
  if (typeof otlp.severity_text === 'string' && /^[\x20-\x7e]{1,64}$/.test(otlp.severity_text)) {
    result.severity_text ??= otlp.severity_text;
  }

  // Some builds serialize binary IDs as lossy strings. Do not guess their value.
  const trace = otlp.trace_id;
  if (result.traceId == null && typeof trace === 'string' && /^(?!0{32}$)[a-f\d]{32}$/i.test(trace)) {
    result.trace_id ??= trace.toLowerCase();
  }
  const span = otlp.span_id;
  if (result.spanId == null && typeof span === 'string' && /^(?!0{16}$)[a-f\d]{16}$/i.test(span)) {
    result.span_id ??= span.toLowerCase();
  }
  const service = record(otlp.attributes) ? otlp.attributes['service.name'] : undefined;
  if (result.service_name == null && result.application == null && typeof service === 'string' &&
      /^[a-z0-9_][a-z0-9_.:-]{0,254}$/i.test(service)) {
    result.service ??= service;
  }
  delete result.log;
  delete result.__internal__;
  return result;
}
