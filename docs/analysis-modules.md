# Assigning analysis modules

Go to **Settings → Systems & Sources**, select a PostgreSQL system and open **Analysis modules**. A suggestion indicates a recognized input format. The operator decides how to interpret that stream. No module is enabled automatically. A system can run more than one module.

The panel checks the latest 4,096 stored events in up to seven days for that system. It uses event time and the receipt cutoff, checks individual records of at most 4,096 bytes, and returns counts and the latest match time. It sends no messages to a model. A suggestion can follow one well-formed record. A quiet emitter in a busy aggregate may lie outside the sample. You can assign a module without a current match. Dismiss removes the suggestion, resetting it rechecks eligibility. Unassign stops future processing and preserves previous decisions and history. The general pipeline stays active.

Viewing requires system and event read access. Editing also requires system management and event acknowledgement. Each write checks the stored revision and owner, records an audit entry and advances the revision. If the screen is stale, reload before editing. This release stores only the selections in app_config, under a key scoped to the system UUID. No provider change, extra database service, new migration or reanalysis of old events is required.

## Built-in modules

### Postfix delivery

A queue item is identified by its sending system, log source, connector, service, sender, Postfix instance, queue ID, recipient and original recipient when present. A PID change or a different relay does not create a second task. The UI uses a short opaque reference. Deferred status keeps the operation pending. A final rejection is a failure. A confirmed matching handoff ends the delivery stage. A forwarding result, ambiguous receipt, lower queue age, unrelated success or a later success for a terminally failed job cannot prove recovery of the original operation. Some legitimate provider replies will accordingly require manual verification.

### Custom job delivery

Use one flat JSON record per observation, with string identifiers stable across retries. The same producer and queue, job and target must all match. The optional non-negative integer age measures time spent on the producer.

```jsonl
{"queue":"render","job_id":"job-42","target":"archive","status":"retrying","age_seconds":60}
{"queue":"render","job_id":"job-42","target":"archive","status":"completed","age_seconds":92}
```

Recognized statuses are `retrying`, `deferred`, `failed` and `completed`. Assign unique IDs across attempts of different jobs. Preserve the log source and sender. If a producer reuses an ID with no distinguishing data, the log cannot prove which job reported completion. Retry and completion markers in free text are insufficient.

### Custom resource forecast

For a buffer, quota, pool or any other bounded supply, report remaining headroom in consistent units. Use the same stable sender, resource, total and response budget throughout a series.

```jsonl
{"resource":"outbox","remaining_units":60,"total_units":100,"response_seconds":240}
{"resource":"outbox","remaining_units":50,"total_units":100,"response_seconds":240}
{"resource":"outbox","remaining_units":40,"total_units":100,"response_seconds":240}
{"resource":"outbox","remaining_units":30,"total_units":100,"response_seconds":240}
```

At one-minute intervals these samples give 180 seconds of headroom against a four-minute intervention budget. The incident board requires four consistent measurements and applies the [rate and return conditions](attention.md#resource-measurements). A reset or unstable slope can invalidate the forecast. Bytes and inodes and directly reported measured rates remain supported by the general pipeline. This module adds arbitrary units. LogPulse does not poll any host for them.

### systemd restart cycles

For the same host and unit, three distinct increasing scheduled restart counters in ten minutes prompt review. Replayed values do not advance the counter. A counter reset starts another sequence. A planned restart is insufficient to establish an outage. Check the actual failure, readiness and downstream service separately. A normal start alone does not establish health. Existing unit failure analysis remains available independently.

## Shared evidence rules

Event and summary prompts use the same scope, timing, dependency and recovery instructions even with customized prompts. A module supplies additional guidance only for the selected system. A change to this context invalidates incompatible scores when templates are used again. Old stored scores remain available. The first pass with a new prompt can require extra model calls.

For guarded scheduled PostgreSQL analysis with the default scoring and summary instructions, a complete routine-level window can establish that its only elevated performance or operations evidence comes from one deferred task. The system keeps the event peak, limits those two summary axes to 0.60 and reports the limited scope. The usual configured blend still applies. A 0.80 peak with 0.70 weight on the summary gives 0.66. The adjustment requires explicit identities. Incomplete samples, multiple tasks, coalesced high witnesses, competing elevated axes, very high scores (0.90 or above), independent findings, custom criterion instructions and important policies preserve the original assessment. No product name sets the criticality. The two supported task formats can provide this basic scope evidence even without a tracker. Only an assigned delivery module maintains per-task incidents.

In guarded Telegram evaluation, multiple retries of one delivery do not corroborate wider disruption. A separately identified task on the same stream can corroborate it. A score drop or unrelated success cannot confirm a return. Acknowledgement, exclusion, administrative closure, archival and a verified return remain distinct. An unresolved one-off delivery or restart observation can be archived after a day without new evidence, explicitly unverified.

## Extension and tests

Add recognition, operator-facing requirements and bounded guidance to `backend/src/modules/attention/modules.ts`. Keep format recognition pure. Map the supported evidence into shared timing and incident logic. Test an unrelated producer, ambiguous records, duplicates, late success, changed destination, missing data and a direct high-impact failure. No uploaded executable plugins run on the server.

Use `npm test` in the backend. After building the dashboard with an empty API base, run `node dashboard/bench/modules.cjs` and, from the backend, `node --import tsx ../dashboard/bench/attention.cjs` with Playwright and CHROME_BIN available. The second check uses the actual authenticated API and an isolated PostgreSQL-compatible database.
