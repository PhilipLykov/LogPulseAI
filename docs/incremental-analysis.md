# Incremental assessment of scheduled windows

The provider receives a self-contained request. No conversation state, provider
response IDs or credentials are used to connect requests. The guarded PostgreSQL
worker compares a window with the immediately preceding committed scheduled
summary from the same system. Both intervals must be contiguous and equal in
length. The first request after restart is full.

## What changes

The compact request retains the current system and source descriptions, current
counts and six maxima, time bounds, representative numbers, latest occurrences,
messages, scores and the full set of open findings selected for the standard
request. It includes one previous summary. The marker `prev=N` gives the previous
sample count for an identical observation. Rows without that marker are new or
changed **in the sample**. Both kinds of rows retain the complete current evidence.

Matching uses the local sender tuple, service, source, program, severity, exact
message and all six scores before privacy filtering. Prompt aliases such as H1
are local to one request. A different sender using the same alias cannot inherit
a match. Compact finding rows retain indices, acknowledgement, criterion, age,
last observation, frequency, confidence, techniques and quoted text.

A smaller history must save at least 100 characters after adding comparison
markers. Otherwise the standard request is used. The fourth transition after a
full request uses a full check even if everything looks unchanged. The worker
always requests new scores and applies normal publication, incident and recovery
checks. A disappearing sample, low score or acknowledgement never proves a
recovery. No score, finding or alert state is copied from a previous window.

## Conditions and limits

Use the full path on a gap, a changed predecessor, changed rule revision, source
notes or policy, incomplete assessment, duplicate comparison keys, unavailable
origin, ACK in the sample, a link pair, verified gateway grouping, supported
return signal or event peak of at least 0.8. Manual reports, historical jobs,
custom scoring or summary prompts and external event stores keep their own
paths. Existing zero and empty-window handling runs before comparison.

One process retains at most 128 per-system entries per database handle, each
holding at most 500 digests and counts. An entry can only be used during the
next hour. The comparison creates no table or index. Set
`LOGPULSE_INCREMENTAL_META=0` in the backend environment to disable it.

The process snapshot's scoring counters include `meta_full` and `meta_delta`
for eligible committed paid windows, their input tokens, repeated and total
rows in compact requests, and `meta_saved_chars` for prepared prompts. The
last counter may include a failed attempt. Character counts are not token
counts. Use priced rows from `llm_usage` for cost comparisons, including calls
outside this eligibility set. Separate full, recovery and catch-up periods.

## Validation

From the backend directory run

```sh
node --import tsx --test src/modules/pipeline/incrementalMeta.test.ts src/modules/pipeline/impactPublication.test.ts src/modules/pipeline/windowRules.test.ts
```

For a same-input comparison, use a local model stub and identical filtered
representatives, context and finding indices. Check the rendered evidence
section byte for byte after removing only generated comparison markers. Verify
successful publication of each axis, context changes and rollback separately.
Compare real outcomes with [the operator procedure](impact-and-upgrade.md#compare-on-the-same-evidence).
