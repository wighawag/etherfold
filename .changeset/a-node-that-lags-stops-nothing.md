---
'@etherfold/core': patch
'@etherfold/server': patch
---

An index no longer stops for good when the node it asks is briefly behind. A public address is several nodes, so the head can go back by one with no reorg: the next read then started a block lower than the one before, met a block that had already left the unconfirmed window, and delivered it a second time, which the store refuses ("block 231 is already recorded"). A read now never starts below where the last one did, and a cursor a browser already saved with the lower tip goes on as it is, with nothing to clear or index again. A node that is behind also no longer makes a level index read as one with work left, and `checkTxInclusion` no longer reports a transaction of a block the state holds as not reached yet.

More faults of the same family are repaired with it (ADR-0102): a reorg to a shorter chain could offer the store a block beneath one it still held, which stopped the index as well; a fold reading a stored stream replayed retractions it had already acted on and could lose blocks for good; a fold cut short by its budget could take the next delta and never read the blocks between; and a cursor narrowed to one delivery batch could claim blocks it had not been through. A replay, a rebuild included, now delivers what stands at the end of the stream and none of the branches that came and went, which also repairs a rebuild stopped halfway through one.
