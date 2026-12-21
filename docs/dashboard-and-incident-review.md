# Reviewing incident and dashboard behaviour

Use an isolated PostgreSQL fixture for writes and a browser with an isolated API. Keep operator actions, saved preferences and evidence separate.

## Dashboard

* A reset in Dashboard settings prepares a draft. Save only changed fields. Read the saved state after any uncertain response. A conflict keeps the draft and requires an explicit decision before overwriting another operator's changes.
* Read the version with GET /api/v1/dashboard-config. Include it as `expected_version` in the dashboard update. HTTP 409 means the snapshot is stale. Legacy clients can omit the version. Even for an absent row, the server serializes the read, merge and audit within one transaction. Use integer limits. The generic configuration endpoint cannot overwrite the dashboard object.
* Check viewer permissions before offering a write. A denied history refresh must discard old samples and charts. Check both desktop and narrow screens, error recovery, and re-opening a draft.
* A literal sender IP must match the address recorded at intake. Compare the preview and the saved selector with the same sender. Do not store a network range or a transport URL as a literal address.

## Incident evidence

A shared input can carry many hosts. On a new failure, the incident stores a validated host label from the event. Older incidents can lack a label until another observation. It is shown to readers who also have permission to view systems. It does not determine root cause.

Verify membership, evidence and cause separately. Keep individual cards available when a group is incomplete or ambiguous. Compare mirrored requests with exact timestamps, request methods, resources, response status and multiplicity independently of the application's own grouping. A shared request does not establish a dependency direction.

See [Telegram evidence and retries](telegram-corroboration.md) for the opening and recovery rules.

## Production checks

Record rolling queue age and completed windows separately. Reconcile cumulative transport counters across process restarts. Count unique events once, even if multiple snapshots include them. Compare notifications with the actual time of the incident, deployed version, cooldown and acknowledgment status. A benchmark with simulated delivery does not verify receipt on a phone.

## Reported supervisor restarts

Under the default scoring instructions, a structured health report with a service identifier, an explicit positive restart count and a consistent journal inspection request supplies a lower bound of 0.30 on operational risk. This value marks a diagnostic observation below the default review threshold. It is an initial policy choice. It does not represent a probability.

The check follows model or template lookup for each individual event. It preserves the other five criteria, a higher existing score, normal exclusions, explicit severity skips and custom scoring guidelines. The supported message format is the four-field service health transition carrying the systemd observation. Ambiguous, enriched or conflicting reports keep the contextual assessment. No service name is selected in code.

Do not infer a loop by summing repeated reports. A counter repeated ten times can describe one restart. The report does not prove availability, successful transactions, recovery or the cause of the restart. Test the zero-cache path and the nonmatching cases in the event template cache suite before changes.
