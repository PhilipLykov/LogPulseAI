# PostgreSQL 18.7 template processing

## Scope and evidence

The three statement fingerprints were reported from a PostgreSQL 18.7 installation on 2026-12-31 at 18:20 UTC. The sample contains 899 checks at 474.9 ms, 904 ID reads at 172 ms and 1,332 reservations at 72.8 ms on average. Those counters give about 427, 155 and 97 seconds of cumulative execution time. The sampling duration, overlap, cache state, batch distribution and server plans are unknown. No production latency or disk savings can be inferred from the local ratios.

| Original query ID | Application path | Change |
|---|---|---|
| `-7325191194278274064` | `features/vectorStore.ts`, check content against stored vectors | Read one bounded ordered range plus only hints outside it. Check model, owner, creation time and prefix hash in the same snapshot. Keep unchanged bodies out of the response. |
| `-4509435151745415880` | Same worker, fetch template IDs after the cursor | Eliminate the standalone ID query for templates. Only rows from the ordered range advance the cursor. Hints before or beyond it cannot skip a range. Summary pagination remains independent. |
| `278475857223082989` | `pipeline/dedup.ts`, reserve templates before linking | Bind four typed arrays in stable order, use UUIDv7 for new rows, preserve existing IDs. A conflict locks the template without rewriting it. Read conflicts in a second statement only if needed. |

The worker waits 12 s on startup. After committed work it waits 3.5 s, after idle work 15 s and after an error 60 s. A complete sweep sleeps 12 hours while hints remain eligible. The normal template range has 192 rows and at most 64 hints. A cancelled template statement (SQLSTATE 57014) halves the range to a minimum of 24 and scales hints down to a minimum of 16. Eight successful template pages double the reduced budget up to the original cap. The 1.5 s statement timeout stays in place. The SQLSTATE also covers explicit query cancellation. Lock contention, idle checks and summary failures do not shrink template pages.

Reservations stay capped at 250 groups. At that size the INSERT goes from 1,250 parameters to four. A second lookup of up to 250 hashes adds a round trip on conflicts. PostgreSQL [locks conflicting rows even when the update condition is false](https://www.postgresql.org/docs/18/sql-insert.html). A new statement snapshot under READ COMMITTED can see a concurrent winner. On a serialization failure the existing publication retry path still applies. An owner mismatch aborts the reservation. Only actual link changes advance `occurrence_count` and `last_seen_at` together. Retrying an unchanged link no longer refreshes the latter. The original pattern identity, stored scores, vector model, database schema and old UUIDs stay intact.

## Paired local benchmark

Baseline `a7b27b3`, candidate from this change. Disposable PostgreSQL 18.7, pgvector 1.0.0, SQL_ASCII, C locale, 128 MiB shared buffers, no parallel gather or JIT, WAL compression pglz. Two CPUs for the database, temporary memory-backed storage, Node 24.19 and local loopback. A synthetic table has 320,000 templates with randomly distributed UUIDs. Roughly one eighth have matching vector rows. The remainder have neutral text. This tests sweeping and reservation, including the conflict lookup. It excludes AI, actual scoring, delivery, durable commit latency and production disk contention.

Each row compares 100 paired trials after 13 warm-ups with alternating order and transaction rollback. The timer covers the JavaScript call and harness reads, including identical cursor setup and readback on each sweep. Eight warm-ups collect separate [EXPLAIN ANALYZE, BUFFERS and WAL](https://www.postgresql.org/docs/18/using-explain.html) plans. A savepoint restores key visibility before explaining writes. Plans exclude network and planning time. WAL here covers reservation statements alone.

| Scenario | Mean ms before → after | Sample p95 ms before → after | Mean SQL execution ms before → after | Mean WAL bytes before → after |
|---|---:|---:|---:|---:|
| Sweep 192 | 13.450 → 12.246 | 15.620 → 13.605 | 0.755 → 0.727 | 0 → 0 |
| Sweep 192 plus 64 hints | 17.348 → 15.628 | 18.700 → 17.312 | 3.090 → 1.155 | 0 → 0 |
| 250 new | 6.119 → 5.060 | 6.702 → 5.632 | 2.990 → 2.598 | 187,632 → 187,888 |
| 125 new and 125 existing | 5.639 → 4.534 | 6.283 → 5.180 | 2.797 → 1.966 | 198,186 → 100,851 |
| 250 existing | 6.157 → 3.909 | 6.792 → 4.425 | 3.030 → 1.145 | 210,021 → 13,500 |

The combined sweep with hints averaged 932 shared-buffer accesses against 1,162 before. The simple sweep showed only a small server-side improvement. New template WAL increased by about 0.14%. Reused reservations had the largest gain. A later counter update on actual links still generates WAL. Synthetic figures cannot be extrapolated to a complete ingestion cycle. For an approved rollout, compare deltas in calls, execution time, shared reads, WAL and cancellations per completed page or linked template at similar loads. Expect new query fingerprints. No autovacuum or cluster settings are part of the application change.

### Reproduction

Use a clean disposable local workspace and a fresh PostgreSQL container with networking disabled. Build the backend at the baseline revision with its locked dependencies. Place the emitted JS tree in the candidate's `backend/baseline` and compile the candidate into `backend/dist` using `npm run build`. From the candidate backend directory, with only test files mounted and no real environment file, run the following in a local Linux shell. The checked image was `pgvector/pgvector:pg18-trixie` at digest `sha256:63e9cea029fb69c2afb405eadc3e39e40d0619028d7745d203c04fd3352d3f2d`.

```sh
set -eu
id=$(docker run --rm -d --network none --cpus 2 --memory 2200m --shm-size 160m \
  --tmpfs /var/lib/postgresql:rw,size=1450m -e POSTGRES_DB=logpulse_template_bench \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e 'POSTGRES_INITDB_ARGS=--encoding=SQL_ASCII --locale=C' \
  pgvector/pgvector@sha256:63e9cea029fb69c2afb405eadc3e39e40d0619028d7745d203c04fd3352d3f2d \
  -c shared_buffers=128MB -c max_parallel_workers_per_gather=0 -c jit=off \
  -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track_planning=on -c wal_compression=pglz)
trap 'docker stop "$id" >/dev/null' EXIT
until docker exec "$id" pg_isready -h 127.0.0.1 -U postgres -d logpulse_template_bench >/dev/null
do sleep 1
done
docker run --rm --network "container:$id" --cpus 2 --memory 700m \
  --mount "type=bind,source=$PWD,target=/app,readonly" -w /app node:24-bookworm-slim \
  node tools/templates-pg18.mjs --isolated-benchmark
```

The harness requires a specifically named, empty local test database. It emits JSON lines with implementation index 0 for baseline and 1 for candidate. Arrays report mean, median and upper empirical p95. A separate two-connection check submitted 12 batches in opposite order with alternating winner commits and rollbacks. Each pair retained one row per hash and the expected insert ownership.

## Transport and monitor acceptance

The [strict connection option](transport-security.md#strict-postgresql-connections) was tested against PostgreSQL 18.7 with a loopback certificate. The client rejected a peer offering only conventional groups and accepted a TLS 1.3 server limited to `X25519MLKEM768`. Verify both the configured Node pool and the server-selected group with OpenSSL. PostgreSQL's TLS version and symmetric cipher alone cannot identify the key exchange.

A syslog producer can use an anchored host selector plus a program selector. Keep the existing system owner. Check source priority, sender identity and catch-all behavior. RFC severity 4 and 2 map to warning and critical, and textual `crit` maps to critical. These are inputs to the six scores. The configured notification threshold applies to the effective score. A single weak signal, masking, ACK, a silence or missing evidence can suppress delivery.

For a confirmed availability transition use a stable resource key, for example `Resource volume-A down` followed later by `Resource volume-A restored` from the same sender. Use that form only for genuine availability changes. A standalone `RESOLVED` can be analysed as text. It cannot identify which issue recovered. The guarded Telegram path checks the original receipt, identity, timing, eligible witnesses and remaining active incidents. It can retire an episode silently without claiming recovery.

Telegram delivery uses an outbound API, with no direct write to the syslog input. The Docker filter excludes this Compose project's own services by name. State-change-only delivery suppresses repeats in the same episode. There is no end-to-end loop guarantee if a separate database monitor turns the application's own query, logging or notification activity into new alerts. Keep one producer for each condition, use stable keys, avoid forwarding notifications back to the input and exclude the monitor's own diagnostics from its triggers. No external message is needed for the regression tests.
