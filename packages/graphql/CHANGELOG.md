# @etherfold/graphql

## 0.2.6

### Patch Changes

- Updated dependencies [266ba78]
  - @etherfold/browser@0.16.0

## 0.2.5

### Patch Changes

- Updated dependencies [ac0b0b0]
  - @etherfold/browser@0.15.0
  - @etherfold/accessor@0.2.0
  - @etherfold/state-store@0.8.0

## 0.2.4

### Patch Changes

- Updated dependencies [454054d]
  - @etherfold/state-store@0.7.0
  - @etherfold/accessor@0.1.4
  - @etherfold/browser@0.14.2

## 0.2.3

### Patch Changes

- Updated dependencies [f5ee828]
- Updated dependencies [f5ee828]
  - @etherfold/state-store@0.6.0
  - @etherfold/browser@0.14.0
  - @etherfold/accessor@0.1.3

## 0.2.2

### Patch Changes

- Updated dependencies [f6e2557]
  - @etherfold/browser@0.13.0

## 0.2.1

### Patch Changes

- Updated dependencies [1d372f5]
  - @etherfold/state-store@0.5.1
  - @etherfold/browser@0.12.2
  - @etherfold/accessor@0.1.2

## 0.2.0

### Minor Changes

- 5f83eb2: A GraphQL query can be pinned to a block HASH, every answer names its block's hash, and no answer mixes two branches (ADR-0099, amended 2026-09-30).
  
  - `@etherfold/graphql`: a root field's `block` is now a `@oneOf` input `BlockAddress {number: SafeInt, hash: Bytes32}` (breaking: `block: 10` becomes `block: {number: 10}`). `extensions` gains `blockHash` beside `block`. An unrecorded hash is refused with the new code `block-not-recorded`, which never claims a reorg. `QueryContext` gains `blocks: {at, of, revertSequence}`, and every operation reads the store's revert sequence before its pin and after its last field, so a reorg away from the pinned block and back (A, B, A) during one operation is retried, then refused, rather than answered from two branches. `graphqlQueryHandler` now requires `blockAt`, `blockOf` and `revertSequence` on the store it reads. New `Bytes32` scalar.
  - `@etherfold/state-store`: the seam's closed record union gains `revertSequence` (ADR-0080, amended). The claimed handle (`openForWriting`) and the snapshot-aware handle forward `tip`, `blockAt`, `blockOf` and `revertSequence` by feature detection. New `QueryReads` type.
  - `@etherfold/state-store-indexeddb` and `@etherfold/state-store-sqlite`: new `blockAt(number)`, `blockOf(hash)` (normalised as on write) and `revertSequence()`, a persisted count incremented in the same transaction as every `revertTo`. SQLite gains a public `tip()`.
  - `@etherfold/server`: `/graphql` answers with `blockHash` and resolves `block: {hash}`, and its reorg guard reads the revert sequence.
- 5466666: Follow-ups from reviewing the snapshot, tab-election and hash-pinning changes.
  
  - `@etherfold/graphql`: `QueryContext.blocks` is now REQUIRED (as `asOf` is), so `extensions.blockHash` is always present, `null` exactly when `block` is. New `queryBlocksOf(store)` builds the member from a store with the query reads.
  - `@etherfold/state-store`: `readSnapshot` refuses a download that fails within its first two bytes with `SnapshotFormatError`, as it refuses one that fails later in the head, and cancels that download.
  - `@etherfold/processor-entities`: an `onBootstrap` callback that throws no longer stops `stateFactoriesFrom`'s writer from claiming the store; the JSDoc says a reader opened through it runs the backend's migration.
  - `@etherfold/browser`: the `openState` example points at `stateFactoriesFrom`.

### Patch Changes

- Updated dependencies [5f83eb2]
- Updated dependencies [d2b6be2]
- Updated dependencies [5466666]
  - @etherfold/state-store@0.5.0
  - @etherfold/browser@0.12.1
  - @etherfold/accessor@0.1.1

## 0.1.0

### Minor Changes

- b49101f: New package `@etherfold/graphql` (ADR-0099): `buildQuerySchema(declarations)` builds ONE GraphQL schema from the entity declarations with Pothos over graphql-js, an object type per entity, a nested collection per declared relation (read for a page of parents in one batched accessor call, bounded per parent), enums as GraphQL enums, `u256` as a `U256` scalar carried as a decimal string, `integer` as `SafeInt` and `blob` as `Bytes` (`0x` hex); each entity's root list field and every nested collection take `where` (per column, with `_and` / `_or`), `orderBy` and a required `first`, and a root field takes `block`. The resolvers call the accessor seam only. `executeQuery` / `localExecutor(schema, context)` run it in process: every operation pins the tip as its block, reads every field as of it, and reports `{generation, block}` in `extensions`; a reorg that takes the tip below the pin is retried once and then refused (`tip-moved-during-operation`). One error formatter (`formatQueryError`) and one set of codes (`QUERY_ERROR_CODES`). The `QueryExecutor` contract is defined here, with the one transport-failure shape every executor normalises to (`transportFailure`, `isTransportFailure`, `TRANSPORT_FAILURE_REASONS`). The root entry imports nothing runtime-specific and builds for Node and for a browser.
- 4350448: A host whose store started from a snapshot answers GraphQL. `@etherfold/state-store`'s `SnapshotAwareStateStore` (what `openSnapshotAware` returns) now offers the query layer's two reads, `accessor(options?)` and `tip()`, wherever the store underneath has them (feature-detected, as the claimed handle `openForWriting` forwards them), so `graphqlQueryHandler` answers from a snapshot-aware store, bootstrapped or not, where it used to answer every query `internal-error`. The accessor keeps the handle's own as-of rule: every read that carries a block (`at`, a relation's children included) is checked against the NARROWED claim first, with the check `getAsOf` and `listAsOf` use, so a block below the installed floor is refused with `BlockNotRetainedError` (GraphQL code `block-not-retained`) rather than answered from rows with no history below it (ADR-0095, ADR-0028); a tip read, and every read on a store never bootstrapped, goes to the store underneath unchanged. `tip()` is the store underneath's. `@etherfold/graphql`'s query conformance suite takes `snapshotTakenAt` (`QueryConformanceOptions`): the block every fresh subject's store was bootstrapped to, under which the case asked of a store with nothing written (`an empty store`) is asked as a store holding no row, pinned to that block, since a bootstrapped store never holds no block.
- ce4c319: GraphQL over HTTP (ADR-0099). `@etherfold/server` answers `GET` and `POST /graphql` with GraphQL Yoga on its Hono app, from the CANONICAL generation of the host's database (resolved per request) through the SQLite accessor: Yoga speaks HTTP only, and every request is answered by `@etherfold/graphql`'s `executeQuery`, so the one-block pin, the reorg guard, the error formatter and the codes are the in-process executor's, byte for byte; a request Yoga refuses on its own is reformatted by the same formatter (`invalid-query`). The new `ServerOptions.graphql` capability (`GraphQLServing`: `declarationsOf` a generation, and the `retention` and `finalityDepth` the folding process enforces) is what a host supplies; absent, the route answers `501 graphql-not-configured`, and it answers `503 no-canonical-generation`, `503 no-declarations` and `501 several-named-indexers` before GraphQL runs. New export `GRAPHQL_PATH`. `@etherfold/platform-nodejs`'s `startServer` passes `graphql` through. `etherfold serve`, `run` and `node` serve `/graphql`, with the schema built from the declarations the canonical generation's stored bundle carries (ADR-0092), and `run` and `node` claim the `--retention` they enforce (`index` exposes the write path only, so its `/graphql` answers `501`); the new exports `graphqlServing` and `declarationsOfStoredBundle` are that, and `publish` reads its declarations through the same helper. `@etherfold/graphql` gains `httpExecutor(url, {fetch?, headers?})`, which normalises a non-2xx (`http-status`), a body that is not a GraphQL result (`invalid-body`) and a network error (`network`) to the one transport-failure shape, and `executorToFetch(executor)`, which turns any executor into a `fetch` for client libraries that take one. BREAKING: `QueryContext.asOf` is now required (it defaulted to `true`, which made a host over a `revert-only` store refuse every query); copy it from the store's `capabilities.asOf`.
- c2a6e02: GraphQL over a browser host's port (ADR-0099). `@etherfold/graphql` gains the `./worker` subpath, the only part of it that knows `@etherfold/browser` (an optional peer, for its types only): `graphqlQueryHandler({accessor?, documents?})` is the host's query handler, answering every operation through `executeQuery` from the store the canonical generation folds into (the IndexedDB accessor, built once per store, and the schema once per declaration set) and reporting that generation; `workerExecutor(port)` is the `QueryExecutor` a tab holds, normalising a closed port to the transport failure `port-closed`, a dead host to `host-gone`, and a host that refuses (no handler) to `invalid-body`. Parsed and validated documents are cached: `DocumentCache` (100 per schema, least recently used first), passed to `executeQuery` and `localExecutor` through the new `options.documents`; `prepareDocument` is the uncached step. The root entry still imports nothing of `@etherfold/browser` (asserted), and a worker bundle without the handler contains no `graphql` (asserted); with it, a worker bundle grows by 48.3 KiB gzipped (measured, `docs/spikes/a-worker-host-answers-graphql-over-its-port/`). `@etherfold/browser` carries the generic `query` case on the envelope and `IndexerPort.query(request)`; the handler is injected as `query` on the hosted spec (`hostIndexerInThisWorker`, `hostIndexerInThisSharedWorker`, `serveIndexerHost`) or `mainThreadHost({query})`, and a host without one refuses the case. New types `HostQueryHandler`, `HostQueryContext`, `HostQueryOptions`; a READER under the tab election answers from the shared store, naming the generation its leader last named on the state-moved signal or, before that, the one its own spec names. A call on a closed port now rejects with the new `IndexerPortClosedError` (same messages as before). `@etherfold/state-store-indexeddb`'s `IndexedDBStateStore.tip()` is now public, the query layer's tip read. `@etherfold/state-store`'s claimed handle (`openForWriting`) forwards the store's `accessor` and `tip` where the store has them, as it forwards `applyBlocks`.
- fcd96e3: The query conformance suite (ADR-0099), on a new `@etherfold/graphql/conformance` subpath (vitest is an optional peer; the root entry never imports it): `describeQueryConformance(label, factory, options)` and `runQueryConformance`, parameterised by an executor factory as `@etherfold/state-store-conformance` is by a store factory. One shared list of requests (`QUERY_PARITY_CASES`: nested relations bounded per parent, enums, `u256` ordering and filtering, every scalar and null, as-of queries, a reorg, an empty store, every error code) must answer the expected JSON byte for byte on every executor, key order included; the retention refusal is asserted with the same code and message wherever the store's claim implies it; the rows-examined bound is asserted per executor from what its deployment declares (`rowsExaminedBound`: refused with `rows-examined-bound` when declared, answered when not); and an executor with a transport declares how to break it (`transportFailures`) and is held to the one transport-failure shape. The in-process executor passes it over SQLite and over IndexedDB.

### Patch Changes

- 75e98a5: Three small fixes from the query-layer drive. `normalizeEntities` now also refuses a relation whose `as` is `queryCurrent` or `queryAsOf`, the two reads `createQuerySurface` adds beside a parent's collections, which would otherwise have silently overwritten that collection on the SQLite query surface; `@etherfold/state-store-conformance` asserts both refusals in `a declared relation is checked against the ids`. `QuerySurface` (`@etherfold/state-store-sqlite`) now types a parent's relation collections (`CollectionsOf`), so `surface.<parent>.<as>` needs no cast on the server-side tier either. `startServer` (`@etherfold/platform-nodejs`) waits for the socket to listen before reading its address, so with a `hostname` it reports the port it actually bound rather than `0`, and a bind that fails (for example `EADDRINUSE`) rejects the call; `etherfold serve --host 127.0.0.1 --port 0` therefore prints a usable URL. Every import guard that lists a package's imports (in `@etherfold/state-store-sqlite`, `@etherfold/state-store-patch`, `@etherfold/state-store-indexeddb` and `@etherfold/graphql`) now uses one matcher that crosses newlines and also catches `export ... from`, with a fixture case proving it; `etherfold` gains a test for the `serve` line. Both are test-only changes.
- e20187d: The optional peer on `@etherfold/browser` is declared `workspace:^` instead of `workspace:*`, so the published manifest carries a caret range (for example `^0.12.0`) rather than an exact pin (`0.12.0`), and a consumer who takes a later `@etherfold/browser` patch is not told its peer is wrong. No change to the code.
- dfd1a8e: A tab that imports `workerExecutor` from `@etherfold/graphql/worker` no longer bundles the `graphql` runtime (ADR-0099: GraphQL is opt-in and off the tab). `workerExecutor` now lives in a module of its own that imports only the executor contract, still exported from `@etherfold/graphql/worker`, and the package declares `"sideEffects": false`, so a bundler drops the query handler's pipeline when the tab does not use it. Measured on `examples/browser-reference` with `vite build`, the tab chunk goes from 86.7 kB to 63.7 kB gzipped, and it contains no graphql-js.
- Updated dependencies [7d381b1]
- Updated dependencies [f432ff9]
- Updated dependencies [4350448]
- Updated dependencies [71eee1c]
- Updated dependencies [c2a6e02]
- Updated dependencies [f680567]
- Updated dependencies [a3e2b38]
- Updated dependencies [5fad61f]
- Updated dependencies [75e98a5]
- Updated dependencies [75e98a5]
- Updated dependencies [57edeaa]
- Updated dependencies [6ec0244]
- Updated dependencies [577c0df]
- Updated dependencies [ee799d4]
  - @etherfold/state-store@0.4.0
  - @etherfold/browser@0.12.0
  - @etherfold/accessor@0.1.0
