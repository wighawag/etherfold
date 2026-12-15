# Chromium's incognito IndexedDB slows under sustained writes

The evidence behind `work/notes/findings/chromium-incognito-indexeddb-slows-under-sustained-writes.md`.

- The bench: `packages/browser/spikes/foldGrowth.spec.ts` (the cases, on-disk against in-memory) and `foldGrowth.cut.ts` (the fold of spike 8's board over a heavy game on the shipped `IndexedDBStateStore`, and the same shape of work on raw IndexedDB).
- Run: `pnpm --filter @etherfold/browser exec playwright test --config spikes/playwright.config.ts foldGrowth --project chromium --project webkit` (`CYCLES=450` for a longer game, written as `<case>-450-cycles-<engine>.json`). About three minutes; it starts and closes its own browsers.
- `results/<case>-<engine>.json`: the parameters, the user agent, the medians, the worst ten-cycle median and the whole series. `fold-on-disk-450-cycles-chromium.json` is the 450-cycle run (its windows are sixths: 75 cycles).
