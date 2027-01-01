# Ingestion reliability

## Delivery boundary

Fluent Bit sends independent batches for active tags. With a one-second flush interval a modest system can generate more than 200 HTTP requests per minute. The ingest endpoint has its own Fastify rate-limit store. A previously authorized X-API-Key from the same IP with a successful batch in the last minute uses a shared per-IP allowance of 100 requests per two seconds. A short window bounds the time to retry. Other ingest requests use 200 per minute per IP. Other API routes retain their existing shared limit. The collector field in a JSON body cannot select a faster bucket.

The in-process rate classifier retains up to 256 recent IP and header digest pairs. It grants no permissions. Authorization, scope, expiry and IP restrictions are checked on each request. A failed credential check evicts the pair. On restart every credential starts in the ordinary ingest bucket. A 429 remains a failed delivery and clients must respect Retry-After. For a larger deployment measure burst size, database capacity and retries before tuning. See the [Fastify plugin](https://github.com/fastify/fastify-rate-limit) and the [Fluent Bit HTTP output](https://github.com/fluent/fluent-bit/blob/v5.2.2/plugins/out_http/http.c).

## Large collector deliveries

Normal batches are capped at 1,000 entries. A batch in which every entry carries `collector: "fluent-bit"` has a compatibility limit of 8,192 entries. Only after successful API key authorization can a homogeneous collector flush reach 65,536 entries. Fastify still enforces its 50 MiB request limit. The larger count budget is for compact records, for example when a collector drains a buffer. Clients sending mixed or larger batches must partition them at the source. Preserve timestamps and sender identities across retries.

Up to two large flushes can run per backend process. An additional large flush receives 503 so it can retry later. The handler yields to the event loop every 512 normalized input entries. It reassembles multiline data across the request, keeps a single delivery map, checks source ownership and writes at most 100 rows per statement inside one transaction. A failure during the last insert rolls back the earlier inserts. Admission applies after body parsing. Monitor memory, database latency, `large_flushes`, `large_deferred`, `oversized`, `http_400` and `http_413`. An oversized request may be a permanent rejection at the collector and needs reconciliation from its rejected directory.

## PostgreSQL text

Source selection, filtering, redaction and the delivery digest precede the database projection. PostgreSQL text cannot store U+0000. In text columns a visible ␀ replaces it, and an orphan UTF-16 surrogate becomes �. In JSONB the writer marks unrepresentable characters, including those in object keys, with a non-colliding Unicode marker. Valid pairs and literal backslash escapes are preserved. Malformed connector and external identifiers move into the redacted metadata to avoid assigning a synthetic identity. Only the affected representations change. The original wire bytes cannot be reconstructed from the displayed text. A real database error still rolls back the batch and returns an error for retry.

## Reconcile the same intervals

Compare differences for the same running processes. The backend resets its counters on restart and writes an aggregate snapshot every five seconds on Linux to `/dev/shm/logpulse-ingest.json`. Each request contributes its final status, including early rejections. Use the last complete minutes and account for in-flight buffers and snapshot lag.

* Check `http_429`, `http_400`, `http_401`, `http_403`, `http_413`, `http_503`, other `http_5xx`, `http_other`, `http_timeout` and `http_aborted`. An interrupted request may have no final status. Total response time is `http_ms`.
* Check `db_failures`, the subset `db_encoding_failures`, `discovery_failures` and `unicode_repaired`. Repairs count distinct projected rows per successful batch, including replays. Aborted attempts may count the same records multiple times.
* For a completed interval verify `accepted = inserted + within_batch + previously_seen`. Inspect blank, invalid, unmatched, oversized and partial results separately. Multiline assembly and structured expansion can change the number of records. The delivery digest and AI grouping serve different purposes.
* Compare the HTTP output counters in Fluent Bit /api/v1/metrics with /api/v1/storage, tail long-line counters, filter drops and the host UDP receive error counters. A dropped output record is a failed delivery attempt after retry exhaustion or permanent failure. It is not a count of unique missing event IDs. Retain original sender logs to reconcile and replay any missing data.
* A tail cursor only records the input position. Recovery of buffered output also requires the persistent chunk directory. Check disk capacity, recent terminal failures and source identifiers before any restart.
* Monitor outstanding window jobs separately from unscored events. Compare a fixed receipt interval over time and exclude acknowledged events from pending counts. Do not mark old work as completed to make the queue shorter.

## Collector 5.2.2

The collector writes pending chunks to `/fluent-bit/tail-db/buffer` on the existing tail volume. Keep the cursor database and that directory together. The output backlog has a 1G logical limit, the rejected chunk store has a 256M limit, and the in-memory chunk target is 48. Allow extra disk space for chunk metadata, cursor writes and other volume usage. Alert on any increase in drops, failed retries, skipped lines, rejected chunks or kernel receive errors. Track backlog growth and free space. Check the [storage documentation](https://docs.fluentbit.io/manual/administration/buffering-and-storage) and [dead letter queue](https://docs.fluentbit.io/manual/administration/dead-letter-queue).

HTTP output retries up to 12 times using the standard scheduler. Keep `Throttle Off` for this image. In the isolated 503 test the throttled output lost a pending delivery at graceful shutdown. With regular retries the persisted chunk survived the same test. Temporary failures, disk pressure beyond the limit, malformed data, UDP during downtime, unflushed multiline state and power loss still need independent monitoring. A replayed request can repeat a successful write if its acknowledgement was lost.

Docker tail can accept physical lines up to a 1M buffer. Larger lines may still be skipped and the API has its own event length limits. The self-log filter matches numbered backend, dashboard and log-collector containers in the configured Compose project. Set `LOGPULSE_COMPOSE_PROJECT` to the actual prefix if running the collector separately. Confirm unrelated services with similar names still arrive.

Before switching, verify storage permissions and available capacity. Wait for delivery to be current, preserve the old configuration and the volume, and avoid parallel collectors using the same cursor. After restart check filesystem chunks, delivered totals and API insertions. Counters restart at zero. If rolling back to memory-only mode, preserve undelivered files for replay. A rollback does not automatically import the disk backlog.

For rejected deliveries first preserve an offline copy of the rejected chunks and original source logs. Treat them as sensitive. Fix the rejection and replay a sample through an isolated receiver, preserving tags, times and message identities. Reconcile accepted, duplicate and new rows before replaying further. Never move rejected files blindly into an active cursor directory.

Run `python docker/fluent-bit/test-full-config.py` and `python docker/fluent-bit/test-delivery-restart.py` on local Docker Desktop with the pinned images cached. They exercise the real collector with synthetic logs, temporary volumes and isolated HTTP responders.

## Backlog of structured RPC calls

A transport status of OK is not evidence of authorization, healthy latency or recovery. The analysis worker retains all such results for ordinary scoring. In a PostgreSQL source with standard prompts, no custom criterion instructions and active template caching, a complete INFO gRPC record may use a stable template. The event must have a source, host and program, a request UUID, numeric gRPC code zero, a raw request and two explicit false throttle flags.

The key ignores the top-level request UUID and the order of distinct top-level object fields. The fields of every participant, exact latency, request, application response, nested array order, number spelling and all occurrences of streamed responses are preserved. Repeated response keys keep their order even when the JSON reader would only expose the last one. Other duplicate top-level keys, escaped, malformed, oversized or unrecognized messages fall back to ordinary processing. There is no change to event delivery, history, acknowledgements, incident attribution or retention. No blanket score is assigned. A reduction in representatives is not a measured reduction in paid calls.

Check the per-event queue with a fixed time cohort. At the same time count the new arrivals and the number of records published in a short rolling period. A count of waiting windows can lag progress on individual events because one pending row can still block completion of its window.

## Keep historical work moving

A PostgreSQL scoring page can include a due window, the oldest reserve and recent arrivals. When those lanes are busy a short pass might publish only the first few requests. Scheduled batches of four or more representatives continue to serve three fresh groups per non-fresh position while both are available. Within the non-fresh positions alternate groups older than the selected window start with those in the due range. A group follows its newest member. Each lane keeps its original order, unused slots remain available, and the worker never splits a group to meet a ratio. At the default size of 40, fully occupied lanes contribute 30 fresh, five oldest and five due representatives.

Compare a fixed oldest interval over time. An overall falling backlog or the number of events older than an hour can conceal starvation of the oldest day.

## Waiting windows

For PostgreSQL meta-analysis a pending event in a window blocks publication. The worker checks the half-open interval for one eligible pending event before it joins scores and ranks examples. This preflight and the full evidence calculation use the same repeatable-read transaction and normal-behavior masks. Acknowledged events never block the window. If the preflight finds a pending event, the worker defers the job and leaves scores untouched. Ready windows still use the full evidence calculation and its exact pending count. A timeout or database error is never evidence that a window is ready.

Track the oldest pending event, the number of eligible rows for a fixed interval, and actual publication times, separately from the count of waiting windows. The quick check reduces work on blocked windows and has a small cost for a ready window. It neither consumes model credits nor changes the number of events needing a score.

## Unreadable output

A redacted event containing a single repaired character still follows the normal analysis path. The event and summary prompts use a data-quality notice for highly corrupted fragments with at least eight Unicode replacement characters, two control markers, at least 25% replacement characters and at least 40% combined corruption. Readable words, status codes and common short conditions prevent this conversion. This is a conservative signal of decoding failure and does not prove that a service is healthy, failed or recovered. It cannot reconstruct the source bytes.

For standard cached scoring, low or missing severity in the same UTC minute may share that notice within the same system, source, host, program, service, address, facility and severity. Events with higher severity or insufficient source identity do not share this new template. The stored event and its delivery digest remain independent. The first repair should be at the producer if a tool streams an archive or other binary file to stdout. Send diagnostic text to the log and direct the payload to its intended file or transport.

## Scheduling during a burst

On full PostgreSQL pages of at least 32 rows, if the newest portion of the page fits within 30 minutes the priority query covers the entire last 30 minutes of event time. It prefers emergency through critical over errors and takes older records first within each class. This prevents a large low-level burst from hiding an earlier failure. For lower rates the worker checks up to four page lengths, capped at 20,000, before filtering for severity. At most one eighth of a page is reserved this way. The normal time and ownership predicates, deferred template exclusions, oldest reserve and outstanding-window reserve remain in force. Older buried records outside the sample must advance through the ordinary queue.

Evidence checks skip expensive Unicode scans when there is no candidate level, impact or outcome. A standalone successful run or a passing total with zero failures does not get priority solely because its stream was labelled error. Additional failure text remains eligible. This never marks a record as recovered.

The scheduled time-sliced worker interleaves whole template groups inside each age lane for batches of four or more. Every other turn is reserved for the original order. A higher level or direct evidence of harm in any sibling can promote its group. A low label alone cannot defer an explicit loss of service for another 80 seconds. This does not change event scores, silence or recovery rules, request budgets, cache keys, or retry ownership. A priority match is a scheduling hint and can be wrong in either direction.

## Write-ahead log pressure during catch-up

PostgreSQL logs changes before writing dirty table and index pages to disk. With full-page writes enabled, the first change to a page after a checkpoint can include an image of the page in WAL. Frequent checkpoints and widely scattered index inserts can amplify both WAL and archive growth. Review the [WAL configuration guidance](https://www.postgresql.org/docs/16/wal-configuration.html). Keep durability and full-page writes enabled.

New HTTP events use UUIDv7 in the UUID primary key and the existing expression index on its text form. The time component tracks ID generation during ingest and can disclose approximate arrival time. Use the stored event and receipt clocks for analysis. Never use the ID for authentication or source time. Existing IDs and references stay valid. Delivery identity still uses the normalized content digest and event timestamp. Replaying a v4-era record cannot change its ID. A replay receipt still uses UUIDv5 over the complete submitted content digest. No data rewrite or new index is needed.

### Measure before tuning

* Measure the changes in `wal_bytes`, `wal_fpi` and `stats_reset` in `pg_stat_wal` over equal intervals. In PostgreSQL 16 compare `checkpoints_req` and `checkpoints_timed` in `pg_stat_bgwriter`. Check reset times before subtracting. Use `pg_stat_archiver` to track progress and failures independently.
* If available, aggregate `pg_stat_statements` by database and operation. Compare inserts, scoring updates and jobs per interval. Nested SQL and data-modifying CTEs can affect attribution. Do not equate query row counts with inserted records. Use the ingest ledger. Compare similar message sizes, full-page images, prior backlog and traffic. A burst immediately after an outage is a poor baseline for daily growth.
* A synthetic PostgreSQL 16.16 test with 230,000 existing rows per variant, eight indexes and three 10,000-row inserts generated 178,894,138 bytes of insert WAL with random v4 IDs and 110,060,222 bytes with v7 IDs, checkpointing before each batch. With a single initial checkpoint the figures were 93,365,714 and 67,369,414 bytes. These are EXPLAIN WAL measurements of inserts on an isolated instance, not a production forecast.
* When requested checkpoints dominate, test a larger `max_wal_size` in steps with the cluster operator. Check available active WAL space and crash recovery time. This setting is a soft checkpoint target. It does not limit the backup repository. Longer intervals can increase recovery time. Compare again after catch-up.
* Place the archive and backup repository on storage independent of the database. Monitor free bytes, time to exhaustion, archive lag and last successful backup from outside the affected database. Size the repository for the full recovery window at observed peak compressed growth, a new backup and overlap. A missed backup can delay expiration. Verify scheduled backups and restores and preview `pgbackrest --stanza=<name> --dry-run expire`. [pgBackRest retention](https://pgbackrest.org/configuration.html#section-repository/option-repo-retention-archive) applies to the cluster. Shortening the archive window reduces point-in-time recovery coverage.
* Monitor actual disk usage of the Fluent Bit volume alongside the logical output and rejected stream counters. Account for filesystem allocation, pending output, rejected files and delivery receipts separately. Never infer available recovery coverage from a configured limit or from the dropped-record count alone.

## Recovering rejected deliveries

Fluent Bit 5.2.2 stores [rejected chunks](https://docs.fluentbit.io/manual/administration/dead-letter-queue) in its own stream. The [rejection path](https://github.com/fluent/fluent-bit/blob/v5.2.2/src/flb_storage.c) copies encoded records. The [ChunkIO header](https://github.com/fluent/fluent-bit/blob/v5.2.2/lib/chunkio/src/cio_file.c) has primary and shadow lengths and checksums. Keep checksums enabled. Never copy rejected files into the active input spool or run them through filters a second time.

On a Linux host running this repository's standard Docker Compose deployment, run from the repository root with Python 3.11 or newer.

```sh
sudo python3 -I docker/fluent-bit/recover_rejected.py --check
sudo python3 -I docker/fluent-bit/recover_rejected.py
sudo python3 -I docker/fluent-bit/recover_rejected.py --apply
```

Use `--check` during installation. It checks the local collector and reports file counts and bytes without parsing any event bodies or contacting the backend. Directory enumeration stops after five seconds or 100,000 entries. Treat `truncated=true` as a lower bound. With no arguments, offline validation samples at most eight stable files within a 16 MiB input budget. It stops starting files after 12 seconds. Neither mode sends data. A missing rejected folder under an existing buffer means there are no saved files. All modes require the Compose collector, its default volume and host networking.

Only `--apply` sends data. A failed loopback health probe defers the pass. The health probe alone cannot prove database readiness. A transport error, backpressure or receipt mismatch stops new requests for this pass. A single 422 holds the affected file for review and leaves the remaining queue eligible. Each pass sends one request at a time. A scheduled pass starts up to 1,024 files within 16 MiB of input and starts no new requests after 65 seconds, leaving time for the last request under the service timeout. Requests start at least 50 ms apart. The file size in records also sets a pacing delay at 900 records per second. This is a pacing target across consecutive requests, not a per-file size limit. A checkpointed cursor survives restarts. It skips files younger than 90 seconds and holds files older than 24 hours for review. It rotates past failing files, leaves the original files under collector management and stores a progress cursor and completed file identities in `/var/lib/logpulse-recovery`. Filesystem state is an optimization. After loss of that state the backend still checks the same delivery.

### Before a planned collector restart

Run `sudo python3 -I docker/fluent-bit/recover_rejected.py --check-restart` against the running collector. This read-only check exits with an error if the rejected directory has any entries, including files that already have receipts, or if the inventory is incomplete. The normal `--check` remains an inventory only. The timer does not move or delete files.

On a cold start, a large rejected stream under `storage.path` can consume all available ChunkIO slots. A recovery report with zero pending files does not prove that the stream is empty. If the check fails, postpone a routine restart. Reconcile file identities with the worker's completed receipts under its lock. Verify the same set again with the collector stopped in a maintenance window. Keep the receipts, archive only an entirely confirmed directory by renaming it outside `buffer` on the same volume, and preserve pending input chunks and tail cursors. Never treat a missing receipt or a changed file as completed. Recheck on rollback too.

After startup compare actual input and output deltas, active and deferred filesystem chunks, and new database receipts. A responsive metrics endpoint alone can mask a stalled output. Run `python docker/fluent-bit/test-delivery-restart.py` locally to exercise an isolated archive with more files than the in-memory chunk target and verify exactly one delivery of the outstanding record.

### Scheduled recovery

On a new installation with systemd, install the Python worker as root at `/usr/local/sbin/logpulse-recover` (0700) and the matching `logpulse-recover.service` and `logpulse-recover.timer` from `docker/fluent-bit` in `/etc/systemd/system` (0644, root-owned). Check for existing units before installing. Verify the two unit files with `systemd-analyze verify`, run the installed worker with `python3 -I /usr/local/sbin/logpulse-recover --check` as root, then reload systemd and enable the timer with `systemctl enable --now logpulse-recover.timer`. The first pass is asynchronous. Failures to replay a particular file do not invalidate the installation. The timer waits 45 seconds after each run. To suspend future passes use `systemctl disable --now logpulse-recover.timer` and let any current request finish.

The service publishes aggregate counts in `/run/logpulse-recovery/status.json` with a Unix time in `at`. `remaining_bytes` and `oldest_pending` describe stable files deferred by the per-pass budget. Check `held` and recent arrivals separately. Check freshness and inspect `journalctl -u logpulse-recover.service` for failures. Exit 2 with a report means held files. Counts other than the current inventory and skipped identities describe a single pass. Sum only distinct completed passes or use database receipts to confirm committed deliveries. File counts are not event counts. A full [rejected stream](https://docs.fluentbit.io/manual/administration/dead-letter-queue) can no longer retain new failures. The worker never frees collector space. Verify the available storage, preserve held files, and arrange archive rotation before reaching the limit.

When PostgreSQL cannot start, check free space **on the actual data, WAL and archive volumes**. A shared backup repository can occupy the data volume. Restore capacity first, confirm database recovery, inspect new ingest failures and monitor WAL growth before accelerating replay. Never delete live WAL files or remove shared backup chains to make room for this worker.

The worker accepts verified zero-metadata chunks up to 16 MiB, a restricted MessagePack subset with UTF-8 strings, at most 65,536 records and 48 MiB of encoded JSON. It reproduces the native HTTP microsecond clock. Unknown extensions, floats, invalid text, ambiguous keys, incomplete records and damaged checksums require review. Do not split a failed file manually. Splitting can change multiline and duplicate semantics.

POST /api/v1/ingest/replay requires an authorized ingestion key and the complete array. No partial success is allowed. Unmatched rows, missing or unstable clocks and corrections that depend on replay time hold the flush. PostgreSQL commits an immutable audit receipt in the same transaction as the normal per-event conflict checks. Repeat submissions of the same flush receive the receipt even when the first response was lost. Replays skip source discovery. Verify `rejected=0`, the input count, receipt and insertion totals before counting a file as complete. A repeat may have zero insertions. Do not add inserted and repeated counts to collector traffic as new arrivals.

Check the worker's JSON reports for `held`, `pending`, `committed`, and `inserted`. For held files keep a protected copy before the collector reaches its storage limit. Verify source selection, time zones, redaction, retention and parsing policy against the original feed before operator-assisted reconciliation. The receipt protects retries of an identical replay. Normal ingestion that previously committed under a different configuration can have different delivery keys. This mechanism cannot reconstruct payloads discarded before disk retention or guarantee recovery after eviction. It cannot recover lost UDP datagrams upstream.

Run `python -B docker/fluent-bit/test_recover_rejected.py` for offline checks, and the backend ingestion and scheduling suites for transaction and ordering regressions.
