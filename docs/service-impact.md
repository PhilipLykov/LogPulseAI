# Operational impact across events

## Reading a system score

On the dashboard open the Operational risk bar for a system. A change such as **45% → 75%** identifies a verified increase for that window. The explanation shows the original score, the number of failures, scope, distinct times, span and an observed failure fraction when available. The latest and peak windows have separate explanations. These numbers measure risk on a 0–1 scale. They do not express the probability of a service outage.

One failed operation retains its own six criterion scores. Its log level, event peak and the model's window judgement remain available separately. A busy producer can report many attempts for the same object. Conversely, the loss of one indispensable resource may already be critical. Neither attempt counts nor the number of affected objects reduce a stronger independent assessment.

## Eligibility

This feature runs in guarded mode for scheduled time windows of PostgreSQL systems, up to 30 minutes and 4,096 stored observations. It requires the entire input window, even when the model receives one example. An incomplete window, ambiguous duplicate event ID, oversized message above 4,096 bytes or excess volume cannot produce a new adjustment. Existing scoring, including direct impact guards, continues. Manual reports, Elasticsearch and blend mode keep their existing policy. No module assignment is required. Only the operational axis receives this additional floor. Security, performance, prediction, anomaly and compliance retain their own evidence.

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
