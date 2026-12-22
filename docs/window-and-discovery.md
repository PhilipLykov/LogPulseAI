# Window scores, open findings and system discovery

## What the dashboard measures

The six scores describe one analysis window. Read the window end time and its status first. A completed window can have six zero scores. If the last window ended at least an hour ago, the card shows its age. Pending, missing and provisional scores require separate handling. The period peak can refer to a different window and criterion.

The [evidence states](finding-lifecycle.md) appear on the card. **Open** is the all-time review list. It counts findings with status `open` for that system, including findings from older windows. The high or critical subtotal covers that same list. **New in latest window** counts only still-open findings first recorded in the displayed window. An older finding can recur without being new. Follow the count to **AI findings** to inspect the original window where available. Use **Incidents → Needs action** to investigate the current operational priorities.

For example, a system can have twelve open findings, zero new findings and six measured zeros. Check the time of the last observation for each finding. A quiet window alone establishes neither recovery nor ongoing failure. Keep historical findings available for review. Never raise a criterion solely to match a backlog count.

When checking a claim of continued activity in scheduled PostgreSQL analysis, compare the originating evidence, including the sending host, source IP, configured source and available program identity. A changed PID alone does not distinguish services. Discovery can group many services on a single system while finding attribution still separates them.

## Finding a tool

- Select **Event history** in the main navigation, find the reference message, then choose **View history**. From **Events**, use the row action. Starting from a system preselects it. See [Event history](event-history.md) for time zones, filters, similarity and coverage.
- Use **Find tools** to search descriptions and keywords. Try `периодичность`, `источники`, `Mark as OK`, `Telegram` or `расходы`. The results respect account permissions.
- If **Dashboard update available** appears, save edits and use **Reload dashboard**. Older builds without the update prompt require a manual reload.

## Review a sender once

Go to **Settings → Discovery**, or choose **Review Suggestions** on the dashboard. Host and source IP together give an exact pair when both grouping options are enabled. Inspect the identity, time range, observed service examples and any sample messages before choosing an action.

- **Accept** creates a system and a routing rule for the selected identity. All programs, including future services matching the same identity, can use this rule.
- **Merge** routes that identity to an existing eligible system. Existing manually scoped routes retain their selectors.
- **Dismiss** defers a decision for the selected duration. Review the scope before dismissing a shared sender.

A shared relay IP cannot disambiguate several hosts by itself. A repeated hostname can likewise be ambiguous without an IP. Discovery skips ambiguous single-field candidates and groups with only numeric PID or dash labels. Review upstream parsing and configure explicit routes if the sender lacks a usable machine identity. Ignore patterns and volume thresholds still apply. Program names are limited to examples.

## Upgrade and verification

Deploy the backend and dashboard together. There is no new database migration for this change. The next enabled grouping pass rebuilds pending candidates from the retained discovery buffer. Stale pending suggestions are superseded. Accepted and dismissed decisions and configured sources are preserved. A legacy configuration with program splitting reads back with auto-accept disabled. Review the grouping fields before enabling automatic acceptance. No existing system is consolidated automatically.

- `GET /api/v1/dashboard/systems` returns the open count and `active_findings.opened_in_window` when open findings exist. A missing latest window cannot provide a comparison.
- `GET /api/v1/systems/:id/findings?status=open` includes `opened_window_id` and `opened_window_end` where the original window is retained. Match by window and system. Allow for paging and new data between requests.
- `PUT /api/v1/discovery/config` rejects `split_by_program: true`. Refresh stale suggestions before accepting. A program-only suggestion from an older client must never silently become a broader rule.
- Exercise `dashboard/bench/overview-window.cjs`, `history.cjs`, `discovery-actions.cjs` and `source-ops.cjs` with a built dashboard and isolated fixtures. Include a long service list, a shared IP, different producers reporting the same symptom, batch selection and a read-only user. Compare all four history totals with both charts at one fixed cutoff.
