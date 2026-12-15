---
'@etherfold/processor-entities': minor
'@etherfold/core': minor
'@etherfold/state-store': minor
---

A tab can fold its own transactions before the indexer has them. `createOptimisticFold(processor, reads)` (`@etherfold/processor-entities`) runs the processor's handlers over events the caller already holds as an overlay on the indexed state (a store, or a browser port's `reads`), writing nothing: `getCurrent` / `listCurrent` read through it, `touched()` names what moved, and `reconcile(block)` drops what the indexer now holds, rebuilding from the events still above `block`, and once it holds everything checks the overlay row by row against the indexed state (`mismatches`) and empties it. `createLogDecoder(source)` (`@etherfold/core`) decodes a receipt's JSON-RPC logs as the indexer's `eth_getLogs` would return and decode them, dropping logs from other addresses or with events the source does not request. `createMutationContext` (`@etherfold/state-store`) now takes any `MutationContextBase` (`declarations`, `getCurrent`, `listCurrent`) rather than a whole `StateStore`, and `runHandlers` (`@etherfold/processor-entities`) is the dispatch both the fold and the overlay use.
