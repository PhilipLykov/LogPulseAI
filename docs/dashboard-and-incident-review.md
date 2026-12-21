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
