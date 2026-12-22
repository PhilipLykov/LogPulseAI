# Scheduled windows during catch-up

An outage can leave several hours of five-minute windows waiting for analysis.
The scheduler uses two priorities within the existing PostgreSQL queue. There
is still one lease per system, including the incident and alert handoff.
The provider limit and per-pass budget are shared, so enabling this version
does not increase concurrency or allocate a second pool.

* For three starts in each group of four, prefer an ordinary window ending in
  the last five minutes, inclusive. Use database time and the end of the
  observation, even for a job created much later. Choose the earliest due
  live window per system, then rotate systems by last service.
* For the fourth start, look at the oldest due window per available system.
  Prefer a backlog head (older than five minutes or marked historical).
  Compare its due time first so an unrelated live system cannot take the
  reserved slot just because it has waited longer for service. Once a job
  backs off it gets a new due time. A busy or protected system must first
  finish its existing handoff.
* Either priority can use otherwise idle capacity. The turn survives a slow
  pass in the same worker. An empty queue or process restart resets the turn.
  Five minutes controls scheduling priority only. It is independent of window
  duration and is not a processing deadline.

## Incident safety

A job marked historical is report-only. An ordinary old job also becomes
report-only when a later measured scheduled window exists for that system.
In both cases the worker saves historical analysis without applying a live
incident transition or sending a new alert. A later ACK-only or empty window
with no scores cannot supersede a delayed observation. A measured zero can.
The priority cutoff alone never declares an issue resolved, cancels an
alert, or discards an unsuperseded observation.

A pending alert handoff retains its place across retries and expired leases.
Temporarily missing inputs preserve order for two minutes from their first
deferral. A single permanently missing input cannot stop every later report.
An unprocessed older window overtaken by a measured result remains available
as historical evidence. Review the history when investigating an outage.

## Check operation

In the pipeline configuration response, `queue.live_ready` and
`queue.backlog_ready` add up to `queue.ready`. These are due jobs including
expired leases, before filtering for per-system locks and delivery ordering.
Observe deferred jobs, active leases, held jobs and oldest unfinished window
separately. For performance comparisons, record the delay from the end of
each scheduled window to completion of its analysis and compare live and
catch-up work separately. No migration is required.

Run `node --import tsx --test src/modules/pipeline/analysisQueue.test.ts`
from the backend directory. The tests use isolated PGlite data and stub
delivery, including twelve windows spanning the last hour, expired leases,
an exact microsecond boundary, delivery failure, provider pauses and reserved
capacity with a competing live system.
