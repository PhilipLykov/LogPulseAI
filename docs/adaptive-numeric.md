# Reusing reviewed measurements

Scheduled and local PostgreSQL scoring in guarded mode can reuse a measured
zero from comparable observations of the same task. The classifier recognizes
completed durations in milliseconds and the tightly specified interval timing
report in `adaptiveNumeric.ts`. Only complete informational statements with known
ownership and timely delivery qualify. Numbers in arbitrary text, IDs, packet
sequence numbers, signed values and failure counters remain separate.

The normal cache must be enabled. Custom prompts, criterion overrides, operator
limits, omission of a source description during training, an event text change
by the privacy filter, an unknown sender and external connectors prevent this
optimization. Live and old records are evaluated in event time. Evidence received
15 seconds or more after the observation is excluded from this mechanism.

Each series has a digest of sender, system, source, facility, program, service,
measurement format and current provider policy including descriptions. At most
1,024 series with up to 16 observations each are kept per database handle in
process memory. Restarting the process requires new training. Set
`LOGPULSE_ADAPTIVE_NUMERIC=0` on the backend to disable adaptive reuse.

Only a complete successful provider answer after committed publication trains
the range. Require six separate ten-second intervals across at least one minute.
The observation and the original decision must be within the shorter of 30
minutes and the configured cache TTL. The range must remain narrow and each
value must fall inside the reviewed range. If reviewed interval maxima span
more than a factor of two, keep only simultaneous observations with maxima
between the median divided by and multiplied by the square root of two.
This band must contain a strict majority, satisfy the original sample and
freshness limits and pass the same checks on every measurement. The incoming
measurement is excluded from selecting the band. A new combined high in interval
durations, a changed clock order, a long gap, a new state or a sixth consecutive
reuse candidate requires ordinary evaluation. A positive original response on
any of the six axes invalidates the series for 30 minutes. Ordinary exact cache
handling retains its existing policy. No new template aliases, persisted ranges
or mappings between incidents are introduced.

## Verification

Run from `backend`

```sh
node node_modules/tsx/dist/cli.mjs --test src/modules/pipeline/adaptiveNumeric.test.ts src/modules/pipeline/eventTemplateCache.test.ts
```

For a holdout replay with already assessed input, construct a new
`AdaptiveNumeric` for each independent replay. Keep event times and arrival
order. Call `metricObservation(event, context)` where the context represents
one unmodified scoring policy. For eligible observations, call
`covers(observation, now, ttlMs)` before reading the answer. On a hit, check all
six reference scores and call `used(observation)`. Otherwise call
`observe(observation, score, now)` only for a confirmed original answer.
A classifier-only replay estimates potential reuse. Full scoring can reject
additional records due to grouping, operator context, privacy and cache policy.

For an end-to-end replay, use two isolated copies of the same dataset, one
with the feature disabled. Preserve every ID, timestamp, source and policy.
Mark the split between training and holdout and keep delivery disabled.
Compare eligible events, all six scores, template IDs, prompts and actual usage.
See also [the comparison procedure](impact-and-upgrade.md#compare-on-the-same-evidence).

Process counters under `scoring` count provider decisions reviewed, accepted
observations, positive blocks and committed reused records as
`adaptive_reviewed`, `adaptive_learned`, `adaptive_blocked` and
`adaptive_published`. A reuse can shorten a batch without reducing its
request count. Measure tokens and cost through the usage ledger.
