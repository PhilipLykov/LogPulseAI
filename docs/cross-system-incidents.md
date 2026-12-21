# Cross-system incidents

The incident board can show a single expandable card with the systems involved, how the logs agree and the limits of the diagnosis. Select **Needs action** for a likely failure at a dependency or **Review** for duplicate observations of one operation. Each system retains its own evidence, event scores and action buttons. The previous time-based parent hint between systems is no longer used.

The grouping is a live view. It never deletes source records, changes severity, acknowledges another service or silences notifications. When the evidence changes the grouping is recomputed. Disappearance of a group is not a recovery signal. Use the system links for the full logs. The card offers at most eight recent event references per member. A group built only from review windows has no incident ACK. Existing incident ACK and closure apply only to the selected member.

## Shared observations

Two systems can publish the same failed operations, for example an application and a container observer. A shared card identifies both observers. Neither is presumed to be at fault or unavailable. The counter reports distinct observations represented by both sources. Unrelated repeated attempts can still be separate observations.

The comparator uses one ten-minute event-time interval. Its end is rounded down to a 30-second boundary after allowing 90 seconds for normal delivery and scoring. The last matching observation must lie within the final five minutes of that interval. Repeated deliveries cannot create more evidence. Every recognized observation in the series must agree on both sides.

- Require exactly two unambiguous streams on distinct systems and distinct log sources. Include the sender, program, service and connector in stream identity.
- Require at least three different high-specificity object or request identifiers at three different times spanning at least 30 seconds. A rotating counter, one target repeatedly retried, a template match or a trace alone is insufficient.
- Compare the original operation, target, object, outcome, timestamp and available request, trace and span identifiers. HTTP comparisons also preserve the method, full path and status. A one-millisecond discrepancy, an unmatched entry, an eligible success, another sender or a third observer prevents grouping. Sub-millisecond timestamps are withheld in the live query.
- Each side needs an existing supported review card or evidence from a completed operational impact window. The minimum per-event operational score is 0.35. Never absorb an independent action or an existing local family.

Supported inputs include flat operation records and the validated JSON and key-value HTTP failures used by the HTTP decoder. Additional formats need a decoder that preserves identity. A pair of collectors can forward the identical operation below. Different timestamps or reused request IDs with different outcomes must stay separate.

```json
{"operation":"replicate","target":"warehouse","object_id":"99a14420-9ba3-4e22-b800-54be88fadff1","request_id":"ed592080-9b2e-4122-b921-ce7d620f00f9","outcome":"failed"}
```

## Probable cause and affected services

Set a direct dependency from the client to its provider in the attention settings. Where possible, configure the producers to propagate [trace and span identifiers](https://opentelemetry.io/docs/specs/otel/logs/data-model/#field-traceid). A topology link establishes direction only. The service that first logged a warning is not necessarily the cause.

### Providers with distributed tracing

This rule covers a provider with an open, strong operational action for measured unavailability or loss of quorum, and an affected client's open operational review for a failed call. An example from the provider is

```json
{"resource":"warehouse","available_replicas":0,"required_replicas":1,"total_replicas":2}
```

The client can report

```json
{"operation":"publish","target":"warehouse","outcome":"failed"}
```

Both records carry a matching 32-hex trace ID and distinct 16-hex span IDs in their log envelopes. The provider loss must precede the client failure by at most five seconds. At least two independent trace pairs spanning one second or more are required per client. The client target must exactly match the unavailable resource. Require a provider assessment of at least 0.80 and client evidence from 0.65 to below 0.80. These scores are prerequisites and are never overwritten by this rule.

All retained incident witnesses must agree. A truncated history, an extra record in a trace, competing active providers, cycles, a second direct action, a contradictory successful call, an observed return or a missing endpoint prevents attribution. Several clients can share one provider when each has exclusive supporting traces. No transitive chains are inferred. A provider outage may itself have a deeper cause. Inspect it independently.

### Providers that do not propagate traces

A separate rule can identify a probable cause without trace IDs. It is intentionally narrow. Both ends must be fully untraced. Do not discard incomplete trace IDs to enable this rule. A client must have exactly one configured upstream, and the provider must have no upstream of its own. Each client qualifies independently.

1. A provider reports zero available replicas of its own fully qualified endpoint at least twice. Its service or host must exactly equal the resource name, with at least three lowercase DNS labels. The required and total replica counts must remain fixed. The measurements must span 30 to 180 seconds with gaps of at most 90 seconds. Another recognized measurement of the same resource outside this card in the snapshot blocks the diagnosis.
2. The same client process reports the exact endpoint unavailable two to four times over at least 15 seconds. Each observation must have one distinct failed operation within five seconds. All observations and calls must fall strictly between the first and last zero readings. Hosts and sources must differ between the two systems.
3. Each separate call must carry a unique lowercase UUIDv4 request_id, the same operation and the exact target. Operational evidence for these supporting calls must score at least 0.35 and below 0.65. A separate incident, another operation to that endpoint in the client's snapshot, an ACK, a retry of a request or evidence of recovery blocks the association. The client availability observations themselves must score from 0.65 to below 0.80. Provider measurements require 0.80 or higher.
4. The card counts matched failed calls. Open **Show failed calls** for the supporting operations and **Show endpoint reports** for the corresponding client availability records. The provider card links to its original measurements. No general network outage or additional affected client is inferred.

Example inputs from the provider and the client, respectively, are shown below. A single set of three lines cannot establish a cause. The second attempt must use a different request identifier.

```text
{"resource":"inventory.prod.internal","available_replicas":0,"required_replicas":1,"total_replicas":3}
Endpoint inventory.prod.internal is unavailable
{"operation":"reserve","target":"inventory.prod.internal","request_id":"c5679dbb-ef93-46ed-98b3-b3b5ec8bbdfa","outcome":"failed"}
```

## Read path and verification

GET /api/attention/incidents retains the original incidents array. Operators with dashboard, event and systems access also get groups and correlation_status. Each group has an ID, basis, optional probable cause system, timestamps, observation count, safe explanation and source-scoped evidence. Internal checkpoints, raw messages and trace identifiers are excluded from group metadata. Group IDs are for display and cannot be used for incident actions.

The server reads one repeatable, read-only PostgreSQL snapshot. The optional lookup runs in a savepoint with a 1.2 second statement timeout and a 150 ms lock timeout. It reads a bounded candidate set from all relevant sources. Evidence hidden by an ACK, a normal-behavior rule, an independent high score on another axis, stale delivery or missing scoring cannot support a link. Limits include 4,096 candidate events, 4 MiB of text, 4,096 bytes per candidate, 512 window anchors, 2,000 visible incident records and 5,000 dependency edges. On incomplete or unavailable input the operator can still work with individual cards. No schema migration, extra model request or vector lookup is required.

Run the backend tests and the dashboard attention, incident-groups and score-impact browser checks after building with a same-origin API. Include real read-only replay, a third observer, one mismatched timestamp, a conflicting outcome, masks, role checks and a failed evidence query. Keep delivery off during comparisons.

## Operator decisions

Use the [service map](service-map.md) to distinguish standalone required routes from optional providers and fallback pools. The map identifies which clients need role review after a route disappears. A probable cause and an operator confirmation are separate states. Neither changes any underlying incident's lifecycle.
