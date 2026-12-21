# Operational impact across events

## Reading a system score

On the dashboard open the Operational risk bar for a system. A change such as **45% → 75%** identifies a verified increase for that window. The explanation shows the original score, the number of failures, scope, distinct times, span and an observed failure fraction when available. The latest and peak windows have separate explanations. These numbers measure risk on a 0–1 scale. They do not express the probability of a service outage.

One failed operation retains its own six criterion scores. Its log level, event peak and the model's window judgement remain available separately. A busy producer can report many attempts for the same object. Conversely, the loss of one indispensable resource may already be critical. Neither attempt counts nor the number of affected objects reduce a stronger independent assessment.

## Eligibility

This feature runs in guarded mode for scheduled time windows of PostgreSQL systems, up to 30 minutes and 4,096 stored observations. It requires the entire input window, even when the model receives one example. An incomplete window, ambiguous duplicate event ID, oversized message above 4,096 bytes or excess volume cannot produce a new adjustment. Existing scoring, including direct impact guards, continues. Manual reports, Elasticsearch and blend mode keep their existing policy. No module assignment is required. Operational risk has a separate action path. Security, performance, prediction, anomaly and compliance use their own review evidence as described below.

Do not infer a successful request from a low score, a missing row or a status in prose. The decoder recognizes strict gateway failures, common and combined HTTP access records, structured operations, terminal background job outcomes and terminal Postfix delivery outcomes. HTTP 2xx and 5xx count as observed results. Redirects, client errors and cancelled attempts do not establish server outcomes. Gateway failure notifications and access records cannot supply each other's denominator.

For a custom producer, use a stable program and sender, a clear operation and independent identifiers. A target can scope the operation. Use a distinct request ID for each logical operation, including a stable ID across retries. For example, two separate observations might be

```jsonl
{"operation":"publish","target":"ledger","object_id":"order-17","request_id":"r-824","outcome":"failed"}
{"operation":"publish","target":"ledger","object_id":"order-21","request_id":"r-825","outcome":"success"}
```

Use a flat record. Nested messages, conflicting states, repeated keys and unrecognized fields do not count toward the structured fraction. Unknown log formats still use the existing event and window model, user context, dependencies and direct-failure detectors. A shared elevated template across different named and addressed emitters on one stream can also support a review. Different text, a changed PID or a new connection alone does not establish an additional affected user.

## Decision

- Separate systems, log sources, connectors, services, program identities, senders and operations. An address change with the same hostname cannot establish multiple independent emitters. For HTTP, keep the method and route, generalizing only the final decimal or UUID segment. Never add counts from different sources to estimate unique users.
- Combine repeated observations of one request. Without a request ID, collapse simultaneous observations of the same subject. Opposite outcomes for a single request cannot supply an action signal. A later success for the same item reduces the observed affected set. It does not authorize a recovery notice.
- Require eligible operational scores of at least 0.35 for structured failures, or 0.60 for an elevated pattern across emitters. ACK and operator exclusion rules are not evidence for escalation. Expected, transient and repeat decisions cannot be bypassed through an aggregate. A filtered success prevents extrapolation from that group.
- The score uses the strongest qualifying group, never a sum across groups. Window duration means elapsed time between observations. It does not establish an uninterrupted outage. No carry-over of counts from previous windows.

| Minimum | Affected items or emitters | Distinct times | Span | Additional requirements |
| --- | ---: | ---: | ---: | --- |
| 0.65 | 3 | 3 | 30 s | Same scope and outcome class |
| 0.70 | 5 | 5 | 90 s | Continued observations |
| 0.75 | 8 | 8 | 180 s | Broad observations |
| 0.80 | 6 | 8 | 120 s | All action checks below |

The fraction is failures divided by failures plus successes for the same observed operation. No observed successes means unknown coverage. When the fraction is available, require at least 5% and a Wilson lower bound of 2% with z = 1.96. This bound is a conservative sampling heuristic. Retries, observation bias and missing logs prevent an inference about total service availability.

An **action** requires ten or more failures, at least two successes, distinct request identities, at least four occupied 30-second intervals, five distinct latest failure times among the affected items, a failure in the last 90 seconds, a fraction of at least 30% and a lower bound of 20%. Incomplete groups cannot qualify. These thresholds are initial operating choices. Validate them against adjudicated incidents on each installation.

A review adjustment alone cannot send a threshold notification, even on a channel with a low threshold. The original score can still notify according to that channel's rules. An aggregate-only action must also satisfy the configured threshold, age and evidence checks. Before delivery the worker recomputes the group, checks its fingerprint and verifies the sources of its references. Changing the evidence invalidates a pending aggregate send. A lower score, an unrelated success or timeout cannot trigger a recovery message for an aggregate-only alert. Review and confirm recovery separately.

## Maintenance

Migration 043 adds one optional JSONB column to effective_scores with no default or historical rewrite. Only changed rows carry an explanation, a hash of the evidence and up to six event references. The normal dashboard response excludes the hash and IDs. A recalculation after ACK, Undo, masking or a mode change reuses the same classifier and only updates changed rows. It cannot reconstruct a previous model answer. Re-run meta-analysis when the original narrative also needs revision.

Use a compatible rollback build that accepts migration 043. The down migration restores the base values for affected rows still at their assigned floor. Retain the previous image and verify worker leases before any change. Run the backend test suite and browser tests with built assets. Include both a real holdout interval and controlled faults with unrelated and simultaneous returns. Keep live delivery disabled in comparisons.

## Independent review for the other five criteria

Guarded mode now checks IT security, performance degradation, failure prediction, anomaly and compliance independently of operational risk. Each uses the same complete-window and ownership limits above. A high event on a different axis cannot provide corroboration. One event may support several criteria and remains one event. Counts across the five criteria overlap.

The evaluator reads all five axes together, before sampling. It requires the original assessment, source, sender and event time. It applies operator decisions before using a witness. A model receives measurements only for a matching example when the default prompt is active. Before saving, the worker compares the fingerprint for each proposed adjustment with a fresh read. A stale paid response cannot publish that adjustment. The same calculation runs during ACK, Undo and rule changes.

### What the card means

A **Review** annotation reports an increase above the underlying assessment. Select the corresponding axis to see the scope, observation count, distinct times, duration and reason. Current and peak explanations belong to their own windows. The interface hides event IDs and internal fingerprints. Observations on these five axes are neither a failure count nor a fraction of all traffic.

| Axis | Supporting observations | Additional check |
| --- | --- | --- |
| IT Security | Repeated, individually elevated controls or denied operations | Blocking alone cannot establish compromise |
| Performance Degradation | Elevated observations of the same operation or sustained off-limit samples | Compare like units and thresholds |
| Failure Prediction | A deteriorating indicator or corroborating elevated warnings across objects | A single series must move consistently in the declared adverse direction. No ETA is derived |
| Anomaly | Elevated deviations or a measured series outside its declared range | The comparison uses the supplied baseline, not a volume spike alone |
| Compliance / Audit | Repeated elevated observations of a policy or control | Confirm the applicable policy independently |

The shared operation decoder uses the same sender, service and action. A recorded success in a group prevents extrapolation for that group. Distinct objects are required for generic failures. For unknown formats a shared, elevated template must come from independently named and addressed senders on one source. A rotating PID or multiple addresses for one hostname cannot establish this.

Except for the measured freshness check below, observed scores must be at least 0.50 on the corresponding axis. At least three distinct objects or senders need scores of 0.60 or more. The ranges 0.65, 0.70 and 0.75 require at least 3, 5 and 8 objects and distinct times, at least 30, 90 and 180 seconds of span and at least 2, 4 and 6 occupied 30-second intervals respectively. Generic prediction needs five objects or senders. Proofs are kept separate by axis. Use the strongest qualifying group per axis.

### Optional input for a single resource

A custom producer can supply a flat JSON record with a unique observation ID, stable signal and resource ID, and an explicit criterion. These labels cannot assign scores. A single resource needs at least five independent observations over at least 90 seconds and four occupied 30-second intervals. At least three observations must reach 0.60. Its floor is 0.65. Repeated observations with the same ID count once. Opposite results or conflicting values invalidate the group.

```jsonl
{"criterion":"it_security","signal":"access-control","object_id":"resource-17","observation_id":"obs-21","outcome":"denied"}
{"criterion":"performance_degradation","signal":"duration","object_id":"worker-42","observation_id":"obs-22","value":740,"limit":350,"direction":"above","unit":"ms"}
{"criterion":"failure_prediction","signal":"margin","object_id":"line-5","observation_id":"obs-23","value":2,"limit":4,"direction":"below","unit":"hours"}
{"criterion":"anomaly","signal":"batch-volume","object_id":"line-3","observation_id":"obs-24","value":150,"limit":70,"direction":"above","unit":"items"}
{"criterion":"compliance_audit","signal":"access-policy","object_id":"resource-17","observation_id":"obs-25","outcome":"violation"}
```

Controls accept denied, violation, passed and allowed. Measurements compare a numeric value with a numeric limit in the same unit. Use above or below to specify the adverse direction. Changing the source, signal, unit, limit or direction starts a separate comparison. These examples are individual observations.

### Explicit limits on report freshness

A separate anomaly check can use independent deadline measurements on the same monitoring stream. Provide a flat record per resource, for example

```json
{"resource":"inventory-sync","report_age_seconds":180,"allowed_age_seconds":60}
```

The age must be a nonnegative whole number and the allowance a positive whole number. The service health transition decoder can also read an explicit measured age and limit when the summary, message and declared interval agree. The names of particular hosts, applications and services do not affect the outcome.

For this check only, an independently assessed anomaly score of 0.40 is sufficient per observation. Require at least three resources at twice their own allowed age or more, three distinct observation times over 30 seconds or longer in at least two 30-second intervals, and the same source, sender, program, connector and service. Count identical age readings once per resource. A contradictory reading, an intact measurement below that margin or inconsistent limits in the retained group prevent the adjustment. The floor is 0.65 and concerns reporting freshness only. It says nothing about application downtime, recovery or the date of a future failure. Other axes and notification thresholds do not inherit it.

### Alerts and rollback

For criteria 1–5 the channel always uses the underlying score, including on retries, replacement messages and recovery checks. A new review cannot open or resolve a channel even at a custom low threshold. Existing direct security, measured deadline, repeated failure and independently high assessments remain eligible. The operational action path still verifies its own evidence. After a manual channel closure the receipt boundary separates old deliveries from a new episode. A repeat-only reopening within the lookback needs corroboration after that boundary. The original score and historical receipts are preserved.

The existing optional JSONB column from migration 043 holds the proof. No historical rewrite or new schema is needed. Before rolling back to an image unaware of the five extra axes, restore the base values of matching review rows and clear their impact in one transaction while writers are stopped. The updated reverse migration restores matching rows on all six axes when removing the column. Do not run a schema downgrade for an ordinary application update.
