---
'@etherfold/browser': minor
'@etherfold/accessor': minor
'@etherfold/state-store': minor
'@etherfold/state-store-indexeddb': patch
---

An app can keep its fold's state in memory, with GraphQL and optional snapshots. `createBrowserStateStore(entities, {backend: 'memory', finalityDepth, snapshots?})` (or `createMemoryStateStore`, `@etherfold/browser`) builds a `MemoryStateStore` that answers everything a store on disk answers, the query layer included, and keeps a window of 64 blocks of history by default (or the finality depth, if larger). With `snapshots: {databaseName, everyBlocks}` it saves the state to IndexedDB every `everyBlocks` blocks, behind the fold, as of the newest block `finalityDepth` behind its tip together with that block's cursor; a reload installs the snapshot (through `openSnapshotAware`, so the store reports its floor) and the indexer re-folds the stream from there. `saveSnapshot()` saves now. A snapshot written by another processor is discarded on load by the indexer's cursor check, and a save cut from a branch a revert took back is not written.

`rowsAccessor`, `matchesPlanned` and `pageOfRows` (`@etherfold/accessor`): the seam's in-memory query rules, shared by the IndexedDB accessor (unchanged answers) and the memory store's. `MemoryStateStore` (`@etherfold/state-store`) gains the query layer's reads (`tip()`, `blockAt`, `blockOf`, `revertSequence`), `storedRowsAsOf` and `liveRowsAsOf`.
