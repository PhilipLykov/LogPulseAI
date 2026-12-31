# Hybrid key exchange for existing connections

LogPulse prefers the TLS 1.3 group `X25519MLKEM768` in the backend and the Knex migration CLI. It combines X25519 with ML-KEM-768. The remote peer chooses from the mutually supported groups. A TLS version or an AES cipher name alone does not identify the group. An RSA or ECDSA certificate can authenticate a connection that negotiates hybrid key exchange.

## Deployment

The production Docker build checks the group list in its own Node executable. Use a Node build with OpenSSL 3.5 or later and the relevant provider enabled. The host's OpenSSL command and the binary linked into Node can differ. On a release built with a previous backend image, confirm the embedded runtime before switching traffic.

- The default `LOGPULSE_TLS_GROUPS=prefer-hybrid` uses `*X25519MLKEM768:*X25519:DEFAULT`. The stars request two initial key shares. The native group list retains compatibility with P-256 and other existing peers. An explicit application runtime group override takes priority.
- A build of Node without this OpenSSL capability logs a warning and retains its own settings. The Docker build check prevents publishing such an image from the supplied Dockerfile.
- `LOGPULSE_TLS_GROUPS=native` leaves group selection to Node and OpenSSL. A recent runtime can already prefer the hybrid group in this mode. Apply a changed environment value by recreating the backend with the existing deployment procedure.
- This preference allows classical negotiation. It makes no guarantee of post-quantum protection for a peer that only supports classical key exchange. No automatic retry changes an HTTPS URL to HTTP, disables certificate checks, or changes a PostgreSQL connection mode.

The policy applies to Node client defaults before database initialization or any scheduled work. This includes HTTPS model calls, the Telegram API, HTTPS connectors, TLS-enabled Elasticsearch and existing TLS connections from node-postgres. Individual client CA settings still apply. `pg_dump` and `psql` use their own libpq and OpenSSL. They inherit the existing PostgreSQL environment separately. A browser or an external HTTPS gateway negotiates independently of the backend.

Existing HTTP listeners, HTTP URL schemes, unencrypted collectors, database connections without TLS and stored data keep their previous formats. This feature does not install roots, create listeners, issue certificates or change the SSH daemon.

## Strict PostgreSQL connections

`LOGPULSE_PG_TLS_GROUPS=inherit` keeps the default group policy. After verifying the endpoint, set `LOGPULSE_PG_TLS_GROUPS=require-hybrid` on an existing `PGSSLMODE=verify-full` installation to require TLS 1.3 and only `X25519MLKEM768` in the Node PostgreSQL pool and Knex CLI. The explicit PostgreSQL setting takes precedence over the process-wide group preference on those connections. It leaves other clients, including libpq utilities, unchanged.

Strict mode rejects missing or weaker SSL modes, an unsupported runtime, a classical-only peer and invalid certificates. A failed connection can prevent startup. Verify the database DNS name, all failover peers, trusted roots and the actual Node build first. Mount the CA and set `NODE_EXTRA_CA_CERTS` before starting Node when a private root is required. To revert, use `inherit` and recreate the client process with the previous trust configuration. No server change or data migration is required on an already compatible cluster.

The hybrid group protects key establishment. Certificate signatures follow the existing PKI. See the [PostgreSQL 18 test procedure](pg18-templates.md).

### Strict backend artifact

Use `npm run build:pg-hybrid` in the backend directory for an explicitly strict compiled deployment. It compiles the application and replaces only the deployment policy module in `dist/config/pgTlsProfile.js` using the TypeScript profile in `profiles/pg-hybrid`. Verify that the compiled export `requireHybridPostgres` is true before distributing the artifact. The runtime still requires `PGSSLMODE=verify-full` and trusted Node roots. An unset `LOGPULSE_PG_TLS_GROUPS` selects strict mode on this artifact. A conflicting value aborts startup.

Keep this profile when replacing the image. A normal `npm run build` or a stock Dockerfile build restores the environment-controlled default. For those builds and for a standalone source-based Knex CLI, set `LOGPULSE_PG_TLS_GROUPS=require-hybrid` explicitly to retain the same guarantee. Treat the profile module, TLS policy and database configuration as one release unit. Roll back to the last verified image if startup or a verified application read fails.

## Verification

Use a known endpoint and an independently verified trust root. Avoid passing tokens, request bodies or private keys to these diagnostics.

```sh
node -p "process.versions.openssl"
openssl s_client -brief -connect "${HOST}:443" -servername "$HOST" \
  -verify_return_error -verify_hostname "$HOST" -CAfile "$CAFILE" \
  -groups '*X25519MLKEM768:*X25519:DEFAULT' </dev/null
```

Check the verified peer name, verification result and negotiated group. A separate check with `-tls1_3 -groups X25519MLKEM768` confirms hybrid support in isolation. For a gateway intentionally serving two certificate chains, verify the normally selected chain and then the alternate chain using its own trust root and advertised signature algorithm. For example, use `-sigalgs mldsa65` only for a configured ML-DSA-65 endpoint. Preserve an existing classical chain for clients that require it.

For an existing encrypted PostgreSQL endpoint, use the same OpenSSL check with `-starttls postgres` and the database port. Also perform a read through the application pool. Verify the certificate name against the configured host and inspect the session with `SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid=pg_backend_pid()`. The view confirms the TLS session but does not report the negotiated group. A private CA used with `PGSSLMODE=verify-full` normally needs both `PGSSLROOTCERT` for libpq and `NODE_EXTRA_CA_CERTS` for Node, mounted read-only before startup.

PostgreSQL 16 accepts one conventional curve through `ssl_ecdh_curve`. Do not put a hybrid group list in that option. PostgreSQL 18 introduced `ssl_groups`. Plan cluster upgrades independently, verify the server's linked OpenSSL, and test every client including backups, authentication and recovery procedures before changing the shared service. Hybrid key agreement can be introduced while retaining a compatible certificate.

SSH management is outside the application. An existing administrator can check `ssh -Q kex`, then verify the actual exchange in `ssh -v -o StrictHostKeyChecking=yes -o KexAlgorithms=mlkem768x25519-sha256 <configured-host> true`. Preserve the original identity, hostname checks and known-hosts file. Host and user signatures are independent from the negotiated exchange. Do not disable host checks when switching clients.

The backend test suite uses a short-lived local certificate and loopback-only test peers when the OpenSSL CLI and hybrid TLS are available. It exercises TLS 1.3 with hybrid-only and P-256-only peers, TLS 1.2 interoperability and rejection of a wrong host or an untrusted issuer.

## References

- [OpenSSL 3.5 group lists and initial key shares](https://docs.openssl.org/3.5/man3/SSL_CTX_set1_curves/)
- [Node TLS configuration](https://nodejs.org/docs/latest-v22.x/api/tls.html)
- [PostgreSQL 16 server settings](https://www.postgresql.org/docs/16/runtime-config-connection.html) and [PostgreSQL 18 server settings](https://www.postgresql.org/docs/18/runtime-config-connection.html)
- [OpenSSH post-quantum key agreement](https://www.openssh.com/pq.html)
