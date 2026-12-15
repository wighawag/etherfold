# What the fold costs to write on a phone

conquest-bootstrap-spikes spike 11 (`spike/native-app`, FINDINGS.md Q6) measured etherfold's fold at 200 to 560 ms per cycle on a Pixel 8a, on its on-disk WebView storage, against about 21 ms on this desktop. This is where that cost was, and what changed.

## The bench

- `packages/browser/spikes/foldWriteCost.spec.ts`: `foldGrowth.cut.ts`'s fold (spike 8's board over a heavy game: 14 blocks a cycle, 56 fleets sent and 56 landed, one `applyBlock` per block) on a PERSISTENT Chromium profile, at 1x, 4x and 6x DevTools CPU throttling, counting each cycle's IndexedDB requests and ROUND TRIPS (a request issued after another of its transaction was answered: one more hop from the page to the storage process and back). `LABEL=<name>` names the run.
- Throttling is a STAND-IN for a phone and understates it: it slows the page's thread only, while the browser process that serves IndexedDB keeps the desktop's speed. The request and round-trip counts are the same on any device.
- `packages/browser/spikes/foldWriteCostOnAndroid.ts`: the same fold in Chrome on a phone over adb, on the phone's own IndexedDB.

## What it found

| `results/` | ms per cycle, 1x | 4x | 6x | requests per cycle | round trips per cycle |
| --- | --: | --: | --: | --: | --: |
| `shipped-*` (`@etherfold/state-store-indexeddb` 0.4.2) | 23.2 | 81.7 | 130.7 | 861 | 310 |
| `one-round-trip-*` (`applyBlock` batching its reads) | 21.8 | 32.8 | 47.9 | 861 | 28 |

- **Round trips, not rows.** `applyBlock` awaited its reads one at a time: the writer token, three block checks, then the live row of each key, before writing. That is 22 trips a block on this board (18 keys on average, plus 4), and every trip costs the page a task and a promise chain, which is what throttling multiplies. Issuing them together makes it 2 a block (the reads, then the writes) and takes the 6x cycle from 131 to 48 ms.
- **One transaction per block**, as before, and per fold at the tip, where a woken host folds one block at a time; the handlers' own reads (`state.get`) are a read-only transaction each, and spike 8's board makes none.
- **What is left**: 861 requests a cycle, about 3.6 per mutation (an upsert closes the live version, writes the row and opens a version), each serialised by the page. A CPU profile at 6x put a third of the page's time in `applyBlock` itself, most of it the native work of those requests. Fewer requests per mutation would mean a different version layout, which was not changed.
- **Hot state in memory, written behind**, was not built: the store keeps every version, so a write-behind buffer could not coalesce a row's updates across blocks without losing the history a revert and an as-of read need, and would only move the same requests later. Batching several blocks into one transaction would save a commit and a trip per block during catch-up and nothing at the tip.
- Spike 11's halving when `landing` rows were dropped was measured in Chromium's in-memory (incognito) IndexedDB, where cost follows what is written (`work/notes/findings/chromium-incognito-indexeddb-slows-under-sustained-writes.md`).
