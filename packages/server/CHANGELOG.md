# @etherfold/server

## 0.5.7

### Patch Changes

- 1eea845: An index no longer stops for good when the node it asks is briefly behind. A public address is several nodes, so the head can go back by one with no reorg: the next read then started a block lower than the one before, met a block that had already left the unconfirmed window, and delivered it a second time, which the store refuses ("block 231 is already recorded"). A read now never starts below where the last one did, and a cursor a browser already saved with the lower tip goes on as it is, with nothing to clear or index again. A node that is behind also no longer makes a level index read as one with work left, and `checkTxInclusion` no longer reports a transaction of a block the state holds as not reached yet.
  
  More faults of the same family are repaired with it (ADR-0102): a reorg to a shorter chain could offer the store a block beneath one it still held, which stopped the index as well; a fold reading a stored stream replayed retractions it had already acted on and could lose blocks for good; a fold cut short by its budget could take the next delta and never read the blocks between; and a cursor narrowed to one delivery batch could claim blocks it had not been through. A replay, a rebuild included, now delivers what stands at the end of the stream and none of the branches that came and went, which also repairs a rebuild stopped halfway through one.
- Updated dependencies [1eea845]
  - @etherfold/core@0.13.3
  - @etherfold/graphql@0.2.6
  - @etherfold/processor-entities@0.6.3

## 0.5.6

### Patch Changes

- Updated dependencies [266ba78]
  - @etherfold/core@0.13.2
  - @etherfold/graphql@0.2.6
  - @etherfold/processor-entities@0.6.2

## 0.5.5

### Patch Changes

- Updated dependencies [ac0b0b0]
  - @etherfold/core@0.13.1
  - @etherfold/graphql@0.2.5
  - @etherfold/processor-entities@0.6.1
  - @etherfold/state-store-sqlite@0.5.4

## 0.5.4

### Patch Changes

- Updated dependencies [454054d]
  - @etherfold/processor-entities@0.6.0
  - @etherfold/graphql@0.2.4
  - @etherfold/state-store-sqlite@0.5.3

## 0.5.3

### Patch Changes

- Updated dependencies [f5ee828]
  - @etherfold/processor-entities@0.5.0
  - @etherfold/core@0.13.0
  - @etherfold/graphql@0.2.3
  - @etherfold/state-store-sqlite@0.5.2

## 0.5.2

### Patch Changes

- Updated dependencies [f6e2557]
  - @etherfold/core@0.12.0
  - @etherfold/graphql@0.2.2
  - @etherfold/processor-entities@0.4.2

## 0.5.1

### Patch Changes

- Updated dependencies [1d372f5]
  - @etherfold/core@0.11.1
  - @etherfold/processor-entities@0.4.1
  - @etherfold/graphql@0.2.1
  - @etherfold/state-store-sqlite@0.5.1

## 0.5.0

### Minor Changes

- 5f83eb2: A GraphQL query can be pinned to a block HASH, every answer names its block's hash, and no answer mixes two branches (ADR-0099, amended 2026-09-30).
  
  - `@etherfold/graphql`: a root field's `block` is now a `@oneOf` input `BlockAddress {number: SafeInt, hash: Bytes32}` (breaking: `block: 10` becomes `block: {number: 10}`). `extensions` gains `blockHash` beside `block`. An unrecorded hash is refused with the new code `block-not-recorded`, which never claims a reorg. `QueryContext` gains `blocks: {at, of, revertSequence}`, and every operation reads the store's revert sequence before its pin and after its last field, so a reorg away from the pinned block and back (A, B, A) during one operation is retried, then refused, rather than answered from two branches. `graphqlQueryHandler` now requires `blockAt`, `blockOf` and `revertSequence` on the store it reads. New `Bytes32` scalar.
  - `@etherfold/state-store`: the seam's closed record union gains `revertSequence` (ADR-0080, amended). The claimed handle (`openForWriting`) and the snapshot-aware handle forward `tip`, `blockAt`, `blockOf` and `revertSequence` by feature detection. New `QueryReads` type.
  - `@etherfold/state-store-indexeddb` and `@etherfold/state-store-sqlite`: new `blockAt(number)`, `blockOf(hash)` (normalised as on write) and `revertSequence()`, a persisted count incremented in the same transaction as every `revertTo`. SQLite gains a public `tip()`.
  - `@etherfold/server`: `/graphql` answers with `blockHash` and resolves `block: {hash}`, and its reorg guard reads the revert sequence.

### Patch Changes

- 6ac0acb: The state-moved signal's `applied` notification names the HASH of the block it applied, on every transport (ADR-0083, amended 2026-09-30).
  
  - `@etherfold/core`: `StateApplied` (the `'applied'` case of `StateMoved`) gains `hash: string`, beside `block`: `{kind: 'applied', block, hash, coherence, entities, generation}`. `'retracted'` and `'repointed'` are unchanged. The fold report that feeds it, `AppliedBlock`, gains `hash` too, and both containers relay it untouched from the one assembly they publish from. It is the hash the store recorded, so it equals the `extensions.blockHash` a GraphQL answer names while that block is the tip, and a reader pins its re-read to exactly the block it was told about with `block: {hash}`. A custom `EventProcessor` that implements `setFoldReporter` must now report `hash` on an applied block.
  - `@etherfold/processor-entities`: the fold reports each applied block's hash, normalised to the store's spelling (lower case, `normalizeBlockHash`) here, since core cannot import the storage seam (ADR-0016).
  - `@etherfold/state-moved-conformance`: an applied notification's exact key set now includes `hash`, and a transport adapter supplies a new required verb, `recordedHashAt(block)`, the hash the store behind the canonical fold recorded. The suite asserts the notification's hash equals it, and that a block that replaced another at the same height is named by a different hash. That case relies on `retract()` REPLACING the block it takes back (a different block at `forkPoint + 1`, under a different hash), which is now stated on the verb; an adapter whose retraction only withdraws must serve a replacement.
  - `@etherfold/server`: documentation only; `/{indexer}/state-moved` carries the new field unchanged.
- Updated dependencies [5f83eb2]
- Updated dependencies [3647d50]
- Updated dependencies [5466666]
- Updated dependencies [6ac0acb]
  - @etherfold/graphql@0.2.0
  - @etherfold/state-store-sqlite@0.5.0
  - @etherfold/processor-entities@0.4.0
  - @etherfold/core@0.11.0

## 0.4.0

### Minor Changes

- ce4c319: GraphQL over HTTP (ADR-0099). `@etherfold/server` answers `GET` and `POST /graphql` with GraphQL Yoga on its Hono app, from the CANONICAL generation of the host's database (resolved per request) through the SQLite accessor: Yoga speaks HTTP only, and every request is answered by `@etherfold/graphql`'s `executeQuery`, so the one-block pin, the reorg guard, the error formatter and the codes are the in-process executor's, byte for byte; a request Yoga refuses on its own is reformatted by the same formatter (`invalid-query`). The new `ServerOptions.graphql` capability (`GraphQLServing`: `declarationsOf` a generation, and the `retention` and `finalityDepth` the folding process enforces) is what a host supplies; absent, the route answers `501 graphql-not-configured`, and it answers `503 no-canonical-generation`, `503 no-declarations` and `501 several-named-indexers` before GraphQL runs. New export `GRAPHQL_PATH`. `@etherfold/platform-nodejs`'s `startServer` passes `graphql` through. `etherfold serve`, `run` and `node` serve `/graphql`, with the schema built from the declarations the canonical generation's stored bundle carries (ADR-0092), and `run` and `node` claim the `--retention` they enforce (`index` exposes the write path only, so its `/graphql` answers `501`); the new exports `graphqlServing` and `declarationsOfStoredBundle` are that, and `publish` reads its declarations through the same helper. `@etherfold/graphql` gains `httpExecutor(url, {fetch?, headers?})`, which normalises a non-2xx (`http-status`), a body that is not a GraphQL result (`invalid-body`) and a network error (`network`) to the one transport-failure shape, and `executorToFetch(executor)`, which turns any executor into a `fetch` for client libraries that take one. BREAKING: `QueryContext.asOf` is now required (it defaulted to `true`, which made a host over a `revert-only` store refuse every query); copy it from the store's `capabilities.asOf`.

### Patch Changes

- Updated dependencies [b2bf1d2]
- Updated dependencies [f432ff9]
- Updated dependencies [b49101f]
- Updated dependencies [4350448]
- Updated dependencies [71eee1c]
- Updated dependencies [ce4c319]
- Updated dependencies [c2a6e02]
- Updated dependencies [f680567]
- Updated dependencies [5fad61f]
- Updated dependencies [75e98a5]
- Updated dependencies [40d772e]
- Updated dependencies [57edeaa]
- Updated dependencies [e20187d]
- Updated dependencies [fcd96e3]
- Updated dependencies [dfd1a8e]
  - @etherfold/state-store-sqlite@0.4.0
  - @etherfold/processor-entities@0.3.1
  - @etherfold/graphql@0.1.0

## 0.3.0

### Minor Changes

- f4b9ea2: A published state snapshot carries the history it was asked for (ADR-0095).

  `@etherfold/state-store-sqlite`: `produceStateSnapshot(store, {at, processor, history})` takes `history: 'none' | 'all' | <depth>` (a `SnapshotHistory`, default `'none'`). `none` puts the floor at the cut; a depth `N` puts it `N` blocks below the cut, clamped at the first block the generation recorded; `all` puts it there. Like the cut, a floor on a height carrying no logs points at the highest recorded block at or below it. The document then carries the rows live at the floor and every later recorded block's changes up to the cut, read off the version ranges by the new `VersionedStateStore.changesAt(block)` (a block's NET change: one upsert or delete per id it touched) over `recordedBlocksBetween(after, upTo)`. A floor below what the database still retains is refused with `HistoryNotRetainedError`, naming both blocks, rather than shortened: `VersionedStateStore.retainedFrom()` answers the higher of the handle's configured retention floor and the floor the database's last prune pass ran at, so a publisher that opens a database another process pruned is not fooled by its own `unbounded` handle. A depth that is not a whole number of blocks is refused.

  `@etherfold/state-store`: `recordedPruneFloor(record)` reads the floor a prune pass recorded. `SnapshotAwareStateStore.bootstrap` over a store that already carries a snapshot origin wipes it first (`revertTo(-1)`) once the new document's head and floor are checked, so an install a download cut short part-way (the floor and some later blocks, no cursor) is replaced by the next boot's install instead of refusing it for offering blocks the store already holds.

  `@etherfold/processor-entities`: documentation of what a part-way download leaves, now that a snapshot may carry several blocks.

  `@etherfold/server`: `producePublication` takes `history` and reports it on the `ProducedPublication`; a history below what the database retains is refused as `history-not-retained`.

  `etherfold`: `etherfold publish --history <all|blocks|none>` (default `none`) chooses how much history the published snapshot carries, and the report prints it with the floor. Every other command refuses the flag by name, and a value that is not `all`, `none` or a whole number of blocks is refused.

- a1dc9c5: `etherfold publish` writes a build database out as the state snapshot a browser app starts from (ADR-0095).

  `@etherfold/server`: `producePublication(db, {stream, expectedProcessor?, declarationsOf, indexer?, savedAt?})` produces the publication of a database's CANONICAL generation without writing anything: a format-2 state snapshot (history `none`) cut at `tip - finality`, where `tip` is the block the generation folded through and `finality` is the resolved stream config's, whose rows are the as-of read at the cut and whose resume position is the stored cursor narrowed to the cut (so a consumer neither skips a block nor applies one twice). It answers the body, named by its content hash (`state-<hex>.ndjson.gz`, `contentHash` being `sha256:<hex>` over the decompressed document), and the publication index entry keyed by the generation's digest. It refuses, with `PublicationRefusedError` and a `reason`, a database with no canonical generation, one whose canonical generation is not `expectedProcessor` (naming both), a stream config the generation was not folded under, and a generation that folded nothing up to the cut. `parsePublicationIndex` and `mergePublicationIndex` read and update `publication.json` (`PUBLICATION_INDEX_NAME`, format `PUBLICATION_INDEX_FORMAT`), replacing only a publication's own generation's entry and keeping every other entry and key; `readGenerationBundle` reads the bundle a generation stores beside its state. The package now depends on `@etherfold/processor-entities` (the cursor codec) and `@etherfold/state-store-sqlite` (the row read).

  `etherfold`: a new command, `etherfold publish --db <url> --out <dir> [-p <bundle>]`, wraps it. It writes each body under its content-hash name (never overwritten) and `publication.json` last, each by a write beside the final name and a rename, deletes nothing, and prints what it wrote including the body's content hash. With `-p`, a database whose canonical generation is another processor is refused, naming both identities. `--out` is a new input every other command refuses by name.

- 550ca50: `etherfold publish --seed` also writes the stream seed of the stream the canonical generation folds, keyed by stream (ADR-0095).

  `@etherfold/core`: the coverage claim a fold writes beside its stored stream (`StreamCoverage.source`, written by `StreamWriter` and `StreamBuilder`) now carries the stream's FULL source identity, the per-event source hash entries `sourceHashesOf` answers (each with its `streamHash`), instead of the 32-bit whole-source wire context. `streamDigestOfSourceHashes(coverage.source, config)` is therefore the very stream digest the claim is filed under, which is what lets a stream seed be built from the database alone. No migration: a database folded before this records only the wire context, and `publish --seed` refuses it by name.

  `@etherfold/server`: `producePublication(db, {seed: true})` also produces a stream seed in core's envelope (`StreamSeed`): the stored stream (`_emissions`) read back through `storedEmissionReplaySource` in bounded reads (`seedReadBudget`, default 10,000), from the stream's start block up to the SAME cut as the state snapshot, stripped by `storedStreamOf` and COMPACTED (every matched apply/retract pair dropped, ADR-0006), so it carries exactly the final chain, installs under core's unchanged coherence check, and two producers of one chain and cut publish the same bytes. Its source identity is the one the coverage claim records, and its digest is asserted to be the canonical generation's stream. The body is gzipped under `streamSeedBodyName(contentHash)`, it is reported on `ProducedPublication.seed` (`ProducedStreamSeed`), and the index gains a `seeds` map keyed by stream digest (`PublishedStreamSeed`), which `mergePublicationIndex` merges replacing only its own stream's entry and `parsePublicationIndex` refuses when it is not a map. A seed is refused as `no-stored-stream` when nothing stored reaches the cut, and as `no-stream-identity` when the database records no full source identity or one that does not digest to the generation's stream.

  `etherfold`: `etherfold publish --seed` writes the seed beside the snapshot and prints its body, stream digest, coverage, event count and the content hash a release pins (`pinnedStreamSeedContentHash`, the install's `expectedContentHash`). Without `--seed` nothing about the stream is written. Every other command refuses the flag by name.

### Patch Changes

- 1cdd82d: A promotion tells readers the state moved, even at a quiet tip (ADR-0083, amended).

  `@etherfold/core`: the state-moved signal gains a third case, `StateRepointed` (`{kind: 'repointed', coherence, generation}`), published AT ONCE whenever the canonical pointer moves (a promotion, a policy move, or a move back), by both `Indexer` and `ReceivingIndexer`. It carries the rotated coherence token and the generation that answers from here on, and no block and no entity set. Before this, a pointer move rotated the token and published nothing, so on a chain with no next block a reader that re-reads on `onStateMoved` kept rendering the retired generation while reads answered the new one. The rotation still happens first, before the pointer-moved callback and the state notification; the announcement is made once the read path has followed the pointer, so a reader re-reading the instant it is told is answered by the generation it names. A block after the move carries the same token, so a reader invalidates everything once. A move onto the generation already answering announces nothing. `StateMovedPublisher.rotateForPointerMove(reason)` rotates and returns the announcer, so a pointer move published under an unrotated token is unexpressible. A reader's two-line rule is unchanged; code that switches exhaustively on `kind` gains a case.

  `@etherfold/browser`: the cross-tab channel carries the new case (its message guard accepted `applied` and `retracted` only). The port and the SharedWorker host already carried the value unchanged.

  `@etherfold/state-moved-conformance`: the `the coherence token` chapter now asserts that a promotion is ANNOUNCED with no block to wait for (a rotated token and the new generation, and exactly those fields), and that the block after it carries the same token.

  `@etherfold/server`: tests only; the SSE endpoint carries the new case unchanged.

- df8ede2: A tab can start from a PUBLICATION INDEX (`publication.json`, ADR-0095), the document `etherfold publish` and `build --publish` write.

  `@etherfold/browser`: `createIndexerState` takes a `publication: {locations, seed?, fetch?}` option. At `init` the hook reads the first index any location serves (failing over on a location that does not answer or serves something that is not an index), and picks the STATE SNAPSHOT entry for the generation it builds, by its stream digest AND its processor identity. The entry is handed to `createState` as a new fourth argument (`published: {locations, processor, entry, index}`), which starts from it through the existing bootstrap: `openAndBootstrap(backend, published.locations, {processor: published.processor})`. The STREAM SEED the index lists for this stream is installed into `keepStream` only when `publication.seed` asks for it (`true`, or the install's own knobs); by default no seed is fetched. `publication.seed` beside the `seed` option is refused at `init`. What the lookup gave is published on a new `syncing.publication` field: `reading`, `found` (the index, the body, the block), or `refused` with a reason, `unreachable`, `unreadable-format`, `no-entry`, `stream-mismatch` (an entry for this processor over another stream only, named in `streams`; nothing beyond the index is fetched) or `no-processor-identity` (a module arrival, which has no identity before its state is built). A refusal never gates the boot: the tab indexes from the chain as it does with no snapshot. `readPublicationIndex`, `publishedSnapshotFor` and `publishedSeedLocationsFor` are the same lookup for an app that drives it itself.

  `@etherfold/core`: exports the publication index document, `PublicationIndex`, `PublishedStateSnapshot`, `PublishedStreamSeed`, `PUBLICATION_INDEX_NAME`, `PUBLICATION_INDEX_FORMAT`, `isPublicationIndex`, and `publishedBodyLocation` (a body named relative to its index, including at a hostless, build-embedded path), so the producer and a tab read one definition.

  `@etherfold/server`: the publication index types and constants are now re-exported from `@etherfold/core`, and `parsePublicationIndex` checks the document with core's `isPublicationIndex`. No behaviour changes.

- Updated dependencies [1cdd82d]
- Updated dependencies [f4b9ea2]
- Updated dependencies [2e0c4a2]
- Updated dependencies [0aefa50]
- Updated dependencies [f7a8e75]
- Updated dependencies [4b14b61]
- Updated dependencies [d0d90a9]
- Updated dependencies [df8ede2]
- Updated dependencies [550ca50]
  - @etherfold/core@0.10.0
  - @etherfold/state-store-sqlite@0.3.0
  - @etherfold/processor-entities@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies [414576d]
  - @etherfold/core@0.9.0

## 0.2.0

### Minor Changes

- ddcced5: `GET /{indexer}/feed` serves the RETRACTION-AWARE view over the stored emission stream: `seq`-ordered, `removed` entries included, resumed from an opaque cursor the caller holds. The first of ADR-0006's two views.

  This is the view for a consumer that WANTS to see reorgs (it acts optimistically on a log and cancels the pending action when the retraction arrives), so retractions are DELIVERED and `alive` is never consulted. Filtering on it, and a caller-supplied block gate, belong to the canonical view, which is the next task.

  ```
  GET /alpha/feed?limit=100
  {"success": true, "stream": "0x…", "entries": [{"removed": false, "blockNumber": 101, …}], "cursor": "<opaque>", "hasMore": true}
  ```

  **The cursor is OPAQUE, and it is VALIDATED rather than trusted.** It is a server-encoded string, not data a client parses: the same call ADR-0027 makes for the sync cursor, one step further out, because an encoding a client can read becomes a contract that can never change, and here the audience is not even ours (a consumer is built outside etherfold, ADR-0005). It CARRIES the view, the indexer name, the stream and the position, and the first three are never used to route. The route already routed; those copies exist so a MISMATCH is refused:
  - a cursor minted at indexer A and presented at B is `400 indexer-mismatch`, never re-interpreted. Two named indexers can hold byte-identical streams, so a position in one means nothing in the other. The refusal names the indexer the caller ADDRESSED and never the one its cursor was minted at.
  - a cursor for the OTHER view is `400 view-mismatch`, because the two views count in different spaces.
  - a cursor whose STREAM is no longer the one served is `400 stream-mismatch`, and it is the one refusal that ANSWERS: it carries the current stream's identity (`stream`) and a cursor at the position that stream's feed begins at (`startCursor`), so a consumer can re-subscribe deliberately. It is explicitly NOT a rewind: there is no fork block, because the logs a filter change produces were never on the old stream at all.
  - anything else is `400 invalid-cursor`, which says nothing about WHY on purpose: telling an edited cursor from an invented one would tell a client about the encoding.

  **Holes in `seq` are legal, and the read is built for them.** A page is `seq > <position> LIMIT n` and the next position is the `seq` of the last row actually served, never the previous one plus anything. Pair-compaction will create the holes later; this is what already has to be true when it does, and it is tested with page sizes smaller than the widest hole.

  **No position is published anywhere.** Entries carry the raw log and the `removed` verdict and no `seq`, because publishing one is how a consumer ends up incrementing it.

  `limit` defaults to 100 and is capped at 1000, and a larger one is REFUSED rather than silently reduced: a short page must always mean the stream is short.

  The feed is a PUBLIC read and is deliberately not behind `INGEST_TOKEN`, which guards the fetcher's private write API. It does need the named-indexer registry, because validating a cursor's stream means knowing which stream is served and only the registered receiver knows that. So a host built with no registry answers `501` here exactly as it does on ingest, and `etherfold serve` does not serve the feed today.

  New export: the `FeedEntry` type. The cursor codec is deliberately NOT exported; publishing a decoder would make the encoding a contract by the back door.

- 0e53f34: **A Node deployment now KEEPS the bundle that folds each generation it registers, beside that generation's state, and deletes it with the generation** (ADR-0092, the storage half).

  Nothing reads the bytes back into a processor yet: that is the next step. What this makes true is that the code is durably present, is exactly the octets whose hash is the generation's identity (ADR-0086), and is bounded by the registered generations.

  `@etherfold/core`:
  - `GenerationRegistry.create(id, {slot, bundle})` stores `bundle` with the record in the SAME commit, and `GenerationRegistry.bundleOf(id)` reads it back. A registration that RESOLVES an existing generation writes no bytes.
  - `GenerationRegistryWrite.bundle` carries the bytes of `put`, and a `remove` takes EVERYTHING a substrate keeps under the identity, bundle included. So every deletion (`deleteGeneration`, which a reclaim, a replaced successor and a drop on promotion all reach, and `deleteStream`) takes the code by taking the row, with no second deletion path.
  - `GenerationRegistryPort.readBundle(id)` is a new REQUIRED port operation. The memory substrate keeps the bytes in the same entry as the record.
  - `ReceivedGenerationSpec.bundle` is REQUIRED, and `ReceivingIndexer.add` refuses a fold with none before anything is built or registered. Optional bundling would make two invisible classes of generation, resumable and frozen.
  - `ReceivingIndexer.resolveGeneration` now RESOLVES only, and refuses an identity it has not registered (`UnknownGenerationError`). It used to register one, which was a second registration route with no bytes to store.

  `@etherfold/server`: `_generations` gains a nullable `bundle BLOB` column, written by the same guarded `INSERT` as the row and removed by the same `DELETE`. `generationRegistryPortOnSQL` implements `readBundle`. The schema version is unchanged: nothing is published, so no existing database has to be told.

  `@etherfold/browser`: the IndexedDB registry port stores NO bundle, because a tab retains no code (ADR-0089). `readBundle` answers `undefined`, and a registration carrying a bundle is REFUSED rather than stored or silently dropped.

  `@etherfold/utils`: `ProcessorArrival.bundle` carries the octets a bundle arrival read and hashed, present exactly where `identity` is, so the bytes stored are the bytes that were named rather than a second read of the path.

  `etherfold`: the folding wiring hands the container the arrival's bytes with its identity (`requireArrivedBundle`, `ArrivedBundle`). The test seam `IndexingDependencies.processorIdentity` / `IndexDependencies.processorIdentity` is REPLACED by `processorBundle: Uint8Array`: a substituted arrival states the BYTES it stands for, its identity is derived from them and they are stored like any bundle's. A bare name with no bytes behind it can no longer register a Node generation.

- 882ba22: A generation NO SLOT NAMES is RECLAIMED on request, so a cap stops being the only instrument an operator has.

  A generation cap REFUSES at its bound and never evicts, which is sound and was the ONLY mechanism there was: when it fires an operator is told what they COULD delete and handed nothing to delete it with, so the remedy was hand-written SQL or a deleted database. The durable slots (ADR-0084) make the missing verb expressible for the first time, because a generation no slot names is garbage BY DEFINITION rather than by a judgement about which of four digests is safe to remove.

  **`ReceivingIndexer.reclaim()`** drops every registered generation no slot names and REPORTS what came back. The deletion is not new: it is the registry's own `deleteGeneration`, which takes the row, the state namespace (ADR-0053 makes that a `DROP`) and the stream where no registered generation is left folding it. What is new is the verb and the rule for choosing.

  ```ts
  const report = await container.reclaim();
  report.outcome; // 'reclaimed' | 'declined' | 'nothing-to-reclaim'
  report.reclaimed; // each generation NAMED, with the stream reaped and the records that went with it
  report.declined; // each one kept, and WHY
  report.slots; // what canonical / successor / predecessor hold, which a reclaim never touches
  ```

  **It never takes a generation any slot names, and `predecessor` is the one worth saying out loud**: it is not canonical right now and is exactly the way back from a bad upgrade, so "not canonical" would have been the wrong predicate. The rule is a REFCOUNT over the slot rows (`unslottedGenerations`, exported from `@etherfold/core`), which is what makes a verb that DELETES safe to hand an operator.

  **It DECLINES rather than refusing where dropping would strand a fold that follows the stream that generation writes** (ADR-0044), exactly as the existing drops decline, and says so per generation. A deletion that failed is reported the same way and the generation is still named by no slot, so the next call tries again.

  **Three answers, because "nothing happened" had three causes.** `reclaimed` names what went; `declined` says something was reclaimable and could not go yet; `nothing-to-reclaim` is a SUCCESS that says every generation this indexer holds is named by a slot. Collapsing the last two would tell an operator whose disk is full that there was nothing to free.

  **The operator's affordance is HTTP, beside the pointer move** (ADR-0057's reasoning, unchanged: a Worker is reachable only over HTTP and the CLI command set is pinned at five names):
  - `POST /{indexer}/admin/reclaim-generations` — the verb, on `ADMIN_TOKEN`, which fails closed and is deliberately never the ingest credential. It takes no body. `501 reclaim-not-held` on a host that holds no generations.
  - `GET /{indexer}/admin/canonical-generation` — widened to report `slots` (what each of the three holds), `unslotted` (everything no slot names) and a `slot` on each listed generation. This is the SEE half, so an operator stops matching digests by eye.

  `IndexerRegistryEntry` gains the optional, paired `slots()` and `reclaim()`, forwarded by `indexerEntryOn`; `etherfold run` and `etherfold index` answer both. `GenerationDeletion` now also carries `records`, how many substrate records a reaped stream subtree held, so the report can say what actually came back.

  **It is a VERB an operator runs and NOT a garbage collector.** Nothing fires it on a timer or at `open`: an automatic reclaim deletes with nobody present, which is a different decision with a different risk profile, and ADR-0084 does not make it. **The caps are UNCHANGED**: this gives an operator an instrument, it does not raise a bound or make a refusal less likely.

- 450494a: **A generation SAYS whether it can run here, so an operator can tell before reverting** (ADR-0092). Before this, a revert target that would resume folding and one that would never advance again looked the same in the admin listing. A canonical generation whose stored code could not be built at start-up stalled, and only a log line said why.

  `@etherfold/core`:
  - `ReceivingIndexer.folding()` reports every registered generation as `held` (this process folds it), `instantiable` (the bundle stored on its row can be instantiated when it has to fold) or `frozen`, with a `FrozenReason`:
    - `no-bundle`: its code is gone.
    - `no-instantiator`: the host was given no `instantiateGeneration`.
    - `instantiation-failed`: an attempt in this process could not build the stored code.
    - `stream-not-fetched`: a filter change's generation.
  - Answering builds nothing. `instantiable` is decided without running the code, and a failed attempt at `open` or at a refused revert is remembered and reported.
  - New exported types: `GenerationFolding` and `FrozenReason`.

  `@etherfold/server`:
  - `IndexerRegistryEntry.folding?()` is a new optional capability, and `indexerEntryOn` forwards it.
  - `GET /{indexer}/admin/canonical-generation` adds `folding` to each generation entry, plus `frozen: {reason, message}` where it is frozen. Nothing it already reported changes, and a host that does not answer `folding` gets no such field.

  `etherfold`: `run` and `index` answer `folding`, so their admin listing says whether each generation can fold on this deployment.

- 391dbf8: **`ExistingStream.fetchFrom` returns a VERDICT and no longer CLEARS anything** (ADR-0069).

  It was `Promise<{lastSync, eventStream} | undefined>`. It is now `Promise<StreamRead>`:

  ```ts
  type StreamRead =
  	| {status: 'stream'; lastSync: StoredLastSync; eventStream: StoredLogEvent[]}
  	| {status: 'absent'}
  	| {status: 'inconsistent'; reason: string}
  	| {status: 'does-not-reach-back'; startBlock: number};
  ```

  That `undefined` carried five meanings, four of which the keeper had just DESTROYED the subtree over, while the SQL reader used the same value for the same shapes having deleted nothing. Two implementations of one seam, opposite contracts, one return value. Three defects came out of it, and all three close here:
  - **A follower could delete its writer's stream.** `readOnlyStream` no-ops `clear` so a follower cannot damage the stream the indexing generation owns, but the clear happened inside `fetchFrom`, beneath the view. A snapshot-seeded generation keeps a stream starting at block N; its follower asks from the source's start block, hits `startBlock > fromBlock`, and wiped the writer's history. The guarantee ADR-0044 documented is now actually delivered.
  - **`installStreamSeed` had to probe from `Number.MAX_SAFE_INTEGER`** purely to avoid that branch. The probe is no longer destructive at any block.
  - **Damage and emptiness were the same answer to an installer**, masked only because the keeper destroyed the damage first. Damage is now refused rather than repaired-then-installed-over.

  **If you implement `ExistingStream`:** return the verdict, and stop clearing on a read. Report `inconsistent` with a reason and let the caller decide; the caller that wants a repair calls `clear` itself.

  **If you consume it:** narrow on `status`. `IndexerGeneration` is unchanged in behaviour -- it clears and re-indexes on every non-`stream` verdict, exactly as it did when the keeper did it for it -- so an app sees no difference.

  The write side is untouched: `saveNewEvents` still raises through to the caller that counts, paces and freezes, because a swallowed write failure would leave a HOLE.

- 0f33468: A NAMED INDEXER IS A ROUTE SEGMENT AND A REGISTRY ENTRY, on both halves of the wire.

  An indexer-server hosted exactly one indexer: `ServerOptions.getIngestion` resolved a single `LogIngestion`, and the ingest routes were the unnamespaced `/ingest` and `/ingest/expected-from-block`. It now hosts SEVERAL, each under a NAME an operator supplies at deploy time (ADR-0036).

  **`/{indexer}/ingest` and `/{indexer}/ingest/expected-from-block` replace the unnamespaced pair, which is GONE rather than kept beside them.** The name is a ROUTE SEGMENT and is deliberately NOT a field in the envelope: putting tenancy in the wire format would turn a misdirected batch into a payload error rather than a routing one. ADR-0004's `{source, config}` envelope and its refusal families (`409` resumable, `400` otherwise) are untouched.

  **`ServerOptions.getIndexer` replaces `getIngestion`, and resolves a registry ENTRY per name.** The entry is an object (`{ingestion}`) so that what a name holds can grow — a later generation model gives one entry several live wire contexts — without every host's resolver changing its return type. `indexerRegistry({name: streamBuilder})` builds one from a plain record for a host that knows its names up front; a host whose names depend on the request writes the function itself. Two named indexers on one server are isolated: a batch pushed to one is not visible to the other.

  **An unknown name is REFUSED, never defaulted: `404 unknown-indexer`.** A routing refusal, matching what the name is, and distinct from `501 ingestion-not-configured`, which a host with NO registry at all still answers under every name (a read tier, or a combined `run`). Both are in the non-retryable 4xx family a sender must not re-send into.

  **`createHttpIngestion` takes the indexer name beside the endpoint** (`@etherfold/core`) and posts to the namespaced routes; it refuses to be built without one rather than addressing nobody. `@etherfold/fetcher-host` reads it from `INDEXER_NAME` and demands it wherever it demands `INGEST_ENDPOINT` and `INGEST_TOKEN`, so a combined host that configures no wire is still asked for nothing.

  **The CLI grows `--indexer <name>` / `INDEXER_NAME`, REQUIRED on `fetch` and `index` and refused on `run`, `build` and `serve`.** The two halves of a split deployment agree on one name the way they already agree on one secret: `fetch` addresses `/{indexer}/ingest`, `index` registers exactly that name and refuses every other. The three commands with no wire route no batch by name, and refuse the flag with that reason rather than accepting and ignoring it.

  `StartOptions.getIngestion` on `@etherfold/platform-nodejs` becomes `getIndexer`, carried through unchanged as before.

- 4886aa7: A processor bundle can now be UPLOADED to a running node: `POST /{indexer}/admin/upload` takes the bundle's raw bytes on the admin credential and registers the generation they name as `successor` beside the incumbent, exactly as the re-read does. The incumbent goes on answering, the successor catches up, and the promotion policy moves the pointer (ADR-0085's amendment of 2026-09-22).

  ```sh
  curl -X POST "$NODE/$INDEXER/admin/upload" \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    -H 'Content-Type: text/javascript' \
    --data-binary @dist/processor.js
  ```

  **Everything that can refuse happens before anything is registered**, so a refused upload leaves the registry, the slots and the held folds exactly as they were: `401` without the admin token; `415 upload-wrong-content-type` unless the body is declared `text/javascript`; `413 upload-too-large` over 16 MiB (`MAX_UPLOAD_BYTES`, exported beside `UPLOAD_CONTENT_TYPE`); and `409 upload-failed` for a bundle that is not self-contained, throws on evaluation, carries no processor or no contracts, or carries contracts that do not match a source the node was STARTED with (`--deployments` or `INDEXING_SOURCE`), named against each other. A node whose source came from its processor module takes an upload carrying different contracts as a successor on its new stream, as a re-read after a filter change does.

  **The identity is the receiver's hash of the bytes** (ADR-0086), and the bytes are stored on the generation's row through the one registration path every Node generation takes (ADR-0092). The answer is the shared three-outcome report (`registered`, `unchanged`, `failed`) with `arrival: 'upload'`.

  `@etherfold/server`: `IndexerRegistryEntry` gains an optional `upload(bundle)`, forwarded by `indexerEntryOn`; a host without it answers `501 upload-not-held`.

  `etherfold`: `run` serves the route. `uploaderFor` builds the receiving arrival, and `arrivalQueue` is the one line a process's re-read and upload now share, so two arrivals never decide against one registry at once; `reconfigurerFor` takes that queue as an optional second argument.

- 56fda62: A REBUILD IN PROGRESS is never an empty answer: it is VISIBLE on `/status`, and a read that would otherwise lie REFUSES.

  "Nothing here yet" and "this is still being built" must not arrive in the same shape — the same absence-versus-contradiction discipline the reorg model and `SuspectedTruncationError` already keep. Two surfaces, no new endpoint, and no new top-level field.

  **`/status` grows the GENERATION DIMENSION inside the `cursor` envelope, exactly where ADR-0047 reserved room for it.** A host's reporter now hands over the envelope's TWO SLOTS explicitly (`StatusReport`): `value`, where the generation that answers reads has got to, and `generations`, one entry per generation the host holds.

  ```
  GET /status
  {"healthy": true, "cursor": {
    "reported": true,
    "value": {"lastFromBlock": 4200, "lastToBlock": 4242, "latestBlock": 4250, "unconfirmedBlocks": 3},
    "generations": [
      {"generation": "9f…", "canonical": true,  "follows": false, "value": {"lastToBlock": 4242, …}},
      {"generation": "3c…", "canonical": false, "follows": true,  "value": {"lastToBlock": 1200, …}}
    ]}}
  ```

  - **An entry is `{generation, canonical, follows, value?}` and the server fixes every field but the last.** `generation` is the same OPAQUE digest the feed advertises (compared, matched against the admin listing, never parsed); `follows` is the established word for a generation advanced by a REBUILD over the stored stream rather than by the wire (ADR-0044), so `value` on such an entry IS how far its rebuild has got — its own sync cursor, which is the rebuild's only durable checkpoint (ADR-0056). Fixing the shape is also what finally makes the SIZE bound structural: the only free-form part left is `value`, which owes exactly what the top-level `value` owes.
  - **`reported` keeps its exact meaning — is there a CURSOR — and `generations` sits beside it on both branches.** A FIRST BUILD is what makes that load-bearing: it holds a generation and has folded nothing, so it has generations to report and no cursor, and folding the two together would throw away the half that says what is being built. A generation whose cursor cannot be read yet is reported with NO `value` rather than dropped from the listing or zeroed (a zero reads as "synced to block 0").
  - **A host that injects no reporter still carries no `cursor` field at all**, and a reporter that throws, rejects, returns nothing or hands over something unserialisable still degrades the whole envelope to `{reported: false, reason}` without failing the request or changing `healthy`.

  **BREAKING for a host that injects a reporter**: `getCursorReport` now returns `{value, generations?}` instead of the report itself, so `() => readCursorReport(store)` becomes `() => ({value: await readCursorReport(store)})` — or, on this repo's CLI, `readStatusReport({folds, canonical})`. The two slots are named explicitly rather than sniffed for, because `value` is reported VERBATIM and a host is free to put a key called `generations` inside it; inspecting the reported value to decide which shape it was is precisely the parsing ADR-0047 forbids.

  **A READ against a named indexer with NO CANONICAL GENERATION is REFUSED with `503 no-canonical-generation`, never answered as an empty page (ADR-0058).** Both feed views resolve the pointer through ONE place below the routes (`resolveCanonicalGeneration`), so there is one answer to "which generation answers this read" and one refusal when none does — and a surface added later (a read tier answering over a database written elsewhere) inherits it rather than having to remember it.

  ```
  GET /alpha/feed
  503 {"success": false, "error": "no-canonical-generation", "indexer": "alpha", "building": ["3c…"], "message": "…"}
  ```

  - **Why it cannot be a `200`**: a read against a name whose pointer names nothing finds no rows and would answer an empty page with `hasMore: false` — byte-identical to "you are caught up". That is ADR-0015's rule on the read side: a consumer holding an unresolvable address is TOLD, never served an answer it cannot tell apart from a true one.
  - **Why `503`**: nothing about the request is wrong (not the `400` family), the name resolved (not the `404`), and the host CAN serve feeds (not the `501` a host with no registry answers). What is true is that this indexer cannot answer YET, and a caller that retries once a generation is canonical will be served.
  - **What it does NOT refuse** is a canonical generation that has folded little or nothing. The question is WHICH generation answers and never how far it has got; a rebuilding generation is never the one answering, because the pointer moves at the END of a rebuild.
  - `IndexerRegistryEntry.canonicalGeneration()` may therefore answer `undefined`, and the admin route REPORTS that state (`canonical` absent, the generations still listed) rather than refusing it — which is the right way round: a read served from nothing is a wrong answer, while "nothing answers reads yet, and here is what is registered" is what an operator opened that route to see.

  **`readStatusReport` (`etherfold`)** is the reporter the folding commands now inject: one cursor read per generation, nothing computed on demand, and the canonical generation's answer reused as the top-level `value`. `run` and `index` hold ONE fold and report it as one generation, so the shape of `/status` does not depend on how many a deployment happens to hold; `readCursorReport` is unchanged and still summarises one store.

- d8ce920: **A remote client can be TOLD the state moved: `GET /{indexer}/state-moved`, server-sent events, carrying the same value a browser tab is handed over its port** (ADR-0083, the third transport).

  An app reading from a hosted indexer now runs the notification handler an app indexing in its own browser runs, unchanged. What crosses is `@etherfold/core`'s `StateMoved` serialised as JSON and otherwise untouched (`event: state-moved`), so "one notification model across every transport" is a deployment choice rather than a second semantics: token unchanged, invalidate narrowly using `entities`; token changed, invalidate everything.

  **Sync progress rides the same stream** (`event: progress`, `StateMovedProgress`), because a reader cannot compute it -- the sync cursor is opaque behind the storage seam (ADR-0027) -- and a second mechanism would be two failure modes for one question. It carries `lastToBlock`, `latestBlock` and `blocksBehindTip`, which is the vocabulary a tab already binds to a progress bar, read from the stream's own coverage claim and not from anybody's cursor. A `progress` frame is sent ON CONNECT and again whenever the figures move; a `state-moved` frame is never replayed, which is the same split ADR-0082 already makes on a tab's port (progress is a STATE and answers a late joiner, a notification is a thing that HAPPENED and does not).

  **A connecting client is told the position and the coherence token at once**, which is how a remote reader converges: it has no store to re-read and the query layer is deferred, so it compares the token it holds against the one in force and knows immediately whether it is stale. `ReceivingIndexer.coherenceNow()` / `Indexer.coherenceNow()` are the new reads that answer it (opaque, compared, never parsed; they rotate nothing and publish nothing), forwarded onto a server host through `IndexerRegistryEntry.coherenceNow`, paired with `onStateMoved`.

  **The server holds nothing per client**: one handler reference per open stream and no client identity at all, nothing buffered, nothing retried, nothing replayed. A disconnect detaches. There is deliberately NO heartbeat: an interval invented here is the polling interval the signal exists to replace, and a dropped idle stream costs a reconnect that is answered at once with the position and the token.

  **It REFUSES where it cannot be served, rather than accepting a connection nothing will ever write to.** Two `501`s: `state-moved-unsupported-runtime` when the host has not declared `ServerOptions.holdsStreamsAcrossRequests` (new, absent means no), and `state-moved-not-published` when the name resolves to a host holding a bare receiver and no container. The condition is a capability the HOST declares and never a runtime this package detects, because it names no runtime by test -- and the failure it prevents is exactly the invisible one: a subscriber registry that compiles, passes on Node and silently never fires on a Worker, which a reader cannot tell apart from a quiet chain.

  **If you host the server on Node** (`@etherfold/platform-nodejs`), the capability is now declared for you and `etherfold index` serves the stream. **If you host it on Cloudflare Workers**, it is deliberately not declared and the endpoint refuses: an I/O object created in one request handler is unreachable from another, so an ingest POST could not write into it. The remedy is a Durable Object, which belongs to whoever adds the subscription adapter.

  No GraphQL runtime, schema or subscription is added, and none is needed: the signal is the primitive, a subscription is a derivable adapter over it, and the producer is transport-agnostic -- a second transport subscribes at `IndexerRegistryEntry.onStateMoved` with no change to the code that publishes.

- af6a85a: **A revert on a Node deployment now RESUMES folding** (ADR-0092). Moving the canonical pointer onto a generation this process holds no fold for (the ordinary revert, on a process redeployed with the new processor alone) instantiates that generation from the bundle stored on its registry row, and it advances again instead of answering reads frozen at a known-good point.

  `@etherfold/core`:
  - `ReceivingIndexerOptions.instantiateGeneration(id, bundle)` is the host's way of turning stored bytes into a fold, injected because the loader lives in `@etherfold/utils`. It returns what `add` is handed, minus the bundle. The container calls it at a POINTER MOVE onto a generation it does not fold, and never at `open`. The identity it returns is checked against the generation's.
  - `GenerationInstantiationError`: an instantiation that fails because the stored CODE is broken (no stored bundle, the host refused the bytes, they hash to another identity, or the fold's factories throw) REFUSES the move. The pointer stays where it was and the generation that answered reads still folds.
  - A target on a stream this container does not fetch (a revert across a filter change) is NOT refused: the pointer moves, nothing folds it, and an error is logged saying it answers reads and does not advance. The generation moved away from keeps folding, so the fetched stream keeps a fold. This is the freeze a filter change always was.
  - The generation moved away from by a move that is not a promotion (a revert) stops being folded by this process once the new canonical generation is folded here. It stays registered, keeps its state and its bundle, and a move back onto it instantiates it again.
  - A container given no `instantiateGeneration` still moves the pointer onto a generation it cannot fold, and now logs an error saying nothing folds what answers reads.

  `@etherfold/server`: `POST /{indexer}/admin/canonical-generation` answers `409 generation-cannot-fold` when the target cannot be instantiated, naming why, with the deployment unchanged.

  `etherfold`: every folding command supplies `instantiateGeneration`, loading the stored bytes with `loadProcessorArtifact` and assembling the fold with the same `foldPartsFor` a `--processor` bundle goes through, so the resumed generation folds into the namespace it answered reads from.

- 72297c8: **`etherfold run` may be started with NO processor and NO source, and then it waits for its first upload** (ADR-0093). Stand a node up once, and deploy to it afterwards with `etherfold upload`.

  ```sh
  ADMIN_TOKEN=… etherfold run --store sqlite --db file:./etherfold.db -n https://rpc.example
  ADMIN_TOKEN=… etherfold upload ./dist/processor.bundle.js --to http://indexer:2000 --indexer default
  ```

  - **With a canonical generation in its registry**, the node instantiates it from its stored bundle and folds the contracts THAT bundle carries.
  - **With none**, it serves, fetches nothing, answers reads with the existing `503 no-canonical-generation`, and `/status` says it is waiting: `cursor.waiting: {for: 'processor', message}`.
  - **With a canonical generation it cannot instantiate**, it starts anyway, serves that generation frozen (the reason is on `/status`), and fetches nothing.
  - **The first upload it registers names what it fetches** and makes it index. Later uploads are never refused for carrying different contracts: nothing the operator configured is there to match.
  - **It is a MODE, not a default.** Only the pair may be absent: a source (`--deployments` or `INDEXING_SOURCE`) with no processor is refused, naming both ways out, and `build`, `index`, `fetch` and `serve` require exactly what they did. A re-read on such a node answers `failed`, because there is no `--processor` path to re-read.

  `etherfold`: `RunConfig.processor` is `string | undefined`, and `OWNERSHIP.run.processor` is `optional`. `PreparedIndexing` gains `waiting()`, and on a waiting node its `host` and `source` (and `processor`, `store`, `streamWriter` until something folds) are refused rather than answered with a placeholder. The same goes for `RunningIndexer`, whose fields are now read on each access. New exports: `openWaitingFolding`, `WaitingFoldingAssembly` and `WAITING_POLL_MS`. `foldingStatusReport` takes an optional third argument, the waiting report. `UploadContext` takes an optional `foldParts`.

  `@etherfold/core`: `ReceivingIndexerOptions.generation` and `.source` are optional (absent together for a container opened with nothing configured). `open` then registers nothing of its own and instantiates only the registry's canonical generation. New `ReceivingIndexer.fetchedSource`: the configured source, or the source the container's first fold carried, set once. `add` refuses a spec that names no source when the container has none. An instantiation that names its own `source` is frozen where that source is not the stream the deployment fetches.

  `@etherfold/server`: the `/status` cursor envelope gains `waiting` (`WaitingReport`, exported), present only while a host waits for a processor (ADR-0047's second 2026-09-26 amendment).

- b647fb8: **A generation is held by a durable named SLOT, and `canonical` is merely the first one** (ADR-0084). Registering a successor while one is already pending REPLACES it, and because the fact is a ROW rather than a memory, that holds ACROSS A RESTART -- so a deployment whose `version` is generated at build time stops accumulating one generation per deploy until a cap refuses it at start-up.

  The registry now holds THREE assignments instead of one:
  - **`canonical`** -- what answers every read. Unchanged: moving it is promotion, moving it back is revert.
  - **`successor`** -- the generation being built beside the incumbent, holding AT MOST ONE. Registering into an occupied `successor` replaces its occupant, whatever stream either sits on, and the replaced generation is dropped: its registry row, its state namespace (ADR-0053 makes that a `DROP`) and its stream where no registered generation is left folding it.
  - **`predecessor`** -- what a revert moves back to. ASSIGNED by the move that creates one, in the SAME commit as the pointer write, and never inferred -- because it cannot be inferred: with the pointer at C and a newer generation N, "N was never canonical" and "N was canonical and the pointer was reverted away from it" are the same rows.

  **A slot is an ASSIGNMENT and never part of `GenerationId`.** The same content under two slots stays ONE generation, one state namespace and one fold of one stream, which is why the slots sit beside the records rather than inside the identity. A generation NO slot names, and that is not canonical, is collectable; the operator verb that reclaims one is `a-generation-no-slot-names-is-reclaimed-on-request` and is not in this change.

  **This is a net DELETION of machinery.** `ReceivingIndexer`'s two in-memory sets are GONE rather than left beside the slot agreeing with it most of the time: `everCanonical` (which generations the pointer had named, as far as one process had seen) and `successorsAddedHere` (which generations this container had registered since it opened). What they approximated, a slot reads -- durably, for every process. Drop-on-promotion now applies to a move onto what `successor` names and to nothing else, which is strictly stronger in the direction ADR-0057 was worried about, since a restarted process no longer forgets and therefore no longer misreads a genuine promotion as a revert.

  **The caps are UNCHANGED** (`SERVER_GENERATION_CAPS` is still four generations and two streams, `BROWSER_GENERATION_CAPS` still two of each), a cap still REFUSES and never evicts, and this is deliberately not cap-pressure eviction: a replaced successor is dead the moment a newer one takes the slot, whether the registry has room or not. The drop is still DECLINED, and said out loud, while the replaced generation WRITES a stream another held fold follows (ADR-0044); it then names no slot, so it is collectable rather than forgotten. Every replacement is reported through `named-logs`, naming what went, what took its place and why it was safe.

  **API, `@etherfold/core`:** `GenerationRegistryState.canonical` becomes `GenerationRegistryState.slots`, and `GenerationRegistryWrite.canonical` becomes `GenerationRegistryWrite.slots`, where an absent slot name LEAVES that slot, `null` CLEARS it and an identity assigns it. `GenerationRegistry` gains `slots()` (every slot resolved against the records, in one read) and `create(id, {slot})`; `canonical()` is unchanged. New exports: `SLOT_NAMES`, `SlotName`, `GenerationSlots`, `SlottedGenerations`, `SlotAssignment` and `slotHolding`. A custom `GenerationRegistryPort` must carry the slots through; the three substrates in this repository do.

  **API, `@etherfold/server`:** the `_generation_pointer` table is RENAMED to `_generation_slots` and carries a column pair per slot (`GENERATION_SLOT_TABLE` replaces `GENERATION_POINTER_TABLE`), so the promotion shuffle stays one guarded write (ADR-0054). `HeldGenerations` gains `slots` beside its `canonical`. `SCHEMA_VERSION` stays 1 and NO migration is provided, deliberately: nothing is published and no database anywhere holds state this must preserve (`CONTEXT.md`), and `predecessor` could not be reconstructed for a registry that predates slots anyway -- the missing fact this change exists to supply is the one its own migration would need.

  **`@etherfold/browser`** carries the IndexedDB substrate's half: one small record per slot beside the entries (`['generation', <name>, 'successor']`), outside the entry key range. The chain-facing `Indexer` is deliberately UNCHANGED and still keeps its in-memory `everCanonical` flag; porting slots to it is `the-chain-facing-container-holds-its-generations-in-slots`. Promotion still arms from the in-memory candidate set; arming from the slot is `promotion-arms-from-the-slot-so-a-restart-can-finish-an-upgrade`.

  **`etherfold`** carries no code change: the behaviour is asserted at the seam it actually lives at, which is one container over a REAL database plus a SECOND CONTAINER opened over the same substrate to stand in for the restart (`packages/cli/test/aSuccessorLandsInADurableSlot.test.ts`). That file replaces `anAbandonedSuccessorIsDropped.test.ts`, whose last case asserted the residual this removes.

- 5258a04: A change now reaches a RUNNING deployment: `POST /{indexer}/admin/reconfigure` makes a process re-read its own configuration and register whatever generation that names, beside the incumbent, without a restart.

  **The trigger is an ENDPOINT, and whatever noticed the file changed stays OUTSIDE the process.** Everything downstream of "a successor exists" was already built and careful — a successor is registered beside the incumbent, nothing is discarded, the incumbent goes on answering every read, a follower is advanced by a bounded rebuild the host schedules, and the pointer moves on its own once it is level — but nothing INTRODUCED one: a generation was registered when a container OPENED, from configuration, so a changed processor reached a running `run` by stopping it and starting it again. This is the missing half. A file watcher inside the indexer would be development tooling by construction, which is what makes it tempting to gate behind a development flag and then need a second mechanism for production; one endpoint serves a dev watcher, a deploy hook and a CI step alike.

  **Its job is RE-READ, not receive.** A processor is code and cannot cross HTTP, so the route takes no body: the process re-resolves its configuration, re-imports the processor module and registers whatever generation that now names. The watcher owns WHEN and the process owns WHAT. It sits under the same `/{indexer}/admin/` segment as the pointer move and is guarded by the same `ADMIN_TOKEN`, which fails closed and is deliberately never the ingest credential, so handing a remote caller the ability to start a fold reuses the existing authorisation story instead of opening a second one.

  **It answers WHICH of three things it did**, because "I saved the file and nothing happened" otherwise has three indistinguishable causes. `registered` NAMES the generation it registered (`200`, both key fields plus the opaque digest a feed advertises it by, so the value it answers with is the value an operator matches or promotes). `unchanged` is a SUCCESS saying the configuration named the generation this deployment already holds (`200`, with the reason). `failed` refuses (`409`), names what went wrong, and promises the deployment is exactly as it was — a processor that does not compile is the NORMAL state between the two halves of one change, not an exception, so the whole re-read happens before anything is registered and the next build repairs it on the same running process.

  **`unchanged` is the answer an ordinary handler edit gets, and that is stated rather than papered over.** A generation is identified by the processor's DECLARED version hash — its `version` plus a hash of the entity declarations and the config — and never by the source text of its handlers: the code fingerprint is advisory and deliberately stays out of the identity, because a bundler re-emitting the same behaviour differently would otherwise invalidate every deployment's state. So editing a handler body alone names the generation already held, and the refusal says so and says to bump `version`.

  **The module cache is defeated by a cache-busting specifier**, which is what makes the whole thing work at all: `import()` returns the CACHED module for a path already imported, so a re-read without it observes every rebuild as no change. `etherfold` supplies the loader an importer that appends a unique query to the module's file URL. The cost is stated: every reload adds a module instance to the ESM registry and none are ever collected, which is nothing for a development loop and worth knowing for a long-lived process being triggered by a deploy hook.

  **New on `@etherfold/server`**: `IndexerRegistryEntry.reconfigure` (OPTIONAL — absent is a CAPABILITY statement answered with `501 reconfigure-not-held`, exactly as an absent pointer or an absent ingestion is, and independent of `generations`/`promote`, since a host may hold a registry with nothing to re-read from) and the `ReconfigureReport` type it answers with — named that, and not `ReconfigureOutcome`, because `@etherfold/core` already spends that name on the IN-PLACE verb's discard verdict, exactly as `@etherfold/browser`'s `HostReconfigure` already sidesteps it. `etherfold run` registers it; `build`, `index` and `serve` do not, and say so.

  **New on `etherfold`**: `reconfigurerFor` / `ReconfigureContext` (`src/reconfigure.ts`), `PreparedIndexing.reconfigure`, and `foldPartsFor` / `FoldParts` / `openIndexingSource` (`src/folding.ts`) — the fold assembly and the source resolution factored out of `openFolding` and `prepareIndexing` so that a re-read builds its successor the one way this deployment builds folds, rather than a second way that could drift.

- 9f693f3: Every processor arrival now names itself in the outcome it reports.

  `ReconfigureReport` (`@etherfold/core`) carries a REQUIRED `arrival` field on all three arms, typed `ReconfigureArrival = 're-read' | 'upload' | 'hot-update'`. The three outcomes (`registered`, `unchanged`, `failed`) are unchanged and stay three: the arrival sits BESIDE the outcome rather than becoming a fourth one, so a watcher still branches on one contract while a log can tell "the endpoint said unchanged" from "HMR handed us the same module". The values name what arrived, not the package that received it.
  - `POST /{indexer}/admin/reconfigure` (`@etherfold/server`, served by `etherfold run`'s re-read) answers `arrival: 're-read'` on all three outcomes, including the `409 reconfigure-failed` refusal and a host that threw.
  - `reconfigureFromHotUpdate` (`@etherfold/browser`) reports `arrival: 'hot-update'`.
  - `'upload'` is declared for the upload route (ADR-0085's amendment of 2026-09-22) and nothing produces it yet.

  Breaking for anything that constructs a `ReconfigureReport` itself: it must now state its arrival.

- ab779b0: Every deployment shape stores the emission stream it folded, not only the one behind an HTTP route.

  `appendEmissions` had exactly one call site, the HTTP ingest route, so `etherfold run` and `etherfold build` -- which fold through the direct in-process wire and touch no route -- produced databases whose `_emissions` table was EMPTY. That made the stored stream a fact about the TRANSPORT, exactly as the reorg counters were one task earlier (ADR-0050), and on worse ground: a `build` artifact is a publishable database later fed into another process, so without a stored stream a processor-logic change has to re-fetch the whole history from the node rather than re-fold what is already on disk, and both of ADR-0006's feed views were a split-shape-only surface.

  **The append is a port on the FOLD, supplied by whoever owns the store** (ADR-0052). `StreamBuilder.receive` hands each batch's emissions to an `EmissionAppender` once, whichever entrance the batch arrived through, and the ingest route is a CALLER of `receive` rather than the owner of a write -- so a receiver that both concludes a batch and serves the request that carried it stores it once, and `run`, `build` and `index` all store what they fold.

  **This write is NOT best-effort, and it is ordered BEFORE the fold.** A reorg count that cannot be persisted is a logged miscount; a stream that cannot be persisted is a HOLE -- a state that advanced past events the stream never received, which is silent, permanent, self-consistent and invisible to the gap check. So a store that cannot take the batch refuses the batch: nothing is processed, the cursor does not move, and the next cycle re-derives the same delta.
  - **`@etherfold/core`** gains `EmissionAppender` and `EmissionWrite`, plus `StreamBuilderOptions.appendEmissions`. Like `recordReorg` it is not hashed into the wire identity, and it is optional: a host that supplies none stores no stream, and folds identically. `IngestionOutcome.emissions` is unchanged and is still REPORTED, but a caller that stored it would now be storing a second copy.
  - **`@etherfold/server`** exports `emissionAppenderFor(db, indexer)`, which binds the append to a database and a named indexer. Its ingest route performs no durable write at all now: everything a batch costs happens inside `receive`, and the route decides who may call it and which status code each refusal is. A store failure is a `500` with `lastError` set, and the sender's own recovery is unaffected -- nothing was applied, so its next attempt meets the cursor it already had.
  - **`etherfold`** builds the appender in `buildProcessor`, beside the reorg recorder and against the same handle, so no folding command can store into a database it does not fold into. **`--indexer` becomes OPTIONAL on `run` and `build`, defaulting to `default`**, and stays REQUIRED and never defaulted on `fetch` and `index`. The never-defaulted rule protects the WIRE (a name a host was not built with must be a routing error, ADR-0036), and a combined process routes nothing: it needs a name only to KEY the stream it stores, which is `NOT NULL` on every emission row. `serve` still refuses the flag.

  **One behaviour change worth reading before upgrading:** `--no-auto-setup` against a database nobody has migrated now STOPS a fold rather than degrading it, because the fixed tables carry `_emissions` and a fold that cannot store what it folded must not advance past it. The cycle is retried and the deployment catches up when the schema arrives.

  `packages/cli/test/equivalence.test.ts` compares the stored streams of `run` and `fetch` plus `index` row for row and column for column, asserts the `build` artifact carries the same seven rows under the default name, drives a refused append and asserts it leaves no hole, and serves both feed views over a database a combined process folded. `packages/server/test/oneEmissionAppendSite.test.ts` scans the workspace and asserts there is no second site appending to that table.

- 793f3d6: EVERY FEED RESPONSE SAYS WHICH GENERATION ANSWERED IT.

  Both views over the stored emission stream (`GET /{indexer}/feed` and `GET /{indexer}/canonical`) now carry `generation` on every answer they give, pages and refusals alike, beside the `stream` they already carried.

  ```json
  {"success": true, "stream": "…", "generation": "<opaque>", "entries": [], "cursor": "<opaque>", "hasMore": false}
  ```

  **It exists for the one change no cursor check can catch.** A `seq` is a position in a STREAM, so a move to a generation over the SAME stream leaves every cursor valid, and a move to one on a DIFFERENT stream is already refused by the cursor's stream component. What is left is SAME LOGS, DIFFERENT FOLD: nothing in a cursor can see it, and a consumer reading state alongside the feed has to be told. The cursor is opaque, so a readable field beside it is the only thing a consumer can compare across polls.

  **The value is OPAQUE: compared, never parsed.** `generationDigestOf` (`@etherfold/core`) renders a `GenerationId` -- the stream digest plus the processor's version hash -- as one 128-bit hex digest, so what a generation is composed of can change without a consumer noticing. The registry keeps the two halves as separate fields because it KEYS on them; a value reported outward is not a key, and a consumer handed two named fields would read one of them.

  **A processor change costs a feed consumer nothing but the notice.** Its cursor stays valid, the delivered logs are byte-identical, and no generation column is added to the log table -- which is exactly what makes such a change free.

  **The platform ADVERTISES and does not DICTATE.** There is no rule about what a consumer does when the value moves: pausing, re-scanning and carrying on are all legitimate, and only the consumer knows whether its own actions can be taken back.

  **`LogIngestion` grows `generation`** (`@etherfold/core`), the `{stream, processor}` identity of the receiver, derived on every read rather than snapshotted: `getVersionHash()` covers a processor's configuration as well as its version, so a value captured at construction can stop being true. `StreamBuilder` supplies it; a host that implements the interface itself now supplies one too.

- 8bb063e: The server's FIXED tables move into the reserved `_` namespace: `Meta` becomes `_meta` and `EmissionStream` becomes `_emissions` (with its indexes `_emissions_canonical` and `_emissions_by_address_topic`). Nothing about what they CONTAIN changes: same columns, same keys, same two indexes, same semantics.

  It closes a silent collision. Entity tables are created as `CREATE TABLE IF NOT EXISTS "<entity.name>"`, and in every combined shape the store and the server share ONE database handle (`buildProcessor`), so a processor declaring an entity called `Meta` or `EmissionStream` issued that DDL against the SERVER's table: `IF NOT EXISTS` made it succeed silently, and the failure surfaced much later as a column error on a write, pointing nowhere near the declaration that caused it.

  The mechanism that closes it already existed, and the server's tables were simply outside it. `@etherfold/state-store` reserves the `_` prefix and refuses any entity inside it, and the store's own fixed tables already live there as `_blocks` and `_cursor`. Moving the server's two in makes the collision unreachable by CONSTRUCTION, with no new API, no dependency from the store to the server, and no widening of the entity legality rules. Parameterising the reserved set so a composing host declares its fixed names was considered and rejected: it grows optional API on the store for a guard that is off by default (a browser uses the store with no server at all) and relocates the discipline rather than removing it.

  The convention is now a GUARANTEE rather than a memory: a test scans `packages/server/src/schema/sql/db.sql` and fails if any table or index it creates does not begin with `_`, with a guard so an empty or unparsed scan cannot pass it. A fixed table added later without the prefix fails the gate instead of shipping a collision.

  There is NO migration and NO compatibility shim. The `schemaVersion` row lives in the table that was renamed, so a database migrated by an older build has no `_meta` and reports the schema as UNAPPLIED, which is the correct signal: those tables really did change. `SCHEMA_VERSION` therefore stays at `2` -- no database can hold a `_meta` row this build did not write.

  `EMISSION_STREAM_TABLE` still names the table for a host appending under a name it holds; its value is now `_emissions`. `@etherfold/state-store`'s reserved-identifier refusal is unchanged in behaviour, and its message and docstring now say the prefix means "not a user entity" rather than "the store's", since two packages place tables there. The CLI's reorg counters write to `_meta`.

- 56acbef: Every deployment shape counts the reorgs it concluded, not only the one behind an HTTP route.

  `etherfold run` reverted state on a reorg correctly and then reported `{absence: 0, contradiction: 0}` on `/status` for ever, because the counter was written by the HTTP ingest route and a combined process folds through the direct in-process wire and never touches it. `etherfold build` had no `Meta` table at all. So an operational counter was a fact about the TRANSPORT, and the shape the milestone calls the default was the one that could not report it. Nothing was mis-indexed: the fold was already correct in both shapes, and the equivalence suite proved it. What was missing was the observability, on the one `/status` field the two shapes did not agree about.

  **The count is taken where the reorg is CONCLUDED, and written by whoever OWNS the store** (ADR-0050). `StreamBuilder.receive` reports a concluded revert to a `ReorgRecorder` exactly once, whichever entrance the batch arrived through, and the deployment that opened the database supplies that recorder. The ingest route is a CALLER of `receive` now rather than the owner of a write, so a receiver that both concludes a revert and serves the request that carried it counts it once, and `run`, `build` and `index` all count.
  - **`@etherfold/core`** gains `ReorgRecorder`, `ReorgCounters`, `RecordedReorg` and the durable key names (`REORG_COUNTER_KEY`, `REORG_LAST_KEY`), plus `StreamBuilderOptions.recordReorg`. The keys live here because the writer and the reader are deliberately in different packages: a read tier owns no store and still has to answer "how many reverts does this database record". `recordReorg` is not hashed into the wire identity, since where a count goes is not something a sender asserts. `IngestionOutcome.reorg` is unchanged and is REPORTED rather than delegated: a caller that counted from it would count only on the shape it happens to be, and twice on the shape that is both.
  - **`@etherfold/server`** no longer exports `recordReorg` and writes no counters. It reads them (`readReorgCounters`) for `/status`, including on a read tier that folds nothing, and `ReorgCounters` is re-exported from core. Its dependency posture is unchanged: it still owns no store package.
  - **`@etherfold/platform-nodejs`** exports `ensureFixedSchema(db)`, the auto-setup step `startServer` already performed, so a process that binds no port can still create the fixed tables.
  - **`etherfold`** owns the one writer (`recordReorg`, `reorgRecorderFor`), built by `buildProcessor` against the handle the command folds into, so no folding command can count into a database it does not fold into. **`build` applies the fixed-table schema**, which it never did: it binds no port, so nothing else ever would, and a database it emits is a publishable ARTIFACT that must carry its provenance the moment it becomes an INPUT rather than an output.

  **A counter that cannot be persisted never takes down a fold or a request**, on any shape. That guarantee belonged to the route (`recordReorgSafely`); it lives in `StreamBuilder` now, so it is owed by every shape that counts.

  `packages/cli/test/equivalence.test.ts` drops the exception it carried and compares the `/status` counters between `run` and `fetch` plus `index` directly, through the reorg it already drives: the same counts, the same classification, the same block, and once each. `packages/core/test/oneReorgWriteSite.test.ts` scans the workspace and asserts there is no second site recording a reorg.

- ffe7c40: **Four defects that had been sitting in `work/notes/observations/` are fixed.**

  **An id VALUE containing U+0000 is refused instead of silently merging two rows.** `entityKey` joins the entity name and the id values with U+0000, and the memory and patch backends key rows on that string, so for `id: ['x', 'y']` the distinct keys `{x: 'a\0b', y: 'c'}` and `{x: 'a', y: 'b\0c'}` produced the SAME string: the second write overwrote the first and both reads answered with it. Reproduced before and after -- on `MemoryStateStore` the two writes were accepted and both reads returned `"second"`; they are now refused by name. The SQL backend kept them apart (separate columns) and IndexedDB did too (an array key), so the same processor meant different things per backend, which is the divergence the seam exists to prevent. Refused in `idValues`, beside the existing id-is-required refusal, rather than escaped: a length-prefixed join would change every key string for data that has never had this problem, to keep admitting a value no chain produces -- an id comes from decoded event args, where a string is an address, a hash or a decimal.

  **A `contractsData`-only processor module can resolve a source.** `resolveSource` fetched `eth_chainId` only inside the `contractsDataPerChain` branch, so a module exporting only `contractsData` -- the shape the docs describe as the fallback, and the one `--deployments` calls optional "where the processor module supplies its own contract data" -- always threw `no chainId found`, on the CLI and the server alike. It now asks for the id it needs, and only when it needs it: a module supplying no contract data at all still refuses without touching the chain. The test that had locked this in as "quirky, but preserved exactly" is replaced; it was not a quirk, it was a dead path.

  **An indexer-server can state a byte ceiling on an ingest batch, and refuse an oversized one with `413`.** A wire batch is bounded by block range and by event count, and neither is a bound in BYTES: the size of a decoded batch is not known until it is built, so an ABI with large `bytes` arguments defeats a count at any setting. A receiver read the whole body into memory before it could check anything about it and answered no `413`, so its limit was whatever its runtime died at. `ServerOptions.maxIngestBytes` is optional and has NO default, deliberately: only a host knows its own ceiling (a Worker has a request limit, a Node process does not), and nothing has measured what a decoded batch costs per log for a realistic ABI, so a number invented here would be a guess. When set, the declared `Content-Length` is checked before the body is buffered, with the actual size as a backstop for a chunked request. The WHOLE batch is refused and the limit is named, because ADR-0004 forbids delivering part of a range -- a short payload is read as an absence, concluded as a reorg, and reverts state -- so the sender lowers `toBlock` and re-sends from the same `fromBlock`. It is deliberately not a `409`, which means "re-send from THIS block" and would have the sender skip the range it never delivered.

  The remaining half of that last one is unchanged and still open: bounding a batch by bytes at the SENDER needs an estimate computed where the payload is built, next to the truncation guard that already lowers `toBlock`. What this adds is the receiving half, so the ceiling is stated rather than discovered.

- f5fb4d2: One named indexer receives logs for SEVERAL LIVE STREAMS at once, so a filter change can build a successor while the incumbent keeps being fed and keeps answering.

  A FILTER or CONFIG change makes a NEW STREAM, and therefore a new `{source, config}` on the wire. With one receiver per name a successor on one could not receive a single log: `assertContext` refused its batches with the `400` that is deliberately not resumable, so it starved while the incumbent went on being fed. The route now selects the INDEXER by its segment and the batch's own `{source, config}` selects WHICH receiver inside it.

  **`IndexerRegistryEntry` is now two questions rather than one field** (`@etherfold/server`). It was `{ingestion}`; it is now `liveIngestions(): Promise<readonly LogIngestion[]>` (one receiver per LIVE wire context, at most one per stream, since a stream is ONE address on the wire) and `canonicalGeneration(): Promise<GenerationId>` (which generation answers reads). Both are ASKED rather than read, because only the generation registry answers them honestly: a generation deleted elsewhere stops being live, and the canonical pointer moves, without a host being told.

  ```ts
  // a host holding one receiver, unchanged in behaviour
  getIndexer: indexerRegistry({alpha: myStreamBuilder}); // or singleContextEntry(myStreamBuilder)
  // a host holding generations: the container answers both questions itself
  getIndexer: (_c, name) => (name === 'alpha' ? myReceivingIndexer : undefined);
  ```

  **`POST /{indexer}/ingest/expected-from-block` answers `{success, contexts: [{context, expectedFromBlock}, ...]}`**, one entry per live context, and no longer a single top-level `{expectedFromBlock, context}` pair. This is a deliberate RESPONSE-SHAPE change and the widening of what the route already did: it returned its `context` beside the number precisely so a sender knew which receiver it had reached, and one pair could only ever have named one of several — silently. It is also what lets one fetcher host later run one fetch loop per context, which is not built here.

  **The ASK NAMES THE ASKER on the sending side.** `IngestionTarget.expectedFromBlock(context)` takes the `{source, config}` the sender pushes; `LogFetcher` passes its own, and `createHttpIngestion` finds its entry in the list. A list holding no entry for this sender is an `IngestionRefusedError` with code `context-mismatch` — non-retryable, raised before a single log is fetched, and the same fact as the `400` a foreign batch earns one round trip later (over HTTP this replaces the `WireContextMismatchError` the fetcher used to raise from the ask; both are fatal and neither is resumable). `createDirectIngestion` holds one receiver and ignores the argument.

  **The refusal families are unchanged.** `409` is still the ONE resumable refusal, an unknown name is still `404`, a host with no registry is still `501`, and a context no live receiver holds is still a `400 context-mismatch`. What changed is that its `expected` field is now an ARRAY naming EVERY live context rather than a single one — the same choice `GenerationCapReachedError` makes when it names every deletable generation instead of picking one.

  **A live context has a LIFETIME, and it is DERIVED FROM THE REGISTRY.** `ReceivingIndexer.add(spec)` builds a fold beside the ones already held — its own state, its own processor, its own receiver — and registers it, which is the moment its context becomes live; a cap refuses there, with nothing partial left behind. It stops being live when its generation is DELETED (and its stream reaped with it, if it was the last on it), and a batch for it is then the ordinary `400`. Deliberately NOT derived from the canonical pointer: a superseded generation is RETAINED under the caps, so "the successor became canonical" is not by itself a reason to stop feeding the old context, and what that rule should be stays a policy input rather than a rewrite of this routing.

  **A second receiver on a stream already held is REFUSED.** A batch carries `{source, config}` and nothing that could tell two folds over one stream apart, so the second would be reachable only by iteration order. Such a fold is a PROCESSOR-change successor, and ADR-0044 already says how it advances: it re-folds the stream the writer stores, rather than being fed the same batches twice. `ReceivedGenerationSpec` accordingly takes `source` (and now a per-fold `stream` config), which is the only way to say "a different stream".

  **Both feed views answer from the CANONICAL generation alone**, its stream and its fold read TOGETHER once per request, so a response can never pair one generation's stream with another's fold. A successor being fed under the same name is invisible to a consumer until the pointer moves; when it does, a cursor for the old stream meets the existing `400 stream-mismatch`, which is explicitly not a rewind.

  `sameWireContext` is exported from `@etherfold/core`, because the host that selects a receiver must apply the same comparison the receiver would apply to refuse it — a second copy could select a receiver that then refused the batch.

  `@etherfold/platform-nodejs` and `etherfold` carry no new behaviour: they pass the registry through, and each now builds the widened entry (one live context each) where it used to build `{ingestion}`.

- 20fecac: Optional PAIR-COMPACTION over the stored emission stream: a retracted entry reclaimed TOGETHER WITH its retraction, far below finality, OFF BY DEFAULT (ADR-0006). New exports: `compactEmissionPairs`, `resolvePairCompaction`, `COMPACTION_OFF`, `DEFAULT_MAX_PAIRS`, and the `PairCompactionSetting` / `PairCompaction` / `PairCompactionOptions` / `PairCompactionQuery` / `PairCompactionReport` types.

  ```ts
  import {compactEmissionPairs, resolvePairCompaction} from '@etherfold/server';

  // at startup, so a bad depth is a boot failure and not a 3am surprise
  resolvePairCompaction({blocks: 50_000}, {finality: 64});

  // on whatever cadence THIS host wants
  const report = await compactEmissionPairs(db, {
  	indexer: 'alpha',
  	stream: ingestion.streamDigest,
  	compaction: {blocks: 50_000},
  	finality: 64,
  	latestBlock: tip,
  });
  // {floor: tip - 50_000, pairsCompacted: 12, rowsDeleted: 24, scanned: 24, complete: true}
  ```

  **It is safe because it is ANSWER-PRESERVING for the canonical view by construction**, and that is asserted rather than claimed: it only ever removes rows that are already `alive = 0`, which that view already excludes, so `GET /{indexer}/canonical` returns a BYTE-IDENTICAL response over the same gate before and after a compaction. The only consumer that can observe it is one following the `seq` stream further behind than finality, which is already outside the window it may rely on. A from-genesis replay is unaffected too: an apply/retract pair has no net effect on a reducer whose revert is exact.

  **The depth is BLOCK NUMBERS and no other unit, with the finality depth as its FLOOR** (ADR-0019, the same rule retention lives under). `{blocks: N}` or `'off'`; a duration, a count or a bare number is refused naming the one unit there is, because time would compact on wall-clock progress rather than chain progress. A depth that would compact at or above `latestBlock - finality` is **REFUSED naming both numbers and never clamped** to the floor: inside that window a retraction can still arrive, and a silent correction would leave an operator believing something untrue about the deployment. A depth exactly AT the floor is legal, and compacts strictly below it.

  **Compaction is a call the HOST SCHEDULES** (ADR-0022), wired to no route and no timer: off-by-default is nobody calling it, not a flag this package reads. Appending never compacts, because the cost is proportional to what it drops and a browser tab, a backfilling CLI and a long-running server want three different cadences. **One call does bounded work**: it reads at most `maxPairs * 2` candidate rows and deletes at most `maxPairs` pairs, naming every row by its `seq` in statements chunked to 100 bound parameters (D1's cap), inside one batch. `complete` says whether the scan reached the end, so an amortised policy and a whole sweep are both expressible without the store inventing a cadence.

  **A pair goes together or not at all.** A pair is one dead application (`removed = 0, alive = 0`) and one retraction (`removed = 1`) of the same `(blockNumber, blockHash, logIndex)`; both `seq` values are named in one statement inside one batch, an unmatched row is left alone, and a LIVE row is never a candidate however old. `seq` is never renumbered: compaction leaves HOLES, which are legal by contract and which both feed cursors already tolerate.

- 11481a0: **A restart with a changed processor now FINISHES the upgrade, and a revert still survives one** (ADR-0084's last open consequence, amending ADR-0046). A generation registered at `open` could never be promoted -- not late, ever -- so a developer or a redeploy that restarted with different bytes got a successor that caught up and then sat there for ever, with nothing reported and no policy value that changed it. Three separate things caused that and all three are fixed; none of them alone moves the pointer.

  **1. Promotion arms from the SLOT, not from how a fold arrived.** `ReceivingIndexer` arms exactly what `successor` names, whether that generation arrived at `open` or through `POST /{indexer}/admin/reconfigure`. The gate that used to make the policy silent during `open` is GONE, and so is the reasoning's cost rather than the reasoning: `immediate` still cannot promote the fold a host was merely built with (that fold is what `canonical` names), and `on-catch-up` still cannot undo a revert recorded in a previous session (the generation a revert returned to is what `predecessor` names, and is armed under no policy value). The in-memory `candidates` set and the `opened` flag are DELETED rather than left agreeing with the slot, and `movePointer` loses the held-fold argument it only needed in order to disarm one.

  **2. A generation's position is READ BY NAMESPACE, with no engine.** The trigger compares the successor against the cursor the canonical generation has, and it could not be EVALUATED in the restart shape at all: a redeployed process holds exactly one fold, the new one, and the previous processor's code is not in the build, so a fold for the incumbent is unbuildable by construction. The read now follows the rule the rest of this runtime already follows -- a generation ANSWERS from a table namespace with no engine (ADR-0053), so it can be MEASURED the same way. Nothing retains, re-imports or reconstructs past processor code; the comparison needs one number and the number is a row.

  **3. `etherfold run` calls the settle unconditionally.** It gated its bounded rebuild on holding a FOLLOWER, and a successor registered at `open` is not one -- it is fed by the wire -- so on a restarted deployment the trigger was not merely blocked, it was never reached. The gate asked whether anything is being REBUILT when the question is whether anything might be PROMOTED. What it costs when there is nothing to do is a few registry reads in the gap the loop already waits, which is the bargain the scheduled prune beside it already makes. It decides nothing about `index`, which has no drive loop at all.

  **API, `@etherfold/core`:** `GenerationRegistryPort` gains `readStateCursor(id)`, the symmetric sibling of `dropState` and injected for the same stated reason -- a generation's state is a table namespace named above the registry, so whoever named the tables is the one who can address it. It answers `lastToBlock` as a NUMBER (the cursor itself is an opaque string behind the storage seam, and its codec lives above that seam) and `undefined` for NOT READABLE, which must never be reported as `0` or "has folded nothing" would read as "level at block 0". `GenerationRegistry` forwards it under the same name. A custom port must supply it; `createMemoryGenerationRegistryPort` takes it as an option beside `dropState` and answers `undefined` without one.

  **API, `@etherfold/server`:** `SQLGenerationRegistryOptions` gains `readStateCursor`, optional exactly as `dropState` is and supplied by the host that FOLDS. **`@etherfold/browser`** carries the same option on its IndexedDB port; it is optional there and nothing on that runtime asks for it, because a tab runs the chain-facing container, whose trigger reads the cursor each held engine publishes.

  **`@etherfold/state-store-sqlite`** carries a README line and no code change: `readCursor` under a generation's namespace is what a host wires into `readStateCursor`, exactly as `drop()` is what it wires into `dropState`, and the README already documented one half of that pair.

  **A fold added with its OWN source now has its cursor read with the pair it ACTUALLY folded under** (folded in from the cancelled `a-folds-cursor-is-read-with-the-source-it-folded`). The read this replaced passed the CONTAINER's source with the FOLD's stream config, which is a pair no fold necessarily ran under. It fixes nothing observable today and is a CONTRACT correction rather than a bug fix: neither implementation of `EventProcessor.load` uses `source` to choose a cursor, so the defect was latent. It is gone structurally rather than by a fix, because the new read is addressed by the generation identity, and that identity IS the pair.

  **`etherfold`** supplies the new seam from `openFolding` (the same `stateFor` that supplies `dropState`, built UNCLAIMED so reading a position never takes the writer claim from the fold that is writing it) and drops the follower gate described above. The end-to-end claim is asserted where it lives: a deployment stood up the way the CLI tests stand one up, STOPPED, and re-run over the same libSQL handle with an edited bundle, driven until the pointer moves -- plus the revert case driven through a restart, under the default and under `immediate` (`packages/cli/test/aRestartFinishesTheUpgrade.test.ts`).

- 2048aa1: The COMBINED `etherfold run` serves the named indexer it folds, and refuses ingestion because it SAYS it accepts none.

  `run` answered `/status` and nothing else. Every data route is namespaced (`/{indexer}/...`) and resolves through one shared lookup, that lookup answers `501` on a host that supplies no registry of named indexers, and `run` supplied none -- so the FEED, the CANONICAL view, the STATE-MOVED signal and the operator's own promote/revert route were all dark on the shape `CONTEXT.md` calls the milestone. That was never decided. What `run` deliberately withholds is INGESTION (it fetches the chain for itself, so a remote sender pushing into it would be a second writer nobody asked for), and that argument covers the write path and says nothing about reads: they went dark as a SIDE EFFECT, because registration was ALL OR NOTHING.

  **`IndexerRegistryEntry.liveIngestions` is now OPTIONAL, and its ABSENCE states that a name accepts no ingestion** (`@etherfold/server`). It is a CAPABILITY statement, exactly as an absent `generations` / `promote` / `onStateMoved` is, and the ingest routes answer it with **`501 ingestion-not-accepted`** -- distinct from `501 ingestion-not-configured` (this host has no registry at all) and from `404 unknown-indexer` (a tenant it was not built with), so an operator can tell the three apart. It is decided BEFORE the body is read, since no payload could change it, and it is PER ENTRY, so a host may accept pushes for one name and refuse them for another.

  **ABSENT is deliberately not an EMPTY list.** `[]` means "no live wire contexts right now" -- every generation deleted, its streams reaped -- which is a legitimate transient state on a host that DOES accept ingestion, and which still answers exactly what it always did (`400 context-mismatch` naming the empty `expected`, and an empty `contexts` list from the cursor question). Expressing a permanent refusal that way would make the two indistinguishable to a sender and would have the route accept a batch it silently dropped. `indexerEntryOn` forwards `liveIngestions` only where what it was handed answers it, as it already does for the other optional questions.

  **`etherfold run` registers the one name it folds under, READ-ONLY.** Every row of its stored stream and its generation registry is already keyed on that name (`--indexer` / `INDEXER_NAME`, defaulting to `default`), so `/{indexer}/feed`, `/{indexer}/canonical`, `/{indexer}/state-moved` and `/{indexer}/admin/canonical-generation` now answer over the database that process is writing -- the same read surface a split deployment has -- while a push answers `501 ingestion-not-accepted` with a valid `INGEST_TOKEN` presented, and a name it was not started with answers `404`. The refusal rests on the declared capability and never on a credential being unset, which is a door an operator opens by setting a variable for an unrelated reason.

  **`etherfold index` is untouched**, and so is every host that accepts ingestion: `index` registers exactly as it did, and no existing refusal changes shape. ADR-0057's note that "`run` registers no named indexer at all, so every namespaced route stays `501` there" is amended in place: the reason `run` refuses PUSHES is unchanged, and the operator's pointer surface now answers on every shape that HOLDS generations rather than only on the one fed over HTTP.

- 08d39d8: `/status` REPORTS THE CURSOR, through a reporter a host injects beside its database.

  **`ServerOptions.getCursorReport` (`@etherfold/server`)** — optional, injected exactly like `getIngestion` and for the same reason: only the process that OWNS the store can read a cursor, and this package has no store dependency at all. It may be async, because reading a cursor is a store read rather than a handle a host already holds. A host with no store (the Cloudflare Worker host is one) injects none, and its `/status` carries no `cursor` field rather than an invented one.

  **`GET /status` gains `cursor`** — an OBJECT, never a bare value (ADR-0047): `{reported: true, value}` carrying whatever the reporter returned, unparsed and uninterpreted, or `{reported: false, reason}`. The server owns the envelope and the host owns the contents, because the sync cursor is an opaque string behind the storage seam and only the processor knows what one means (ADR-0027). It is an object so the GENERATION dimension can grow INSIDE it later — an indexer already holds several generations and reports progress per generation, the server does not hold them yet, so a later host adds a key beside `value` instead of re-typing a field clients already read.
  - **A reporter owes the server a SMALL, JSON-serialisable summary and never the store's raw serialized cursor**, which is a `LastSync` carrying an unconfirmed window of decoded events. The constraint is stated on the option because `/status` reports verbatim: the server cannot bound what it does not parse. The reporter's return type is JSON-shaped, so a `bigint` does not compile.
  - **A reporter cannot take `/status` down.** Throwing, rejecting, having nothing to report, or handing over something that cannot be serialised all degrade to `reported: false` with a reason; none of them fails the request or changes `healthy`, exactly as the reorg counters already degrade in that route. The serialisability probe is deliberate: an unserialisable report would otherwise throw inside `c.json`, where nothing can degrade it, and answer `500` on the page an operator watches while something is wrong.

  Nothing in this change wires a real store to a real server: the processes that own one are the CLI's commands, which arrive with `one-command-runs-the-whole-pipeline`.

- 1ed2b80: **`/status` now says which generation answers reads, where it stands, and whether it folds here, even when this process holds no fold for it** (ADR-0047's 2026-09-26 amendment).

  A Node deployment can serve a canonical generation that nothing in the process folds: its stored code could not be built at `open`, a revert crossed a filter change, or the host injects no `instantiateGeneration` (ADR-0092). The admin listing already reported that as `folding: frozen` with a reason; `/status` said nothing, so a frozen deployment looked like a stalled one or a quiet chain.
  - `@etherfold/server`: the `/status` cursor envelope carries a new optional `canonical` report beside `value` and `generations` (`CanonicalReport` on the reporter side, `ReportedCanonical` on the response): the generation's digest, `folding` (`held` / `instantiable` / `frozen`) with `frozen: {reason, message}` where frozen, typed from `@etherfold/core`'s `GenerationFolding`, and its `value`. Additive: nothing existing is removed or renamed, and `generations` is still one entry per fold the host HOLDS.
  - `@etherfold/core`: `ReceivingIndexer.foldingOf(generation)` answers `folding()`'s question for ONE generation, by the same derivation, so a reporter asking about the canonical generation reads one stored bundle rather than every one.
  - `etherfold` (CLI): `run` and `index` fill the canonical report. Where nothing here folds the canonical generation, its position is read from its own namespace through an UNCLAIMED store with no engine, and becomes the top-level `value` too, which is what that field always meant. `foldingStatusReport` takes the new `stateOf` reader as its second argument (`FoldingAssembly.stateOf`), and `readStatusReport` takes optional `canonicalFolding` and `canonicalState`.

- 114879f: **`ReplaySource.readChunk` returns a VERDICT, and `RebuildReport` says WHY a chunk stopped** (ADR-0070). This finishes ADR-0069, which corrected `ExistingStream.fetchFrom` and missed its bounded sibling reading the same `_emissions` rows.

  ```ts
  type ReplayRead<ABI> =
  	| ({status: 'chunk'} & ReplayChunk<ABI>)
  	| {status: 'absent'}
  	| {status: 'does-not-reach-back'; startBlock: number}
  	| {status: 'inconsistent'; reason: string};
  ```

  `readChunk` returned `undefined` both for "nothing has ever been stored here" and for "a perfectly good stream that starts ABOVE where this fold resumes". The first is transient -- the writer may append. The second recurs on every call for ever, because the resume point comes from the fold's own durable checkpoint, and a **seeded** stream is the shape that produces it. Collapsed, a host could only keep polling: `origin.level` stayed false, so the follower never inherited a vacant write duty and never promoted, while burning a scheduled invocation per cycle and reporting it as an ordinary "not finished yet".

  `RebuildReport.absent` is **replaced** by `stopped: RebuildStop` (`stream-consumed` / `budget` / `nothing-stored` / `does-not-reach-back` / `undecodable` / `inconsistent`). `complete` now answers one question, as `PruneReport.complete` does. Three stop reasons cannot be fixed by retrying, and **`retryCanAdvance(stopped)`** is the exported derivation that says which -- previously the only discriminator was an undocumented `toBlock === undefined && !absent`.

  **If you implement `ReplaySource`:** return the verdict. `inconsistent` has no in-repo producer and exists so a third-party store has somewhere to report damage.

  **If you schedule `rebuildMore`:** loop while `!report.complete && retryCanAdvance(report.stopped)`. Both halves matter -- `complete === false` alone spins for ever on three of the six reasons, and `retryCanAdvance` alone never stops, since it is true once the stream is consumed too.

- a6963b4: The canonical pointer moves BACK: an operator undoes a bad upgrade with one small write, and the previous generation answers exactly as before, with no re-index and no re-fetch.

  **`POST /{indexer}/admin/canonical-generation` (`@etherfold/server`) is the operator's affordance** (ADR-0057), guarded by a NEW `ADMIN_TOKEN` that FAILS CLOSED when unset. Forwards it promotes, BACKWARDS it reverts, and there is deliberately no second verb for the second direction: it is one record write.

  ```
  POST /alpha/admin/canonical-generation      Authorization: Bearer $ADMIN_TOKEN
  {"stream": "<stream digest>", "processor": "<version hash>"}
  -> 200 {"previous": {...}, "canonical": {"stream", "processor", "digest"}}
  ```

  `GET` on the same path is how an operator learns what there is to point AT: which generation answers reads now, and every generation this name holds, each with the OPAQUE `digest` a feed response advertises it by (compared, never parsed), so the advertised value is matched against the listing rather than taken apart.

  **It is an HTTP route because that is the only affordance every deployment shape has.** A Cloudflare Worker is reachable only over HTTP, so a flag on a command could never serve one, and the command set is pinned at five verbs. The CLI inherits the route by hosting the same app.

  **`ADMIN_TOKEN` is a SECOND credential and deliberately not `INGEST_TOKEN`.** That one is handed to a log shipper and guards the WRITE path; letting it also decide which generation answers reads would give a fetcher control-plane authority. The two guards now share ONE constant-time comparison (`api/auth.ts`), so "is a token accepted" has one answer rather than two that drift. `POST /admin/setup` is untouched and stays unauthenticated.

  **`ReceivingIndexer.promote` no longer requires this host to hold a FOLD for the target** (`@etherfold/core`). Reads on this runtime resolve the pointer to a table NAMESPACE (ADR-0053), so the generation reverted to answers with no engine at all -- which is the ORDINARY case, since a host redeployed with the new processor holds only the new fold. Requiring one would have meant a revert could only be performed by a process first rebuilt with the OLD processor, which is the re-index the design exists to remove. The refusal is now the registry's `UnknownGenerationError` (surfaced as `400 unknown-generation`, naming every generation the name holds) instead of a container-level "holds no fold" error.

  **A BACKWARDS move drops NOTHING, under any promotion config.** `ReceivingIndexer` now tracks whether the pointer has EVER named a held fold -- the chain-facing container's `everCanonical` flag, as a set -- and drop-on-promotion applies only to a FORWARD move: a revert supersedes nothing, and dropping what it moved away from would delete the very generation a second move forward wants (ADR-0046).

  **`IndexerRegistryEntry` gains two OPTIONAL questions**, `generations()` and `promote(id)`, which `ReceivingIndexer` already answers and `indexerEntryOn` forwards. A host holding one fold and no registry (`singleContextEntry`) answers `501 generations-not-held` on the admin surface: a capability that deployment lacks, not a route that is missing.

- 6c321a1: `GET /{indexer}/canonical` serves the CANONICAL view over the stored emission stream: live entries only, ordered by `(blockNumber, logIndex)`, at or below a block gate the CALLER supplies. The second of ADR-0006's two views, and the one for a consumer that never wants to hear the word reorg, so its entire sync state is one advancing position.

  ```
  GET /alpha/canonical?gate=4200000&limit=100
  {"success": true, "stream": "0x…", "entries": [{"blockNumber": 101, "blockHash": "0x…", "logIndex": 0, …}], "cursor": "<opaque>", "hasMore": true}
  ```

  An entry here carries **no `removed` field at all** (new `CanonicalEntry` type, exported beside `FeedEntry`). A flag that is false on every entry a view can ever serve is an invitation to write `if (entry.removed)` handling that can never fire, which is exactly the reorg handling this view exists to remove.

  **`gate` is REQUIRED and is never defaulted** (`400 invalid-gate` when absent or malformed). A consumer that only wants settled data passes a low gate and one that wants the tip passes a high one (ADR-0007's two lanes); how deep a consumer trusts the chain is the consumer's decision, and this system deliberately knows nothing else about a consumer (ADR-0005). Every candidate default is wrong for somebody and none of them says so.

  **Because it hides reorgs, it owes the compensating guarantee.** The cursor carries the block HASH the consumer last saw and the server validates it on every request. A cursor whose block is no longer canonical is answered with a REWIND and never a page:

  ```
  409 {"success": false, "error": "rewind-required", "stream": "0x…", "forkBlock": 103, "rewindCursor": "<opaque>", "message": "…"}
  ```

  `forkBlock` is F, the lowest block the consumer must read again, and it is the one thing no cursor can say for it: it must also roll its own derived state back to before F. `rewindCursor` is a cursor at F meant to be PRESENTED next, and it is named to say so, unlike the stream mismatch's `startCursor`, which is a place to BEGIN a new subscription and a decision a human takes. Continuing from the consumer's own position instead would serve the new branch from `(blockNumber, logIndex)` onward and silently skip the replacement blocks BELOW it, which is exactly the events it never received. That is also why it is a non-2xx rather than a `200` carrying an instruction: a consumer that ignores a field it does not know would read that as "caught up".

  It is a `409` and not a `400` deliberately. ADR-0004 already makes `409` the one RESUMABLE refusal in this system ("your position is not where mine is, carry on from here") and this is that same sentence spoken to a consumer; every other cursor refusal on this surface stays a `400`, because no amount of re-presenting the same cursor makes any of them right.

  **One hash check is provably enough**, because a reorg invalidates a contiguous suffix: if the block at the cursor is still canonical then the whole prefix behind it is too. Nothing walks back over the window. The fork block is the lowest block the stream has retracted anything at SINCE the cursor was minted, so a second, deeper reorg moves the answer DOWN rather than stranding a consumer at the first fork.

  **ONE cursor codec across both views.** The canonical view adds its block hash and its mark to the shared opaque envelope rather than minting a second encoding; two encoders would be two refusal paths that drift. The view is carried inside the envelope and validated, so presenting one view's cursor at the other is a `400 view-mismatch` and never a position read in the wrong space. `limit`, the `indexer-mismatch` / `stream-mismatch` / `invalid-cursor` refusals, the `501` / `404` registry answers and the public-read stance are all the feed's, unchanged.

  New exports: the `CanonicalEntry` type. The cursor codec is still deliberately not exported.

- 2c62a30: The five CLI commands hold GENERATIONS exactly as a deployed server does, so what a developer tests locally is what deploys -- and `build` holds exactly ONE.

  `run`, `build` and `index` used to fold through a bare `StreamBuilder` over one un-namespaced store, which meant a changed context reached `processor.clear()`: the state the deployment answered from was DISCARDED and it served progressively less until it had caught up. All three now assemble a `ReceivingIndexer` (`@etherfold/core`) in `packages/cli/src/folding.ts`, which is where the CLI supplies the three things that container deliberately cannot have, because it knows no database: the registry substrate (rows in `_generations` / `_generation_pointer`, ADR-0054), the per-generation TABLE NAMESPACE its state folds into (ADR-0053), and the stored stream's two ends (the appender that stores what a fold concluded and the replay source a successor re-folds it from).

  **What differs between the commands is EXECUTION, and nothing else.**
  - **`run`** may ADD a generation and PROMOTE one, because it is a long-running host: `RunningIndexer.container` is the container it holds, a fold added beside the live one is a FOLLOWER (ADR-0044), and `run` advances it by one bounded chunk in the gap its fetch loop already waits between cycles (ADR-0022). The pointer moves once, when the successor is level. It still registers no named indexer, so its ingest, feed and admin routes still answer `501`.
  - **`build`** creates one generation and exits: it never adds a second, never promotes, and run twice over the same inputs it RESOLVES the same generation rather than registering another. That is the same model at N=1, and it is what makes a `build` artifact indistinguishable from a `run` database on the generation axis -- the axis a reader of the artifact resolves through.
  - **`index`** folds through the same container, so a batch naming a fold it has not seen creates a SUCCESSOR instead of clearing anything. Its name now resolves to a container rather than a bare receiver, so `GET`/`POST /{indexer}/admin/canonical-generation` (ADR-0057) answer there instead of `501 generations-not-held`.
  - **`serve`** resolves the CANONICAL POINTER to say which generation answers reads, holding no processor, opening no registry (opening one SWEEPS, which is a write) and registering nothing. It needs no name to do it -- `--indexer` stays refused, and the rows carry the discriminator -- and it says what it found beside the URL it is listening on.

  **`/status` reports one entry per generation held** on `run` and `index` (`generations: [{generation, canonical, follows, value}]`), so a rebuild in progress is visible on the page an operator already watches.

  **Reading the state is now two steps, and this package exports both.** `canonicalGenerationIn(db)` and `canonicalStateNamespaceIn(db)` resolve which generation answers and the table namespace to open it under; `heldGenerationsIn(db)` lists what a database holds. `@etherfold/server` gains the read they are thin over: **`readHeldGenerations(db)`**, every named indexer's registered generations and canonical pointer, read-only over the tables that package owns.

  **The assembly's exported shape moved with it.** `buildProcessor` is replaced by `openFoldingDatabase` (the handle, with the fixed tables in place) plus `openFolding` (the container over it), which is the split the new order forces: a generation's tables are named from the stream digest, so the store cannot be built before the source is resolved, while the database still is. `foldingStatusReport(container)` is the one mapping from what a process holds to what `/status` reports, and `ServeDependencies.startServer` now hands back the handle it opened, because the read tier resolves the pointer over it.

  **Two behaviour changes to know about.** `--no-auto-setup` against a database nobody has migrated is now a refusal to START (a generation is registered before anything is read or written, and the registry is rows), naming both ways out rather than coming up and failing every cycle; and a database written by the pre-generation CLI is not resumed -- its state is in tables nothing points at and its stored stream is swept, so the fold starts again. Nothing is published, so that costs a re-index and no migration.

  The guard is `packages/cli/test/equivalence.test.ts`, extended rather than duplicated: one fixture chain including a reorg, driven through `run`, `fetch` + `index`, `build` and `serve`, comparing the registered generation, the canonical pointer, the state namespace, the stored stream and the reorg counters -- plus a `run` that adds a successor over the same stream and promotes it in-process while the incumbent answers throughout.

- 8b83efb: An operator can now say WHEN a successor takes over answering reads: `etherfold run --promotion <on-catch-up|immediate|manual>`, or `PROMOTION_POLICY` behind it.

  **The capability was built, argued for and unreachable from the shape most people run.** `@etherfold/core` has held three promotion policies since the generation model landed, but no CLI command ever passed a promotion config, so every CLI deployment silently took `on-catch-up` and a developer who wanted `immediate` had no way to ask. This is the input, and it is one more input rather than a special case: one name, a flag that beats the variable, a REFUSAL rather than an invented default for a value nobody recognises, and a row in the same ownership table every other input is resolved through (ADR-0048).

  **The three are three different moments.** `on-catch-up` -- the DEFAULT, everywhere, and unchanged, so no existing deployment moves -- takes the successor over when it reaches the cursor the canonical generation had, so the app keeps rendering complete old answers and switches when the new fold is ready. `immediate` makes it canonical the moment it is registered, before it has folded anything, which is what a developer iterating on a handler wants, because stale-but-complete answers from the fold they just replaced are more confusing than incomplete answers from the new one. `manual` never moves the pointer on its own however level the successor gets, so an operator can inspect one first -- and the explicit `POST /{indexer}/admin/canonical-generation` still moves it under every value, because "only when asked" is not "never".

  **It is a FLAG and it is deliberately never inferred.** The axis that would select between these values is development-versus-production, which is not detectable from inside a runtime, so the safe value is the default everywhere and the others are an opt-in an operator types. There is no `NODE_ENV` sniff, no `import.meta.env.DEV` check and no per-package default, here or anywhere: that is the mistake the shape in `generation/promotion.ts` exists to prevent, and the CLI restates none of that module's default either -- a deployment that configured nothing passes nothing, so the default stays written in exactly one place.

  **`--drop-on-promotion` comes with it**, as the other half of one configuration: discard the superseded generation at the promotion instead of retaining it, OFF by default because the retained generation is what the pointer moves BACK to. `--promotion immediate` together with it is REFUSED at start-up, by the pure resolver, before a module is imported or a database is opened, naming what to use instead -- `immediate` promotes a successor that has caught up to nothing, so the previous generation must be RETAINED until it does (ADR-0046), and that deferral is not built on this runtime. It was already refused from inside the container; now it is a configuration error an operator reads on the command line they typed.

  **Only `run` takes it, and the other four commands REFUSE it by name.** The question a command must answer to own this input is not "do I hold generations" but "can a successor appear here while I am running", and today exactly one command can say yes: `run` re-reads its own configuration on `POST /{indexer}/admin/reconfigure` and carries the successor to level with a bounded rebuild between fetch cycles. A `build` holds exactly ONE generation and exits, `index` registers no successor while it runs, and `serve` reads a pointer something else moves -- so a policy accepted there would be accepted and never applied, which is the one thing this configuration layer forbids by name. Turning any of those refusals into an optional input later is additive; taking an accepted flag away would not be.

  **New on `@etherfold/server`**: `ServerOptions.getPromotionPolicy`, the `PromotionReporter` seam and the `StatusPromotion` envelope, which put `promotion: {reported: true, policy, dropOnPromotion}` on `/status` beside `cursor` and `fetcher`. The RESOLVED value rather than what was configured, so an operator reads what will actually happen; absent entirely on a host that decides no promotion, and degrading to `{reported: false, reason}` exactly as the two reporters beside it do. It is reported because the policy is otherwise observable only as behaviour: watching a successor catch up says nothing about whether it is going to take over by itself.

  **New on `@etherfold/platform-nodejs`**: `StartOptions.getPromotionPolicy`, carried through to the app untouched like every other host capability.

- 9d1d3cd: **A processor no longer DECLARES what it is. The `version` field, `getVersionHash()`, `assertProcessorVersion` and the `PROCESSOR DRIFT` report are DELETED** (ADR-0086).

  An identity is now derived from what a processor IS and is handed to the engine by the ARRIVAL that produced it: the SHA-256 of a bundle's octets wherever a deployment has bytes, and a digest of the handler SOURCES for the one arrival that has none — a module a dev server hands a browser tab. An author cannot state it, so an author cannot forget to bump it, and state computed by logic that has since been replaced can no longer be served as if it were current. This is the CONTRACT step of a six-batch refactor; every caller moved first, so nothing here is a change of behaviour that was not already available.

  **This RETIRES a feature that shipped days ago, and that is its correct end rather than a reversal.** `a-reload-that-changed-nothing-reports-processor-drift` landed the `PROCESSOR DRIFT` report on 2026-09-16. It was the right fix for an author-DECLARED identity: the identity could LIE — a handler edited under a static `version` named the generation already held — so the core said so, loudly, in one phrase an operator could grep for. ADR-0086 deletes the lie instead of reporting it. There is no declared identity left for the code to disagree with, so drift stops being unreported and becomes UNREPRESENTABLE, and the machinery that compensated for it goes with the thing it was compensating for. The unconsumed changeset that announced it has been deleted too: nothing has been released, so amending it would ship a release note for a report that never existed outside this repository, and the history belongs in the work record and the ADR rather than in notes to users.

  What is deleted, by package:
  - **`@etherfold/core`**: `EventProcessor.getVersionHash()`, `assertProcessorVersion`, `ContextIdentifier.processorFingerprint`, `ProcessorDriftReport`, `ProcessorDriftComparison`, `processorDriftReport`, `ProvidedIndexerConfig.strictProcessorDrift`, `Indexer.onProcessorDrift` and `ReceivingIndexer.onProcessorDrift`. `processorIdentity` is now REQUIRED on `IndexerGenerationOptions`, `StreamBuilderOptions` and `GenerationRebuildOptions`, and `updateProcessor` takes one; a `GenerationSpec` that supplies none is REFUSED (a fold with no name cannot be registered), which is typed as optional only because the read order is state → processor → identity, the order that makes a module arrival expressible.
  - **`@etherfold/processor-entities` / `@etherfold/processor-sqlite`**: `EntityProcessor.version` and `entityProcessorVersionHash` are gone, and so is the `identity` option each took — it existed only to answer `getVersionHash()`, and a fold that computes no identity of its own has nothing for a caller to override. A host names its generation, its table namespace (ADR-0053) and its engine from ONE value it was handed.
  - **`@etherfold/server`**: `ReconfigureReport`'s `unchanged` arm no longer carries `drift`, and the admin route no longer returns it. The three outcomes are still three.
  - **`etherfold`**: the reconfigure endpoint's `unchanged` has ONE reading — these are the same bytes, so either the edit is not in them yet or the build has not run — instead of two plus a report to tell them apart.

  **`EventProcessor.getCodeFingerprint()` and `processorCodeFingerprint` SURVIVE, in a different role, and this deviates from ADR-0086's own consequence list.** That list says the fingerprint goes with everything else; it is wrong in two places, and both were settled after it was written. A browser tab is handed an already-built processor with no bytes to hash, so `@etherfold/browser` names that fold by `processor.getCodeFingerprint()` (`moduleProcessorIdentity`) — the SEAM method rather than the standalone function, because the seam is what delegates through a wrapper (`VersionedStateEventProcessor` over `EntityEventProcessor`) to the author's own handlers, while the standalone function applied to a wrapper would fingerprint the wrapper's methods and produce a constant no edit could move. So the derivation stays, as the IDENTITY of the one arrival with no bytes, and what dies is its old role: a second opinion sitting beside a declared identity.

  **A module that cannot be named that way is now REFUSED.** A processor whose handlers are all `bind`-ed or behind a proxy has no readable source, `getCodeFingerprint()` answers `undefined`, and the declared hash it used to fall back on is gone. The alternatives were all lies — a constant no edit can move, a name taken from the application (the author-declared identity through the one door left open), or a generation called `undefined` — so `@etherfold/browser` throws, before anything is registered, naming the two ways out.

  **A `--processor` path that names an UNBUNDLED entry point is refused too, for the same reason**: no bytes describe it and nothing is left to name its fold. That refusal lands where the arrival is resolved, before a database is opened; `a-path-naming-an-unbundled-entry-point-is-refused` is what moves it to configuration resolution and gives it the build command an author needs.

  Determinism moves from a cost concern to a correctness-of-reuse concern: a non-deterministic bundler now gives every deploy a new identity and re-folds for ever, so pinning the bundler version in the lockfile stops being advice.

- 2e10f5e: The indexer-server now STORES the emission stream (ADR-0006): an append-only `EmissionStream` table in the FIXED schema, written by `/{indexer}/ingest`, with retractions included and superseded rows FLAGGED rather than deleted. `SCHEMA_VERSION` moves to `2`.

  Every row carries the two DISCRIMINATORS, both structurally part of every read and write and neither ever defaulted: the INDEXER NAME (the route segment, ADR-0036) and the STREAM. The stream's value is the WIDE digest `streamDigestOf` builds and deliberately NOT the wire context's `{source, config}`: that is a 32-bit whole-entry hash kept whole on purpose as an identity check between the two halves of a deployment (ADR-0034), and as a KEY it fails twice. A decode-only change (a regenerated ABI, an added view function, a renamed non-indexed parameter) moves it while the fetch filter is untouched, orphaning every row already stored, and 32 bits collide, which here means one indexer silently adopting another's logs.

  Nothing about the PROCESSOR is a column and there is no GENERATION column. The stream is keyed on `{source, config}` and only the state on `{source, config, processor}`, so a processor-only change is a new generation over the SAME stream; a column carrying the processor would fork this whole history on exactly the change the generation model promises is free.

  The columns a later API depends on are created NOW rather than migrated in later: `address` and `topic0..topic3`, with ONE composite index on `(indexer, stream, address, topic0, blockNumber)` and `topic1..topic3` stored but UNINDEXED, to be filtered after the range scan (the shape decided in `work/specs/proposed/node-log-api.md`; indexing all four roughly doubles the table's index footprint against D1's 10GB ceiling). `alive` gets the partial index that makes the canonical view a cheap derived read.

  It is in the fixed schema and not dynamic DDL because two application paths must produce the same database and one of them is wrangler's D1 migration, which executes `db.sql` and nothing else; a test now runs the file the way wrangler does and compares the result against `applySchema`.

  `appendEmissions`, `EmissionAppend` and `EMISSION_STREAM_TABLE` are exported, so a host that routes batches some other way can append under a name it holds.

- 01ed0ef: The generation registry is DURABLE on SQL: which generations a named indexer holds and which one is CANONICAL are now rows in the database the server and the CLI already own, so a restarted process comes back holding what it held and pointing where it last pointed.

  `openGenerationRegistryOnSQL(db, indexer, {caps, dropState?})` (`@etherfold/server`) is the third substrate for the port `openGenerationRegistry` already defines, after the reference one in memory and the IndexedDB one in `@etherfold/browser`. It supplies rows and inherits every rule: registration resolving an already-registered generation, the caps that REFUSE at the bound and evict nothing, the deletion that refuses the canonical generation, the reaping of a stream whose last generation goes, and the sweep of subtrees no registered generation claims. Two fixed tables carry it, in the reserved `_` namespace and in the static schema file both application paths share (`SCHEMA_VERSION` is now 3): `_generations` (the records) and `_generation_pointer` (one small row per named indexer: the canonical identity, and the guard below). `listStreamDigests` and `dropStreamSubtree` answer over `_emissions`, which is where a stream physically lives on this runtime, scoped to one indexer name.

  **A commit is atomic over a seam that cannot hold a transaction open across a decision** (ADR-0054). `RemoteSQL` is `prepare` + `batch`, and a batch is a pre-built statement list, so a commit reads the state together with a REVISION token, guards every statement it writes on that token, swaps it for a fresh unique one as the last write of the same batch, and reads it back inside that batch to learn whether it won. A loser's whole batch applies to nothing and it re-reads, re-decides and retries; after `MAX_COMMIT_ATTEMPTS` losses it refuses with `GenerationCommitContentionError` rather than looping. So a cap decided by two writers at once cannot be beaten: the refusal is always made from the state the write actually lands on, never from one that had moved on.

  **The WRITER of a stream is now the OLDEST SURVIVING generation held on it** (`writerOf`, `@etherfold/core`; `GenerationRegistry.writerOf`). ADR-0044 said the writer is the first generation held on a stream and never the canonical one, and said nothing about that generation being DELETED, which unhandled is a silent stall: the receiver for a shared stream's wire context is the writer. The rule is RESTATED rather than replaced (at the start the oldest survivor IS the first one held) and succession is atomic with the delete because it is stored NOWHERE: there is no writer column to move in a second write, so the commit that removes the record is already the one that hands the duty on. See ADR-0044's amendment, which also names where the engine half lands.

  The CAPS are stored nowhere by this substrate: no caps table, no caps column, no sixth port operation, and `openGenerationRegistryOnSQL` defaults none, because how generous a server or a CLI should be is a deployment's statement and not a substrate's.

- ed8e7ff: What the fetcher has learned about your provider is now READABLE, and can be handed BACK on the next start. Nothing persists it, and that is the decision rather than an omission (ADR-0074).

  The range fetcher works out how wide an `eth_getLogs` range a node will answer by asking, being refused and adapting. It tracks three numbers, all in blocks: a `ceiling` it has been refused at (or that the provider wrote out in its refusal), the widest `safeSpan` that has actually been answered, and the `nextSize` it will ask for next. All three lived in private fields, invisible from outside and gone on restart, so every process start re-paid the discovery from the 50-block starting range upwards and an operator could only infer any of it from timings.

  **`LearnedRange` is now a published type, reported and accepted back.** `LogFetcher.learnedRange` reports it, `LogFetcher.limits` reports it beside `suspectResultCount` (the count and its source, which the previous change made readable but left off every status surface), and `fetch.learnedRange` accepts the same object as configuration. A field is ABSENT rather than zero where nothing has been learned, because a ceiling of `0` reads as "this provider serves nothing" and that is not what "nothing learned yet" means.

  **`GET /status` gains `fetcher`**, from a reporter a host injects beside its cursor reporter (`ServerOptions.getFetcherLimits`, carried through `@etherfold/platform-nodejs`): `{reported: true, learnedRange, suspectResultCount}`, or `{reported: false, reason}` when a reporter cannot answer. It is ABSENT entirely on a host that holds no fetcher, which is most of them -- the receiving half of ADR-0003 makes no chain call at all, so `index`, `serve` and the Workers host carry no such field and nothing is invented in its place. `etherfold run` holds both halves and injects one.

  Unlike the `cursor` beside it, the field is TYPED rather than opaque. A cursor's meaning lives behind the storage seam and belongs to a processor (ADR-0027), which is why ADR-0047 has the server carry it verbatim; a learned range is `@etherfold/core`'s, it is three numbers, and it hides behind no seam -- so a dashboard reading `fetcher.learnedRange.ceiling` reads a documented field. What is kept from ADR-0047 is the half that still applies: a reporter that throws, rejects or has nothing to say degrades to a reason rather than to an omission, because "this deployment runs no fetcher" and "this deployment's reporter is broken" are different news, and neither ever fails the request or changes `healthy`.

  **`LEARNED_RANGE` is the door it comes back in by** (`@etherfold/fetcher-host`, so `etherfold run`, `build` and `fetch` all read it): the reported object, pasted back as JSON. Then the first request asks for what the last run found to work. It is a STARTING POINT and never a promise -- every number is still bounded by `MAX_BLOCKS_PER_FETCH`, adaptation runs over it unchanged, and a provider that has tightened since refuses it and lowers the ceiling on that first round trip, so a stale value costs a retry and can never wedge. A partial object is legitimate (`{"ceiling":2000}` alone is a real thing to know), and an unrecognised key is IGNORED rather than refused, so a report that grows a field does not turn a supervisor that pastes it into an outage. What IS refused, at startup and naming the field, is a value that cannot be read at all: not JSON, not an object, or a member that is not a positive whole number of blocks. The startup line says when a range was remembered, so an unexpected first span is attributable.

  **Nothing is written to any store, by design.** `LogFetcher`'s docstring states the test for state the chain-facing half may hold -- losing it must cost ONE extra request and nothing else -- and the learned range fails it, since losing it re-pays the walk up from the starting range. It is still only performance, so the answer is to move the memory OUT of the stateless component rather than to give that component a store: a fetcher that writes something down can be restored from a stale copy of it, owns that copy's lifecycle, and has a place for the next block number to be put, which is the split brain ADR-0004 exists to remove. Pushing it to the receiver was rejected on its own ground: it puts a fact about ONE SENDER'S PROVIDER into a wire contract that deliberately carries no sender identity.

  A deployment that configures nothing behaves exactly as it did before, byte for byte: the discovery spans a fetcher walks through against a refusing provider are asserted unchanged.

- 9e5dc0d: The re-read endpoint is DELETED (ADR-0094): code reaches a running Node process only by an UPLOAD to `etherfold node`, and a configured `etherfold run` changes its code by restarting. The dev loop is `etherfold node` plus a watcher that calls `etherfold upload` on each build.

  `@etherfold/core`: `ReconfigureArrival` loses its `re-read` value and is now `'upload' | 'hot-update'`. `ReconfigureReport` keeps its name.

  `@etherfold/server`: `POST /{indexer}/admin/reconfigure` is gone from every host (it now answers as a route that does not exist), together with its `reconfigure-not-held` and `reconfigure-failed` answers and the `IndexerRegistryEntry.reconfigure` seam. The upload route documents the three answers and the `409` it spends on a failed arrival on its own account.

  `etherfold`: the reconfigurer is deleted with its exports (`reconfigurerFor`, `ReconfigureContext`) and `PreparedIndexing.reconfigure`. `arrivalQueue` and `ArrivalQueue` are kept (the upload's arrivals still wait in one line) and are now exported from their own module. The `--promotion` rationale, the `--override` help and the `build` / `index` promotion refusals no longer cite the deleted route: `run` takes `--promotion` because a successor registered at START still catches up while it runs, and `node` because uploads register successors while it runs.

  `@etherfold/browser`: documentation only. `reconfigureFromHotUpdate` answers the same `ReconfigureReport` the upload route answers, now one of two arrivals.

  `@etherfold/utils`: a comment only.

- 449f6fb: A processor upgrade costs a LOCAL SCAN: a successor catches up by REPLAYING the stored emission stream, in bounded chunks against a durable checkpoint, and the canonical pointer moves once at the end.

  **`GenerationRebuild` (`@etherfold/core`, `generation/rebuild.ts`) is the driver**, and it is platform-neutral: a Node cron, a CLI loop, a browser idle callback and a Cloudflare queue can each drive it. One call does a bounded amount of work and REPORTS whether it finished, which is the shape `prune` and `compactEmissionPairs` already have (ADR-0022) — never a side effect of a write.

  ```ts
  const [report] = await indexer.rebuildMore({maxEmissions: 500});
  // {generation, fromBlock, toBlock, scanned, replayed, retracted, highWater, complete, absent}
  while (!report.complete) {
  	/* re-invoke; a serverless host enqueues itself instead of looping */
  }
  ```

  **The CHECKPOINT is the successor's own sync cursor, and there is no second durable value.** A chunk is applied through `EventProcessor.process`, which persists the `LastSync` describing each block in the SAME transaction as that block (ADR-0027), so "the state and the checkpoint commit together" is the guarantee the storage seam already makes rather than one this driver arranges. `GenerationRebuild` holds NO position between calls: a new process, a new isolate or a new container over the same database resumes from what the store committed.

  **A chunk is a budget in EMISSIONS, cut on a BLOCK boundary, and always ending ABOVE the fold's own position (ADR-0056).** The stored stream is `seq`-ordered and a reorg puts an application, its retraction and its replacement at ONE block at arbitrarily separated `seq` values, so a chunk ending mid-block would leave rows below its own resume point and skip them for ever. And a resume point REACHES BACK over the reorg window, so a budget spent inside blocks the fold already covers would cut the chunk where the fold already is and the same chunk would be asked for for ever — hence `ReplayChunkQuery.foldedThrough`. The budget is therefore advisory in those two places, both bounded by something else, and `RebuildReport.scanned` says how many rows were really read. `DEFAULT_MAX_EMISSIONS_PER_CHUNK` is 2000.

  **"Caught up" is measured against the stream's own COVERAGE CLAIM**, which moves on every batch including the quiet ones (ADR-0055), and therefore in the same space the promotion trigger already compares in. The emission `seq` high-water is READ and REPORTED on every chunk (`RebuildReport.highWater`) as the honest size of what is being folded, but it is not the predicate: see ADR-0056 for why it cannot be one without a second durable checkpoint.

  **`storedEmissionReplaySource` (`@etherfold/server`) is the read it consumes**: the same `_emissions` rows as `storedEmissionStream`, in bounded slices, over the coverage claim (ADR-0055) so a fold resumes past a quiet range rather than at its last log. It is read-only by construction — the port has no write on it at all — which is the one-writer rule (ADR-0044) as a type rather than as a no-op.

  **`ReceivingIndexer` now DETERMINES follower-or-receiver from the stream, and never from a flag** (ADR-0044). A fold on a stream the container already holds is a FOLLOWER: no receiver (a stream is ONE address on the wire), a `GenerationRebuild` instead, and `HeldFold.follows` reports it. `ReceivingIndexerOptions.replay` supplies the stream to re-fold, and a container given none REFUSES such a fold rather than registering a generation that could never advance. `HeldFold.ingestion` is consequently optional; `liveIngestions()` is unchanged for callers, and `ReceivingIndexer.ingestion` still answers for the fold a host opened with.

  **The pointer moves ONCE, at the end, and the generation left behind is RETAINED.** `ReceivingIndexer` applies the promotion policy (`promotion`, defaulting to `on-catch-up` with nothing dropped, as in every runtime) and exposes `promote(id)`, which no policy value gates. The TRIGGER is lifted rather than copied: `readyForPromotion` and `promotionOnAdd` are new exports of `generation/promotion.ts` and both containers now go through them, so there is one answer to "when does the pointer move on its own". `immediate` together with `dropOnPromotion` is REFUSED on this runtime, because the deferred drop that setting requires is not built here and accepting it would discard a complete state for one that has proved nothing.

  **`batchStreamForDelivery` (internal) is the delivery cut, now shared by the engine and the rebuild.** A replayed stream can carry an application, its retraction and the replacement at one block; handing all three to a single `process()` call reverts to the fork and then applies two blocks at the same height, which is a primary-key collision and not a fold. `IndexerGeneration.promiseToFeed` keeps its notifications, cancellation window and pacing and now takes the cut from this one function.

- 3fa4afc: The RECEIVING container publishes what it applied, so a deployment that runs on a server can tell a reader the state moved.

  `Indexer` has published the state-moved signal since `the-fold-publishes-what-it-just-changed`, and that is the CHAIN-FACING container, which is what a browser runs. Every server and CLI deployment applies its blocks in **`ReceivingIndexer`** (the chain-free twin, fed wire batches by a fetcher elsewhere), and that one published nothing. So the signal reached the browser half of ADR-0083 while claiming both. It now publishes too, from the SAME assembly rather than a second implementation: one `StateMovedPublisher`, one union tagged `kind`, one token, one set of rules.

  ```ts
  const detach = container.onStateMoved((moved) => {
  	if (moved.coherence !== held) {
  		held = moved.coherence;
  		return invalidateEverything();
  	}
  	if (moved.kind === 'applied') for (const entity of moved.entities) invalidate(entity);
  });
  ```

  - **`@etherfold/core`** adds `ReceivingIndexer.onStateMoved(handler)`, returning the detach, with the same name and the same shape as the chain-facing container's so a transport adapts to ONE surface. The relay that carries the touched-entity set up from `@etherfold/processor-entities` is attached to every fold this container holds, so an entity-declared processor reports real entity NAMES on a server; a retraction publishes its fork point and ROTATES the token as it publishes; and a POINTER MOVE rotates the token and publishes nothing, exactly as `Indexer.movePointerTo` does.
  - **Only the CANONICAL fold publishes**, and on this container that filter is what stops an upgrade drowning every reader: a follower here re-folds a whole stored stream to catch up, so publishing per block would fire one notification per past block while nothing a reader can see has moved. The filter covers the TOKEN too, so a follower replaying a stored stream's reorg rotates nothing.
  - **`@etherfold/server`** adds `IndexerRegistryEntry.onStateMoved?`, forwarded by `indexerEntryOn`. This package applies no blocks (an ingest route delegates to a receiver the host constructed), so what it holds is the way to REACH the signal, which is the only handle a route has on a name. It is OPTIONAL on the same absent-is-a-capability-statement rule as `generations` and `promote`: a host holding a bare receiver and no container (`singleContextEntry`) reports none, so a transport built over it refuses rather than attaching to silence.
  - **`etherfold`** (the CLI)'s `index` command forwards it on the entry it writes out, so the receiving half of a split deployment is subscribable too.

  **Nothing about the receiving container's deliberate silence on state HANDLES has changed.** It still publishes no read handle and `ReceivedGenerationSpec` still has no `stateOf`, because reads on that runtime resolve the canonical pointer to a table namespace (ADR-0053). A notification is a different thing: it says WHAT MOVED (its case plus four facts, no rows, no mutations, no handle), so a reader re-reads through the surface it already has.

  One thing to know before relying on it, stated rather than discovered: which fold is canonical must be answerable SYNCHRONOUSLY (a fold reports from inside `process()`), so this container keeps the answer in memory and re-reads the durable pointer wherever it already consults it, plus on the two paths that precede a fold (`liveIngestions`, `rebuildMore`). A pointer moved by ANOTHER process is therefore not seen until the next read, which is the same in-process staleness the chain-facing container has and is bounded by the same best-effort delivery decision.

- 9229c30: The stored emission stream is now a STREAM a generation can re-fold: `storedEmissionStream(db, indexer)` is an `ExistingStream` over `_emissions`, so a processor-only upgrade rebuilds from local disk with zero `eth_getLogs` and zero writes to the stream.

  That is what ADR-0006's table was for. A successor sharing a STREAM with the incumbent is a follower (ADR-0044): it fetches nothing and re-folds what is already stored. Until now nothing on this runtime could hand a generation that stream.

  ```ts
  const generation = new IndexerGeneration(provider, processor, source, {
  	stream: {finality},
  	keepStream: storedEmissionStream(db, indexerName),
  });
  await generation.load(); // the load IS the rebuild
  ```

  **Read-only, structurally.** It goes out through `readOnlyStream`, so `saveNewEvents` and `clear` are NO-OPS. That is the one-writer rule made structural rather than conventional: only the generation that INDEXES a stream appends to it (through `EmissionAppender`, ADR-0052), and everything else folding it is handed a view whose writes go nowhere. `clear` matters more than symmetry suggests — the load path clears on every stream shape it cannot use, and a re-fold takes those branches over a table another generation is still appending to.

  **A replay, not a fetch (ADR-0042).** Retractions are delivered INCLUDED, at their original block, in `seq` order; `alive` is never consulted (that is the canonical view's rule, and applying it here would hide exactly the reorgs a re-fold has to replay); holes in `seq` are tolerated and nothing is renumbered. It deliberately does not ride `createSegmentedStream`: SQL already has a sequence, so segmentation would add ordinals, a contiguity rule and a damage class this substrate cannot exhibit.

  **A new fixed table, `_stream_coverage`, and `SCHEMA_VERSION` 4.** The rows cannot say how far a stream reaches, because a range that carried no logs moves the fetch cursor without adding one — so the claim is stored beside the stream, one row per `(indexer, stream)`, written in the SAME `batch()` as the emissions it covers. It is keyed on the STREAM and not on a generation, so every generation folding it inherits the same claim and a promotion needs no reconciliation. It carries no `processor` column, exactly as `_emissions` carries none. Read it with `readStreamCoverage`. See ADR-0055.

  `IF NOT EXISTS`, so a version-3 database gains the table EMPTY: each of its streams reads as ABSENT until its writer appends the next batch. Nothing already stored is touched.

  **PRESENCE is the claim and never "there are rows."** A stream that has been scanned and found nothing is PRESENT with an empty event list — reporting absent would re-scan from the start block on every reload. Rows with no claim are the opposite and are reported ABSENT, because they cannot say what filter produced them or how far they reach. A stream that does not reach back to the block asked for is reported absent too, and NOTHING is deleted in response: unlike the segment keeper's identical check, this view owns none of these rows.

- 5deb214: A NAMED INDEXER resolves to the DATABASE it owns, so a host registering several gives each one its own and no query, prefix scan or cap in one can reach another's rows.

  ADR-0053 decides the mechanism and the reason: a generation is a table NAMESPACE inside one database, and a named indexer is the DATABASE. The two levels have different LIFETIMES: the indexer set is known at DEPLOY time, so N static bindings express it exactly (including on D1, whose bindings are static), while a generation is created at RUNTIME and must live inside one binding. There is also a correctness reason not to merely share: `_blocks` is `number INTEGER PRIMARY KEY` with `hash` UNIQUE, so two named indexers on different chains collide on block number with different hashes.

  **`IndexerRegistryEntry` now carries `db`** (`@etherfold/server`). It is REQUIRED, which is what makes the isolation STRUCTURAL rather than remembered: a host registering a second named indexer cannot leave it out and silently inherit the first one's rows, because there is nothing to leave out. `getDB` stays exactly what it was and is now clearly the HOST-LEVEL handle: it answers per request and knows no name, which is right for `/status` and `/admin/setup` (facts about the deployment) and wrong for anything keyed on a tenant.

  ```ts
  // one receiver per name, over the database that name owns
  getIndexer: indexerRegistry({
  	alpha: singleContextEntry(alphaDB, alphaBuilder),
  	beta: singleContextEntry(betaDB, betaBuilder),
  });
  // a host holding generations: the container answers the two questions, the host supplies the handle
  getIndexer: (_c, name) => (name === 'alpha' ? indexerEntryOn(alphaDB, myReceivingIndexer) : undefined);
  ```

  **Both feed views read through the entry's handle** (`GET /{indexer}/feed`, `GET /{indexer}/canonical`), and the ingest routes were already isolated by construction: the fold, its store, its emission appender and its reorg recorder are all the host's, bound to the database that name owns.

  **Three shape changes, and nothing else moves.** `singleContextEntry(db, ingestion)` takes the handle first; `indexerRegistry` takes ENTRIES rather than bare receivers, because a name resolves to what it holds AND to where it holds it; and `indexerEntryOn(db, holds)` is new, the one line a host holding a `ReceivingIndexer` writes, since `@etherfold/core` knows no database and cannot carry one (its generation state is a type parameter precisely so it does not).

  **Colocation is still expressible and is now explicit.** Two names MAY be given one handle (`_emissions.indexer` and the generation registry's own name column keep them apart, which is why those redundant columns are kept), and that is a host's decision made where it can be read rather than one the type makes for it by defaulting.

  **The refusal families are unchanged.** A name this host was not built with is still a `404`, a host with no registry is still `501`, `409` is still the one resumable refusal, and a context no live receiver holds is still a `400`.

  `etherfold`, `@etherfold/fetcher-host`, `@etherfold/platform-nodejs` and `@etherfold/platform-nodejs-fetcher` carry no new behaviour: each names the handle its one named indexer already folded into, where it used to register a bare receiver.

  The guard is `packages/server/test/twoNamedIndexers.test.ts`: two named indexers with IDENTICAL sources, contracts, stream config and processor (so `streamDigestOf` cannot tell them apart and neither can a wire context) on a host whose own `getDB` handle is a THIRD database holding neither one's rows, so a read that forgot the discriminator answers with nothing rather than with something plausible. It asserts the routes, the store, the stored stream and the registry end to end, that a generation cap reached in one refuses in that one only, and that deleting everything in one is a `DROP` with no filter anywhere while the other stays complete and READABLE.

- 6d3df30: **Whoever FETCHES a stream is the thing that appends to it, and a stream outlives every fold over it** (ADR-0087).

  **The write duty and the FETCH come off the generation.** A stored stream still has exactly ONE writer, and on the receiving side it is now the DEPLOYMENT rather than one generation per stream. `StreamWriter` (`@etherfold/core`) is that writer: one per stream a `ReceivingIndexer` holds a fold on, it is what a stream's address on the wire resolves to, and it is positioned from the STREAM's own coverage claim through the new `StreamCursorSource` port (`streamCursorSourceOn`, `@etherfold/server`). Every generation over that stream merely READS it.

  This closes a measured data-loss defect. The elected writer was the OLDEST generation registered on a stream, which after a restart with changed bytes is a generation the process holds no fold for — so the duty belonged to something absent while a present fold folded happily, with no refusal and no warning. Handing the duty to the fold that IS present stores the history a second time (measured: 4 emission rows where 2 are correct), and no timing fixes it, because a reconciliation sees the fold BELOW the coverage and then ABOVE it and never ON it.

  **A stream is never deleted because the last fold over it went away.** Every automatic reap is gone: registering into an occupied `successor` slot and drop-on-promotion both take the generation's row and its state namespace and leave the stream. `GenerationRegistry.deleteGeneration` takes `{reapStream}`, false by default, and the operator's `reclaim` is the one caller that asks; `deleteStream` is unchanged except that it now accepts a stream no generation folds, which is the ordinary state of a kept one. The registry keeps a durable record of the streams it holds (`keptStreams`, the `_generation_streams` table on SQL), so the SWEEP on open tells a kept stream from a pre-generation orphan and the keep survives a restart.

  Breaking, and nothing depends on it:
  - `writerOf` is renamed `fetcherOf` on the module and on `GenerationRegistry`. The derivation is unchanged (the oldest surviving generation on a stream); what changed is that it is an ANSWER to "which generation was this stream fetched for" and never permission to append.
  - `HeldFold` loses `ingestion`, `writesStream` and `follows`, and its `rebuild` is required: a fold is ONE shape now. `ReceivingIndexer.writesStream` and `followers()` are gone, `ingestion` answers the stream's writer, and `ReceivingIndexerOptions` takes `streamCursor` beside `appendEmissions` and `replay` — a container missing any of the three is refused at `open` rather than folding for ever on stale history.
  - `LogIngestion.generation` is optional: a stream's address has no single fold behind it. `singleContextEntry` refuses a receiver that names none.
  - `GenerationRegistryPort` implementations must carry `keptStreams` in their state and honour `keepStream` / `forgetStreams` in a write.
  - `DeclinedReclaim` loses `writes-a-followed-stream`. Under `dropOnPromotion` an ordinary upgrade now really does drop the superseded generation; the stream it fetched is kept.

  Two fixes that ride with it:
  - **The append-only path gains the hole guard** ADR-0087 first credited to `IndexerGeneration.streamCanReceive` and its own amendment moved (`StreamHoleError`). It is permissive where no stream is stored, which is the documented absence of one and not an unknown position. `streamCanReceive` itself now refuses on an unknown STATE position (`!lastSync`, inert today) and stays permissive on an absent stream.
  - **A catch-up replay no longer re-applies a branch it already retracted.** Window membership cannot tell "still held" from "held and taken back", so a fold reaching back over its own reorg window re-applied a dead block at a height its replacement occupies (measured: `UNIQUE constraint failed: _blocks.number`). A rebuild from a fresh cursor is untouched and still reproduces the live run exactly.

### Patch Changes

- ebfa4f0: **`degradingStream` is DELETED, and a stream keeper whose substrate cannot be read now RAISES from `fetchFrom` and `clear` instead of answering absent** (ADR-0068).

  The rule it encoded is unchanged and still enforced: a cache that cannot be read costs a re-index, never the indexer. What moved is WHERE it is applied. It was a wrapper each keeper put around itself, so it bound every caller -- and "absence is safe" is a statement about the LOAD PATH, which responds to an absent stream by re-indexing. It is false for `installStreamSeed`, which responds to absence by WRITING.

  Told "empty" about a subtree that was merely unreadable, the installer appended a seed underneath a stream that was really there. Measured, with a valid seed against a real stream whose reads were failing while its writes worked: `{status: 'installed'}` returned, two segments where there had been one, and the cursor's `lastToBlock` moved backwards from 600 to 200 while `startBlock` stayed at 500. Silent, permanent, and re-folded by every later generation.

  **If you implement `ExistingStream`:** stop wrapping yourself in `degradingStream` (it no longer exists) and let your substrate errors propagate. The write side is unchanged and always raised.

  **If you consume it:** `IndexerGeneration` catches and re-indexes exactly as before, so an app sees no difference. `installStreamSeed` gains one refusal reason, `subtree-unreadable`, deliberately distinct from `subtree-not-empty` -- one says "there is a stream here", the other says "I cannot tell whether there is". It writes nothing and clears nothing, and is usually transient.

  Done now rather than later because nothing is published yet: two implementations and four call sites, all in this repository. After the publish task lands it is a breaking change to a seam with implementors outside our control.

- 1524a04: A concluded reorg no longer DROPS the logs the replacement branch carries below the lowest block we held logs for. They were fetched, discarded in memory and never fetched again, because the next range starts above them: silent, permanent loss, reaching the stored emission stream and both feed views and not only the in-memory stream.

  `generateStreamToAppend` admitted an incoming block only at or above a HEIGHT (`reorgBlock.number` on a reorg, the window's top plus one otherwise). That threshold claims "we already hold everything below this", and `unconfirmedBlocks` holds only EVENT-BEARING blocks, so the window is SPARSE and its lowest entry is usually far above the height the chain actually forked at. Fork at 195 while the lowest block we held logs for is 200, and every log the new branch carries in 195..199 is inside the re-fetched range, dropped by the comparison, and gone.

  The rule is now MEMBERSHIP of the retained window, by `(number, hash)`: a re-fetched block is NEW unless the window that survived this cycle's retraction already holds it. Nothing is delivered twice, which is the job the threshold was really doing — a re-fetch never starts below `latestBlock - finality`, and a block that carried events inside that window entered `unconfirmedBlocks` when it was applied, so anything we already applied is still there unless it was retracted. It is also the rule the REPLAY path in the same file already applied, by hash, for the same de-duplication reason; the two entries now agree.

  Reorg DETECTION is untouched: the absence-versus-contradiction classification (ADR-0004), the retractions from the reorged block onward, the finality prune and the reorg counters (ADR-0050) all behave exactly as before, and no re-fetched range was widened.

  Two deliberate consequences. The no-reorg path changed on the same ground: a block inside the re-fetched range the window does not hold is now delivered even when nothing reorged and it sits below the window's top (by the same invariant, we never applied it). And the rebuilt `unconfirmedBlocks` is sorted ascending, which a height threshold used to guarantee for free and the readers of that window still assume. See ADR-0051.

- ee8e78d: **A replay never asks below the block its source starts at.** `getFromBlock` is floored at `defaultFromBlock` on BOTH of its branches; it used to be floored at `0` on the one that matters.

  The read start for a fold is the lower of "carry on from where I stopped" (`lastToBlock + 1`) and "the bottom of the unconfirmed window" (`latestBlock - finality`). Both terms are wanted: the second deliberately pulls the start BACKWARDS by the finality depth when a fold is level, because anything inside that window can still reorg and must be re-read rather than trusted. The defect was the floor under them.

  A stored stream begins where its first batch was accepted from. So while a fold sat within `finality` blocks of that, the replay asked for blocks BELOW the stream, the keeper honestly answered `does-not-reach-back` (ADR-0069), and the caller made no progress:
  - an indexing generation reading its OWN cached stream cleared it and re-indexed, which is self-healing and merely wasteful;
  - a **follower** and `rebuildMore` could do neither. Their `clear` is a no-op by design (ADR-0044) so they cannot repair, and their `latestBlock` comes from the read that was just refused, so the chain moving on never changed the comparison either. It recurred identically on every call, for ever, and `retryCanAdvance` correctly reported a condition needing a human for a stream with nothing whatever wrong with it.

  Both fixtures that carried a deliberate lead to dodge this (`@etherfold/browser` and `@etherfold/server`'s state-moved transports) now run level with their own start block, which is what keeps the fix asserted from outside core.

  **What this changes for a caller:** `does-not-reach-back` -- on `StreamRead` and on `ReplayRead`/`RebuildStop` -- now means ONE thing, so the verdict alone tells "wait" from "intervene". `absent`/`nothing-stored` is the writer not having appended yet and a retry is right; `does-not-reach-back` is a stored stream that cannot serve this source at all (a subtree whose first save began mid-history, or a seed installed from above where this client asks), and no poll fixes it. A fold level with its own stream's start block no longer produces either: it is served.

  **What it does NOT change:** the unconfirmed-window property. Clamping UP cannot skip a block, because there is no block below the floor to skip -- `defaultFromBlockOf` is the lowest `startBlock` any contract in the source declares, and every block the window can hold was fetched from at or above it. A level fold still re-reads every block a reorg can reach, asserted in `packages/core/test/utils.test.ts`.

  The floor is the SOURCE's earliest block and deliberately not the STREAM's own start: `getFromBlock` is computed on both halves of the wire from the source alone (`StreamBuilder.expectedFromBlock`, and `generateStreamToAppend`'s `UnexpectedFromBlockError`, which is ADR-0004's resumption protocol), and the side holding no keeper cannot know where a stored stream begins.

- 1af43de: **A deployment restarted with a changed processor goes on APPENDING to the stream it folds, asserted end to end.** This is the closure of the defect ADR-0087 was written for, on the scenario that found it: a `run` stood up over a libSQL handle, stopped, and re-run over the SAME handle with an edited bundle. `packages/cli/test/aRestartedDeploymentGoesOnAppending.test.ts` reads the stored ROWS and the ranges the process asked the node for, because the numbers this family was measured against are only distinguishable in the rows: the defect held `_emissions` at 2 and never moved again, the hand-over that was REJECTED reached 4 where 2 were correct, and what is asserted here is a stream that GROWS from 2 with no log stored twice and no range bought a second time. It also covers the edges the earlier pieces were told not to reach into: a deployment that DOES hold its own incumbent, the reconfigure path through the running endpoint, an UNHELD canonical generation still answering reads from its table namespace and on the feed (ADR-0053), `/status` still reporting one entry per generation HELD, and the stream surviving a second restart that REPLACES what the `successor` slot held, down to the replacing fold re-folding bytes it never fetched.

  **`DeclinedReclaim` really does lose `writes-a-followed-stream` now.** The previous release note said so and the union still carried the member: nothing can produce it, because no generation writes a stream since ADR-0087, so a reclaim declines only where the substrate refused the deletion. The operator-facing text that explained the retired decline is corrected with it -- the reclaim endpoint's documented answers (`@etherfold/server`), the server README's description of the verb, and the promotion path's claim that drop-on-promotion still declines the ordinary processor upgrade, which it does not: the superseded generation is dropped and what the deployment keeps is the STREAM. `/status`'s `follows` is documented for what it now means on a receiving deployment (every fold re-folds the stored stream, so every entry reports `true`), and the two remaining places that said a deletion reaps the stream with the generation, or that the generation which INDEXES a stream appends to it, say what ADR-0087 made true instead.

- a2fc7d7: **A successor that was NEVER canonical is DROPPED when a newer successor takes its role**, so a development loop that changes its mind repeatedly stops accumulating generations nobody will ever want.

  `ReceivingIndexer` knew ONE kind of supersession and it is a PROMOTION: the incumbent becomes the predecessor and is RETAINED, because the pointer must be able to move back to it. The other half was missing. A successor still catching up, that a newer one had just made pointless, kept its registry row, kept its state namespace and kept being advanced by the scheduled rebuild -- re-folding the same stream as the newer one and competing with it for the same database handle. That is wasted work in every case and a WALL in the one that matters: a source change lands first, the processor follows a moment later (possibly after a failed compile), and a few saves reach `maxGenerations` or `maxStreams`, after which an operator has to delete generations by hand. A cap is the right mechanism against slow accumulation and the wrong one against CHURN, so the count is now bounded by dropping what is provably dead rather than by raising a bound, which only moves the wall.

  **The caps are UNCHANGED** (`SERVER_GENERATION_CAPS` is still four generations and two streams), a cap still REFUSES and never evicts, and this is deliberately NOT cap-pressure eviction: an abandoned successor is dead the moment a newer one takes its role, whether the registry holds two generations or none to spare.

  **The predicate is narrow, and the narrowness is the whole safety argument.** "Not canonical right now" is NOT the test -- a predecessor kept for a revert is not canonical right now either. The test is "has NEVER been canonical", and that fact exists only IN MEMORY (ADR-0057): `GenerationRecord` is the identity plus `createdAt`, and with the pointer at C and a newer generation N, "N was never canonical" and "N was canonical and the pointer was reverted away from it" are indistinguishable from the rows. So a fold is dropped only where THIS container registered it, AFTER `open`, it was not canonical when it was registered, and the pointer has not named it since -- where "named" now includes a move another process made that this one has read. A generation this process did not register is NEVER dropped, which means a deployment that reconfigures by RESTARTING still accumulates until a cap refuses at start-up, where an operator reads it and is told what to delete. That is the same safe direction ADR-0057 already records.

  "The same role" means successor to the current incumbent REGARDLESS OF STREAM, because `maxStreams` counts the distinct streams among registered generations and the churn this exists for opens with a source change. The drop is DECLINED, and said out loud, while the abandoned fold WRITES a stream another held fold follows (ADR-0044), which is `dropSuperseded`'s existing rule; the stream is otherwise reaped with it by the registry's own rule, and the generation's state namespace is DROPPED (ADR-0053), so the slot and the disk both come back. Every drop is reported through `named-logs`, naming what went and why.

  **If you hold a `ReceivingIndexer`:** the canonical generation, every generation the pointer has named, and anything registered by another process or an earlier run are untouched, so a revert reaches exactly what it reached before. What changes is that a second `add` of a successor may now delete the first one's row and namespace, and `held()` / `generations()` are correspondingly shorter.

  `@etherfold/server` and `etherfold` carry no code change: the behaviour is asserted at the seam it actually lives at, which is one container over a REAL database (`packages/cli/test/anAbandonedSuccessorIsDropped.test.ts` -- the registry rows, the reaped stream, the dropped table namespace and the revert that still reaches its state), and one server case that reached its cap with a successor the pointer had never named now promotes it first, so the two generations it counts are ones nothing may reclaim.

- b82408d: An APPLIED block that touched NOTHING is a notification with an empty set, on every transport, and the suite now says so.

  ADR-0083 makes "one notification per APPLIED block" ONE rule: a block whose handlers mutated nothing was still applied, its cursor still moved with it, so what crosses is an append naming it with `entities: []`. A transport is exactly where that gets quietly turned into two rules, because an empty array reads like nothing worth posting — and a reader that is not told cannot tell a fold that touched nothing from a fold that has STOPPED. The transport conformance suite asserted the empty case only as a TYPE (`entities` is an array of strings, of any length); it now drives one and asserts the value.

  `StateMovedTransport` gains a required `applyNextEmptyBlock()`: make the canonical fold apply a block that touches no entity, and answer which block that was. REQUIRED rather than optional, because all three transports can produce one and a capability-driven case that can select nothing is how a suite becomes decoration — the same rule the claim-driven convergence chapter already follows. What produces it is a handler taking a branch it did not take (a burn the fixture's processor does not track), which is the ordinary shape of an empty changed-set and is deliberately NOT a block carrying no logs: that applies no block at all and correctly publishes nothing, since there is none to name.

  The new case pins the whole reader consequence rather than only the payload: the notification carries the full five fields, its changed-set is empty, the coherence token has NOT moved (an empty block is an append, so nothing a reader holds became stale), and the two-line rule's narrow line therefore runs and yields nothing to re-read. Publishing it costs a reader nothing; withholding it costs it the truth. A `runStateMovedConformance` case asserts a transport that SWALLOWS an empty notification fails this case by name, so the case cannot rot into one that passes on a transport that drifted.

- bdbcf26: **A hot update reconfigures the tab it is running in, so editing a handler keeps the warm fold instead of costing a page reload** (ADR-0085).

  A developer indexing in a browser tab edits a handler, their bundler hot-replaces the module, and the indexer goes on folding with the OLD one because nothing connects the two. The remedy was reloading the page, which throws away a warm fold and re-indexes from scratch. `reconfigureFromHotUpdate(indexer, {createState, createProcessor})` (`@etherfold/browser`) is the third ARRIVAL: it registers the handed-over processor as a SUCCESSOR beside the live generation, which keeps its own state and goes on answering every read while the new fold catches up.

  It needs none of the machinery the server arrivals need, and that is the point. The bundler has already done the module replacement, so there are no bytes to send, no URL to instantiate, no cache to defeat, no route and no credential -- and no authorisation question at all, because there is no remote caller. The tab reconfigures itself with what its own dev server just gave it.

  **Nothing here subscribes to anything.** `@etherfold/browser` contains no reference to `import.meta.hot` or to any other bundler HMR global: noticing a change is the APPLICATION's job, which is the same rule the server side already follows (whatever watches a file stays outside the process; the endpoint only re-reads). The bundler is the watcher and it already exists. So a deployment built without an HMR-capable bundler is unaffected BY CONSTRUCTION rather than by a guard, and because this is a free FUNCTION rather than a method on the hook, the production build that eliminates an app's own `if (import.meta.hot)` block drops the arrival with it. Both halves are asserted over a real bundle rather than promised.

  **Three outcomes, in ONE shape across the arrivals.** `ReconfigureReport` MOVES from `@etherfold/server` to `@etherfold/core` and is re-exported from both `@etherfold/server` (unchanged for every existing caller, including the admin route's JSON body) and `@etherfold/browser`. It lives in core because the arrivals are in different packages and core is the only one all of them already depend on; two three-arm unions would agree on the day they were written and drift one edit at a time afterwards, which is the claim the type exists to make false.
  - `registered` names the generation now folding beside the live one;
  - `unchanged` is a SUCCESS and says so plainly. It is now RARE and TRUE, because a module arrival is named by a derivation over its HANDLER SOURCES (ADR-0086) rather than by a version an author declared -- so a real edit always moves it, and `unchanged` means the sources are the ones already running. The message names the one case that can still surprise a developer (a change the handler TEXT does not carry: an imported helper, an entity declaration, a captured value) and names the way out;
  - `failed` carries the reason and leaves the tab EXACTLY as it was -- same generations, same canonical pointer, still folding, still answering. That is a property of the ORDER rather than of a rollback: the state, the processor and its identity are all built before a registry record is written or anything is displaced, exactly as the server arrival fails before registering rather than unwinding afterwards. A processor that throws is the ORDINARY case in an editing loop, so it is data rather than an exception, and the next save repairs it.

  **A burst stays bounded with nothing to do on the caller's side**: the `successor` slot holds at most one, so a newer save REPLACES the pending one and the count never climbs towards the browser's cap of two (ADR-0084). Five saves leave the incumbent plus one, and the incumbent answers complete reads throughout.

  There is deliberately no `{force}` on this call, and there cannot be: forcing means registering a generation BESIDE one of the same name, and the name is what a generation IS. `updateProcessor(next, {force: true})` remains the in-place verb for a fold that changed in a way the source text does not carry, and it costs the rebuild this call exists to avoid.

  `@etherfold/server` is otherwise untouched: `ReconfigureReport` keeps its name, its place in the package's exports and its meaning, and only its declaration moved.

- 8a91e65: **`etherfold upload` deploys an already-built processor bundle to a running node, and exits non-zero on anything short of a registration** (ADR-0085).

  ```sh
  ADMIN_TOKEN=… etherfold upload ./dist/processor.bundle.js --to http://indexer:2000 --indexer my-indexer
  ```

  It is the SENDER half of the upload: it reads the bundle, sends its raw bytes to the node's `POST /{indexer}/admin/upload` (`Content-Type: text/javascript`, `Authorization: Bearer <ADMIN_TOKEN>`) and prints the outcome the node answered, as `key: value` lines naming the outcome, the arrival and the generation. It never builds.
  - **Exit codes.** `0` on `registered` and on `unchanged` (an honest "already deployed" does not fail a pipeline). `1` on everything else: a missing or refused input, a bundle that is not self-contained, `401`, `413`, `415`, `409 upload-failed`, `501`, any other status or body, and a node that cannot be reached.
  - **The commonest mistake fails locally.** A path naming an entry point, or a build that has not run, is refused before any request by the same check and message `--processor` gives (`refuseUnbundledProcessor`, which now also resolves to the bytes it judged, so what is sent is exactly what was checked).
  - **Inputs, from the one configuration table** (ADR-0048's 2026-09-26 amendment): the bundle as the argument (or `-p`, not both); `--to` / `UPLOAD_TO`, a new input and deliberately never `-n` / `ETH_NODE_URI`, which is the chain's endpoint; `--indexer` / `INDEXER_NAME`, REQUIRED and never defaulted here; `--admin-token` / `ADMIN_TOKEN`. Every other input is refused with the reason, and `--to` / `--admin-token` are refused on the other five commands.
  - New exports: `upload`, `uploadMain`, `describeUpload`, `uploadRouteOf` and the `UploadAnswer` / `UploadDependencies` / `UploadedGeneration` / `UploadConfig` types; `CommandName` gains `'upload'`, and `ConfigInput` gains `'to'` and `'adminToken'`.

  `@etherfold/server`: the admin API's documentation no longer says the command set is pinned at five verbs (ADR-0057's 2026-09-26 amendment). No behaviour changes.

- 1d9be43: Every caller, example and doc now names the GENERATION container: `IndexerGeneration` for one stream plus one fold, and the two FACTORIES for the browser hook.

  This is the MIGRATE batch of the expand → migrate → contract rename the generation container needs. Nothing is removed: `EthereumIndexer` is still exported from `@etherfold/core` as an alias to `IndexerGeneration`, and `createIndexerState` still accepts a processor built over a store. What changed is that nothing in this repository reaches for either any more, so `the-old-indexer-shape-is-deleted` can delete both without a compile error anywhere.

  **`@etherfold/browser` re-exports the class as `IndexerGeneration`, not `EthereumIndexer`.** A caller that imported the type from this package renames the import; the class itself is unchanged, and `@etherfold/core` still exports the old name for now.

  **The browser hook is written against `{createState, createProcessor}` everywhere.** The README, both example apps, the `IndexerState` and `BrowserStateStore` JSDoc examples and every test now hand over the two factories rather than a processor already built over a store:

  ```ts
  const indexer = createIndexerState({
  	createState: () => createBrowserStateStore(myProcessor.entities, {databaseName: 'my-app'}),
  	createProcessor: (store) => fromEntityProcessor(myProcessor)(store),
  });
  ```

  An indexer holds any number of generations and each folds into its OWN state, so the store cannot be a value handed over once — the hook is what calls these, once per generation. An app that needs the store it built (to rebuild a processor over it on a hot reload, or to read its capability report) captures it in the factory's own closure, which is what both examples now do.

  **The CLI's source-text guard is asserted to still bite.** `packages/cli/test/engine.test.ts` enforces that the CLI constructs and imports no browser engine by matching the identifier with regexes. A rename that left those on a name nothing uses any more would keep them green and VACUOUS — enforcing nothing, with nothing going red to say so — so the patterns are now named functions and are asserted against deliberate violations under BOTH spellings, plus the prose and the generation CONTAINER they must not fire on.

- 1a6f68b: Every published package now carries a `description` and its own `README.md`.

  Metadata and docs only: no runtime code changed. Four manifests had no `description` at all (`@etherfold/core`, `@etherfold/browser`, `etherfold`, `@etherfold/utils`), which is the line npm shows in search results and on the package page, and seven packages had no README (the four above plus `@etherfold/server`, `@etherfold/platform-nodejs` and the private Worker host). Each README says what the package is, when to reach for it INSTEAD of its neighbours, a minimal snippet taken from code that runs, and links to the related packages.

  Two summaries are worth calling out because a guessed one would have been wrong. **`etherfold index` is a ONE-SHOT**: it folds to the tip it observed and exits, does not follow the chain and cannot be reconfigured while running, so keeping a database current is running it again; live reconfigure is `@etherfold/browser`'s ability. And **`@etherfold/utils` is not a bag of hashing helpers** any more: what is in it is the Node-side loader that turns a processor PATH into the authoring object plus its indexing source, since `contextFilenames` and the `@etherfold/utils/indexer` subpath went with the blob snapshot (ADR-0037).

  One existing description is CORRECTED rather than added: `@etherfold/state-store-sqlite` called itself a "state store for `@etherfold/core`", which names the wrong seam. It depends on `@etherfold/state-store`, `remote-sql` and `named-logs` and on nothing else, and a test in that package asserts as much, because a storage backend depending on the indexer would invert ADR-0016.

  **`etherfold` no longer publishes the repo's root README.** Its `prepack` copied `../../README.md` into the package, so the npm page for the CLI described the monorepo and documented none of its flags; the package now has a README of its own, committed rather than generated, and `prepack` copies only the LICENSE.

- 0d96749: **`etherfold node` RECEIVES uploads, and `etherfold run` stops receiving them** (ADR-0094). Each command has ONE source of truth: `run` folds what its configuration names, and `node` folds what was uploaded to it.

  ```sh
  ADMIN_TOKEN=… etherfold node --store sqlite --db file:./etherfold.db -n https://rpc.example
  ADMIN_TOKEN=… etherfold upload ./dist/processor.bundle.js --to http://indexer:2000 --indexer default
  ```

  - **`etherfold node` is a new, seventh command**: `run`'s chain, store, database, serving and indexer name, with NO processor and NO source. It is ADR-0093's waiting mode as a command of its own: it folds its registry's canonical generation from the stored bundle where it can, and otherwise it waits for its first upload and says so on `/status` (`cursor.waiting`). It serves `POST /{indexer}/admin/upload`, takes `--promotion` and `--drop-on-promotion`, and REFUSES `-p` / `--processor` and `--deployments` by name, pointing at `etherfold upload`, and `--override`, since its starts replace nothing. `INDEXING_SOURCE` in its environment is not read, and not refused.
  - **`etherfold run` requires `-p` again**, and started with neither a processor nor a source it is refused, naming `etherfold node`. It no longer serves the upload route: a configured `run` answers it `501 upload-not-held`.
  - **The upload's configured-source match is deleted**: a `node` never has a configured source, so an upload carrying different contracts from the incumbent is always a successor on a new stream.
  - **A database either command wrote opens in the other.** `run` over a `node`'s database is an ordinary configured start; `node` over a `run`'s database runs the canonical generation over the contracts its bundle carries, and serves it frozen (`stream-not-fetched`) where `run` had been given a source that bundle does not carry.
  - **The dev loop** is `etherfold node` plus a watcher that calls `etherfold upload` on each build.

  `etherfold`: `CommandName` gains `'node'`, `ResolvedConfig` gains `NodeConfig`, and `OWNERSHIP` has a `node` row; `OWNERSHIP.run.processor` is `required` and `RunConfig.processor` is `string`. New exports `node` and `nodeMain`. `ChainFollowingCommand` gains `'node'`, and `PreparedIndexing.reconfigure` and `.upload` are optional: the re-read is present on `run` and `build`, the upload on `node` alone. `ConfiguredSource` and `UploadContext.configured` are removed. `ProgramDependencies` takes a `node` handler.

  `@etherfold/server`: the `501 upload-not-held` message names `etherfold node` as the deployment that receives uploads.

- 7428af8: One notification model across every transport, made checkable rather than asserted.

  `@etherfold/state-moved-conformance` is a new package: the conformance suite a **state-moved transport** must pass to be an ADAPTER rather than a second semantics. ONE case list, parameterised by an adapter that says how a reader ATTACHES and how the fold behind it is MOVED, run over all three transports from the packages that own them — a worker's port and the cross-tab channel in `@etherfold/browser`, the server's stream in `@etherfold/server`. It is the shape `@etherfold/state-store-conformance` already uses to parameterise over storage backends, and it exists for the reason ADR-0083's opening claim needed one: three independently-correct adapters agree on the day they are written and drift one edit at a time afterwards, each still passing the tests in its own file.

  The four chapters are the four places adapters stop agreeing: what the VALUE carries (an exact field set, never a subset), what the SEQUENCE is, what a reader ATTACHING LATE is told, and what a reader that MISSED something converges on. The last chapter is claim-driven — a transport whose reader has a state surface is asked that a read is not answered from below the block it was told about, one with none is asked how a connecting reader is told the position — and a transport offering neither fails a case saying so rather than skipping it. `runStateMovedConformance` runs the list without a test runner, which is how a deliberately-diverging transport is asserted to FAIL the suite, and how a transport built outside this repository (the anticipated GraphQL subscription adapter) checks itself.

  No behaviour changed in `@etherfold/browser` or `@etherfold/server`: both gain the suite as a dev dependency and a runner for the transports they own. `SignalStream` in the server's test harness gained an `onEvent` hook, which is what turns a frame off the wire into a call to the plain handler an app writes.

  Documentation: ADR-0083 loses its status line (absence means accepted and current) and records the three transports and the suite in its body instead; `CONTEXT.md` gains **transport conformance suite** and names the network transport as built; the browser-app guide gains "How your app learns the state moved", with the two-line reader rule wired to a real client library's invalidation callback and a statement of what the narrow half actually costs (`work/notes/findings/what-the-state-moved-payload-costs-a-normalised-cache.md`).

- 0bf9dc7: Package READMEs now link to sibling packages by absolute URL instead of by relative path.

  A README is read in three places and a relative `../state-store` link is only correct in one of them. On npmjs.com it resolves against the registry page and 404s, so every cross-reference in every published README was broken for the audience most likely to follow one. In the generated API documentation the same links became `_media/<package>` references to files that do not exist, which is what turned the docs site's build red.

  No prose changed; only the link targets.

- 1fa09f5: **Five source-scanning gates now match CODE rather than the whole file, so documenting a rule no longer breaks the gate that enforces it.**

  Tests only; no shipped behaviour changes. These packages assert platform-neutrality by scanning `src/` for a forbidden word -- no `D1`, no `cloudflare`, no `console.`, no `D1Database`, and, in `@etherfold/state-store-patch`, that the as-of methods never reach for stored state. Run against raw file text they read PROSE as well as code, so the sentence explaining _why_ a store must never name D1 failed the gate that exists to keep it from naming D1. The perverse incentive is the point: the cheapest way back to green was to delete the explanation, so the check punished exactly the comment that would stop someone reintroducing the dependency.

  A shared `codeOnly()` helper strips comment trivia with the TypeScript scanner before matching. String literals are deliberately KEPT, because `'D1Database'` in a string is a real reference and a gate that ignored it could be defeated by quoting. The anchored `^\s*import ... from '...'` scans keep reading raw source, since an import cannot be a comment; only the whole-file word matchers changed. `state-store-patch`'s method-body slice still finds its boundaries in the raw text, so `\n\t}` keeps meaning "closing brace at class indent" -- only the matched text is stripped.

  Verified in both directions rather than assumed: a comment mentioning D1 and cloudflare now passes, while a bare `D1` token in code and a `@cloudflare/workers-types` import both still redden the gate.

- 46e1c7c: **The CLI, the server and the state stores now describe a generation's fold half as the identity its ARRIVAL derived, and every call site that sources one takes it from there** (ADR-0086).

  A processor's identity has always been author-declared: `getVersionHash()` is the `version` field plus the entity and config declarations, and the core discards persisted state when it changes. An author who edited a handler and forgot to bump `version` got state computed by the previous logic, served for ever and silently. ADR-0086's invariant removes the possibility rather than reporting it: an author cannot STATE their processor's identity, so a fold is HANDED one, derived from what the processor IS -- the SHA-256 of a self-contained bundle's octets where a deployment read one off disk -- and never asks where it came from.

  This is the last MIGRATE batch of an expand -> migrate -> contract sequence, and it moves CALLERS rather than surfaces. `@etherfold/utils`, `@etherfold/core`, the two processor packages, `@etherfold/browser` and the CLI's own configuration path already carry the inputs; what changes here is that every place in these packages that NAMES a fold reads the value its arrival supplied, and every place that DESCRIBES one says so:
  - `@etherfold/state-store`: `StateSnapshot.processor` and `SnapshotProcessorMismatchError` now document the label as WHICH FOLD computed the rows, as the producing deployment's arrival derived it, compared for equality and never parsed. The candidate rule, the envelope and the format number are untouched; only the vocabulary moves, and the mismatch message says "computed by processor \`x\`" rather than "by processor version \`x\`", matching what `@etherfold/processor-entities` already says. `openSnapshotAware`'s example passes the identity the deployment's arrival handed its fold instead of calling `eventProcessor.getVersionHash()`.
  - `@etherfold/server`: the `_generations.processor` column, the `ReconfigureReport` docstring, the generation-registry note and the README's "what the advertised `generation` is made of" paragraph all describe the fold half in the new vocabulary. The `unchanged` outcome's two readings are now attributed to the arrival that produces them -- a bundle's identity moves with an edited handler, a declared one does not -- rather than stated as a property of every deployment. `POST /{indexer}/admin/canonical-generation`'s refusal asks for `{"stream": "<digest>", "processor": "<fold identity>"}`.
  - `etherfold`: the CLI's promotion-policy suite now ships its processor as a real self-contained BUNDLE on disk, so its successor is one edited handler line rather than a bumped `version` -- which is the change a developer actually makes.

  **Nothing is removed and no deployment has to move.** The declared `version`, `getVersionHash()`, `getCodeFingerprint()` and the `PROCESSOR DRIFT` report all still exist and still work; a configuration naming an unbundled module still resolves, registers and folds exactly as it did. `the-declared-version-and-the-drift-report-are-deleted` is the contract step that removes them, once every batch has landed.

  The declared path keeps its own witnesses on purpose. `aDeploymentRunsFromABundle.test.ts` asserts that an unbundled module still takes its identity from `getVersionHash()`, and `anEndpointReconfiguresARunningRun.test.ts` stays whole on that route because the `PROCESSOR DRIFT` report and the `unchanged` message that names `version` exist ONLY there -- they are the compensation for an identity an author had to remember, so rewriting them onto a bundle would delete their coverage rather than migrate it.

- c0d694f: The acceptance gate no longer assumes an idle machine: every package that runs vitest sets `testTimeout` and `hookTimeout` to 60s instead of inheriting the 5s default.

  No runtime code changes in any of these packages. The bump is only because each gained (or had amended) a `vitest.config.ts`.

  Vitest's 5s default is fine on an idle box and wrong on a machine someone is working on. The gate runs `pnpm test` across the whole workspace, so suites compete with each other and with everything else running. Three unrelated packages timed out at 5s in a single session -- `core`'s base36 digest sweep, four cases in `state-store-sqlite`'s conformance suite, and `server`'s `sql2ts` round-trip -- each passing in seconds when run alone, and each blocking a task that had nothing to do with the code that failed.

  That makes a red gate ambiguous, which defeats the point of having one: red should mean broken, not "someone opened a browser". A generous timeout costs nothing when tests pass, since it is only reached on failure.

  The base36 digest sweep in `@etherfold/core`, skipped earlier the same day, is un-skipped: raising the timeout is the fix that skip was standing in for.

  See ADR-0032 for the rejected alternatives, including why a shared config file is not possible here (per-package `rootDir` puts `vitest.config.ts` under the typechecker, so importing a root-level file fails `TS6059`).

- 132cc1c: The one-shot is `etherfold build`, `serve` is only the read tier, and no command is implicit.

  **BREAKING, and it is the whole point.** `etherfold index` is gone and resolves to nothing: the word is needed for the wire receiver, which receives pushed batches, owns the database and does not terminate. The one-shot that folds to the tip and exits is now named for what it PRODUCES.

  ```sh
  etherfold index -p ./processor.js --store sqlite --db file:./etherfold.db   # before
  etherfold build -p ./processor.js --store sqlite --db file:./etherfold.db   # after
  ```

  **There is no DEFAULT command any more**, so a bare `etherfold …` now needs a command word: `etherfold -p ./processor.js --store sqlite --db file:./etherfold.db` was the one-shot and is now an unknown-option error. `etherfold` with nothing after it prints help and indexes nothing. The default existed so the rename from `ei` would not also cost users their argument order (ADR-0017); the name is changing anyway, and under a set of five names chosen so a reader can tell what a process will DO, an invocation that silently means one of them is the ambiguity the set exists to remove.

  Nothing about the pipeline moved. `build` keeps every flag (`-p`, `--store`, `--db`, `--retention`, `-d`, `-n`, `--rps`, and the `ETHEREUM_NODE` fallback), every refusal, the stop-at-tip driver and the exit codes (0 at the tip, non-zero on a refusal no waiting fixes). The package's exported `run(options)` is renamed to `build(options)` to match, and `main`'s injectable `run` collaborator becomes `build`, because `run` is a DIFFERENT command in the set being built (it follows the chain, answers queries and never terminates).

  **`serve` keeps its name and narrows its promise to serving.** It holds no processor, makes no chain call and writes no indexed state: it answers over a database something else wrote. That was already true of the code and not of the docs. It is now asserted rather than described: a server started the way `serve` starts one answers `501 ingestion-not-configured` on `/ingest` and `/ingest/expected-from-block` to an authenticated caller, while `/status` still answers, and an unauthenticated caller still gets `401` first, so the absence of a processor is not something an anonymous caller can probe.

- 41b59fe: **The server's `SCHEMA_VERSION` restarts at 1**, and the `_meta` row in `db.sql` with it.

  The constant had reached 4, with three paragraphs narrating what each step added (the reserved `_` namespace, the generation registry, the stream coverage claim) and what an existing database of each earlier version would gain. Nothing is published, so no database anywhere was created by an earlier build: those were migration notes for a population of zero, and a reader had to get to the end of them to find that out.

  The version row, the `_meta` table and the `/status` comparison are all KEPT unchanged, because what they do is entirely forward-looking and does not need a history behind it: the two paths that bring a database to this shape are not both ours (`applySchema` runs `db.sql`, and wrangler's D1 migrations execute that file and nothing else), so a deployed server can meet a database another build's SQL created, and a disagreement has to surface at `/status` rather than as a random query failure later. That is also why the row lives in the SQL rather than being written by the code that applies it.

  What replaces the ladder is the rule stated forwards: bump it when `db.sql` changes in a way an existing database has to be told about, keep the row in step (a test asserts they agree), and note the one case that is stronger than a bump -- a change that renames or removes `_meta` itself leaves an older database with no row to read, which reports `applied: false`.

  **If you are running a server against a database an earlier build of this unpublished package created**, `/status` will now report a version mismatch and answer `503`. That is the mechanism working. Re-apply the schema (`POST /admin/setup`), which upserts the row.

- 9bfc424: **BREAKING: the kept-stream keeper seam now speaks `StoredLogEvent`, so a keeper that would persist a decoded event no longer compiles.** `StreamFetcher` and `StreamSaver` — and therefore `ExistingStream` and `StreamReader` — are declared over the raw log the node reported plus the reorg verdict the indexer derived, with `args` / `eventName` / `decodeError` structurally refused. The strip already happened at runtime; this is the seam saying so, which is what stops the rule drifting across implementations.

  **What a third-party keeper implementor has to change.** Annotations, and nothing else: `saveNewEvents(source, {eventStream, lastSync})` receives `StoredLogEvent[]` and `StoredLastSync` instead of `LogEvent<ABI>[]` and `LastSync<ABI>`, and `fetchFrom` must hand back those same two shapes. Where a keeper reads its own storage back and cannot prove the shape to the compiler — a row from SQL, a record from IndexedDB — asserting the STORED type at that boundary is the sanctioned move and is what the shipped keepers do. What is NOT: widening the seam, or re-typing a keeper to `BaseLogEvent` or `EmittedLog`, both of which a decoded event satisfies, so either would compile while enforcing nothing.

  **The cursor gets a stored variant, and `LastSync` is untouched.** `StoredLastSync` (with `StoredEventBlock`) is `LastSync` with the unconfirmed window's events narrowed the same way, and it is used by these two function types and nowhere else — the processor seam, the load path, the state keepers and the wire all still speak `LastSync<ABI>`. Core strips the window on the way into `saveNewEvents` exactly as it strips the batch, so a seam that still declared `LastSync<ABI>` there would have been promising an implementor a decoded half that is `undefined` at runtime. No keeper stores a window at all (ADR-0035, as amended), so the return side costs an implementation nothing.

  **The stored type governs WRITES; READS tolerate a decoded half; nothing is migrated.** Segments written before this keep their `args` and `eventName` forever, are served rather than treated as damage, and are never rewritten — the re-decode drops and re-derives that half regardless (ADR-0034). Adopting the stricter type therefore costs an existing deployment no rebuild, which is pinned by a test that writes a segment the previous version's way and replays it end to end.

  Also narrowed with them: `StreamSegment` is now `{events: StoredLogEvent[]}` and carries no ABI type parameter, since a segment holds nothing an ABI was needed for. `EmittedLog` keeps its own meaning and its own callers on the emission-append path, unchanged.

- 0a53b98: Close the residue the generation work left behind: writer succession is real in a running process, a reaped stream takes its coverage claim with it, and a container no longer answers reads from a generation the pointer does not name.

  **WRITER SUCCESSION now moves the ENGINE, not only the records** (`@etherfold/core`, ADR-0044's second 2026-09-06 amendment). ADR-0044 says the writer of a stream is the oldest SURVIVING generation on it, and that succession is atomic with a delete because it is stored nowhere — but only the durable half was built. In a running process, deleting a writer removed the only RECEIVER its stream had: an incoming batch resolved to nothing, nothing appended, and `/status` went on looking healthy while the cursor stopped. `ReceivingIndexer` now re-derives which held fold writes each stream from the records it is already reading, and hands the survivor the engine — the fold stops following, its bounded rebuild is retired, and it gets a receiver carrying the emission appender. It is a reconciliation rather than an event handler, because a generation can be deleted by another process, and it costs nothing when nothing moved.

  **A survivor that has not caught up does NOT take the wire.** A receiver asks `expectedFromBlock` from its own fold position and ADR-0052 appends a re-sent batch again, so handing the wire to a follower mid-rebuild would store a second copy of everything back to its cursor — indistinguishable afterwards from real emissions. It keeps following until its rebuild reports level, then takes over. An unfed stream is visible and recoverable; a duplicated range is neither.

  **`ReceivingIndexer.canonicalGeneration()` now returns `GenerationId | undefined`** rather than falling back to the fold it opened with. `openGenerationRegistry.canonical()` resolves the pointer against the RECORDS, so it answers nothing when the pointer names a generation whose record has gone. The fallback served reads from a generation nobody asked for, silently, where a read tier over the same rows refuses (`503 no-canonical-generation`, ADR-0058) — one database with two answers depending on who was asking. The registry's answer is now passed through, so every host agrees. `IndexerRegistryEntry.canonicalGeneration` already had this shape and the feed already refused on it, so no call site changes.

  **`dropStreamSubtree` deletes the stream's COVERAGE CLAIM with its rows** (`@etherfold/server`). A stream lives in two tables — its emissions, and the `_stream_coverage` row saying how far they reach — and they are written in one batch. They are now deleted in one batch too. PRESENCE is the claim and never the rows, so a reap that took the rows and left the claim left a stream reading as PRESENT AND COMPLETE with nothing in it: a generation folding it would be told it had re-folded the whole history and could resume at the old tip, with empty state, durably, with no error anywhere. That is the whole-history form of the hazard `startBlock` exists to prevent, and it was reachable through the ordinary unregistered-subtree sweep.

  **`VersionedStateProcessorOptions` accepts `tableNamespace`** (`@etherfold/processor-sqlite`). A generation's state is a table-name namespace (ADR-0053), so without it two generations built through this convenience class over one handle landed on the same tables and shared rows silently. The entity-path assembly the CLI folds through always took the option; the narrow `Pick` predated the namespace.

- Updated dependencies [1ad2d4a]
- Updated dependencies [ebfa4f0]
- Updated dependencies [0ba3c60]
- Updated dependencies [9fa7f35]
- Updated dependencies [3e36261]
- Updated dependencies [852da39]
- Updated dependencies [2b4f3fc]
- Updated dependencies [f77f8ea]
- Updated dependencies [61a5462]
- Updated dependencies [a1fccd0]
- Updated dependencies [e8cc627]
- Updated dependencies [0e53f34]
- Updated dependencies [882ba22]
- Updated dependencies [5427806]
- Updated dependencies [450494a]
- Updated dependencies [93eef2e]
- Updated dependencies [391dbf8]
- Updated dependencies [c6b5215]
- Updated dependencies [9a10668]
- Updated dependencies [0f33468]
- Updated dependencies [a64a843]
- Updated dependencies [57697f6]
- Updated dependencies [2021f99]
- Updated dependencies [1bec395]
- Updated dependencies [d92021c]
- Updated dependencies [23c1eae]
- Updated dependencies [bc63e6b]
- Updated dependencies [5729da5]
- Updated dependencies [ebfa4f0]
- Updated dependencies [2e10f5e]
- Updated dependencies [ce43a7b]
- Updated dependencies [1524a04]
- Updated dependencies [011aa87]
- Updated dependencies [fc95435]
- Updated dependencies [d8ce920]
- Updated dependencies [a4d106e]
- Updated dependencies [ee8e78d]
- Updated dependencies [1af43de]
- Updated dependencies [9ad39f4]
- Updated dependencies [af6a85a]
- Updated dependencies [72297c8]
- Updated dependencies [339d212]
- Updated dependencies [4f5588b]
- Updated dependencies [351c585]
- Updated dependencies [b647fb8]
- Updated dependencies [02f46ca]
- Updated dependencies [a448b1b]
- Updated dependencies [a2fc7d7]
- Updated dependencies [839e781]
- Updated dependencies [6b5395e]
- Updated dependencies [f0515f8]
- Updated dependencies [1769d1a]
- Updated dependencies [e72cbec]
- Updated dependencies [4e5067e]
- Updated dependencies [dc08d24]
- Updated dependencies [bdbcf26]
- Updated dependencies [29895dc]
- Updated dependencies [e7d06c9]
- Updated dependencies [aa17a93]
- Updated dependencies [da289e2]
- Updated dependencies [1c1bf33]
- Updated dependencies [c30070a]
- Updated dependencies [e652cde]
- Updated dependencies [49e73ae]
- Updated dependencies [70f98d6]
- Updated dependencies [3e9e9d0]
- Updated dependencies [9f693f3]
- Updated dependencies [1d9be43]
- Updated dependencies [ab779b0]
- Updated dependencies [793f3d6]
- Updated dependencies [1a6f68b]
- Updated dependencies [56acbef]
- Updated dependencies [1d619c9]
- Updated dependencies [d50583b]
- Updated dependencies [37146b2]
- Updated dependencies [74f74f5]
- Updated dependencies [9a41ba3]
- Updated dependencies [74b2889]
- Updated dependencies [f5fb4d2]
- Updated dependencies [114879f]
- Updated dependencies [0bf9dc7]
- Updated dependencies [11481a0]
- Updated dependencies [b0e9a0d]
- Updated dependencies [bb86a77]
- Updated dependencies [0403310]
- Updated dependencies [1ed2b80]
- Updated dependencies [8d1c6c5]
- Updated dependencies [8baecea]
- Updated dependencies [114879f]
- Updated dependencies [5adafa9]
- Updated dependencies [a6963b4]
- Updated dependencies [49151c3]
- Updated dependencies [cf1d4d5]
- Updated dependencies [cb28315]
- Updated dependencies [9d1d3cd]
- Updated dependencies [ad8d8b1]
- Updated dependencies [50748cf]
- Updated dependencies [290e827]
- Updated dependencies [d5f1039]
- Updated dependencies [c0d694f]
- Updated dependencies [d10b64e]
- Updated dependencies [01ed0ef]
- Updated dependencies [629dff0]
- Updated dependencies [9e2c66d]
- Updated dependencies [ed8e7ff]
- Updated dependencies [b824312]
- Updated dependencies [35fc4c2]
- Updated dependencies [4f206c3]
- Updated dependencies [9e5dc0d]
- Updated dependencies [449f6fb]
- Updated dependencies [3fa4afc]
- Updated dependencies [31579cc]
- Updated dependencies [7af8558]
- Updated dependencies [eee7e00]
- Updated dependencies [241e684]
- Updated dependencies [4da7b27]
- Updated dependencies [9229c30]
- Updated dependencies [8c8341a]
- Updated dependencies [40819d3]
- Updated dependencies [628df9d]
- Updated dependencies [9bfc424]
- Updated dependencies [7b64e35]
- Updated dependencies [ba5b4ba]
- Updated dependencies [5deb214]
- Updated dependencies [6d3df30]
- Updated dependencies [0a53b98]
  - @etherfold/core@0.8.0

## 0.1.0

### Minor Changes

- 086de7b: Adds the platform-agnostic indexer-server and its Node host, and a `serve` command to the CLI.

  `@etherfold/server` is a Hono app that receives its database and environment by injection (`{getDB, getEnv}`) and imports no runtime: no Node built-ins, no Cloudflare types, no concrete driver. It ships the fixed-table schema and a `/status` route reporting database reachability, whether the schema is applied and at which version, and the last error this process saw. `POST /admin/setup` applies the schema. A test asserts the package names no runtime, so the property is checked rather than trusted.

  `@etherfold/platform-nodejs` is the Node host: a libSQL-backed `RemoteSQL`, environment from the process, served over HTTP. It applies the schema at startup by default (one process owning one file), which `autoSetup: false` disables.

  The CLI gains `etherfold serve`, which runs that host, so a project can start an indexer-server without wiring anything. `etherfold index` remains the default command, so existing `etherfold -p <processor> -f <folder>` invocations are unchanged.

  A Cloudflare Worker host also exists, at `platforms/cf-worker`, and is not published: it is a deployable, not a library.

  The server is a skeleton. It serves status and schema only: no chain logic, no store wiring, no feed. Those arrive with the tasks that follow ADR-0003.

- b40298e: **Asking where the next batch starts is now `POST /ingest/expected-from-block`, not `GET /ingest`.**

  Answering that question can WRITE: it reconciles a persisted cursor belonging to a different source, config or processor version by calling `processor.clear()`, exactly as `load()` does in the single-process shape. A `GET` that writes is a trap whatever its justification — proxies, browser prefetch, link scanners and retrying clients all assume a `GET` is safe, and HTTP says it is — so the method now matches what it does.

  The token guard is registered on BOTH `/ingest` and `/ingest/*`: Hono matches `/ingest` exactly and would not have covered the new sub-path, which would have left half the fetcher-facing surface open while looking guarded. A test asserts a 401 on each.

- e0a6480: The log ingestion endpoint, and the receiving half of the wire contract (ADR-0004).

  `@etherfold/core` gains **`StreamBuilder`**: the stream-builder of ADR-0003, as an object. It takes contiguous ranges of raw logs from a stateless log-fetcher, derives every retraction itself, drives an `EventProcessor`, and is authoritative about where the next range must start. It makes no chain calls at all, which is why it is not `EthereumIndexer`: that class opens `load()` with `eth_chainId`, so the half of a split deployment that hosts the processor could never use it. It reads the persisted cursor on every call rather than caching one, because the intended host is serverless and an in-memory cursor is one isolate's private opinion of a value the database owns.

  `@etherfold/server` gains **`GET` and `POST /ingest`**, behind an `INGEST_TOKEN` bearer token. The stream-builder is injected exactly like the database (`getIngestion` alongside `getDB` / `getEnv`), so which processor runs against which source stays a deployment's choice; a server with none answers `501` rather than pretending to have a cursor.

  The cursor is the idempotency key, so there is no dedupe table and no idempotency header. A batch whose `fromBlock` is not the server's `expectedFromBlock` is refused with **`409` carrying that value**, and the sender re-sends from there; a batch re-sent after a lost acknowledgement takes exactly that path, so at-least-once on the wire is exactly-once in effect. `409` is the only resumable refusal: a foreign `{source, config}`, a malformed range, or a payload that is not the range it claims are `400`, because no block number makes them right and a sender must not retry them forever.

  `generateStreamToAppend` now throws a typed `UnexpectedFromBlockError` carrying `expectedFromBlock`, instead of an `Error` whose message had to be parsed. Same rule, same message, one place: the HTTP layer reads the number off the error rather than re-deriving it, so the wire and the engine cannot drift apart.

  A revert concluded from **absence** is surfaced and counted apart from one concluded from a hash **contradiction**. Absence is an inference and is indistinguishable from a sender that under-delivered a range, so `/status` now reports `reorgs: {absence, contradiction, last}` from the database (not from process memory, since a rate is the point and isolates are recycled), and an absence-driven revert is logged at `error` level naming the range. It does not make the server unhealthy: it is a signal to investigate, not a fault.

  Wire batches are serialized with `serializeWireBatch` / `parseWireBatch`, which tag BigInts as `{__bigint__: "..."}`. A decoded log's `args` hold a BigInt for every `uint256` an ABI declares and `JSON.stringify` throws on those, while the older `"123n"` suffix convention would revive a contract-emitted string ending in `n` as a number. The tagged codec now lives once, in `@etherfold/core` (`taggedBnReplacer` / `taggedBnReviver`), and `@etherfold/processor-entities`' sync-cursor codec uses it instead of its own copy.

### Patch Changes

- Updated dependencies [6c875dd]
- Updated dependencies [535ccc1]
- Updated dependencies [0957f8c]
- Updated dependencies [c681b79]
- Updated dependencies [9d21d67]
- Updated dependencies [ca6f981]
- Updated dependencies [31833b6]
- Updated dependencies [047cd73]
- Updated dependencies [eba61c3]
- Updated dependencies [dece521]
- Updated dependencies [939364a]
- Updated dependencies [d24872f]
- Updated dependencies [78d8377]
- Updated dependencies [3de4c35]
- Updated dependencies [bc118e4]
- Updated dependencies [bc5d71a]
- Updated dependencies [e0a6480]
- Updated dependencies [9738f1c]
- Updated dependencies [33afc5b]
- Updated dependencies [4097ccd]
- Updated dependencies [e0e5832]
- Updated dependencies [3a78285]
- Updated dependencies [0ac08c0]
- Updated dependencies [cefe0de]
  - @etherfold/core@0.7.0
