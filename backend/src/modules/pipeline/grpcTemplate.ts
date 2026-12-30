// A stable key for structured gRPC records with transport status OK. Keep the
// original bytes of every value except the top-level request UUID. A normal
// JSON re-serialization could round a large ID or hide a duplicate key.
export function grpcSuccessTemplate(message: string): string | undefined {
  if (!message.startsWith('INFO\t') || message.length > 8192 || !message.endsWith('}') ||
      message.includes('\\') || !message.includes('"grpc_code"')) return;
  const prefix = /^INFO\t[\w.-]{1,96}\t(?=\{)/.exec(message)?.[0];
  if (!prefix) return;
  const body = message.slice(prefix.length);
  let data;
  try { data = JSON.parse(body); } catch { return; }
  if (data.grpc_code !== 0 || typeof data.grpc_service !== 'string' || !data.grpc_service ||
      typeof data.grpc_method !== 'string' || !data.grpc_method ||
      typeof data.request_id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.request_id) ||
      data['request.dispatch_throttled'] !== false || data['request.datastore_throttled'] !== false ||
      !Object.hasOwn(data, 'raw_request')) return;
  // Split only the outer object. No escape characters are admitted above.
  // Nested objects and arrays keep their exact order, numbers and strings.
  const pairs = new Map<string, string[]>();
  let start = 1, depth = 0, quoted = false;
  for (let i = 1; i < body.length; i++) {
    const c = body[i];
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (!depth && (c === ',' || c === '}')) {
      const field = body.slice(start, i).trim();
      const key = /^"([a-zA-Z0-9_.-]{1,96})"\s*:/.exec(field)?.[1];
      if (!key) return;
      const prior = pairs.get(key);
      // Streaming logs can physically repeat the raw_response key. JSON.parse
      // keeps only the last one. Preserve every element and its sequence.
      if (prior) {
        if (key !== 'raw_response') return;
        prior.push(field);
      } else pairs.set(key, [key === 'request_id' ? '"request_id":"<UUID>"' : field]);
      start = i + 1;
      continue;
    }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  return prefix + '{' + [...pairs.keys()].sort().map(k => pairs.get(k)!.join(',')).join(',') + '}';
}
