import tls from 'node:tls';
import { requireHybridPostgres } from './pgTlsProfile.js';

// OpenSSL 3.5 group syntax. Both initial shares matter: listing a hybrid
// group without '*' can leave clients waiting for a HelloRetryRequest.
// DEFAULT retains the provider's other groups, including P-256 for PG 16.
export const PREFERRED_GROUPS = '*X25519MLKEM768:*X25519:DEFAULT';

type TlsRuntime = Pick<typeof tls, 'DEFAULT_ECDH_CURVE' | 'createSecureContext'>;

/**
 * Process-local client defaults for this backend or the migration CLI.
 * Never enable TLS on a socket, replace trust roots or change verification.
 * An explicit operator policy takes precedence over the application default.
 */
export function configureTlsGroups(
  mode = process.env.LOGPULSE_TLS_GROUPS?.trim() || 'prefer-hybrid',
  runtime: TlsRuntime = tls,
): 'native' | 'custom' | 'unavailable' | 'prefer-hybrid' {
  if (mode === 'native') return 'native';
  if (mode !== 'prefer-hybrid') {
    throw new Error('LOGPULSE_TLS_GROUPS must be prefer-hybrid or native');
  }
  if (runtime.DEFAULT_ECDH_CURVE === PREFERRED_GROUPS) return 'prefer-hybrid';
  if (runtime.DEFAULT_ECDH_CURVE !== 'auto') return 'custom';
  try {
    runtime.createSecureContext({ ecdhCurve: PREFERRED_GROUPS });
  } catch {
    // Older installations can still talk to existing peers. Never retry a
    // failed handshake with different authentication or transport settings.
    return 'unavailable';
  }
  runtime.DEFAULT_ECDH_CURVE = PREFERRED_GROUPS;
  return 'prefer-hybrid';
}

// Opt into strict KEM negotiation only on an already verified PostgreSQL
// connection. Leave node-postgres' native PGSSLMODE handling untouched
// otherwise. Never silently retry a rejected connection with another group.
export function postgresTlsOptions(env: NodeJS.ProcessEnv = process.env, strictBuild = requireHybridPostgres) {
  const mode = env.LOGPULSE_PG_TLS_GROUPS?.trim() || (strictBuild ? 'require-hybrid' : 'inherit');
  if (strictBuild && mode !== 'require-hybrid') {
    throw Error('This PostgreSQL build requires LOGPULSE_PG_TLS_GROUPS=require-hybrid or unset');
  }
  if (mode === 'inherit') return {};
  if (mode !== 'require-hybrid') throw Error('LOGPULSE_PG_TLS_GROUPS must be inherit or require-hybrid');
  if (env.PGSSLMODE !== 'verify-full') {
    throw Error('PostgreSQL require-hybrid requires an existing PGSSLMODE=verify-full deployment');
  }
  const ssl = { minVersion: 'TLSv1.3' as const, ecdhCurve: 'X25519MLKEM768', rejectUnauthorized: true };
  tls.createSecureContext(ssl);
  return { ssl };
}

export function initializeTls(): void {
  const result = configureTlsGroups();
  if (requireHybridPostgres) console.log('[TLS] PostgreSQL requires TLS 1.3, X25519MLKEM768 and verify-full');
  if (result === 'unavailable') {
    console.warn('Hybrid TLS group preference unavailable. Keeping native TLS settings. Check Node and OpenSSL 3.5+.');
  } else {
    console.log('[TLS] Client group policy ' + result + '. Actual selection depends on the peer.');
  }
}
