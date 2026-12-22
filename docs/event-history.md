# Event history

Choose **Event history** in the top bar, filter by system or message and select **View history**. You can also open **Event history** from a stored event in Events, a window, an incident or a trace. Use **Find tools** and search for `периодичность` to return here. The dialog keeps the original text and its owner visible. It reads retained PostgreSQL events with the `events:view` permission. External Elasticsearch history is outside this view. No scoring, acknowledgement, deduplication or notification changes occur on opening it.

## Reading the result

1. Start with the original system. Under **Systems & sources** choose all systems, a subset, or individual configured log sources. A source belongs to one system. Matching source names in different systems are distinct. Selecting a system in the breakdown focuses the analysis on it.
2. Choose **Exact only** or allow 5%, 10%, 15% or 20% changes. The default is 20%. A total includes exact occurrences, changed occurrences and the reference itself when in scope. The unit is one stored event, including retries recorded as separate events. One repeatedly failing request can produce many occurrences.
3. Choose **Event time** for when something happened or **Arrival time** for ingestion delays. Compare both when receiving buffered logs. The time zone controls labels, heatmap and local calendar boundaries. A late record is attributed to its own chosen time. Opening a different period or page keeps the same cutoff. Use **Refresh** for newer arrivals.
4. The periods end just before the displayed cutoff. The first two span 24 and 168 hours. Month and year subtract one calendar month or year in the selected time zone. The timeline uses hourly intervals for 24 hours, local days for week and month, and calendar months for year. The first and last bars can be partial. The heatmap combines repeated local hours when clocks go back. It shows raw counts without adjusting for missing days or traffic volume.
5. Pick a bar or weekday/hour cell to inspect occurrences. Arrow keys navigate the chart. Use **Clear time filter** to return. Each page contains up to 20 rows. Inspect the source, severity, changed text, event time and arrival time. A transition from down to up can be textually close and have the opposite meaning. Similarity alone never proves a common incident or a return.

**Partial counts** and a plus sign indicate a lower bound. Wait for completion, or narrow the scope if interrupted. **Limited history** means the earliest retained event in the selected systems is newer than the start of the period. The oldest event date gives no guarantee of continuous coverage, especially for mixed retention periods, a source subset, or arrival time. An empty interval can reflect retention, an interruption or no matches. The view neither recovers expired logs nor extends retention.

## Matching and cost

The comparison uses the original stored message and Unicode code points. It counts the minimum number of insertions, deletions and substitutions. Case, punctuation and spaces count. Acceptance requires 100 times the edit distance to be at most the chosen percentage times the longer length, before display rounding. For a 50-character pair, ten edits pass at 20% and eleven fail. Short messages can exceed the limit with one edit. References longer than 4,096 code points use exact matching and surface a warning when a wider match was requested.

The query checks ownership, scope and arrival cutoff. It walks indexed event time ranges from newest to oldest, using bounded cursors with a length prefilter, then exact bit-vector edit distance in the backend. No embedding, model call, additional table or text index is needed. For arrival time the search also checks older retained event dates. Age of timestamps traversed drives progress, so progress is approximate. Checked rows are candidates after the SQL filters. The interval is fixed, but separate reads do not lock a year of data in a transaction. Concurrent deletion or an import with backdated receipt timestamps can change the available detail. Refresh after imports.

The backend keeps per-session aggregate counts in memory. A matching cutoff allows a narrower edit threshold, a different period, a heatmap selection or another detail page to reuse prior work. A scope, clock or time-zone change requires another search. The process admits two active scans and retains up to six entries. A scan stops after 30 seconds without polling or after three minutes. Inactive results expire after about three minutes. Only 45,000 event references and at most 250 per time slot are kept per search. Counts continue beyond those bounds. Overflow details are read back for the requested time slot. Large scopes cost more, so start locally. Changing services repeatedly can temporarily reach the running search limit.

## API and checks

`POST /api/v1/events/history` takes `event_id`, `system_id` of the reference and optional parameters.

| Parameter | Meaning |
|---|---|
| `systems` | Omit for the reference system, send an empty array for all local systems, or list system IDs |
| `sources` | Selected log source IDs within the chosen systems, empty for all |
| `threshold` | Integer from 0 to 20 |
| `timezone`, `clock` | IANA time zone and `event` or `received` |
| `period` | `24h`, `7d`, `month` or `year` |
| `as_of` | Return the server's UTC cutoff on polls and drill-downs |
| `bucket`, `weekday`, `hour`, `offset` | Timeline start from this response, Monday through Sunday numbered 1–7, local hour 0–23, zero-based row offset |

Poll while `running` is true. Check `partial` and `reason` on completion. `filtered` is the number of rows matching the time selection. Without a time selection, sums of timeline, heatmap and system breakdown must each equal the active period total. A reference must have an unambiguous ID and owner. Detail reads use both parts of the partitioned key, including the database timestamp.

From the backend directory run `node --import tsx --test src/modules/history/*.test.ts`. For the browser test use the completed dashboard build with an empty `VITE_API_URL`, local Playwright and `CHROME_BIN`, then run `node --import tsx ../dashboard/bench/history.cjs`. The fixture uses isolated credentials and a disposable database.
