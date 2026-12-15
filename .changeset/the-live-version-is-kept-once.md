---
'@etherfold/state-store-indexeddb': minor
---

The live version of a row is kept once, in `current`, and `versions` holds only closed versions (`SCHEMA_VERSION` 3), so an update is two IndexedDB writes instead of three, a new row one, a delete two: a heavy conquest cycle drops from 861 requests to 677, and on a Pixel 8a in Chrome from about 150 to 126 ms. An as-of read asks `current` and `versions` together in one round trip, an as-of listing merges the two, and a revert moves a version the dead branch closed back into `current`. What every read answers is unchanged (the conformance suite holds it). A database written by an earlier version is DISCARDED when it is opened and refolded, as the version-2 layout change did; the stream cache is a separate database and is kept, so the refold reads it rather than the chain. A tab still open on the previous version holds its connection through the upgrade, so the new version's open is refused as blocked until that tab reloads.

New `applyBlocksAtomically(updates, cursor?)`: several blocks committed as ONE transaction, the cursor riding the last, each block judged as `applyBlock` judges it and a refusal of any refusing all with the store untouched. A range of blocks then costs two round trips and one commit: a heavy cycle's 14 blocks together fold in 56 ms on the same phone, against 126 one at a time.
