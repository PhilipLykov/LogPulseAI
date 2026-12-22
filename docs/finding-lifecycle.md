# Finding evidence and recovery

A finding has two independent properties. Its review status records decisions such as acknowledgement. Its evidence state describes what the retained observations establish. Acknowledging a finding does not prove service restoration.

| State | Meaning |
| --- | --- |
| Active | The original evidence or a matching adverse observation is at most 30 minutes old. The service may have been affected intermittently. |
| Unconfirmed | Evidence is incomplete, ambiguous or no longer fresh. Check the producer, ingestion and source events. |
| Recovered | A positive transition for the same operation and producer passed the recovery checks. A new episode remains possible. |
| Archived | The last verified signal is at least seven days old, or the source window is that old and evidence is missing. A historical capacity eviction belongs here too. Recovery remains unknown. |

These are review intervals. They do not change the six risk scores, notification thresholds, data retention or incident lifecycle. Silence, an empty window, repeated exclusions, a missing heartbeat, a single process start and the number of times the model skipped a finding are insufficient proof of recovery. Use **Closed** to review previous closure decisions. Legacy closures backed only by prose remain unconfirmed.

## Verification

1. Start with the finding's own system, original analysis window and cited event IDs. Require the right time partition. Fall back to unknown on partial, unscored, excluded or acknowledged evidence. Use event time for freshness, including delayed reports.
2. Look for the same producer and failure. Preserve sender, source, program, service, resource, outcome and numeric values. The bounded current pass checks complete sets of evidence. A generic timestamp decoration is allowed to vary. Repeated multi-event claims require corroboration within five minutes. When every new reference for an older finding belongs to a newer finding on the same system and criterion, the older finding stays unconfirmed. Partial overlaps do not establish a common cause. Similarity and counts alone never prove recovery.
3. Review the retained evidence before a positive transition can establish recovery. Only a supported operation with verified evidence can take this path. An unknown service or an incomplete history may stay unconfirmed. Source-specific checks belong to the operation verifier.
4. The background worker runs independently of model availability. A short advisory lock coordinates replicas. It saves evidence only when it changed or needs periodic revalidation. The API evaluates freshness when read. The worker does not send notifications or make billable requests.

## Operating the review

Migration 044 adds a nullable JSONB evidence field to findings. Deploy the database reader and writer together. When restoring an older executable, keep the migration available to the migration runner. Avoid dropping evidence during rollback.

The existing status filter on the findings API still uses open, acknowledged and resolved. Use the lifecycle object for the verified state, reason, observed_at, checked_at and event_ids. Dashboard finding_states counts active, unconfirmed and archived among open findings only. Recovered counts confirmed closures separately. The latest-window count is independent of these states.

The manual review uses the same database settings as the backend. Run inside the backend with its normal database credentials. Use a read-only preview before applying differences. Both runs take a new consistent snapshot, so the results may differ as arrivals continue.

```sh
node --input-type=module - <<'JS'
import {getDb,closeDb} from './dist/db/index.js';
import {reviewFindings} from './dist/modules/pipeline/findingReview.js';
try {
  console.log(await reviewFindings(getDb(),{apply:false,full:true}));
} finally { await closeDb(); }
JS
```

Set `apply:true` for an authorized write. A null result means another worker holds the review lock. A concurrent edit can abort the transaction. Run the preview again. During a full pass, an open scheduled job can also be closed if the original failed operation and two complete runs of the same task are verified in chronological order. The pass limits this retrospective check to supported, low or medium operational findings and retains both corroborating IDs. It checks every open and acknowledged record against its original window and looks for exact repeated signals during the seven-day review horizon. The current scan is bounded at 4,000 candidate events. High volume, dynamic text, missing references or expired records can hide real recurrences. An absent match is never positive recovery evidence.
