# Service map and operating decisions

Open **Service map** on the incident board. Select a service to see its direct providers and dependent services. A saved link points from client to provider. Only linked services backed by a current [incident proof](cross-system-incidents.md) count as affected. A missing match says nothing about the health of other systems.

## Describe the actual routes

Manage membership in the existing dependency editor. Use **Edit roles** on the map to describe all providers of the selected client together.

| Role | Interpretation for automatic cause attribution |
| --- | --- |
| Unspecified | Preserves the earlier direct-link checks. No role has been inferred. |
| Required, no pool | A single path can qualify with independent failure evidence from both systems. |
| Optional | Relationship for context. This link cannot establish the cause. |
| Required in a pool | Primary route. Its failure alone cannot establish an outage for clients. |
| Standby in that pool | Alternative route. A backup fault alone cannot establish a client outage either. |

A pool belongs to one client. Use the same short name on exactly one primary and at least one standby. Names use 1–32 lowercase ASCII letters, digits, underscores or hyphens, beginning with a letter or digit. The current evidence cannot prove that every route in a pool is unavailable. Keep incidents separate even if multiple routes report errors. Edges remain visible for competing explanations and cycle checks. Removing the last standby or the primary flags the remaining client for review. Correct the roles explicitly. A broken pool does not disable unrelated clients.

## Check a proposed cause

Two reports of the same operation may be grouped without naming a cause. To confirm a probable provider failure, verify the affected services and the linked incident evidence independently, then use **Confirm cause**. The operation can be withdrawn on the current group. A confirmation applies only to the same graph revision, cause, time range, member incidents and evidence references. New observations or a graph edit require a fresh review. A confirmation never acknowledges, resolves or silences anyone's incident. Telegram delivery, model requests and risk scores are unchanged.

## Read the history

For saved links between PostgreSQL event sources, a background task checks completed two-hour UTC intervals after five minutes of grace. The map counts intervals with usable activity on both sides, positive intervals and distinct rolling 24-hour periods with positive evidence over 7 and 30 days. Positive evidence uses the same trace, explicit target or hosting checks as dependency discovery. A hosting match alone cannot prove an outage. A check is neither an event count nor a promise that every message arrived.

The manual review flag requires at least three positive intervals spanning at least 12 slots and then 84 consecutive two-hour intervals with no supporting match. In each of the latter, both endpoints must have an eligible representative in each quarter-hour and pass exclusion checks. Sparse activity, outages, incomplete reads and missed intervals cannot fill the seven days. The system never deletes a dependency based on this flag.

History starts with the latest completed interval. There is no startup replay of retained messages. The worker checks one client and up to 32 providers per turn, with a two-minute lease, a 1.8-second statement limit and a 150 ms lock limit. One private app_config value per link retains at most 360 characters of interval codes plus a time cursor and the latest match time. No message text, raw trace IDs, embeddings or model calls are needed for storage. Deleting a link clears its history and role. Re-adding it starts fresh.

## API and verification

Map reads require dashboard, systems and events access. Changes also require system management and event acknowledgment privileges. Changes are audited. Reload after HTTP 409 and review the evidence or full provider list before resubmitting. A partial response preserves the saved graph while withholding current cause decisions. The client must treat unknown evidence as unknown.

- GET /api/attention/topology returns a private snapshot, edge histories, roles, review flags, current dependency incidents, decision tokens and a graph version.
- PUT /api/attention/topology/roles accepts system_id, expected_version and a complete providers array with depends_on, role and pool (null for standalone links).
- POST /api/attention/topology/confirmation accepts the current group id, token and a boolean confirmed.

Run backend tests, build the dashboard with a same-origin API and run dashboard/bench/service-map.cjs with the other incident browser checks. Include a deleted standby, a competing provider, a lost update, an evidence ID change, insufficient activity and a service returning to normal. On production compare read-only snapshots with saved edges, the incident board and the worker checkpoint. Use isolated fixtures to exercise role changes and operator confirmations.
