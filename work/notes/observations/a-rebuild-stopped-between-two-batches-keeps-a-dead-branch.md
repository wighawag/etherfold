# A rebuild stopped between two delivery batches can keep a dead branch

Seen 2027-01-01 while testing ADR-0102 with random heads, and older than it: it happens on `main` f9c76bbe with no lagging node.

A fold that holds nothing gets the whole stored stream as the live run concluded it, dead branches included (ADR-0042), cut so that an application and its retraction are two `process()` calls (`batchStreamForDelivery`). Each call persists a cursor "synced through" the last block it applied. Stopped between those two calls (a closed tab, a killed server), the state holds the dead block and the saved cursor is above it: the next read starts above the block, never meets its retraction, and the dead block stays. Its replacement is then either never applied or refused as a height already recorded.

It needs a stop in one exact moment of a first rebuild over a stream that holds a reorg, so it is rare. A catch-up no longer has it, since it is delivered as a difference (ADR-0102 D3). To see it: in `packages/core/test/aHeadThatGoesBackAppliesNothingTwice.test.ts`, let `follow` stop during a rebuild too (drop `!rebuild &&`).

The plain repair is to deliver a rebuild as what stands at its end as well, which changes what ADR-0042 promises: nothing reads those reverts but the tests that pin them, as far as I could see.
