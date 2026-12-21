# LogPulse AI dashboard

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
