# A tip that goes back never takes the read start with it, and a catch-up is a difference

A public RPC address is a balancer over several nodes, so the head an indexer reads can go 243, 244, 243, 244 with no reorg anywhere. The engine took each answer as the tip, and everything measured from the tip moved back with it. A game on Sepolia stopped for good on "block 231 is already recorded" (reported by conquest, 2026-12-31). Measuring that one against a store that only moves forward, over random heads, found four faults of one family. We decide the rule for each.

## D1: a read never starts below where the last one did

`getFromBlock` measured the bottom of the unconfirmed window as `latestBlock - finality`. Blocks leave the window under the higher tip and do not return under a lower one, so the next read covered a block the window no longer held, which is indistinguishable from a new one. The bottom is now `windowFloorOf`: `latestBlock - finality`, and never below `lastFromBlock`, where the last read started. It stays under `lastToBlock + 1`, because a cursor narrowed to a lower block (a snapshot's cut) keeps the `lastFromBlock` of the read it came from.

Rejected: never letting `latestBlock` go down. It repairs the reported case but not a cursor already saved with the lower tip, which every later load would meet again, and it leaves a level fold reading as one block behind a tip its node cannot show it: `indexToLatest()`, which runs until `lastToBlock` is `latestBlock`, would ask without a rest. `lastFromBlock` was already on every stored cursor, so the saved ones are repaired by reading them.

A head below what the fold is through, with an answer that contradicts nothing, moves neither number: the fold is still through the block it was through. When the answer does take something back, the chain really is shorter, and the lower tip is recorded.

## D2: a block that arrives beneath one the window holds takes that one back first

A held block is judged by what came back at its own height, so one above the range is not judged at all. A reorg to a shorter chain, whose first block of ours sits where the old branch had none, therefore delivered a block under one still standing, and a store refuses a block that is not above its tip. The held blocks above the lowest new one are now taken back before it is delivered, and applied again if the range still carries them. This amends ADR-0051, whose rule (the block is delivered, never dropped) stands. It is reported as a `contradiction` where the held block is above the range, and as an `absence` where it came back as itself, since an earlier answer was then the short one.

## D3: a rebuild is walked, a catch-up is a difference

A fold that holds state and reads the stored stream from its resume point meets history it has been through. Nothing in the rows says which, and walking them replayed old verdicts: `+141 -141 +141` (one answer left 141 out, the next had it again) reverted a fold that held 141 and 142 to 140, and 142 never came back. A fold that holds nothing still gets the whole stream as the live run concluded it (ADR-0042). One that holds state gets the difference between what stands at the end of the rows and what it holds.

## D4: a narrowed cursor never claims more than the one it was cut from

A batch that only retracts reports the block below the fork, or below the next block to apply where that is lower. `cursorSyncedThrough` never raises `lastToBlock`: a range cut short leaves it under blocks the fold holds from the range before, and applying one of those does not settle it.

## What it costs, and who was hit

Nothing on the wire or on disk changes. The single-process engine (a browser) was hit by D1 as reported. A deployment (`run`, `node`) was not, because its stream writer walks its window out of the stored rows, whose bound follows the same lower tip. But a lagging node together with a reorg to a shorter chain left its fold stopped or short, by D2 and D3: 15 of 40 random runs before, none after.

What is left is a flicker. A node that leaves a block out of a range it does not have yet is believed, as an absence always was (ADR-0004), so the block is taken back and comes again with the next answer.
