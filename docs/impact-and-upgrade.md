# Impact, source descriptions and upgrade to 0.11.3-beta

## Set up one system

Group sources by the service an operator would troubleshoot. In Settings, describe
the monitored system once. Name its users, shared resources, fallback path, hours
and an example of an expected transition. Then give each log source a short label,
a selector and, if necessary, a description of its exceptions. The optional note
accepts 2,000 Unicode code points. A description does not change routing.

Example system description

> Billing runs on weekdays 07:00–20:00 UTC. The primary database also serves
> inventory at all hours. The reporting replica can be rebuilt. A full data or WAL
> volume blocks both services. The replica does not provide automatic failover.

Example switch source description

> GigabitEthernet1/0/7 serves a single desk. A short disconnect is usual.
> GigabitEthernet1/0/8 carries the only path to the database. Treat access-control
> violations on either port separately from link transitions.

Example test service description

> Disposable test worker. It restarts during the nightly 02:00 UTC deployment.
> It writes to the same volume as production. Escalate pressure on this volume
> and any access outside its tenant. An isolated worker restart has no users.

Leave secrets out of descriptions. Operators with configuration access can read them.
The configured provider receives the relevant text under the same privacy filters
as event analysis. Text is context for inference. It cannot define an executable
silence, route notifications or grant permissions.

## What affects a score

* Source severity, the six event scores, window scores and delivery state are distinct.
  Provider severity can be enriched during ingestion. An error-level port transition
  does not by itself justify paging someone.
* Event scoring and summary requests include the system description and only the
  sources represented in that request. Each row carries an ephemeral source reference.
  Identical labels remain distinct. Missing ownership gives no source note. Notes
  are quoted and deduplicated. A request has room for 8,000 UTF-16 code units of
  filtered source notes. An oversized remainder is marked omitted in the request.
  A score made with an omitted note is excluded from template reuse.
* Editing a source note changes the cache identity of that source. Editing the
  system description affects the whole system. The new prompt causes a one-time
  cache warm-up. Edits apply to future analyses. Existing events and already running
  requests are not automatically reprocessed. Use an explicit bounded reassessment
  for historical data. A score-only recomputation cannot recreate a model response.
* Local deterministic outcomes, skip rules, Mark as OK, ACK and applicable cache
  hits can bypass the model. Descriptions cannot undo an overly broad suppression.
  Review masks before enabling them. Calendar reasoning needs a timestamp and a
  timezone. A reusable per-event template cannot by itself verify a maintenance window.
* For default summaries a single LINK down/up pair within 120 seconds on the same
  source, sender and interface can be annotated in the sample. Ambiguous counts,
  ACKs, missing identity and different layers do not qualify. A corresponding
  LINEPROTO is not another independent failure. Port security remains separate.
  This annotation never drops an event, closes a finding or guarantees service recovery.
* Under default scoring a confirmed PostgreSQL out-of-space failure writing a relation
  or WAL receives operational risk 0.95. The guarded policy protects this minimum
  in that window when a matching eligible PostgreSQL sender and its own event score
  are present. The original weighted mode remains available. An isolated capacity
  warning, a quotation or an error from a different program does not meet this rule.
  The narrow parser covers English PostgreSQL formats. It does not estimate disk usage.
  Send actual disk usage and trend alerts from your monitoring source for early warning.
* Notifications still follow enabled rules, thresholds, channel settings, silences
  and episode state. An existing alert on the same criterion can coalesce a new cause.
  Review the evidence and delivery history. A lower score alone cannot prove recovery.

## Upgrade

On a new Docker installation the default one-time file is
`/app/data/bootstrap-secrets.txt` inside the backend. It is outside the backups
volume. Retrieve generated values in a private session and remove the file after
use. Existing administrators are preserved. A configured `BOOTSTRAP_SECRET_FILE`
takes precedence and must be writable by the application user.

1. Record the previous image tags and take a restorable database snapshot. Test the
   upgrade on an isolated copy. Keep local secrets out of source control.
2. Review changes in `docker/.env.example`, Compose and the Fluent Bit configuration.
   Keep the production ingestion key, database and provider settings. Set
   `APP_VERSION=0.11.3-beta` if overriding the version label. Set `VITE_API_URL`
   to an address the browser can reach at build time. The default uses localhost.
3. Rebuild backend and dashboard from the same tag. Use your existing Compose
   profiles. The backend runs pending migrations at startup. Upgrading from
   0.11.0-beta applies migration 044, which adds a nullable JSONB observation
   field to findings. From 0.10.0-beta, migrations 042 and 043 also add incident
   policies, dependencies and impact evidence on effective scores.
   Allow time for the schema lock. The [finding review](finding-lifecycle.md)
   updates observations in the background. No manual backfill is required. See [scheduled analysis](incremental-analysis.md),
   [numeric measurements](adaptive-numeric.md) and [queue ordering](live-history.md).
   Update the backend before the UI. After upgrading, check the
   [discovery grouping fields](window-and-discovery.md#upgrade-and-verification)
   before enabling automatic acceptance on installations that split by program. Do not run old and new schedulers on the same DB.
4. Check backend health, collector counters, event writes, oldest unscored time,
   pending windows and a saved source description. Health alone does not verify progress.
   If enabling guarded scores, set `LOGPULSE_SCORE_MODE=guarded` in the backend
   environment. Check the running configuration. The fallback policy is blend.
5. Keep existing provider assignments unless you explicitly choose another profile.
   Check the provider catalog and tariff before enabling a new model. The usage page
   estimates cost from token counts and configured prices. Check the provider invoice.
6. To roll back, stop the new scheduler and restore the previous images and matching
   database snapshot in an isolated environment first. Preserve events received after
   the snapshot. If keeping an upgraded database, ensure the migration runner
   still has migration 044 available. Do not drop tables or extensions as an
   automatic rollback.

### Optional vector retrieval

The stock PostgreSQL profile does not supply pgvector. Normal scoring works without
it. On a server with a compatible pgvector package supporting sparsevec, have the DBA
create the extension in a dedicated schema in the application database and grant
schema usage to the actual application role. For a fresh installation only, replacing
`app_role` with the real role, use the following SQL. Inspect existing installations
before changing anything.

```sql
BEGIN;
CREATE SCHEMA logpulse_vec;
CREATE EXTENSION vector WITH SCHEMA logpulse_vec;
GRANT USAGE ON SCHEMA logpulse_vec TO app_role;
COMMIT;
```

After migrations, from the built backend with its usual database environment, initialize
the optional template and summary index once.

```sh
node --input-type=module - <<'JS'
import { getDb, closeDb } from './dist/db/index.js'
import { installVectorStore, indexVectorPage } from './dist/modules/features/vectorStore.js'
try {
  const db = getDb()
  await installVectorStore(db)
  console.log(await indexVectorPage(db, 64))
} finally {
  await closeDb()
}
JS
```

Check `public.logpulse_vector_progress` for both kinds. No per-event vector is required.

## Compare on the same evidence

Use isolated copies and disable delivery during replay. Include benign client link
transitions, prolonged and multi-port interruptions, uplink failure, a security
violation, a disposable worker restart, shared storage pressure and a real failed
write. Annotate expected action and resolution independently of the raw log level.
Compare missed actionable incidents, unnecessary notifications, first notification
delay, unsupported recoveries, requests and cost per thousand eligible events.
Include unlabelled cases separately. Keep a holdout interval and report its coverage.
An event count cannot establish the number of affected users.
