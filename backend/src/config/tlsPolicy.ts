import tls from 'node:tls';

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

export function initializeTls(): void {
  const result = configureTlsGroups();
  if (result === 'unavailable') {
    console.warn('Hybrid TLS group preference unavailable. Keeping native TLS settings. Check Node and OpenSSL 3.5+.');
  } else {
    console.log('[TLS] Client group policy ' + result + '. Actual selection depends on the peer.');
  }
}
