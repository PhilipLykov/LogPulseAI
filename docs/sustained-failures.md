# Sustained operation failures

See [connectivity](connectivity.md) for sequence checks, link groups and deployment probes. Repeated failures are evaluated separately for each system, log source, connector, service, host, sender, program, condition and affected resource. Names cannot create a dependency or prove a root cause.

## What to investigate

| Evidence | Minimum span | Initial decision | Next check |
|---|---:|---|---|
| Proxy failed to connect to one upstream | 6 s | Review | Look at fallback, access status and the other backends |
| Connection admission refused because no slots remain | 10 s | Needs action | Inspect connection ownership, pool limits and capacity |
| File writes refused for lack of space or quota | 10 s | Needs action | Check the affected volume, inodes, quotas and durable writes |
| Different processes killed under memory pressure | 6 s | Needs action | Check available memory, limits and affected work |

Three separate confirmations within 60 seconds are required. Each pair of consecutive votes must be at least two seconds apart. For memory kills and proxy attempts the parser uses the process or connection identity. For database records without a request ID, distinct event IDs at separated times are sufficient to show recurrence. One second contributes at most one observation per resource. A retry storm can hide additional attempts within the same second. A single attempt cannot establish a rate or outage.

Open **Dashboard → Incidents**. The resource label combines the emitting program with a short scope identifier. The three opening references are preserved. Count reflects selected evidence in disjoint confirmed runs, not all log lines. Use event history to inspect the complete stream. Acknowledging a card does not certify recovery. Confirm recovery independently before manual closure. Silent streams, a different service restarting and a single HTTP success never close these cases. New cases after closure require three fresh observations later than the recorded closure.

## Inputs and limits

* The native parsers support a strict NGINX connection failure format including worker, connection, numeric client and upstream, PostgreSQL connection slot exhaustion, direct capacity failures for the PostgreSQL statistics file, one generic connection limit format and Linux global OOM kills with a victim. Host-wide OOM and cgroup OOM are different. The latter does not enter the global detector. Existing direct write-blocked evidence for WAL and relations is independent.
* Any application can supply a flat JSON record with exactly four fields. Use an unambiguous resource and a stable attempt identifier. A retransmission must reuse that identifier. Supported reasons are `connection_limit`, `write_no_space`, `process_oom_killed` and `upstream_unreachable`. Here is an example for an offline fixture.

```json
{"event":"capability_failure","resource":"invoice-store","reason":"write_no_space","attempt":"op-10345"}
```

The rapid path uses committed HTTP rows with source, sender, host and program. It requires a source clock at most 90 seconds behind receipt and at most five seconds ahead. Records older than 65 seconds at the check leave the working set. Explicit replay, duplicate inserts and incomplete identity stay outside this mechanism. The bounded checkpoint retains scope digests, emitter names, timing and event IDs. The proxy URL, client address from the message, process name and query text are not retained there. At more than 512 distinct samples the working set is discarded. More than 32 candidate scopes in a pass skips that pass. Ordinary event processing continues. This trades some recall during overload for bounded work.

The standard event policy preserves contextual scores, including cache hits. Direct admission and storage evidence has a 0.45 operational risk minimum. A global OOM kill has 0.55. The proxy adds no minimum. A custom scoring policy can bypass local calibration. The guarded PostgreSQL time window containing the third confirmation needs an operational event peak of at least 0.35. In that window verified actionable evidence can raise Operational Risk to 0.85. The other five axes retain their own evidence. This is a risk score, not a failure probability. The absence of a denominator rules out inferring an SLA.

Before scoring or delivering an impact notice the worker reloads all three rows and checks the source, identity, scoring, operator policies and acknowledgements. Closed or acknowledged cases cannot support this notice. Existing channel thresholds, silences and delivery protections apply. The proof stores only the first qualifying run. Subsequent observations preserve the ACK and cannot page repeatedly through this mechanism. The review-only path grants no automatic delivery. Independent alerts remain possible.

## Clean image procedure

The canonical build context is `backend`. The runtime uses production dependencies from the lock file. Keep `PG_PROFILE=default` for the ordinary build. On a verified strict installation, the following example from the repository root builds the same database policy with the PostgreSQL 18 client. Use the matching CPU architecture and a reviewed Node image digest. Keep runtime credentials outside the build context.

```sh
docker build --pull --no-cache --platform linux/amd64 --provenance=false \
  --build-arg NODE_IMAGE=node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 \
  --build-arg PG_PROFILE=strict --build-arg PG_CLIENT=postgresql18-client \
  --build-arg LOGPULSE_SCORE_MODE=guarded --build-arg LOGPULSE_COMPACT_SCORES=1 \
  --build-arg LOGPULSE_WINDOW_CONCURRENCY=1 -f docker/Dockerfile.backend \
  -t logpulse-backend:verified-candidate backend
```

Check the production user, client major, compiled module hashes and strict database profile in an isolated container. Retain an image for rollback. Check the live schema version, current image and worker leases before switching only the backend. After the switch verify `/readyz`, database certificate checks, real insertions, scoring, completed windows, provider health, the incident board and collector counters. The Docker tag is separate from the Git revision. An unchanged schema does not require migrating the data.

## References

The parser fixtures distinguish [NGINX upstream processing](https://github.com/nginx/nginx/blob/master/src/http/ngx_http_upstream.c), [PostgreSQL connection admission](https://github.com/postgres/postgres/blob/master/src/backend/utils/init/postinit.c) and [Linux OOM victims](https://github.com/torvalds/linux/blob/master/mm/oom_kill.c). See [Docker build guidance](https://docs.docker.com/build/building/best-practices/) for clean builds and base image selection.
