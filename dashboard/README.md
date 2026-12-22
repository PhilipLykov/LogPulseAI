# LogPulse AI dashboard

## Mark OK audit

Open **Settings → Normal Behavior**. The automatic audit compares saved Ignore rules with PostgreSQL events over a rolling 24 hours by event time. The times shown are local. **Refresh audit** reads the stored report. It leaves every rule unchanged.

- Start with **Review first**. A rule appears here when it matches a critical change or hides a recovery within 30 minutes of a visible failure on the same resource. Check the sender, state transition and business impact before editing.
- The filters count rules. The first column shows matching events per rule, including overlaps with other Ignore rules. A single event may count more than once. Source severity alone cannot establish impact. A rule with no matches may still conceal future incidents.
- Check the time range, completed slices, partial slices and excluded systems. A gap or an incomplete slice can prevent pairing a recovery. If the saved versions differ, reload the rules and wait for the revised audit.
- Select a filter, then **Go to first rule**. **Check history** runs only on request. It tests the saved or edited mask on a separate sample of up to 2,000 recent events. Automatic results remain tied to the saved versions while editing.

Run `node bench/rule-audit.cjs` with a same-origin build, Playwright and `CHROME_BIN`. The browser fixture covers mixed rule scopes, incomplete coverage, filters, explicit history checks, editing, stale replies, session changes and mobile layout.

## Analysis modules

Choose a system under **Settings → Systems & Sources**. **Analysis modules** checks a recent sample of that system's stored events. Open **Review suggestions** to see the recognized formats, match counts, latest matching event and required input. A match indicates that the module can interpret those records. It is not an incident or a system-wide diagnosis. An empty sample does not establish that the format never occurs.

- Use **Assign** to enable a module for the selected system. General analysis stays active for other formats. You can also assign an available module ahead of the first matching event.
- **Dismiss** hides a suggestion for this system. Use **Dismissed suggestions → Restore** to reconsider it. Restoring a suggestion leaves the module unassigned.
- **Unassign** requires confirmation. A matching module can appear again as a suggestion. **Reload** rechecks settings and the sample. After a conflict or an unconfirmed save, review the current assignments before making another change.

The panel uses PostgreSQL events. Viewing suggestions requires access to both systems and events. Run `node bench/modules.cjs` from the dashboard directory with a completed same-origin UI build, Playwright and `CHROME_BIN`. The `attention.cjs` browser test additionally exercises the authenticated module API with PGlite. The isolated `modules.cjs` test simulates API replies, verifies the assignment readback, and exercises conflicting edits, switching systems, mobile layout and access restrictions.

## Custom modules

Open **Settings → Systems & Sources → Custom modules** on a PostgreSQL system. Choose **New module** to type two complete, case-sensitive lines or use **Find events**. The search checks up to 4,096 eligible events from the last seven days and displays up to 50 matches. Select a problem and a later recovery from the same sender, log source and program. Use `-` for a missing program. A module has one criterion and belongs to one source on this system.

**Worker {key} stopped** and **Worker {key} resumed** pair messages for the same worker. Each optional `{key}` captures a single identifier. Use zero to three in the same order on both lines, separated by spaces or commas. Compare literal text carefully, including whitespace. A different sender cannot resolve the issue. Silence is insufficient.

**Draft with AI** sends two redacted samples and the note to the configured provider only when selected. Check the proposal before replacing the draft. Manual editing and preview need no model call. Review sampled events, unresolved problems, conflicts and unmatched recoveries in **Preview last 7 days**. The sample can be incomplete. **Save and enable** requires a fresh preview of that specific draft within ten minutes. Changes to the draft invalidate the preview. **Disable** retains the patterns. Preview again to re-enable.

Viewing requires `systems:view` and `events:view`. Editing also requires `systems:manage` and `events:acknowledge`. AI drafts additionally require `rag:use`. Run `node bench/custom-modules.cjs` with the same built assets, Playwright and Chrome as above. Its browser scenarios simulate API replies without contacting a provider.

## Reviewing raised scores

The ↑ next to a score marks an adjustment based on repeated evidence within that window. The card summarizes the highest adjusted score and counts any other adjusted criteria. Open a system, choose a marked criterion and compare **Latest window** with **Peak window**. Each peak uses its own date and evidence. **History** spans multiple windows and omits a single-window explanation.

For IT Security, Performance, Failure Prediction, Anomaly and Compliance / Audit, **Review** shows the number of observations across objects, senders or one repeated pattern. The count measures logged evidence. A review score alone does not confirm an outage or measure the proportion of failed operations.

## Operational risk

When multiple items fail or separate senders report the same elevated pattern and raise the operational risk score, the card shows its previous value in the same window, the adjusted value and the number of items or senders involved. Open **Operational Risk** under a system and use **Scored event period** to compare **Latest window** with **Peak window**. The breakdown shows the saved adjustment alongside the original event maximum and meta-analysis. The rate reflects comparable logged outcomes only. A missing rate means the denominator was unavailable. The score is a measure of risk and is independent of any individual notification rule.

Build with an empty `VITE_API_URL` and run `node dashboard/bench/score-impact.cjs` with Playwright and `CHROME_BIN` to check the isolated desktop and mobile scenarios.

## Event history

Expand an event under **Events**, or open an example in a report, incident or trace. Choose **Event history**. The panel requires `events:view` and a stored PostgreSQL event. It opens with the reference system, the last 24 hours, local time and a 20% character edit limit.

- Each period counts retained occurrences, including the reference itself when in scope. Exact and similar counts are disjoint. The limit is based on character insertions, deletions and substitutions divided by the longer message length. Highlighting groups edits by token for readability. Two similar lines can have opposite meanings.
- Use **Systems & sources** to compare systems and saved log sources. Clearing the source selection includes all sources in scope. A system below the charts narrows the search to that system and retains its selected sources if present.
- **Event time** groups by the sender's timestamp. **Arrival time** groups by database receipt. Inspect both timestamps under **Event details**. The earliest retained event date only indicates storage coverage. A partial count is a lower bound.
- Select a time bar or weekday and hour to filter the list. With a keyboard, tab to the chart, use the arrow keys, then press Enter. **Clear time filter** restores all occurrences for the selected period. The four totals do not change when filtering the list.
- Requests reuse the cutoff shown in the panel. **Refresh** requests a recent cutoff. The server can reuse recent results. Closing the panel cancels browser polling.

For the local browser check, build with an empty `VITE_API_URL`, then run `node --import tsx ../dashboard/bench/history.cjs` from `backend` with Playwright available and `CHROME_BIN` set to the browser executable. The test uses the built UI, an isolated HTTP fixture and the authenticated Fastify history route with in-memory PostgreSQL (PGlite).

## React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Babel](https://babeljs.io/) (or [oxc](https://oxc.rs) when used in [rolldown-vite](https://vite.dev/guide/rolldown)) for Fast Refresh
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/) for Fast Refresh

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```
