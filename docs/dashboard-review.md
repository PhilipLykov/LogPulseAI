# Review of dashboard operations

## Event history and incidents

A history request can return partial results while the search runs. A failed follow-up must remove those counts, examples and charts. Losing access or receiving an inconsistent reference also removes the reference and closes the source selector. Retry starts a fresh read. Recheck with the authenticated PGlite example in dashboard/bench/history.cjs, including a role change between polls.

On a shared system, look for Host alongside the resource. It is the host reported with the underlying event. It is not proof of causality. Existing incidents acquire the label on their next eligible occurrence. A missing or unusable host is left blank. Raw message text and the address of a relay cannot fill it.

Only complete, unambiguous incident groups may replace individual cards. Reject a conflicting evidence owner, a confirmation on a group of observers and a broken parent chain. Keep the underlying incidents visible. Confirm causes on the current graph and current evidence only. Check the returned decision including all affected systems. If a write conflicts, read the current state before displaying another decision.

## Dashboard and manual report settings

A viewer can inspect the current settings. Editing requires management access. Reset prepares a draft. Saving rechecks current values, sends only changed fields and verifies by reading the settings again. Servers with version support receive the latest checked version as expected_version. A conflict requires a reload. A lost response must not lead to another write without operator input. Earlier servers do not offer atomic version checking.

These settings set the manual report period and maximum examples. Changing them does not queue a report, erase historical scores or change a monitored system. Exercise delayed reads, a lost write response, conflicting changes and role-specific rendering with dashboard/bench/dashboard-config.cjs.

## Sources

When entering a literal address or host, use the address alone. A transport URL or CIDR block cannot match the normalized field directly. For a group of addresses, use an explicit regular expression and inspect the matching records before saving. Existing expressions remain intact. Check IPv4, IPv6, regular expressions and source overlap in the source browser tests.

Build the dashboard with an empty VITE_API_URL, then run the browser scenarios from backend using Node with the tsx import and Playwright on the local fixture. Never perform the destructive test cases against a working installation.
