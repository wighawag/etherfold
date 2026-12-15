---
'@etherfold/browser': minor
---

A tab can wake its indexer host on a new head: `IndexerPort.wake()` (the port's new `wake` case), `IndexerHost.wake()` for a worker entry that learns of blocks itself, and `indexer.wake()` on `createIndexerState`. For a chain the app controls, call it after each receipt and the fold follows the chain within a cycle instead of within `tipIntervalInSeconds` (four seconds by default). A wake that arrives while a cycle is in flight skips the rest after that cycle once, so the new block is not left waiting out an interval; any number of wakes during one cycle cost one more cycle; a stopped host stays stopped; the retry pause after a failure is not cut short. Also fixed on the main-thread shape: bringing a cycle forward (a reconfigure's kick) while a cycle was in flight could start a second cycle beside it.
