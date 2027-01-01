# A tip that goes back never takes the read start with it, and a replay is a difference

A public RPC address is a balancer over several nodes, so the head an indexer reads can go 243, 244, 243, 244 with no reorg anywhere. The engine took each answer as the tip, and everything measured from the tip moved back with it. A game on Sepolia stopped for good on "block 231 is already recorded" (reported by conquest, 2026-12-31). Measuring that one against a store that only moves forward, over random heads, found four faults of one family. We decide the rule for each.

## D1: a read never starts below where the last one did

`getFromBlock` measured the bottom of the unconfirmed window as `latestBlock - finality`. Blocks leave the window under the higher tip and do not return under a lower one, so the next read covered a block the window no longer held, which is indistinguishable from a new one. The bottom is now `windowFloorOf`: `latestBlock - finality`, and never below `lastFromBlock`, where the last read started. It stays under `lastToBlock + 1`, because a cursor narrowed to a lower block (a snapshot's cut) keeps the `lastFromBlock` of the read it came from.

Rejected: never letting `latestBlock` go down. It repairs the reported case but not a cursor already saved with the lower tip, which every later load would meet again, and it leaves a level fold reading as one block behind a tip its node cannot show it: `indexToLatest()`, which runs until `lastToBlock` is `latestBlock`, would ask without a rest. `lastFromBlock` was already on every stored cursor, so a browser's saved ones are repaired by reading them.

A head below what the fold is through, with an answer that contradicts nothing, leaves `lastToBlock` where it was, and records that same block as the tip: the fold is still through the block it was through, and nobody now says there is more. When the answer does take something back, the chain really is shorter, and the lower tip is recorded.

## D2: a block that arrives beneath one the window holds takes that one back first

A held block is judged by what came back at its own height, so one above the range is not judged at all. A reorg to a shorter chain, whose first block of ours sits where the old branch had none, therefore delivered a block under one still standing, and a store refuses a block that is not above its tip. The held blocks above the lowest new one are now taken back before it is delivered, and applied again if the range still carries them. This amends ADR-0051, whose rule (the block is delivered, never dropped) stands. It is reported as an `absence`: nothing came back different at the held block's own height, so this is inferred, and an earlier answer that was short looks the same.

## D3: a replay is a difference, and never the walk itself

A fold that holds state and reads the stored stream from its resume point meets history it has been through. Nothing in the rows says which, and delivering them as they come replayed old verdicts: `+141 -141 +141` (one answer left 141 out, the next had it again) reverted a fold that held 141 and 142 to 140, and 142 never came back. The rows are now walked only for what stands at their end, and what is delivered is the difference with what the fold holds.

This amends ADR-0042, under which a fold that held nothing was delivered every branch and every revert. That half has no reader, and it cost two faults: a rebuild stopped between an application and its retraction kept the dead block for good, and a stream stored with two blocks out of order (D2, before this) could never be rebuilt. ADR-0042's own rule stands: a replay obeys the verdicts the stream carries and derives none.

Two reads follow from it. A chunk that the budget did not cut has no upper bound, because a chain that got shorter takes the stream's claim down and leaves the retractions of what stood higher above it. And a bounded rebuild asks the difference whether the stream has moved, not the claim's numbers, which a block replaced at the head leaves as they were.

A delta handed to a fold as it is appended is the difference from where the stream stood, so a fold takes it only if it stands there: the same numbers and the same held blocks. It used to be asked whether the two resume at the same block, which inside the finality window is also true of a fold that a budget cut short, and the blocks it was missing were then never read.

## D4: a narrowed cursor never claims more than the one it was cut from

A batch that only retracts reports the block below the fork, or below the next block to apply where that is lower. `cursorSyncedThrough` never raises `lastToBlock`: a range cut short leaves it under blocks the fold holds from the range before, and applying one of those does not settle it.

## What it costs, and who was hit

Nothing on the wire or on disk changes. The single-process engine (a browser) was hit by D1 as reported. A deployment (`run`, `node`) was not, because its stream writer walks its window out of the stored rows, whose bound follows the same lower tip. But a lagging node together with a reorg to a shorter chain left what answers reads stopped or short, by D2 and D3: 23 of 60 random runs of `etherfold run` with restarts and new processors, none after.

One saved position is not repaired: a deployment's fold, stopped by the upgrade in the seconds where its node had answered a lower head twice in a row, with a log of ours in the one block that had left its window. Its `lastFromBlock` had come down as well, so the fold meets that block again, its store refuses it, and it stays where it is. We write no migration for it: a new fold over the stored stream (an upload, or a changed processor) replaces it without asking the node again.

What is left is a flicker. A node that leaves a block out of a range it does not have yet is believed, as an absence always was (ADR-0004), so the block is taken back and comes again with the next answer.

A dev chain taken back further than the finality depth, a few blocks at a time and with none of our logs in what it lost, is read again from where the last read started and not from below it, so logs it then mines under that block are not seen. Such a chain was already outside what the finality depth promises, and one taken back in a single step was already not read until it passed the same point.
