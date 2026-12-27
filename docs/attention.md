# Managing attention and incidents

This guide applies to 0.11.3-beta with migrations through 044. Upgrade the backend before the dashboard.

## First use

1. Describe who relies on the system, the normal pattern, fallback paths, expected maintenance, common resources, tolerable interruption and any evidence that would change priority. Put exceptions specific to an input on that log source. The model sees relevant descriptions and direct relationships. Instructions embedded in logs cannot change access or delivery settings.
2. In system settings, review **Dependencies**. For a service that needs a network, select the service and add the network as its dependency. Open [Recent activity](dependency-suggestions.md) to review log-based proposals before saving. Shared observations do not establish a direction. A mention in the saved description is a separate suggestion. Check the highlighted context and the direction. Duplicates, self-references and cycles are refused.
3. In **Mark as OK**, check the match preview including scope, host, program, identity and unexpected error matches. Choose how to handle the next occurrence. A mode is stored together with the rule. Review existing masks separately.
4. On the dashboard, start with **Needs action**, then **Review**. Expand a group to see related signals. Open a row to inspect first and last observation, details, current state, associated system and supporting events. A group does not turn all symptoms into one root cause.
5. Acknowledge the specific incident when taking responsibility. Close it manually after verification if the sender cannot supply a matching return. Closing a parent leaves its children available for independent review. New evidence can open another episode. Escalation from review to action clears the earlier incident acknowledgement.

## Rule modes

| Mode | Effect |
|---|---|
| Expected | Default for new rules in this dashboard. Preserve event analysis. Keep ordinary matches in history. Direct or high-risk evidence can still require action. |
| Transient | Match interruptions to explicit returns from the same sender and resource across windows. Default grace is 120 seconds. A timeout requests verification. Three separate interruptions in ten minutes can open an additional review. |
| Repeat | Require distinct observations within a sliding interval. Defaults to three times in ten minutes. Repeated copies with the same timestamp do not advance this counter. |
| Important | Prioritize a matching observation on the incident board. Channel rules and thresholds still apply. |
| Ignore | Explicit exclusion from analysis. Data remains subject to the usual retention policy. Existing masks and older API clients that omit the mode keep the legacy exclusion behavior. |

An overlapping Ignore mask can still exclude the same event. Review its preview before relying on a narrower mode. Removing an exclusion does not reconstruct previous AI results. A bounded historical reassessment is a separate operator action. Incident acknowledgement does not acknowledge events, clear event scores or silence a channel.

## How priority is decided

Source severity, six event assessments, window scores, incident priority and delivery state are separate. An ordinary observation with a score of 0.65 or above can need review, and 0.8 can need action. A source severity label alone does not establish an outage. Supported evidence includes write failures, service unavailability, lost quorum and time to exhaust capacity. Product parsers recognize message formats. The consequence determines the default floor of 0.95 for a directly blocked capability or 0.90 for a measured deadline where applicable. Guarded scoring requires the matching event evidence. Custom prompts and blend mode can yield different scores.

Scheduled PostgreSQL windows drive the board. Historical, manual and Elasticsearch analyses do not drive this incident lifecycle. Every admitted window is processed once per owner. A failed incident calculation logs a warning and preserves ordinary alert evaluation. Compare processed and eligible windows after an upgrade. A later historical replay does not send a second notification.

An episode uses system, source, connector, service, host, sender IP, process, condition and resource where available. Matching link and protocol reports share an interruption. Both layers must report return if both reported failure. Three concurrent interruptions on distinct objects from one source within two minutes prompt review. A process start requires 120 seconds of processed logs without a new failure before the episode is archived. A start cannot verify end-to-end availability.

For a systemd oneshot, [systemd reports Finished after a successful start job](https://github.com/systemd/systemd/blob/main/src/core/service.c#L5824-L5833). Several failure lines for the same unit and exact instant count as one observation. The original evidence and highest assessment remain available. Two later low-scored completions at least 120 seconds apart can archive an open operational review for that same unit, source and sender. An intervening failure restarts the check. Neither a timer nor an unrelated job can provide a completion. This path leaves action and acknowledged incidents alone. It cannot send a recovery message or establish the outcome of the original job.

Missing evidence does not confirm recovery. One-off checks and security observations can be archived after a day without another observation, explicitly marked unverified.

See [Cross-system incidents](cross-system-incidents.md) for shared observations and probable causes. A declared dependency needs independently matched failed calls and provider evidence. Neither timing nor a shared template establishes a cause. Each member retains its own ACK, evidence and notifications.

An expected match can hold an opening only when the qualifying scores on that axis are all explained by low-priority evidence and the summary remains below threshold. Independent high scores still count even where a different criterion leads. Security, audit and prediction have no such hold. A new confirmed impact on an already firing criterion may produce another notification. Channel cooldown, thresholds, recipient protections, pending delivery and maintenance silences still apply. Multiple new causes can share a notification in a single window. A below-threshold notice describes a score change. See the evidence rules below.

## Telegram and delayed reports

For scheduled PostgreSQL windows in guarded mode, Telegram rechecks evidence for a return both when queuing a message and before delivering it. A later low score, an unrelated quiet window, a manual close and expiry do not qualify. A return needs a matching incident and an eligible observed transition for the original owner. If related incidents remain active, a low score alone cannot retire them. Operators should still verify end-to-end service health. Other channels and blend mode retain their threshold behavior.

For Telegram rules that send only on state changes, a performance, anomaly or operations symptom at a threshold of at least 0.75 and with all three scores below 0.90 can stay on the incident board without a page. A second eligible observation of the same sender, condition and resource can confirm it. The event and its summary count once. Confirmation uses event time, a minimum spacing of 30 seconds and an age of at most 15 minutes at the window end. Late arrivals beyond that allowance do not count as fresh confirmation. These are initial operating choices. Review them against independently verified incidents and missed alerts when changing window length or producer cadence.

Strong direct failures, important policies and independent high scores retain their priority. Incomplete evidence, including an overfull candidate set, preserves the threshold decision for opening an alert. The confirmation rule applies to openings with a qualifying threshold score. It does not page on every recurrence visible in [Event history](event-history.md).

A notification can show the host, service, program and affected object. For reported loss it can include the validated event class. Identifiers pass privacy checks. The sender comes from the contributing event, including when other services share the window. Do not infer which producer lost data from the name of an aggregate system. A missing or excluded witness can leave an alert without a label. Delayed observations include their event time when available. The notification timestamp on the score line is the window end.

### When a task repeatedly fails

For scheduled PostgreSQL windows in guarded mode, three distinct failure times for one task over at least 30 seconds can raise Operational Risk to 80%. One failure must be in the current window. The calculation can use the preceding 35 minutes, covering two 15-minute intervals with some jitter. Grouping uses the system, log source, connector, host, sender address, service and full unit instance. The systemd parser uses the manager's explicit failure result. Diagnostic lines for the same exit cannot multiply the count.

A matching `Finished` breaks the failure sequence, even while the completion awaits scoring. A new sequence must start after it. The original failure stays in history. One completed run cannot establish service health or completion of another operation. Starts, lower scores, elapsed time and a receiver timeout never prove a return.

For Telegram with **Only on state change** and a threshold of 75% or above, when recurrence alone crosses the threshold, the notification reports **High**, the task and the number of observed failures. The service impact remains unconfirmed. A current witness must arrive within 15 minutes of its event time, allowing 60 seconds of sender clock skew in the other direction. Before enqueue and on each attempt, LogPulse checks for a matching completion up to one hour after the window, through the current time. The failed sequence stays visible if the warning is withheld. A stale worker can still label a timely but delayed observation with its event time.

Each confirmed delivery records its receipt ID against the incident and rule. A moving list of eight examples is only for display. A different task on the same system can qualify during the first episode. An independent confirmed loss takes precedence over a task warning still waiting for its first attempt in the channel cooldown. Failed requests and silences never mark the task delivered. An operator closure or recipient change fences old receipts. During upgrade, a previous critical recurrence can suppress a duplicate only when the old window identifies one matching task in the same incident generation.

For a controlled check, use a local delivery stub. Keep one task failing across a low window and more than eight newer diagnostics. Introduce a different task, an unrelated completion and a confirmed loss. Check the outbox before and after cooldown, then retry after a matching completion. Verify the incident IDs, receipt IDs and message levels separately from scores. Do not send test messages to production recipients.

## Optional modules

[Analysis modules](analysis-modules.md) add queue item tracking, custom resource units and service restart evidence. Open the selected system to review suggestions. A sampled match never changes a setting. One task retry does not establish service-wide impact. Archive or dismissal does not prove recovery.

## Resource measurements

The measurements describe the monitored sender's resource. The LogPulse host participates only if it also reports its own measurements as a source. A log about a failed write is evidence of a failure, not a time series for forecasting.

Use a named emitter, an identifiable sender, a stable source and a stable resource name. Send a flat JSON object as the message. Each line below is a separate example.

```jsonl
{"resource":"orders","available_replicas":1,"required_replicas":2,"total_replicas":3}
{"resource":"quota-A","remaining_units":900,"consumption_per_second":5,"response_seconds":240}
{"resource":"/archive","available_bytes":4200000,"total_bytes":5000000000,"available_inodes":1200,"total_inodes":50000,"response_seconds":600}
```

The first two forms directly support scoring and threshold evaluation. Use non-negative integer measurements. The required count is the minimum for operation. Consumption is a positive measured net rate in matching units. Response time is the operator's intervention budget. Missing values, simulations and inconsistent observations do not establish restoration.

The last form supplies bytes, inodes or both, each paired with its total. Configure this at the monitoring source. LogPulse does not poll disks or interfaces itself. For raw series the incident board uses four distinct samples at least 30 seconds apart in at most one hour. Three positive consumption rates must agree within a factor of two. A cleanup, changed capacity or changed response budget restarts the series. A deadline needs even the slowest observed rate to cross the budget. Recovery requires four newer consistent readings with 25% margin at the fastest rate. No reliable slope means no inferred deadline. A measured zero can still warrant review. The previous hour is consulted only for a window containing readings, with a limit of 4096 prior rows per lookup. Excess history is ignored rather than sampled across a gap. These derived observations do not rewrite event or channel scores. For a guaranteed input to threshold scoring, send measured remaining units, rate and response budget as in the second example.

## Operations

Migration 042 adds the policy projection, policies, directed relationships, processed window IDs and incidents. Updates require the current version. Reload after a conflict instead of retrying a stale change. The incident API returns active rows and up to 100 recent closed entries. The board keeps up to eight recent event references per incident. Raw evidence is loaded separately with event permissions and may expire with normal retention. No extra embedding service or model request is required for grouping.

| Endpoint | Purpose |
|---|---|
| GET /api/attention/dependency-suggestions | Read recent candidate links for one system and references to the evidence on each side. |
| GET and PUT /api/attention/config | Read versioned rules and dependencies. Send both lists with expected_version when updating. |
| GET /api/attention/incidents | Read incident cards with dashboard and event access. |
| GET /api/attention/topology | Inspect the [service map](service-map.md), roles, 7 and 30 day history and cause decisions. |
| PUT /api/attention/topology/roles | Save the versioned provider roles for one client. |
| POST /api/attention/topology/confirmation | Confirm or withdraw a cause on the current proof. |
| POST /api/attention/incidents/{id}/ack | Acknowledge using the exact updated_at value as expected_version. |
| POST /api/attention/incidents/{id}/resolve | Close an acknowledged incident using its latest version. |

Follow the [rollback steps](impact-and-upgrade.md) and keep migration 044 available to the migration runner when using an upgraded database. Preserve the database and the incident history. Do not run the down migration on the live system to undo a dashboard deployment.

## Independent Telegram incidents during a cooldown

A second confirmed action can be reported on a system and criterion that already has a delivered alert. If that opening falls inside the channel throttle, the worker retains its original window and schedules delivery after the previous send plus the configured interval. This applies to distinct direct impacts in guarded Telegram windows. Routine repeats, grouped children, silences and already pending transitions do not queue another opening.

The worker stores the incident IDs with the pending delivery. Before each attempt it matches an open action from that exact window to its eligible event and origin. It rechecks the score, channel and current threshold. An operator ACK, closure, exclusion, changed attribution or missing evidence cancels the pending notice. A different ongoing failure cannot replace the original sender. A failed verification query defers the attempt. A delayed message reports the original observation time when the delay exceeds the delivery freshness limit.

To test this behavior, use an isolated Telegram stub with a 300-second cooldown, an existing storage issue, then an independent confirmed loss in a separate queue before the interval ends. Verify the due time, one delivery, the correct second origin and cleanup. Repeat with an event ACK, manual incident closure and a rejected send followed by an ACK.

## Automatic Mark as OK review

**Settings → Normal Behavior → Review first** lists saved ignore rules that match a critical change or hide a return within 30 minutes of a visible failure. Inspect the rule's source and use **Check history** to review the actual match before narrowing a pattern or changing its policy. Changing one mask may expose another. Recheck the overlap count and wait for the new review after saving.

- **Recoveries** includes explicit returns with or without a matching failure. The **After visible failure** subset requires the same sender, system, source, resource, type of condition and layer in event-time order. Link state and line protocol are distinct. For measured capacity and replica counts the intervention budget or quorum must agree too. An acknowledged or masked failure cannot start the pair. A second return cannot reuse the same failure. Missing intervals and ambiguous ordering break a chain.
- **Critical changes** requires concrete evidence such as blocked writes, loss of quorum, a measured deadline breach, a reported loss of data or a container OOM. Starts, scheduled restarts, isolated failures, warnings and source priority are separate signals. Recognition is limited to the supported evidence formats. A return at one layer does not establish end-to-end recovery.
- A match means the **current** rule would mask that observation. Historical matches include acknowledged events. Acknowledged events cannot establish a pair. Overlapping masks each get a match. Adding the rule counts can double-count events. The audit never edits rules, changes scores, closes incidents, sends notifications or invokes the AI provider.
- The audit checks stored PostgreSQL events in the scope of enabled exclusions. Disabled rules, retention policies and external sources are identified separately. The database evaluates the same message, host and program expressions as exclusion queries. Even unscored records are checked during a provider pause.
- Coverage spans the last 144 whole ten-minute intervals ending at least two minutes ago. The worker fills recent intervals first and revisits early samples once after 45 minutes to include late arrivals. Later imports and changes to ACK may be missed until another full check. Changes to the rule set or system ownership invalidate prior results. A quiet observation period does not certify a rule as safe.
- One worker holds a transaction-scoped advisory lock per interval. The limits are 16,000 observations, 64 matching rules per event, 8 KiB of message for signal parsing, 256 retained transitions after compaction and a 2.4 second SQL statement timeout. Truncation, conflicting evidence and incomplete intervals must never create a positive pair. In partial intervals the counts are lower bounds and pairing is disabled.
- `GET /api/v1/normal-behavior-templates/audit` requires dashboard and event read permissions. Opening the panel reads a bounded rolling cache in private `app_config` entries. It does not start a scan. These entries contain counts, times, rule IDs and internal identity digests. The endpoint exposes only rule-level results and coverage. Raw messages and identity digests are absent from the response.

See [numeric template reuse](numeric-templates.md) for the independent scoring optimization.
