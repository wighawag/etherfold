---
'@etherfold/state-store': minor
'@etherfold/processor-entities': minor
---

A fold applies a range of blocks as one atomic unit where the store can commit one. `WritableStateStore.applyBlocksAtomically(updates, cursor?)` (`@etherfold/state-store`) is a new optional verb, forwarded by `openForWriting`'s handle and by `openSnapshotAware`: all the blocks or none, the cursor riding the last. `applyEventStream` (`@etherfold/processor-entities`) uses it for any stream of more than one block: each block's handlers run over an overlay of the batch's earlier blocks (the read-your-writes they had across blocks), each block keeps its own mutations, batches carry at most 256 blocks or 5,000 mutations, the cursor rides each batch's last block, and blocks are reported after their batch committed. A handler that throws, or a refusal, leaves the whole batch unapplied and unreported, where one block at a time kept the blocks before it. A handler reading a row an earlier block of its batch wrote gets it as a staged row (declared columns, no `_lower` / `_upper`), as it always did for a row written earlier in its own block. A single block, and a store without the verb, are applied as before.
