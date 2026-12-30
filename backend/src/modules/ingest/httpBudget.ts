import type { FastifyRequest, FastifyReply } from 'fastify';
import { hashApiKey } from '../../middleware/apiKeys.js';
import { ingestLedger, type IngestLedger } from './ingestFlow.js';

// Each active tag can flush separately every second. Short windows let a
// collector recover before a transient burst consumes all of its retries.
// An entry only selects a rate bucket. The existing auth hook validates
// every key, its IP allowlist, expiry, scope and revocation on every batch.
const RECENT_MS = 60_000;
const SLOTS = 256;

function headerIdentity(request: FastifyRequest) {
  const header = request.headers['x-api-key'];
  if (!header || typeof header !== 'string' || request.headers.authorization) return;
  return request.ip + '/' + hashApiKey(header);
}

export function ingestHttp(ledger: IngestLedger = ingestLedger, now = Date.now) {
  const seen = new Map<string, number>();
  return {
    config: {
      rateLimit: {
        keyGenerator(request: FastifyRequest) {
          const identity = headerIdentity(request);
          const recent = identity && (seen.get(identity) ?? 0) > now();
          return (recent ? 'feed/' : 'other/') + request.ip;
        },
        max: (_req: FastifyRequest, key: string) => key.startsWith('feed/') ? 100 : 200,
        timeWindow: (_req: FastifyRequest, key: string) => key.startsWith('feed/') ? 2_000 : 60_000,
      },
    },
    // Count the final status including responses emitted before our handler.
    async onResponse(request: FastifyRequest, reply: FastifyReply) {
      const status = reply.statusCode;
      const identity = headerIdentity(request);
      if (identity && request.apiKey && status >= 200 && status < 300) {
        seen.delete(identity);
        if (seen.size >= SLOTS) seen.delete(seen.keys().next().value!);
        seen.set(identity, now() + RECENT_MS);
      } else if (identity && (status === 401 || status === 403)) {
        seen.delete(identity);
      }
      const bucket = status >= 200 && status < 300 ? 'http_2xx'
        : status === 400 ? 'http_400' : status === 401 ? 'http_401'
        : status === 403 ? 'http_403' : status === 413 ? 'http_413'
        : status === 429 ? 'http_429' : status === 503 ? 'http_503'
        : status >= 500 ? 'http_5xx' : 'http_other';
      ledger.record({ [bucket]: 1, http_ms: Math.round(reply.elapsedTime) });
    },
    async onRequestAbort() { ledger.record({ http_aborted: 1 }); },
    async onTimeout() { ledger.record({ http_timeout: 1 }); },
  };
}
