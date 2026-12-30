# Changelog

All notable changes to LogPulse AI will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Give potential failures earlier scoring turns under load while preserving historical, overdue and regular work.
- Recover retained Fluent Bit 5.2.2 deliveries through a strict replay endpoint with atomic PostgreSQL receipts and a bounded host tool.

- Share historical scoring capacity between due windows and the oldest eligible rows while preserving the live share and whole template groups.

- Accept compact Fluent Bit flushes beyond 8,192 events after API key authorization, preserving atomic writes, existing body limits and idempotent replay.

- Defer blocked PostgreSQL windows after the first eligible pending event, retaining the same snapshot, acknowledgement policy and normal-behavior rules.

- Persist Fluent Bit deliveries and rejected chunks within disk limits. Raise the Docker tail buffer, preserve other projects’ services and verify replay across a restart.

- Retain unreadable source fragments as events while representing heavily corrupted output as a data quality issue in scoring and summary prompts.

- Reuse scoring work for equivalent structured gRPC calls without losing streamed results, authorization decisions, exact timings or event references.

- Isolate authenticated ingest bursts from the dashboard request limit, count early HTTP failures, and preserve valid batch siblings when PostgreSQL receives NUL or malformed Unicode. See [ingest diagnostics](docs/ingestion-reliability.md).

- Prefer hybrid ML-KEM key exchange on existing Node TLS connections. Verify OpenSSL support when building the backend and preserve classical peers, certificate checks and unencrypted transports.

- Keep Telegram delivery tied to the incident after the last eight examples rotate. Recheck task outcomes before delivery, including retries, and retain independent confirmed losses during cooldown.
- Separate a recurring scheduled task failure from confirmed service impact. Include slower schedules and break the series on later completions. Apply the same evidence range to reassessment and incident attribution.
- Bound the Telegram evidence query by system and event time before looking up individual scores.

## [0.11.3-beta] - 2026-12-23

- Learn finding freshness from independently verified recurrence intervals. Show the observed period, evidence count and validity in the existing finding details.
- Recheck timing evidence after ACK or exclusions. Keep ambiguous findings on the 30-minute default and prevent shared evidence from reactivating an older claim during a longer interval.

## [0.11.2-beta] - 2026-12-23

- Add migration 044 and a background evidence review. Compare event timestamps and proven producer identities independently of AI publication and operator acknowledgement.
- Verify the same operation before accepting recovery. Capacity evictions are archived. Expose uncertainty in historical answers.
- Show evidence states, timestamps, filters and scoped acknowledgement in the findings panel.

## [0.11.1-beta] - 2026-12-22

- Separate the latest assessment from all open findings. Show newly opened findings, window age and original window references. Check producer identity when evaluating continued activity.
- Add a top-level event history picker, row and system shortcuts, permission-aware tool search and an optional dashboard reload prompt.
- Discover systems by sender identity. Retire superseded per-program suggestions, preserve manual decisions and prevent old clients from silently widening routes.
- Keep the discovery controls and settings tabs accessible on narrow screens, including senders with many services.

## [0.11.0-beta] - 2026-12-22

- Add service analysis modules, six-axis impact checks, an incident board, evidence-based relationship suggestions, dependency mapping and conservative cross-system grouping.
- Explore event history by time, weekday, similarity and source. Audit Mark as OK rules and revalidate alert and recovery evidence before Telegram delivery.
- Prioritize fresh work with reserved backlog turns. Reuse verified timing ranges and compare adjacent scheduled windows with periodic full checks.
- Keep local scoring available during quota pauses. Protect source edits, report filters, permissions, retries and mobile layout.
- Apply database migrations 042 and 043 when upgrading from 0.10.0-beta. See the [upgrade guide](docs/impact-and-upgrade.md).

## [0.10.0-beta] - 2026-12-20

- Fix a first-start permission failure in the backend image. Generated credentials go to a private file under the writable data directory.

- Describe service dependencies, normal activity, critical exceptions and shared resources at system and log-source level. Event and summary requests bind notes to the corresponding records. Changing a note invalidates that source’s cached assessments.
- Distinguish short, attributable switch link transitions from port-security incidents. Recognize confirmed PostgreSQL out-of-space write failures. Guarded scoring preserves a minimum operational risk of 0.95 for qualifying evidence.
- Improve scheduled and historical processing, scoring retries, ACK and Mark as OK handling, template ownership, delivery diagnostics and summary evidence.
- Improve source editing, concurrent update detection and recovery after interrupted requests. Update notification formatting, model profiles, token accounting and optional vector retrieval over unique templates and summaries.
- Update the Fluent Bit collector configuration and image pin. The collector remains optional.

See [upgrade notes](docs/impact-and-upgrade.md) for migrations and cache changes.

## [0.9.8-beta] - 2026-09-18

### Added
- **GPT-5.6 alias pricing**: `gpt-5.6` (OpenAI’s name for Sol) and Daybreak Blue/Red ids now use the published Sol/Cyber rates so those runs are not left unpriced. Luna, Terra, Sol, and Cyber were already in the catalog.

## [0.9.7-beta] - 2026-09-18

### Fixed
- **AI Usage tab showed the wrong token cost**: Cost was looked up only on an exact model string, so dated ids (`gpt-5-mini-2025-08-07`), OpenRouter prefixes (`openai/gpt-5-mini`), and newer models (`gpt-5.4`, `gpt-5.4-mini`) stored a blank estimate. The header rates were the *current* model while the total mixed every run, and `SUM(cost_estimate)` skipped those blank rows. Pricing now resolves aliases, includes GPT-5.4+ catalog rates, applies cached-input and extra reasoning tokens when the provider reports them, fills blank rows on read, and the tab states that the total is for every run in the period (the table still shows the latest 200).

## [0.9.6-beta] - 2026-09-17

### Fixed
- **Dashboard showed “Network error” after installing 0.9.5**: Score repair ran one unbounded `UPDATE … RETURNING` on seven days of events *before* the API listened on port 3000. The web UI was up, but the browser could not open the backend. HTTP now binds first; repair runs afterward in batches of 2,000 rows.

## [0.9.5-beta] - 2026-09-17

### Fixed
- **Per-task reasoning levels were not visible in Settings**: 0.9.4 stored the controls behind a collapsed section at the bottom of the AI Model page. Scoring, meta-analysis, and Ask AI reasoning selects are now on the main AI Model form, immediately under the global reasoning level.
- **Dashboard stayed at 0% after a provider credit refill**: 0.9.2 recovery only cleared template caches. Events marked `scored_at` with no positive scores, and skip-zero-score “all routine” windows, were never retried, so the last 7 days of dashboard bars stayed at zero. Startup and **Resume now** now reopen those events and windows once (`llm_quota_recovery_v2`). Scoring lookback is 7 days to match the dashboard window.

## [0.9.4-beta] - 2026-09-17

### Added
- **Per-task reasoning levels**: Scoring, meta-analysis, and Ask AI can each use their own reasoning effort. Empty means inherit the global Settings value. A task can also pin `auto` while the global level is higher.

## [0.9.3-beta] - 2026-09-17

### Added
- **Configurable LLM reasoning level**: Settings → AI Model now includes a reasoning-level control (`auto`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). The value is sent as OpenAI `reasoning_effort` on GPT-5, GPT-6, and o-series models. Chat models such as `gpt-4o-mini` store the setting but do not send it, so they cannot fail on an unknown parameter. If a model rejects a specific effort value, the backend retries the call without it.

## [0.9.2-beta] - 2026-09-17

### Fixed
- **AI analysis stayed silent after provider credit refill**: When the LLM provider returned a quota/billing error (typically HTTP 429 `insufficient_quota`), scoring converted the failure into all-zero scores, wrote them into the template cache, and marked events as already scored. Meta-analysis then treated the window as routine and never retried. After the balance was restored, those events and templates were still treated as analysed. Failures are no longer stored as scores; quota and auth errors pause the pipeline until a cooldown, then retry automatically; unanalysed windows are retried; poisoned template caches are cleared on recovery and on upgrade.

### Added
- **Provider health in Settings → AI Model**: Shows when analysis is paused for quota or a rejected API key, with an automatic retry time and a **Resume now** action that clears the pause and cached scores
- **`POST /api/v1/ai-config/resume-provider`**: Operator endpoint to resume scoring immediately after refilling credits

## [0.9.1-beta] - 2026-05-17

### Security
- **Dependency Security Audit**: Resolved 14 known vulnerabilities (9 high, 5 moderate) across backend and dashboard dependencies via non-breaking semver-compatible upgrades
  - **Backend (6 fixed)**: `fastify` (Body Schema Validation Bypass GHSA-247c-9743-5963, Content-Type validation GHSA-573f-x89g-hqp9, X-Forwarded-Proto/Host spoofing GHSA-444r-cwp2-x5xf), `undici` (HTTP Request/Response Smuggling GHSA-2mjp-6q6p-2qxm, WebSocket parser overflow GHSA-f269-vfmq-vjvj, CRLF Injection GHSA-4992-7rv2-5pvq, plus 3 DoS vectors), `lodash` (Code Injection via `_.template` GHSA-r5fr-rjxr-66jc, Prototype Pollution GHSA-f23m-r3pf-42rh), `fast-uri` (Path Traversal GHSA-q3j6-qgpj-74h6, Host confusion GHSA-v39h-62p7-jpjc), `ajv` (ReDoS GHSA-2g4f-4pwh-qvx6), `uuid` (Buffer bounds check GHSA-w5hq-g745-h8pq)
  - **Dashboard (8 fixed)**: `vite` (Path Traversal GHSA-4w7w-66w2-5vf9, `server.fs.deny` bypass GHSA-v2wj-q39q-566r, Arbitrary File Read via WebSocket GHSA-p9ff-h696-f583), `rollup` (Path Traversal GHSA-mw96-cpmx-2vgc), `postcss` (XSS via Unescaped `</style>` GHSA-qx2v-qp2m-jg93), `picomatch` (Method Injection GHSA-3v7f-55p6-f55p, ReDoS GHSA-c2c7-rcm5-vvqj), `minimatch` (3 ReDoS variants), `flatted` (DoS GHSA-25h7-pfq9-p65f, Prototype Pollution GHSA-rf6f-7fwh-wjgh), `brace-expansion` (DoS GHSA-f886-m6hf-6m8v), `ajv` (ReDoS GHSA-2g4f-4pwh-qvx6)
- Both backend and dashboard now report 0 known vulnerabilities under `npm audit`

## [0.9.0-beta] - 2026-03-03

### Added
- **Per-Source Parse Profile System (Phase 1 + Phase 2)**: Log sources now support optional `parse_profile` selection. Added profile registry and extraction engine in `backend/src/modules/ingest/parseProfiles.ts` with profile-aware multiline behavior and field extraction into `event.raw`
- **Profile Catalog API**: New `GET /api/v1/parse-profiles` endpoint returns available profiles, categories, multiline modes, extracted fields, and user-facing behavior descriptions
- **New Parse Profiles**: Added profile packs for `docker`, `proxmox`, `cron`, and `common` (safe generic), in addition to the initial profile set for PostgreSQL, MySQL/MariaDB, Apache, nginx, Cisco, MikroTik, ProCurve, Asterisk, systemd, OpenSSH, iptables, postfix, and HAProxy
- **Source Form Profile UX**: `SourceForm` now includes a parse profile selector grouped by category, plus "Under the hood" and "What changes in result" explanations to make parser behavior predictable for operators
- **Schema Support**: Added migration `034_log_source_parse_profile` introducing nullable `log_sources.parse_profile`

### Changed
- **Multiline Engine is Profile-Aware**: `reassembleMultilineEntries` now accepts source hints and applies per-profile modes (`none`, `indent_only`, `timestamp_head`) before falling back to conservative generic logic
- **Generic Multiline Tightening**: Removed aggressive generic fragment heuristics to reduce accidental event joins; generic mode now focuses on indentation and stack-trace style continuations
- **Strict Timestamp-Head Grouping**: In `timestamp_head` mode, non-head lines are treated as continuations for deterministic grouping in known formats
- **Ingest Alias Normalization Before Multiline**: `msg`, `short_message`, and `body` are normalized to `message` before multiline/profile preprocessing to keep behavior consistent with `normalizeEntry`
- **Connector Dedup Consistency**: Pull connector runner now uses conflict-ignore dedup semantics on (`normalized_hash`, `timestamp`) to prevent duplicate-insert failure loops
- **Download Auth Header Consistency**: Dashboard backup download now uses auth headers compatible with session-token flows (`Authorization: Bearer ...`) with legacy API-key fallback

### Security
- **Selector Validation Hardening**: Source selector create/update validation now enforces non-empty string regex patterns, compilation checks, and size limits (groups/rules/pattern length) to prevent malformed selectors and reduce regex abuse risk

### Fixed
- **False Split/Merge Edge Cases**: Profile + cross-batch buffering paths now honor profile-specific fragment classification and no-buffer rules, including single-entry batches
- **Source List Race Condition**: Fixed stale async overwrite in `SettingsView` when switching systems quickly (request versioning guard)
- **Source Ordering Drift**: Source table now remains sorted by priority after create/update without requiring manual reload
- **Permission UX Consistency**: System/source create/edit/delete actions are now hidden for view-only users (`systems:view` without `systems:manage`) to avoid dead-end 403 flows
- **Selector AND-Group Integrity**: Source form now blocks duplicate field keys within the same AND group to prevent silent overwrite of conditions during serialization

## [0.8.10-beta] - 2026-02-27

### Added
- **MITRE ATT&CK Mapping & Confidence Scores (P2.2)**: LLM meta-analysis now returns optional `analysis_confidence` (0-1) per window and `confidence` + `mitre_techniques` (e.g., `["T1190","T1059.003"]`) per finding. New DB columns via migration `033_mitre_confidence`, backend parsing with `sanitizeMitreTechniques`, and frontend display in DrillDown (confidence percentages, MITRE technique badges with +N more overflow)
- **Scheduled Reports (P2.1)**: Recurring summary/JSON/CSV compliance reports routed through existing notification channels. Backend scheduler with cron-like scheduling, CRUD API (`/api/v1/scheduled-reports`), run-now endpoint, and a full management UI in **Settings > Notifications > Scheduled Reports** with preset/custom schedule and lookback options
- **New Connector Families (P2.3)**: Three new pull connector types — `pull_victorialogs` (VictoriaLogs LogsQL API), `pull_rabbitmq` (RabbitMQ Management HTTP API), `pull_kafka_rest` (Confluent-compatible Kafka REST Proxy v2). Each connector includes SSRF-safe URL validation, `env:` secret references, event normalization, and cursor management
- **Async Recalculation Queue (P1.1)**: `recalcEffectiveScores` is now dispatched via a coalescing queue (`recalcQueue.ts`) instead of running synchronously in API handlers. Prevents database contention under load while ensuring all changes are reflected. API responses include `recalc_status: 'queued'`
- **Hot-Path Database Indexes (P1.3)**: Migration `032_hot_path_indexes` adds optimized indexes on `meta_results(created_at)`, `events(LOWER(severity))`, `events(timestamp WHERE acknowledged_at IS NOT NULL)`, and `effective_scores(system_id, criterion_id, effective_value, window_id)` for dashboard and pipeline hot paths
- **Secure Bootstrap Credentials (P0.2)**: Admin password and auto-generated API keys are no longer printed to `stdout`. A new `bootstrapSecrets.ts` module writes them to `/app/data/bootstrap-secrets.txt` with restricted file permissions (mode `0o600`), eliminating the TOCTOU window
- **Application-Level Multiline Merging for Docker Logs**: New Fluent Bit `MULTILINE_PARSER` (`docker_app_multiline`) detects new log entries by their prefix pattern (bracketed tags, uppercase levels, timestamps, JSON objects) and treats everything else as continuation lines. A `multiline` filter in the pipeline merges continuations into the preceding record's message field before Lua enrichment runs. This prevents applications that format output across multiple lines (arrays, stack traces, objects) from producing fragmented events in the backend
- **Universal Fragment Detection in Backend Multiline Module**: Expanded the `isFragment()` heuristic in `multiline.ts` Method 3 (generic fragment detection) with new patterns for quoted data-structure elements (`'paxcounter' ]`, `"enabled": true,`), quoted key-value pairs (`"key": value`), short lines ending with trailing commas, and list/diff/separator prefixes (`# - + ~ | *`). This catches continuation fragments even when Fluent Bit's Lua cleanup has stripped leading whitespace
- **Discovery Suggestion Suppression**: The auto-discovery grouping engine now identifies and skips groups that are already covered by specific (non-catch-all) existing log sources. Stale pending/dismissed suggestions and buffer entries for covered sources are automatically cleaned up, preventing regeneration

### Changed
- **Search Scalability Safeguards (P1.2)**: Backend wildcard/ILIKE searches now enforce a minimum query length and auto-apply a time range lookback when no date filter is specified, preventing expensive full-table scans. Frontend `EventExplorerView` uses request-cancellation (`useRef`-based request IDs) to discard stale search results
- **UI Consistency Improvements (P1.4)**: Migrated from native `window.confirm` to a custom `ConfirmDialog` component for API key revocation. Centralized date formatting via `utils/dateTime.ts`. Unified error handling through `handleApiError` callbacks. Extracted `hasPermission` to `utils/permissions.ts` for React fast-refresh compatibility
- **Compliance Export Enrichment**: CSV and JSON compliance exports now include `analysis_confidence` per window
- **DEFAULT_W_META Deduplicated**: The meta-analysis weight constant is now imported from `recalcScores.ts` in all consumers instead of being duplicated across files
- **Discovery Panel Redesign**: Replaced the cramped table layout with a card-based design for discovered sources. Each card shows an editable name, event count badge, host/IP/program metadata tags, date range, sample messages, and action buttons in a visually organized layout
- **Discovery Date Format**: Standardized date display to DD-MM-YYYY HH:MM:SS format using a dedicated `formatEuDate` helper, replacing inconsistent `toLocaleString()` calls

### Security
- **Kafka REST Proxy SSRF Prevention**: The `base_uri` returned by the Kafka REST Proxy after consumer creation is now validated through `validateUrl()` before use, preventing a compromised proxy from redirecting requests to internal services
- **Elasticsearch Wildcard Escape**: User input in ES wildcard searches is now escaped (`*`, `?`, `\`) before interpolation, preventing query-level DoS via expensive patterns
- **Bootstrap Admin `must_change_password` Fix**: When `ADMIN_PASSWORD` is set but too short (< 12 chars), the auto-generated fallback password now correctly forces a password change on first login
- **Login Form Autocomplete**: Added `name` and `autocomplete` attributes to login and change-password form fields so browsers correctly offer to save/update credentials

### Fixed
- **VictoriaLogs Cursor Stall**: When all fetched events shared the exact same timestamp as the current cursor, `newestTs` never advanced, causing infinite duplicate fetches. Cursor now advances to `toIso` when no progress is detected
- **Kafka REST Proxy Accept Header**: The records fetch endpoint used `Content-Type` instead of `Accept` and always sent `application/vnd.kafka.v2+json`. Now derives the correct `Accept` header (`application/vnd.kafka.json.v2+json` or `binary`) from the configured format
- **Kafka REST Proxy Offset Commit**: The offset commit body was always empty `{}`, causing most brokers to reject with 422. Now sends the actual offsets array. Commit is also skipped when there are no offsets to avoid unnecessary requests
- **Kafka Numeric Timestamp Loss**: Kafka record timestamps (epoch milliseconds as numbers) were silently discarded by `asNonEmptyString`. New `asTimestampInput` helper handles both string and numeric timestamps
- **RabbitMQ Non-Array Response Guard**: If the Management API returned a non-array body (e.g., `{"error":"not_found"}`), the connector crashed with `TypeError: rows is not iterable`. Now returns empty events on unexpected response shapes
- **SystemForm Elasticsearch Config Preservation**: Saving a system form silently dropped `query_filter`, `field_mapping`, and other API-set `esConfig` fields. Now spreads `initialEsConfig` before overriding only the three displayed fields
- **Meta-Analysis O1 Path Atomicity**: The zero-score optimization path wrote `meta_results` and incremented `findings.consecutive_misses` as two separate non-transactional calls. Now wrapped in `db.transaction()`
- **Scheduled Report Scheduler Crash**: The `setInterval` callback in `startScheduledReportScheduler` lacked a `catch` block. A DB failure during initialization queries caused an unhandled promise rejection that could crash the Node.js process
- **Scheduled Report Error History**: The failure-history `export_jobs` insert inside the per-report `catch` block was unguarded. If the DB was unavailable, it would abort the entire scheduler tick. Now wrapped in its own `try/catch`
- **Re-evaluate "No Events" Response**: The backend omitted the `status` field in the 200 response when no events were found, but the frontend `ReEvaluateResponse` interface required it. Added `status: 'done'`
- **Elasticsearch Unacknowledge 10k Truncation**: `unacknowledgeEvents` used a hardcoded `size: 10000` single query. Now uses the same `search_after` pagination as `acknowledgeEvents`, handling arbitrarily large result sets
- **Meta-Analysis key_event_ids Backfill**: The backfill resolved `[N]` event references using the current window's mapping, linking old findings to wrong events. Now scoped to findings from the current meta result only
- **Event Explorer Highlight Logic**: Both branches of the `searchMode` ternary returned `query.trim()`, making the condition dead code. Now correctly suppresses highlighting in fulltext mode where stemming makes literal matching unreliable
- **React State Updater Side Effect**: `loadSystems` called `setLoading(true)` inside a `setSystems` updater function, violating React's purity contract. Replaced with a ref-based pattern
- **MITRE Regex Redundant Flag**: Removed the `i` flag from `MITRE_TECHNIQUE_RE` since input is already `.toUpperCase()`
- **MITRE Techniques Truncation Indicator**: `.slice(0, 8)` silently dropped extra techniques. Now shows a "+N more" badge with tooltip
- **Frontend API Type Cleanup**: Removed phantom `updated_windows` and `transitioned_findings` fields from `AckEventsResponse`, `unacknowledgeEvents`, and `unacknowledgeEventGroup`. Added `key_event_ids` and `created_at` to `MetaResult`. Added `template_title`/`template_body` to notification rule create/update request types
- **RabbitMQ No-Op Ternary**: Both branches of `events.length > 0 ? nowIso : nowIso` returned the same value. Simplified to `nowIso`
- **Ack All Events/Findings Not Refreshing Scores**: The "Ack All Events" button now refreshes criterion groups, meta-analysis summary, findings list, and parent system scores after completion. "Ack All Findings" now refreshes parent system scores. Both now behave consistently with per-group acknowledgment
- **Discovery Engine Suggesting Already-Covered Sources**: The grouping engine was creating suggestions for hosts/IPs already matched by specific log sources, and old buffer entries kept regenerating stale suggestions after dismissal
- **Score Bars Not Updating After Ack/Unack Operations**: All four event acknowledgment/unacknowledgment backend endpoints now run `recalcEffectiveScores` synchronously before sending the HTTP response, eliminating the race condition where the frontend fetched stale scores
- **Single Finding Ack/Reopen Not Refreshing Scores**: `handleAcknowledge` and `handleReopen` in `DrillDown.tsx` did not call `onRefreshSystem`, so dashboard score bars stayed stale after acknowledging or reopening an individual finding
- **Audit Log Page Zero Bug**: `fetchAuditLog` used falsy checks for `page` and `limit` params, silently dropping `page=0` or `limit=0` values. Now uses `!== undefined`
- **Multiline Comment/Code Mismatch**: `isFragment` JSDoc said "comma or semicolon" but only checked for trailing commas; corrected the comment to match the implementation
- **Finding Transition Writing Non-Existent Column**: `transitionFindingsOnAck` tried to set `updated_at` on the `findings` table, which has no such column, causing a PostgreSQL error. Replaced with the correct `acknowledged_at` and `acknowledged_by` columns

## [0.8.9-beta] - 2026-02-25

### Performance
- **Scoring Pipeline N+1 Elimination**: Replaced per-event `writeEventScores` calls with bulk `writeBulkEventScores`, eliminated per-event `findLinkedEventIds` lookups by exposing `eventIds` directly from template grouping, and hoisted repeated DB config queries (privacy filter, task models, system metadata) out of inner loops. Reduces DB round-trips by ~95% in typical scoring runs
- **LLM Timeout & Retry**: All LLM API calls (scoring, meta-analysis, RAG, discovery) now have 120-second `AbortController` timeouts with a single retry for transient HTTP errors (429/502/503/504). Non-retryable errors (400/401/403) fail immediately without wasting a second attempt
- **Stale Score Elimination**: Re-evaluation now zeros out meta_scores on prior windows and uses `DISTINCT ON` for consistent score components; removed redundant expensive regex CTE from `recalcEffectiveScores` (default `skipNormalBehavior: true`)

### Changed
- **Maintenance Job Logger**: Replaced all `console.*` calls in the maintenance scheduler with the shared `logger` module, respecting `LOG_LEVEL` filtering in production and preventing self-ingestion via Fluent Bit
- **Fluent Bit Log Level**: Default collector log level changed from `info` to `warn` to reduce internal log noise
- **POSIX-Compatible Regex Patterns**: Normal behavior template generation now uses POSIX character classes (`[0-9]`, `[ \t]`, `[^ ]`) instead of PCRE shorthands (`\d`, `\s`, `\S`) for universal compatibility between JavaScript `RegExp` and PostgreSQL `~*` operator
- **Model Name Validation**: Model identifiers now accept `/` and `:` characters, supporting OpenRouter-style names (e.g., `openai/gpt-4o`, `meta-llama/llama-3`)
- **Selector Help Text Consistency**: Log source selector examples in Settings now use `[0-9]+` instead of `\d+`, matching the POSIX patterns used by the backend

### Fixed
- **LLM Adapter Retries Non-Retryable Errors**: The catch block in `chatCompletion` retried ALL errors including 400/401/403/500. Now only timeouts and retryable HTTP codes (429/502/503/504) trigger a retry; non-retryable errors throw immediately
- **Events Marked Scored After Bulk Write Failure**: If `writeBulkEventScores` threw an exception, `markEventsScored` still ran, permanently skipping those events from future scoring. Now guarded by a `bulkWriteOk` flag
- **Normal Behavior Filter Ignoring Host/Program**: Five locations in the drill-down filtered criterion groups with `isNormalBehavior(message)` without passing host/program parameters. Templates scoped to specific hosts or programs were displayed as "Normal" but not filtered from the list
- **System Deletion Missing Cascade**: Deleting a monitored system did not clean up `findings`, `normal_behavior_templates`, or `discovery_suggestions` rows, causing orphaned records
- **Pipeline Orchestrator Silent Error Swallowing**: The catch block in `tick()` had an empty body. Errors from `syncAdapterConfig()` are now logged with full stack trace
- **Pipeline Scheduler Stale Timer After Stop**: If `stop()` was called during the async `loadPipelineConfig` in `scheduleNext`, a new timer could be set after the stop guard. Added post-await `stopped` re-check
- **Login Network Error Handler**: The `login()` function in the frontend API client now wraps `fetch` in try/catch, showing a user-friendly "Network error" message instead of a cryptic browser TypeError
- **CSS `--text-secondary` Variable**: Added the missing CSS custom property definition in `:root`, ensuring consistent secondary text color across all 6 usage sites
- **Stale Scores After Ack + Re-evaluate**: O1 optimization condition incorrectly checked `scoreMap.size` instead of `events.length`; re-evaluation context now excludes acknowledged findings
- **RFC 3164 Parser Truncating MikroTik Messages**: Greedy colon matching (`[^\:]*\:`) consumed message content; replaced with `(?:\:)?` and added comma to ident character class for MikroTik topics
- **RFC 3164 Parser HP ProCurve Host Misidentification**: Switches with year-in-timestamp (e.g., `Feb 24 2026 23:52:34`) caused the year to be parsed as the host. Added optional `(?:\d{4} )?` year group
- **`batchUpdateTemplateCache` SQL Type Error**: Missing explicit casts in `VALUES` clause caused `column "last_scored_at" is of type timestamp with time zone but expression is of type text`. Added `::uuid` and `::timestamptz` casts
- **LLM Base URL Double Slash**: Trailing slashes on the base URL produced `../v1//chat/completions`. Now stripped consistently in adapter, config resolver, RAG, and discovery modules
- **Re-evaluate Phase Timing Invisible**: Timing logs used `app.log.info` (Fastify Pino, JSON format) at `info` level, hidden by default `LOG_LEVEL=warn`. Switched to shared `logger.warn`
- **Normal Behavior Regex PCRE/POSIX Mismatch**: Generated patterns used `\d+` which works in JavaScript but may behave differently in PostgreSQL `~*`. Replaced with `[0-9]+` throughout

## [0.8.8-beta] - 2026-02-23

### Added
- **System Auto-Discovery**: Automatically detects new log sources from unmatched incoming events and suggests new monitored systems
  - Unmatched events are buffered in a `discovery_buffer` staging table during ingestion
  - A grouping engine (runs within the pipeline cycle) aggregates buffered events by host, source IP, and optionally program into `discovery_suggestions`
  - Dashboard banner notifies users when new sources are detected, linking directly to the Discovery settings tab
  - Discovery panel in Settings provides a full management UI: accept (creates system + log source), merge into existing system, dismiss (24h / 7d / forever)
  - Smart naming: generates user-friendly system names from host/IP/program patterns
  - Noise filtering: configurable `ignore_patterns` (regex), minimum event threshold, minimum rate per hour
  - Existing system affinity detection prevents duplicate suggestions when a log source already covers the pattern
  - Fully configurable via UI: enable/disable globally, toggle group-by-host / group-by-IP / split-by-program, set buffer TTL, auto-accept mode
  - Transactional accept/merge with status guards prevent duplicate processing
  - Catch-all matched events are also buffered for discovery so systems with universal sources still trigger suggestions
  - LLM-generated system descriptions on accept/merge based on detected programs
  - System navigation link after accepting a suggestion
- **DST-Aware Timezone Support (IANA)**: Monitored systems can now specify an IANA timezone name (e.g., `Europe/Chisinau`) instead of a fixed UTC offset
  - Automatically computes the correct UTC offset at each event's timestamp, including DST transitions
  - Three-mode timezone picker in the system form: None / Timezone (DST-aware) / Fixed UTC offset
  - Backward-compatible: `tz_name` takes priority over `tz_offset_minutes` when both are set
  - Validation uses `Intl.DateTimeFormat` to reject invalid timezone names
- **Enhanced AI Finding Deduplication**: Two-layer approach to prevent duplicate findings
  - Text normalization now strips LLM event references (`(events [1], [2])`, `[N]`) and all isolated numbers before computing similarity
  - New "DUPLICATE PREVENTION" section in the LLM meta-analysis system prompt explicitly instructs the model to compare against existing open findings and avoid creating duplicates when the root cause is the same
- **Cross-Batch Fragment Buffer**: Bounded in-memory buffer with TTL and LRU eviction for reassembling multiline syslog messages that arrive across different ingestion batches
- **Orphan Fragment Detection**: Scoring pipeline now detects and skips short SQL-like, tab-prefixed, or process-info fragments that escaped multiline reassembly, saving LLM tokens

### Changed
- **Discovery Buffer in Ingest Pipeline**: Unmatched events are now buffered (fire-and-forget) for auto-discovery instead of being silently discarded. Discovery can be disabled in settings
- **Grouping Engine in Pipeline Orchestrator**: The discovery grouping engine runs as a non-critical step after alert evaluation in each pipeline cycle, respecting the enabled flag
- **Finding Dedup Cleanup**: Removed unused `criterionFilter` parameter from `TfIdfSimilarity.bestMatch()`, removed redundant case-insensitive regex flags after `.toLowerCase()`
- **Async Ack/Unack Responses**: Event acknowledge and unacknowledge endpoints now return immediately while background score recalculation continues asynchronously
- **Async Mark as OK**: The "Mark as Normal Behavior" endpoint returns immediately while retroactive re-scoring runs in the background
- **Wider Drill-Down Layout**: Criterion drill-down panel widened to accommodate Copy and Ack buttons on a single line
- **Discovery Panel UI Redesign**: Unified card-based design for pending suggestions, consistent with the rest of the Settings UI. Programs list hidden when "Split by program" is disabled
- **Dashboard Score Query**: Replaced `GROUP BY` / `MAX()` aggregation with `DISTINCT ON` to ensure effective_value, meta_score, and max_event_score come from the same window
- **Selector Help Text**: Examples now use the same single-backslash display format shown in the Log Sources table

### Performance
- **Global recalcEffectiveScores Mutex**: Promise-based serialization prevents concurrent CTE+UPDATE executions that previously caused PostgreSQL deadlocks
- **Supplementary Live-Event Score Update**: After the main CTE, a targeted `UPDATE` refreshes the latest window's `max_event_score` from live unacknowledged events, ensuring recent high-score events appear immediately
- **Optimized Re-evaluation**: Removed redundant intermediate `recalcEffectiveScores` call and optimized `key_event_ids` backfill to run only when needed
- **Source Cache Invalidation**: Auto-discovery accept/merge now invalidates the in-memory log source cache so new sources match incoming events immediately without restart

### Fixed
- **Stale Dashboard Scores After Re-evaluation**: Old meta-scores from prior windows persisted and inflated dashboard MAX aggregations. Re-evaluation now zeros out meta_scores on all prior windows, and the dashboard query uses `DISTINCT ON` to fetch consistent score components from the same window
- **IT Security Score Stuck at 0 Despite High Events**: `recalcEffectiveScores` didn't update `max_event_score` for recent events arriving after the window's `to_ts`. A supplementary UPDATE now proactively refreshes the latest window from live event scores
- **PostgreSQL Deadlocks in Score Recalculation**: Concurrent `recalcEffectiveScores` calls from parallel ack operations and pipeline runs caused lock contention. A global promise mutex now serializes all invocations
- **Multiline PostgreSQL Log Fragmentation**: Orphan `[N-M]` continuation lines without a matching head were emitted as separate events. They are now consolidated into a single merged event
- **Stale Scores After Rapid Ack Operations**: Replaced skip-based debounce guard with a coalescing pattern — when a recalc is already running, the new request queues and fires once the current one finishes
- **Concurrent Event Group Acknowledgement**: Replaced single-key mutex (`ackingGroupKey`) with `useRef<Set<string>>` pattern for per-group independent in-flight tracking
- **Silent Error Suppression in Re-evaluate**: `recalcEffectiveScores` failures now logged with timestamp and error message
- **Auto-Created Log Source Not Matching Events**: Discovery accept/merge now calls `invalidateSourceCache()` so newly created sources are recognized by the ingest pipeline immediately
- **Finding key_event_ids Backfill**: Existing findings with `[N]`-style references now have their `key_event_ids` populated via a migration backfill
- **CRITICAL: Discovery Routes Compilation Error**: Changed non-existent `PERMISSIONS.SETTINGS_VIEW/MANAGE` to `PERMISSIONS.SYSTEMS_VIEW/MANAGE`
- **Discovery Accept Hash Mismatch**: `computeNormalizedHash` in event replay now includes `facility` and `service` fields
- **Discovery Accept/Merge Race Condition**: Endpoints now use `db.transaction()` to prevent duplicate processing
- **Discovery Wildcard Fallback**: Removed unsafe `{ host: '.*' }` fallback; returns 400 error instead
- **Discovery Double-Processing Guard**: Endpoints check `status !== 'pending'` and return 409 Conflict if already processed
- **Discovery Panel Error Handling**: Standardized error extraction, added `setError('')` clearing, fixed silent error swallowing

## [0.8.7-beta] - 2026-02-20

### Added
- **Log Source OR Rule Groups**: Log source selectors now support multiple AND-condition groups combined with OR logic. This enables complex event routing such as "match (host=web-01 AND program=nginx) OR (host=web-02 AND program=apache)". The UI provides an intuitive group editor with "Add AND condition" and "Add OR group" buttons. Fully backward-compatible with existing single-object selectors
- **Async Re-evaluation with Progress Polling**: The "Re-evaluate" endpoint now returns immediately with a job ID and processes scoring + meta-analysis in the background. The frontend polls every 3 seconds showing elapsed time, then auto-refreshes the drill-down and meta summary on completion
- **Re-evaluate Job Status Endpoint**: New `GET /api/v1/systems/:systemId/re-evaluate-status/:jobId` endpoint for polling background re-evaluation jobs
- **LLM Pricing for New Models**: Added pricing entries for GPT-4.1 family (nano/mini/base), GPT-5 family (nano/mini/base), GPT-5.1 (base/codex-mini/codex), GPT-5.2, o3, o3-pro, and o4-mini. Removed deprecated o1-mini

### Changed
- **Pipeline Orchestrator Propagates Scores**: The automatic pipeline now calls `recalcEffectiveScores` after per-event scoring, so newly scored events immediately update the dashboard without waiting for the next meta-analysis run
- **Dashboard Score Fallback Widened**: The fallback mechanism that computes live scores from `event_scores` now also triggers when `effective_scores` exist but are all zero, not just when they are missing entirely
- **Bulk Delete Optimization**: `bulkDeleteEvents`, `deleteOldEvents`, and `cascadeDeleteSystem` in PgEventSource now use single-statement bulk SQL DELETEs with subqueries instead of row-by-row loops, enabling instant cleanup of millions of records via PostgreSQL partition pruning
- **AI Finding Event Link Parsing**: Findings now parse explicit `[1], [2], [3]` event references from LLM output and map them directly to event UUIDs via the event index. Word-overlap matching is used only as a fallback when no explicit references are found

### Fixed
- **Score Bars Stuck at 0**: Removed the `CASE WHEN new_max = 0 THEN 0 ELSE orig_meta END` guard in `recalcEffectiveScores` that was incorrectly zeroing out LLM meta-scores when no per-event scores existed. Meta-scores from the LLM are now always preserved, consistent with the fix already applied in `metaAnalyze.ts`
- **Polling Memory Leak on Unmount**: The DrillDown re-evaluate polling now stores `setTimeout` handles in refs and clears them on unmount, preventing setState-on-unmounted-component warnings
- **Stale Closure in Poll Refresh**: The poll completion handler now reads `selectedCriterion` and `showAcknowledged` from refs instead of closure captures, ensuring the correct criterion is refreshed even if the user changed tabs during polling
- **Request Object Lifecycle in Async Re-evaluate**: Request properties (actor name, IP, user/session IDs) are now captured into local variables before `reply.send()`, preventing potential issues with Fastify recycling the request object post-response
- **Pipeline Hot-Loop Risk**: Added `Math.max(1, ...)` guard on `pipeline_min_interval_minutes` and `pipeline_max_interval_minutes` to prevent a zero-delay scheduling loop if the database value is set to 0
- **SourceForm Remove Button No-Op**: The "remove condition" button in the log source editor is now correctly disabled when a group has only one row, instead of appearing clickable but performing no action
- **Missing CSS Classes**: Added `.btn-active` and `.text-secondary` CSS classes that were referenced in DrillDown but missing from the stylesheet

## [0.8.6-beta] - 2026-02-19

### Added
- **Smart Re-evaluation Flow**: Manual re-evaluation now runs per-event scoring on unscored events before meta-analysis, ensuring the LLM operates on fully scored data. Recalculates effective scores both before and after the LLM call for immediate dashboard updates
- **Shared Logger Module**: New `config/logger.ts` provides a centralized, level-aware logger for pipeline and middleware modules. Respects `LOG_LEVEL` environment variable with production-appropriate defaults (`warn` in production, `info` in development)
- **Direct Page Navigation**: Event Explorer pagination now includes an editable page number input for jumping directly to any page
- **Filtered Count Indicator**: Event Explorer shows a "(filtered)" badge when search filters are active, making it clear that the displayed total reflects filtered results

### Changed
- **Optimized Score Recalculation**: Moved the expensive normal-behavior regex check from inside the LATERAL subquery into a pre-computed CTE (`normal_ids`), so the regex scan runs once across the events table instead of once per (event x window x criterion) combination. Dramatic speed improvement for systems with many normal behavior templates
- **Optimized Event Acknowledgement**: Combined 3 redundant PostgreSQL queries (UPDATE, SELECT ids, SELECT messages) in the `acknowledge-group` endpoint into a single `UPDATE ... RETURNING` statement
- **Optimized Normal Behavior Template Creation**: Replaced the triple-nested loop in `retroactivelyApplyTemplate` (windows x criteria x regex) with a single call to the optimized `recalcEffectiveScores` CTE, reducing query count from ~36,000 to 2
- **JSON-Aware Event Grouping**: `parameterizeMessage` now extracts the inner `msg`/`message`/`text` field from structured JSON log bodies (Pino, Bunyan, Winston) before parameterizing, preventing unrelated JSON events from collapsing into identical templates
- **Reduced Self-Generated Logging**: Disabled Fastify automatic request logging (`disableRequestLogging: true`), downgraded all hot-path log messages (ingest, scoring, meta-analysis, dedup) to `debug` level, and converted all pipeline/middleware modules to use the shared logger. Added `LOG_LEVEL=warn` default in Docker Compose
- **Broader Fluent Bit Self-Filter**: Updated `SELF_PATTERNS` in `docker-enrich.lua` to use suffix-based matching (`%-backend`, `%-dashboard`) instead of project-specific prefixes, preventing self-ingestion across all Docker Compose naming conventions
- **Removed Raw Events List from DrillDown**: The generic events table with filters (severity, host, program, etc.) has been removed from the system drill-down view. Events are now accessed exclusively through criterion-specific scored views and the Event Explorer
- **Modal Close Behavior**: All modals (Proof Event, Event Detail, Mark as Normal Behavior) now use `onMouseDown` with target check instead of `onClick` on the overlay, preventing accidental closure when text selection drags outside the modal

### Fixed
- **LOG_LEVEL Default Mismatch**: The shared logger and Fastify logger now use identical defaults — `warn` in production, `info` in development — regardless of whether the `LOG_LEVEL` env var is set
- **Re-evaluate Missing SQL Normalization**: The re-evaluate endpoint now loads the `normalize_sql_statements` setting from pipeline config and passes it to per-event scoring, consistent with the pipeline orchestrator
- **DrillDown `setExpandedRow` Reference Error**: Removed orphaned reference to the deleted `expandedRow` state in the finding resolution evidence link handler. Event detail now always opens in a modal instead of attempting to scroll to a removed events table row

## [0.8.5-beta] - 2026-02-16

### Added
- **Per-Group Event Acknowledgement**: Acknowledge individual event groups directly from the criterion drill-down, rather than acknowledging all events in bulk
  - New "Ack" button on each event group row in the drill-down table
  - Backend endpoint `POST /api/v1/events/acknowledge-group` with automatic effective score recalculation
  - Corresponding "Un-ack" button when showing acknowledged events
  - Acknowledged events are deleted from `event_scores` and re-scored by the pipeline when un-acknowledged
  - Related open findings are automatically transitioned to "acknowledged" status when events are acked

- **Show Acknowledged Events Toggle**: Drill-down now hides acknowledged events by default, with a toggle to show them
  - Checkbox in the drill-down header to reveal acknowledged groups
  - Acknowledged groups are visually distinguished with a muted style
  - Backend `show_acknowledged` query parameter on the grouped event scores endpoint

- **Finding Proof Events ("Show Events")**: View the source events that contributed to an AI finding
  - "Show Events" / "Hide Events" toggle button on each finding card
  - Fetches events by `key_event_ids` stored on findings when they are created
  - Events scoped to the specific finding (no cross-finding leakage)
  - New backend endpoint `POST /api/v1/events/by-ids` with input validation

- **Active Issues Breakdown**: The AI Findings banner now shows a detailed breakdown
  - Displays "X active issues (Y open, Z ack'd)" instead of just a count
  - Separate badge colors for open vs acknowledged findings

- **Findings Key Event IDs**: AI findings now store references to the source events that triggered them
  - `key_event_ids` column on the `findings` table, populated at creation time
  - Text-overlap matching between finding description and event messages

### Changed
- **Event Acknowledgement Deletes Scores**: Acknowledging events now deletes their `event_scores` rows instead of setting scores to zero, enabling proper re-scoring when un-acknowledged
- **Effective Score Excludes Acked Events**: The `max_event_score` in effective score calculation now filters out acknowledged events via a `whereNotExists` subquery
- **Re-Evaluate Excludes Acked Events**: The "Re-evaluate" button always passes `excludeAcknowledged: true` to meta-analysis, ensuring fresh summaries don't reference acknowledged events
- **Grouped Endpoint Filters Acked**: The grouped event scores API now excludes acknowledged events by default (`whereNull('events.acknowledged_at')`)
- **Docker Healthcheck Start Period**: Added `--start-period=60s` to both backend and dashboard Docker healthchecks, preventing false "unhealthy" status during container startup
- **Increased Body Limit**: Backend HTTP body limit increased from 10MB to 50MB to accommodate large Fluent Bit batches
- **Fluent Bit Tuning**: Added `Mem_Buf_Limit 10MB` to Docker tail input and `Workers 2` to HTTP output for better throughput

### Fixed
- **Catch-All Source Matching**: Universal wildcard patterns (`.*`, `^.*$`, `.+`, `^.+$`) now correctly match events where the target field is `undefined` or `null`, fixing catch-all log source routing
- **Guardrail 2 False Positive**: Fixed a bug where the self-referential check (Guardrail 2) would incorrectly reject LLM resolutions when all referenced events had empty messages, because `allSelfReferential` stayed `true` without any actual comparison. Added `anyRefChecked` guard
- **Guardrail 3 Bypass via Hallucinated Refs**: Fixed a bug where hallucinated event indices from the LLM (not in `eventIndexToSeverity` map) were treated as "non-error evidence", potentially allowing resolutions that only had error-severity proof events. Unknown refs are now skipped instead of counted
- **LLM Empty Content Crash**: Changed `content ?? '{}'` to `content || '{}'` in the LLM adapter so empty string responses (from some providers) are correctly replaced with a default JSON object instead of causing `JSON.parse("")` to throw
- **Error-Path Model Reporting**: Fixed the `scoreEvents` catch block to report the effective model (with per-task override) in usage tracking instead of always reporting the base model
- **Finding Proof Events Leak**: Fixed a bug where clicking "Show Events" on one finding would display events under all findings that shared overlapping `key_event_ids`. Introduced `findingProofShown` state to scope events to the specific finding
- **Finding Toggle-Off Dead Code**: The "Show Events" button was disabled during loading and the loading state was cleared in `finally`, making the toggle-off branch unreachable. Redesigned with separate `findingProofShown` state so users can now click "Hide Events" to dismiss
- **Score Bar Overflow**: Score percentage is now clamped to 0-100% (`Math.max(0, Math.min(1, value))`) to prevent visual overflow from corrupt or out-of-range data
- **`useCallback` Dependency Arrays**: Added missing `showAcknowledged` to `handleMarkOkConfirm` and `handleReEvaluate` dependency arrays, preventing stale closure bugs when the toggle changes
- **Optimistic Ack Update**: When showing acknowledged events, the per-group Ack button now optimistically sets `acknowledged: true` on the group instead of leaving it with stale state
- **TypeScript Type Safety**: Removed unnecessary `(grp as any).acknowledged` casts (type already includes the field); fixed `EventDetail` interface to use nullable types for `host`, `source_ip`, `severity`, `program`; made `AckGroupResponse` fields optional for zero-match responses
- **Event ID Validation**: Added per-ID type and format validation (`/^[0-9a-zA-Z_-]{1,128}$/`) to the `POST /api/v1/events/by-ids` endpoint
- **Comment Accuracy**: Fixed misleading comment in `transitionFindingsOnAck` that said "3 words" but actually used 50% overlap threshold

## [0.8.4-beta] - 2026-02-15

### Added
- **LLM Cost Optimization Suite**: 16 independent optimization techniques with full UI configuration
  - Template deduplication, score caching (6h TTL), normal behavior filtering, severity pre-filter
  - Zero-score window skip (O1), zero-score event filter (O2), high-score prioritization
  - Message truncation, batch sizing, meta-analysis event cap
  - Per-task model selection (scoring, meta, RAG), configurable pipeline interval
  - Configurable scoring limit per run, privacy filtering, context window size
- **Pipeline Settings UI**: Configure pipeline interval, window size, scoring limit, and meta weight
- **Per-Task Model Overrides UI**: Set different LLM models for scoring, meta-analysis, and RAG
- **LLM Usage Tracking**: Per-request metrics, per-system breakdown, daily usage charts
- **Cost Documentation**: Comprehensive README section on all 16 cost optimization techniques with flow diagram

### Changed
- Score cache TTL default changed from 60 to 360 minutes
- Meta-analysis config defaults aligned with runtime values

### Fixed
- Dynamic index discovery in maintenance REINDEX (prevents errors for non-existent indexes)
- `modelOverride` added to `LlmAdapter` interface signatures
- Unused `taskModelResp` variable removed
- Correct model name in warning logs and usage tracking

## [0.8.3-beta] - 2026-02-13

### Added
- **Mark as Normal Behavior**: Users can mark event patterns as "normal behavior" from the criterion drill-down
  - Generates universal templates that exclude variable data (ports, IPs, device names)
  - Future matching events are automatically scored at 0 without LLM calls
  - Management interface shows all templates with audit details (user, date, pattern)
  - Retroactive score zeroing for matching events within the configurable display window
- **Re-Evaluate Button**: Manual trigger for fresh meta-analysis from the drill-down panel
  - Stale effective scores are zeroed within the display window after re-evaluation
- **Configurable Score Display Window**: Dashboard time window configurable from 1-90 days (default 7)
- **Docker Container Log Enrichment**: Lua-based Fluent Bit filter for Docker container logs
  - Severity extraction from message content (bracketed, key=value, JSON)
  - Container name resolution from Docker config
  - Message cleanup (embedded timestamps, ANSI codes)

### Changed
- Score display window moved from hardcoded 2h to configurable 7d default
- Dashboard overview uses MAX(effective_scores) across the configured window

### Fixed
- AI auto-resolve guardrails: proof-based resolution only (no time-based auto-resolve)
  - Guardrail 1: Contradictory phrase detection in resolution evidence
  - Guardrail 2: Self-referential check prevents closing with own event
  - Guardrail 3: Error-severity events cannot serve as resolution proof
- High-score prioritization uses correct index maps after O2 filtering
- Meta-analysis config defaults consistency between UI and runtime

## [0.8.2-beta] - 2026-02-10

### Added
- **AI Behavior Full Revision**: Comprehensive overhaul of all AI mechanisms
  - Redesigned scoring prompts for professional IT engineers
  - Proof-based finding resolution (no time-based auto-close)
  - Finding deduplication with TF-IDF cosine and Jaccard similarity
  - Resolution evidence stored with event IDs for traceability
  - Flapping prevention (resolved findings never reopen; recurring issues create new findings)
- **Elasticsearch Integration**: Hybrid event storage with read-only ES queries
- **Event Explorer**: Full-text search with filtering, sorting, and pagination
- **Cross-System Event Tracing**: Correlate events across systems by trace ID or message

### Fixed
- Various scoring prompt improvements for noise reduction
- Finding lifecycle management edge cases

## [0.8.1-beta] - 2026-02-05

### Added
- Initial public beta release
- Multi-system monitoring with PostgreSQL event storage
- 6-criteria AI event scoring with configurable prompts
- Meta-analysis pipeline with sliding windows
- Real-time dashboard with SSE score streaming
- Role-based access control (3 roles, 20 permissions)
- Notification system (Webhook, Pushover, NTfy, Gotify, Telegram)
- Database backup and maintenance automation
- Privacy controls with PII masking
- Docker deployment with optional Fluent Bit collector
