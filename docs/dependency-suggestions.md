# Reviewing possible dependencies

Open **Settings**, choose a system and expand **Dependencies → Recent activity**. A selected PostgreSQL client gets one check on opening. Use **Refresh** after changing its inputs. The panel examines the previous two hours excluding the newest two minutes. It runs on demand outside the scoring queue, without a model request, a new table or a background scan.

## Decide whether to add a link

1. Choose **Review evidence**. Check the original messages and both system names. An exchange may be optional telemetry, a scheduled check or an administrative task. Consider what the client loses if the provider becomes unavailable. A hosting suggestion needs verification against deployment information because a collector may relay messages.
2. Choose **Select provider** to fill the manual selector. Verify the sentence describing which system depends on which. Only **Add dependency** saves the link. Changes use the existing configuration version, role checks, cycle rejection and audit log. Refresh a stale configuration before trying again. Remove an incorrect saved link from the same section.
3. Treat **Shared observations** as a reason to check collection paths. The same failures at two observation points establish neither direction nor the location of a fault. They have no selection button. Mentions in descriptions remain a separate manual aid.

There is no implicit save, ACK, notification, alert suppression or change to historical scores. Only saved edges enter [the incident correlation rules](cross-system-incidents.md). A new edge alone cannot establish an incident or a recovery. Manual editing remains available if discovery is unsupported or temporarily unavailable.

## What counts

- **Matched traces.** The client must explicitly target the provider in a supported flat operation. The target has one independently observed owner. Require at least three separate calls spanning two minutes. Each trace must contain exactly two observations with different span IDs, one at the provider followed by the corresponding client result within five seconds. A span shared across calls, a third participant, or conflicting ownership disqualifies the link. This follows the principle of pairing work across endpoints in the [OpenTelemetry service graph connector](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/connector/servicegraphconnector). LogPulse uses log records and does not reconstruct full distributed spans.
- **Repeated calls.** Without trace context, require a distinct UUIDv4 request identifier per operation, the same explicit destination and operation, one stable sender per side, and independent provider activity covering the call series. The receiver must identify its service or report structured replica measurements under its own fully qualified host name. At least three client and three provider observations across two minutes are required. Both successful and failed calls can show usage. Co-occurrence, an address in a URL, SSH login, DHCP lease or common error text is insufficient. Provider observations in this mode confirm identity and activity, not receipt of specific requests.
- **Possible host.** This narrow rule covers an application source pinned to one host and program or literal program prefix on loopback. A single separate monitored machine must have a dedicated local feed and another IP-bound feed for the same host, with a stable external sender. The external feed must contain both operating system and container runtime observations. Require independent app messages in at least three distinct minutes spanning five minutes. Each needs activity from all three host channels within ten minutes. The panel shows three app examples and two machine examples. Unrelated local application messages stay out of the preview. Another host owner, conflicting program, generic selector, forwarded connector or different sender prevents a proposal. The test is deliberately conservative and can miss other deployment layouts.

A supported operation looks like the following message. Put the producer's own service name in its envelope. Each new operation needs a fresh request ID. In the traced variant each side must pass its own span ID and the same trace ID.

```json
{"operation":"reserve","target":"inventory.prod.internal","outcome":"success","request_id":"6f0df9a2-e78d-4cab-8d57-14290988453a"}
```

The scan ignores self-links, already reachable systems and paths back to the client. Operator exclusions, earlier source versions, stale delivery, ambiguous evidence and incomplete assessments cannot contribute positive evidence. System names and source descriptions are not executed as expressions. Trace conflicts and competing identities are checked before a proposal is accepted. Shared observations use the shorter comparison interval described in [Cross-system incidents](cross-system-incidents.md).

## API and limits

`GET /api/attention/dependency-suggestions?system_id=<uuid>` requires both systems and events view permissions. Shared observations also require dashboard access. The response is private and uncached. It carries the selected system, snapshot boundaries, status, explanation category, counts, timestamps and scoped event references. Log contents are read separately using the existing authorized events endpoint only after opening a candidate.

An incomplete scan returns no selectable suggestion. Limits are 5,000 systems, sources and dependency edges per list, 2,048 distinct sender identities when needed, 4,096 rows and 4 MiB per evidence query, 4,096 bytes per candidate, 12 entries per result list, 1.8 seconds per statement and 150 ms lock wait. Host activity is sampled once per two-minute interval for each provider program after checking all sender identities. The shared-incident projection has its own bounds. Excess volume may reduce coverage. The UI distinguishes a complete scan with no suggestions, a partial scan, an unavailable read and an unsupported backend.

## Verification before release

Run the dependency host, signal, authenticated route and incident projection tests along with the backend suite. Build the same-origin dashboard once. Run `dashboard/bench/dependency-suggestions.cjs`, `attention.cjs`, `incident-groups.cjs` and `score-impact.cjs` in local Chrome. Verify direction, stale versions, cycles, partial data, an unrelated system at the same time, altered evidence, missing privileges, session changes and the absence of automatic writes. Compare read-only live results before and after deploying the backend, then verify the UI assets and the saved graph independently.
