# What the fold costs to write on a phone

conquest-bootstrap-spikes spike 11 (`spike/native-app`, FINDINGS.md Q6) measured etherfold's fold at 200 to 560 ms per cycle on a Pixel 8a, on its on-disk WebView storage, against about 21 ms on this desktop. This is where that cost was, what changed, and what an app whose chain runs in the tab can do instead.

## The benches

- `packages/browser/spikes/foldWriteCost.spec.ts`: `foldGrowth.cut.ts`'s fold (spike 8's board over a heavy game: 14 blocks a cycle, 56 fleets sent and 56 landed, one `applyBlock` per block, or one `applyBlocksAtomically` per cycle with `BATCH=1`) on a PERSISTENT Chromium profile, at 1x, 4x and 6x DevTools CPU throttling, counting each cycle's IndexedDB requests and ROUND TRIPS (a request issued after another of its transaction was answered: one more hop from the page to the storage process and back). `LABEL=<name>` names the run.
- `packages/browser/spikes/offlineWorld.spec.ts`: the REAL path for an offline world (`offlineWorld.cut.ts`): the same game as ABI-encoded logs, decoded as the indexer decodes them (`createLogDecoder`), folded by spike 8's processor through `applyEventStream`, with the stream cache's append per fetch, on IndexedDB or in memory, then a RELOAD that re-folds the stored stream.
- Throttling is a STAND-IN for a phone and understates it: it slows the page's thread only, while the browser process that serves IndexedDB keeps the desktop's speed. The request and round-trip counts are the same on any device.
- `packages/browser/spikes/foldWriteCostOnAndroid.ts`: either cut in Chrome on a phone over adb, on the phone's own IndexedDB (`pnpm --filter @etherfold/browser exec tsx spikes/foldWriteCostOnAndroid.ts <label> [cycles] [batch | offline-<store>[-per-cycle]]`, with `adb devices` listing the phone).

## The store's write path

On a Pixel 8a (Android 17, Chrome 158, the phone's own IndexedDB on disk, 60 heavy cycles), ms per cycle:

| `results/` | store | median | first ten | last ten |
| --- | --- | --: | --: | --: |
| `shipped-android` | 0.4.2 | 493.1 | 302.3 | 525.8 |
| `one-round-trip-android`, `-repeat-`, `-baseline-` | 0.4.3: a block's reads in one round trip | 151.6, 153.7, 147.9 | 134.5 to 146.1 | 154.1 to 171.6 |
| `fewer-writes-android`, `-repeat-` | the live version kept once | 128.5, 123.9 | 114.9, 121.9 | 132.4, 122.5 |
| `fewer-writes-batched-android` | the same, each cycle's 14 blocks in one transaction | 56.4 | 63.7 | 57.2 |

On this desktop, a persistent Chromium profile, all four run back to back on a quiet machine (load under 1.1), ms per cycle and what each cycle asks of IndexedDB:

| `results/` | 1x | 4x | 6x | requests | round trips |
| --- | --: | --: | --: | --: | --: |
| `shipped-*` | 23.0 | 82.0 | 127.4 | 861 | 310 |
| `one-round-trip-*` | 17.4 | 36.7 | 54.1 | 861 | 28 |
| `fewer-writes-*` | 14.7 | 32.3 | 46.8 | 677 | 28 |
| `fewer-writes-batched-*` | 12.0 | 23.3 | 34.2 | 631 | 2 |

- **Round trips first** (0.4.3). `applyBlock` awaited its reads one at a time: the writer token, three block checks, then the live row of each key, before writing. That is 22 trips a block on this board (the four checks, a trip per key, a last one for the writes: about 17 keys a block). Issuing them together makes it 2 a block, which on the phone took a cycle from 493 to about 150 ms.
- **Then writes.** The live version used to be stored twice, as the row in `current` and as an open version in `versions`, so an update was three writes (close the old version, put the row, open the new version). It is now kept once, in `current`, and `versions` holds only closed versions: an update is two writes, a new row one, a delete two (861 to 677 requests a cycle). On the phone, about 150 to 126 ms; less than the request count drops, because a request's cost is not all the same.
- **Then transactions.** `applyBlocksAtomically` commits several blocks as one transaction (and `applyEventStream` uses it for any stream of more than one block), so a range of blocks makes two round trips and one commit: 56 ms a cycle on the phone when a cycle's 14 blocks are folded together. A host at the tip folds what each wake hands it, so this is the cost of a fold woken once per CYCLE, and of catching up; woken on every receipt, it folds one block at a time.
- **Hot state in memory, written behind**, was not built into this store: it keeps every version, so a write-behind buffer could not coalesce a row's updates across blocks without losing the history a revert and an as-of read need. A store that keeps the state in memory is the other route, below.

## An offline world: the state in memory, the stream on disk

For a chain that runs in the tab, the fold's state need not be durable: the stream cache (`keepStreamOnIndexedDB`) already keeps every log the indexer fetched, one append per fetch, and a reload re-folds that stream instead of the chain (`packages/browser/test/aMemoryStoreRefoldsItsStreamOnReload.test.ts`). So the state can live in `MemoryStateStore`. The real path on the Pixel 8a, 150 heavy cycles (27,488 logs, 2,100 blocks), ms per cycle and for a reload:

| `results/` | state | fetched and folded | per cycle | last ten | reload |
| --- | --- | --- | --: | --: | --: |
| `offline-indexeddb-150-android` | IndexedDB | per block | 259.1 | 276.0 | 5 (reopen) |
| `offline-indexeddb-per-cycle-150-android` | IndexedDB | per cycle | 103.1 | 101.1 | 4 (reopen) |
| `offline-memory-150-android` | `MemoryStateStore` | per block | 83.8 | 87.6 | 2,973 |
| `offline-memory-per-cycle-150-android` | `MemoryStateStore` | per cycle | 15.5 | 14.7 | 2,247 |

- The per-cycle figure is everything the page does for the indexed state: decoding, the processor, the store, and the stream append. Folding block by block pays that append (a `readwrite` transaction) 14 times a cycle, which is most of the 84 ms in memory.
- A reload re-reads the stream (108 to 261 ms), DECODES it (2,009 to 2,530 ms) and re-folds it (130 to 183 ms): those phone figures are with viem's `decodeEventLog`, about 80 us a log, before the two changes below.
- **Not `@etherfold/state-store-patch`.** The light store, made for small state, slows as the state grows: `offline-patch-150-6x` folds 96 ms a cycle at 6x on the desktop, rising to 177 by the end, and re-folds the same game in 9.8 s, against `MemoryStateStore`'s 0.26 s.

### Bounding the reload: a decoder for fixed-size events, and snapshots

Two changes, measured on this desktop (persistent Chromium profile; `offlineWorld.spec.ts`, 150 heavy cycles):

| `results/` | decoder | snapshots | per cycle 1x / 6x | reload 1x / 6x | of which decoding 1x / 6x |
| --- | --- | --- | --: | --: | --: |
| `offline-memory-viem-decode-150-*` | viem | none | 4.5 / 30.7 | 426 / 2,488 | 324 / 2,065 |
| `offline-memory-150-*` | static fast path | none | 2.2 / 13.5 | 175 / 815 | 58 / 336 |
| `offline-snapshots-150-*` | static fast path | at the last block | 2.2 / 13.4 | 80 / 284 | 0 / 0 |

- **The decoder.** An event whose inputs are all named fixed-size words (`address`, `bool`, `uintN`, `intN`, `bytesN`) is decoded by slicing its topics and data (`packages/core/src/internal/decoding/staticDecoder.ts`), with exactly viem's answer, and viem is left for everything else; viem re-hashed the event's signature for every log. Decoding drops five to six times, which also halves the fold's cost per cycle in memory, since every fetch decodes too.
- **Snapshots** (`createBrowserStateStore(..., {backend: 'memory', snapshots})`): the state saved to IndexedDB every `everyBlocks` blocks, behind the fold. A reload installs it (`restoreMs`: 18 ms at 1x, 107 at 6x) and re-folds only the blocks after it. The table's runs save at the last block (`saveSnapshot()`, a save point), so nothing is re-folded; between saves, a reload re-folds up to `everyBlocks` blocks, at the per-block cost of the row above. A save of the whole 150-cycle state (about 10,650 rows) costs 35 ms at 1x and 191 at 6x, off the fold's critical path. What remains of the reload is reading the stored stream (62 ms at 1x, 176 at 6x), which the stream cache reads whole.


**On the Pixel 8a** (same game, same Chrome; the "before" rows are the viem-decode runs above):

| `results/` | fold | snapshots | per cycle | reload | of which decoding |
| --- | --- | --- | --: | --: | --: |
| `offline-memory-per-cycle-150-android` (before) | per cycle | none | 15.5 | 2,247 | 2,009 |
| `offline-memory-fastdecode-per-cycle-150-android` | per cycle | none | 10.8 | 453 | 144 |
| `offline-snapshots-per-cycle-150-android` | per cycle | at the last block | 5.8 | 126 | 0 |
| `offline-memory-150-android` (before) | per block | none | 83.8 | 2,973 | 2,530 |
| `offline-memory-fastdecode-150-android` | per block | none | 53.5 | 520 | 160 |

On the phone decoding drops fourteen to sixteen times, more than on the desktop, so a 150-cycle heavy game reloads in about half a second with no snapshot, and in 126 ms from one (installing it: 52 ms; reading the stored stream: 74). Writing that snapshot costs 70 ms, behind the fold. The per-cycle figures vary from run to run on the phone (the snapshot run's 5.8 ms against 10.8 without is noise, not a gain).

- What it gives up: a memory store is one tab's. A reader in another tab cannot open it (an app with the tab election's readers reading the store directly would see nothing), and the state is rebuilt on every load. For a chain that lives in one tab, both are already true of the chain.
