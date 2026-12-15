# What the fold costs to write on a phone

conquest-bootstrap-spikes spike 11 (`spike/native-app`, FINDINGS.md Q6) measured etherfold's fold at 200 to 560 ms per cycle on a Pixel 8a, on its on-disk WebView storage, against about 21 ms on this desktop. This is where that cost was, and what changed.

## The bench

- `packages/browser/spikes/foldWriteCost.spec.ts`: `foldGrowth.cut.ts`'s fold (spike 8's board over a heavy game: 14 blocks a cycle, 56 fleets sent and 56 landed, one `applyBlock` per block) on a PERSISTENT Chromium profile, at 1x, 4x and 6x DevTools CPU throttling, counting each cycle's IndexedDB requests and ROUND TRIPS (a request issued after another of its transaction was answered: one more hop from the page to the storage process and back). `LABEL=<name>` names the run.
- Throttling is a STAND-IN for a phone and understates it: it slows the page's thread only, while the browser process that serves IndexedDB keeps the desktop's speed. The request and round-trip counts are the same on any device.
- `packages/browser/spikes/foldWriteCostOnAndroid.ts`: the same fold in Chrome on a phone over adb, on the phone's own IndexedDB (`pnpm --filter @etherfold/browser exec tsx spikes/foldWriteCostOnAndroid.ts <label> [cycles]`, with `adb devices` listing the phone).

## What it found

The two rows were run back to back (the new store, the shipped one, the new one again: 56.8 ms at 6x on the repeat) on a machine other jobs were also using, so compare the rows rather than the absolute figures; an earlier pair on a quieter machine gave 130.7 against 47.9 at 6x.

| `results/` | ms per cycle, 1x | 4x | 6x | requests per cycle | round trips per cycle |
| --- | --: | --: | --: | --: | --: |
| `shipped-*` (`@etherfold/state-store-indexeddb` 0.4.2) | 23.6 | 88.7 | 146.0 | 861 | 310 |
| `one-round-trip-*` (`applyBlock` batching its reads) | 18.4 | 37.2 | 63.0 | 861 | 28 |

**On the phone** (`foldWriteCostOnAndroid.ts`: a Pixel 8a, Android 17, Chrome 158, the phone's own IndexedDB on disk, 60 cycles, the shipped store between two runs of the new one), ms per heavy cycle:

| `results/` | median | first ten | last ten |
| --- | --: | --: | --: |
| `shipped-android` | 493.1 | 302.3 | 525.8 |
| `one-round-trip-android` | 151.6 | 134.5 | 154.1 |
| `one-round-trip-repeat-android` | 153.7 | 146.1 | 156.4 |

That is spike 11's 200 to 560 ms reproduced with the shipped store, and 3.2x less with the reads batched; the shipped store also grew over the run (302 to 526) where the batched one stays within 135 to 156.

- **Round trips, not rows.** `applyBlock` awaited its reads one at a time: the writer token, three block checks, then the live row of each key, before writing. That is 22 trips a block on this board (the four checks, a trip per key, a last one for the writes: about 17 keys a block), and every trip costs the page a task and a promise chain, which is what throttling multiplies. Issuing them together makes it 2 a block (the reads, then the writes) and takes the 6x cycle from 146 to 63 ms (2.3x; 2.4x at 4x).
- **One transaction per block**, as before, and per fold at the tip, where a woken host folds one block at a time; the handlers' own reads (`state.get`) are a read-only transaction each, and spike 8's board makes none.
- **What is left**: 861 requests a cycle, about 3.6 per mutation (an upsert closes the live version, writes the row and opens a version), each serialised by the page. In one exploratory CPU profile at 6x (not kept as a result), a third of the page's time was in `applyBlock` itself, most of it the native work of those requests. Fewer requests per mutation would mean a different version layout, which was not changed.
- **Hot state in memory, written behind**, was not built: the store keeps every version, so a write-behind buffer could not coalesce a row's updates across blocks without losing the history a revert and an as-of read need, and would only move the same requests later. Batching several blocks into one transaction would save a commit and a trip per block during catch-up and nothing at the tip.
- Spike 11's halving when `landing` rows were dropped was measured in Chromium's in-memory (incognito) IndexedDB, where cost follows what is written (`work/notes/findings/chromium-incognito-indexeddb-slows-under-sustained-writes.md`).
