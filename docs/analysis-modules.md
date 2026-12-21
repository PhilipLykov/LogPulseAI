# Assigning analysis modules

Go to **Settings → Systems & Sources**, select a PostgreSQL system and open **Analysis modules**. A suggestion indicates a recognized input format. The operator decides how to interpret that stream. No module is enabled automatically. A system can run more than one module.

The panel checks the latest 4,096 stored events in up to seven days for that system. It uses event time and the receipt cutoff, checks individual records of at most 4,096 bytes, and returns counts and the latest match time. It sends no messages to a model. A suggestion can follow one well-formed record. A quiet emitter in a busy aggregate may lie outside the sample. You can assign a module without a current match. Dismiss removes the suggestion, resetting it rechecks eligibility. Unassign stops future processing and preserves previous decisions and history. The general pipeline stays active.

Viewing requires system and event read access. Editing also requires system management and event acknowledgement. Each write checks the stored revision and owner, records an audit entry and advances the revision. If the screen is stale, reload before editing. This release stores the selections and any operator-defined rules in app_config, under a key scoped to the system UUID. No provider change, extra database service, new migration or reanalysis of old events is required.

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

## Five additional built-in modules

| Module | Accepted evidence | What the operator can conclude |
| --- | --- | --- |
| HTTP route failures | A structured gateway failure or a common/combined access record with an unambiguous response field | Failures on the same method, route and status repeat. A final UUID or decimal segment can distinguish affected items. A single item can generate many attempts. |
| Interface instability | Physical LINK and LINEPROTO transitions | Repeated down observations on one interface and layer justify checking the port role. They do not establish a count of complete flaps. Settings flag transitions hidden by current Mark as OK rules. |
| PostgreSQL health | Connection limit, deadlock, statement or lock timeout reported by a PostgreSQL server | Review the corresponding failure class. A subsequent readiness record says nothing about contention. |
| Docker lifecycle | Docker event type, action and full 64-character container ID | Unhealthy probes and memory exhaustion prompt immediate review. Only an explicit later healthy probe on that container clears a probe observation. A restart cannot clear memory exhaustion. |
| SSH authentication | OpenSSH results with method, peer, username and port | Compare repeated failures from one peer and the breadth of accounts. A successful login cannot close this review. |

These modules add evidence to the incident panel. Each group belongs to one producer on one system. Three distinct event times within ten minutes move repeated symptoms from History to Review. The count includes observations. The distinct-item indicator covers the last ten minutes at the latest observation and shows 32+ at its storage limit. References retain the latest eight events. Brief observations expire after ten minutes and inactive specialist reviews are archived after 24 hours with recovery explicitly unverified. Two sources reporting the same request remain separate until there is proof of common identity. Never sum their counts as unique requests.

The five modules provide scope guidance to the configured model on assignment. Their supplemental records cannot open a Telegram page, suppress another alert or serve as evidence that another incident recovered. The usual severity, dependency and notification checks remain active.

## Build a rule from two events

1. In **Settings → Systems & Sources**, select a PostgreSQL system, open **Custom modules** and select **New module**.
2. Search by substring and pick one problem and a later positive confirmation from the same sender. The first pick sets the log source and exact program. A dash represents a missing program. You can also type complete patterns.
3. Choose a label and one of six axes. For example, use `Worker {key} disconnected` and `Worker {key} connected`. Keep permanent context literal. With no slots, the pair represents one condition per sender. Use a slot for each distinguishing resource in the same order on both sides. Never use a slot for the state.
4. Preview the latest seven days. Check the individual examples, filtered rows, unresolved groups, unmatched returns and ambiguous simultaneous transitions. An unmatched return can reflect the beginning of the sample. A missing return can reflect exclusion, delayed reporting or an ongoing problem. Do not treat either as proof of health.
5. Review and explicitly enable. New scheduled windows can open review items. Disabling, editing or deleting a rule archives its previous tracking state without claiming recovery. Enabling again requires a fresh preview. Existing events and unrelated incidents are unchanged.

Search returns up to 50 hits among the latest 4,096 eligible records in scope. Preview samples up to 4,096 scored, unacknowledged records of at most 4,096 bytes in scope and counts excluded matches separately. Both use event time. A truncation warning indicates incomplete coverage. Rules match the entire line, case sensitively. Each pattern can contain up to 512 characters and three `{key}` slots. Keys contain 1–128 ASCII letters, digits or `._:/@+-` with at least one letter or digit. Separate slots with whitespace or punctuation outside that alphabet. Overlapping active patterns on a source and program are rejected. Up to 12 rules can be stored per system.

A save requires an observed opening, no conflict, current permissions and a preview tied to the actor, revision and exact draft. Preview receipts expire after ten minutes or worker restart. Use session affinity with multiple backend workers. No return is inferred from silence, a simultaneous or earlier record, a different sender, or another key. A pair confirms only the transition defined by the operator. Custom rules can add reviews but cannot change general scoring or authorize Telegram recovery.

**Optional AI assistance** requires the additional Ask AI permission. The button submits the two selected, filtered messages and notes to the configured question model. Avoid confidential notes. Usage appears under RAG. A draft must reproduce both original examples with identical captures. Inspect literal defaults and keys before previewing. The model cannot set the source, save a rule or enable one. Search, preview, assignment and matching have no separate model calls. Saved patterns are readable to users with systems and events read access. Keep secrets out of literal patterns.

## Extension and tests

Add recognition, operator-facing requirements and bounded guidance to `backend/src/modules/attention/modules.ts`. Keep format recognition pure. Map the supported evidence into shared timing and incident logic. Test an unrelated producer, ambiguous records, duplicates, late success, changed destination, missing data and a direct high-impact failure. No uploaded executable plugins run on the server.

Use `npm test` in the backend. After building the dashboard with an empty API base, run `node dashboard/bench/modules.cjs`, `node dashboard/bench/custom-modules.cjs` and, from the backend, `node --import tsx ../dashboard/bench/attention.cjs` with Playwright and CHROME_BIN available. The second check uses the actual authenticated API and an isolated PostgreSQL-compatible database.
