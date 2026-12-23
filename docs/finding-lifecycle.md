# Finding evidence and recovery

A finding has two independent properties. Its review status records decisions such as acknowledgement. Its evidence state describes what the retained observations establish. Acknowledging a finding does not prove service restoration.

| State | Meaning |
| --- | --- |
| Active | The original evidence or a matching adverse observation falls within this finding's freshness interval. The service may have been affected intermittently. |
| Unconfirmed | Evidence is incomplete, ambiguous or no longer fresh. Check the producer, ingestion and source events. |
| Recovered | A positive transition for the same operation and producer passed the recovery checks. A new episode remains possible. |
| Archived | The last verified signal is at least seven days old, or the source window is that old and evidence is missing. A historical capacity eviction belongs here too. Recovery remains unknown. |

These are review intervals. They do not change the six risk scores, notification thresholds, data retention or incident lifecycle. Silence, an empty window, repeated exclusions, a missing heartbeat, a single process start and the number of times the model skipped a finding are insufficient proof of recovery. Use **Closed** to review previous closure decisions. Legacy closures backed only by prose remain unconfirmed.

## Adaptive freshness

Each finding starts with 30 minutes. When the same adverse signal has a stable history, LogPulse uses its own interval. The finding detail shows the typical period, observation count and time limit. The API returns `lifecycle.freshness_ms` and, for a learned interval, `lifecycle.cadence`. Read the duration relative to `observed_at`. The review timestamp and the time the AI finished do not extend it.

- Match the original system, sender, log source, connector, facility, program, service, severity and message. A known transport timestamp and its bracketed process ID can vary. Preserve resources, usernames, measured values and error codes. Exclude missing, pending, acknowledged or skipped observations. Never borrow the general rate of a host or a busy service.
- Use up to 48 timestamps per component from seven days. A report with up to four distinct signals from the same producer needs a complete, non-overlapping set within five minutes for each cycle. Mixed producers, unstable identities, broader groups and grouped media routes keep the default. Simultaneous deliveries count once. Retry trains with adjacent gaps of at most ten seconds count as one observation.
- Require at least seven independent observations spanning at least 30 minutes. Fit the median period on the earlier gaps. The median absolute deviation must be at most 10% of the period, at least 80% of training gaps must be within 20%, and each of the two latest gaps must meet that tolerance. Supported periods range from 30 seconds to 24 hours plus 30 minutes of clock variation. The last cycle must coincide with the latest verified evidence.
- Compute 1.5 times the median plus twice the median absolute deviation, round up to the next minute and clamp to 10 minutes through 36 hours. For example, a stable hourly signal remains fresh for 90 minutes. These bounds are conservative operating choices. A cadence describes observations. It does not establish the schedule of an unobserved job, continuous downtime, severity or recovery.
- The worker revalidates cached event IDs and timestamps against PostgreSQL every 90 seconds and incorporates recent evidence. The regular live read stays bounded to 4,000 rows in 30 minutes. A six-hour refresh scans seven days in twelve-hour segments, also on a full operator review. The historical timing sample cannot reopen or close a finding by itself. If evidence changes, fails validation or loses its rhythm, the default applies. A traffic spike, late delivery or expired rows may leave an incomplete sample.
- Timing references are private to the existing observation JSONB. No migration, new index, model calls or notifications are required. Older readers ignore the extra fields and return to the fixed interval. The archive horizon, ACKs, six scores, incident and delivery rules remain independent.

For a comparison use `reviewFindings(getDb(), {apply:false, full:true, compare:true, evidenceOnly:true})`. The per-ID fixed and adaptive results use the same event evidence and clock. Treat the output as local operational data. Keep `evidenceOnly:true` when applying a timing-only review to leave retrospective recovery decisions untouched. A routine full review without this option still runs the separate historical recovery verifier.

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
