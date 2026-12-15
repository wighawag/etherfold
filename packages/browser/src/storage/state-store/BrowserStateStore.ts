import type {EntityDeclaration, RetentionSetting, StateStoreBackend} from '@etherfold/state-store';
import {IndexedDBStateStore} from '@etherfold/state-store-indexeddb';
import {createMemoryStateStore, type MemoryStateStoreOptions} from './MemoryStateStore.js';

/**
 * Build the `StateStore` a browser deployment keeps its entity state in.
 *
 * This is where an application developer CHOOSES a storage backend for the
 * browser, and the choice is a line of configuration rather than a change to any
 * processor: the processor is entity declarations plus `on<EventName>` handlers
 * over a `MutationContext`, and it names no backend at all.
 *
 * ```ts
 * // the default: versioned rows in IndexedDB (ADR-0024). The CLAIM is what turns
 * // a store into one a generation may fold into (ADR-0077), and it is taken here
 * // because this factory is the one place that knows this tab means to INDEX.
 * const createState = async (context, {signal}) =>
 *   openForWriting(await createBrowserStateStore(processor.entities), {signal});
 *
 * // the same app on the light store instead: nothing else changes
 * const createState = async (context, {signal}) =>
 *   openForWriting(
 *     await createBrowserStateStore(processor.entities, {
 *       backend: (entities) => new PatchStateStore(entities, {retention: 'revert-only', finalityDepth: 64}),
 *     }),
 *   );
 *
 * // ...and either one indexes through the hook, with the processor untouched.
 * // It is the FACTORY the hook takes, not the store: each GENERATION folds into
 * // its own state, so the hook is what calls this, once per generation.
 * const indexer = createIndexerState({
 *   createState,
 *   createProcessor: (store) => fromEntityProcessor(processor)(store),
 * });
 * ```
 *
 * **This function does NOT claim, and that is deliberate.** A tab that only
 * RENDERS opens the same store (it is the same origin and the same database), so
 * claiming here would have every reading tab take the store from the tab that is
 * indexing. Building a store and becoming its writer are two acts, and
 * `openForWriting` is the second one.
 *
 * ## Does a RELOAD keep it? Ask the store, at startup
 *
 * This is the question that is specific to a browser, and the answer is a
 * property of the backend rather than of this function. A server restarts into
 * the database it left; a tab is CLOSED, and what it finds when it opens again
 * decides whether it resumes or indexes the chain a second time.
 *
 * The sync cursor lives BEHIND this seam (ADR-0027), written in the same
 * transaction as the block it describes, so it survives exactly as far as the
 * store does. On the IndexedDB default that is across reloads: the tab picks up
 * from its cursor. `@etherfold/state-store-patch` is memory-only by design
 * (ADR-0023) and reports `durability: 'memory-only'` in its capabilities, so a
 * reload there starts over -- correctly, and knowably in advance rather than
 * from an empty tab:
 *
 * ```ts
 * if ((store.capabilities as {durability?: string}).durability === 'memory-only') {
 *   // this app will re-index on every reload; decide whether that is acceptable
 * }
 * ```
 *
 * `durability` is not at the seam because every other backend answers it by
 * existing on disk; it is on the report of the one backend for which the answer
 * is interesting. See `PatchStateStoreCapabilities`.
 *
 * ## Starting from a published snapshot instead of replaying the chain
 *
 * A tab does not have to index from the start block. `@etherfold/processor-entities`
 * can install state another indexer already computed -- several published
 * locations, the most advanced one wins, local state kept when local is already
 * ahead, an unreachable mirror skipped:
 *
 * ```ts
 * const {store} = await openAndBootstrap(
 *   await createBrowserStateStore(processor.entities),
 *   ['https://mirror-a.example/state.json', 'https://mirror-b.example/state.json'],
 *   // WHICH FOLD is about to index: the identity this app's arrival derived and
 *   // handed the hook (`BrowserGenerationSpec.processorIdentity`, ADR-0086). A
 *   // snapshot computed by a different fold is not a candidate at all, which is
 *   // the rule this value is compared for -- nothing parses it.
 *   {processor: processorIdentity, finalityDepth: 64},
 * );
 * ```
 *
 * **Open it through `openSnapshotAware` on EVERY boot, not only the one that
 * installs a snapshot** (`openAndBootstrap` above does it for you). A snapshot
 * carries no history below the block it was taken at, so a bootstrapped store
 * must report a floor there and refuse as-of reads below it; the floor is
 * persisted, and a handle constructed without reading it back would go on
 * claiming the history of a store that has been indexing since genesis. See
 * ADR-0028.
 *
 * ## Why IndexedDB is the default
 *
 * Measured rather than preferred, on the real workload, and recorded as a
 * CONDITION in **ADR-0024**: what would have to be true for wasm SQLite to win,
 * and what would overturn the answer. The short of it is that IndexedDB beat
 * wasm SQLite on writes by 1.6x to 6.9x and on reads by 4x to 14x on every
 * engine that can run both, that WebKit cannot run the SQLite route at all, and
 * that three of four tabs fail AT OPEN on both SQLite VFSs.
 *
 * ## What it replaced, and what that cost
 *
 * There used to be a second way to write a browser deployment's state to
 * IndexedDB: `keepStateOnIndexedDB`, a `KeepState` keeper that serialised the
 * WHOLE state object of a `JSObjectEventProcessor` on every save. It was the
 * fastest writer at today's sizes (2.0 ms/block on Chromium) precisely because
 * it kept no history, could not answer an as-of read and could not revert. It is
 * deleted with the free-form processor path (ADR-0037). This builds a store
 * behind the seam: the state IS versioned rows, so a write costs what CHANGED, a
 * reload reads only what it asks for, a reorg is a revert, and history is
 * readable to the declared retention.
 */
export type BrowserStateStoreFactory = (
	declarations: readonly EntityDeclaration[],
) => StateStoreBackend | Promise<StateStoreBackend>;

/**
 * What a browser deployment says about where its state lives.
 *
 * The two arms are deliberately exclusive: the options below configure the
 * DEFAULT backend, and a store a host builds itself has already been configured
 * by the host. An option that silently did nothing would be worse than a type
 * error.
 */
export type BrowserStateStoreConfig =
	| {
			/** Versioned rows in IndexedDB. The default, and what ADR-0024 decided. */
			backend?: 'indexeddb';
			/**
			 * The IndexedDB database to keep this state in. Defaults to
			 * `etherfold-state`.
			 *
			 * It is the IDENTITY of the state: several tabs of one app share it (which
			 * is the point), and two unrelated indexers in one origin must not.
			 */
			databaseName?: string;
			/**
			 * How far back superseded versions are kept, in BLOCK NUMBERS. Defaults to
			 * `unbounded`.
			 *
			 * A window is `{blocks: N}` and needs `finalityDepth` beside it, since a
			 * window below the depth a reorg can reach would prune the versions the
			 * revert itself needs. Note the trap recorded in ADR-0019: N BLOCKS is not
			 * N updates of history -- on the real measured stream, event-bearing blocks
			 * are median 429 blocks apart.
			 *
			 * **What is set here is also what is RECLAIMED**, and a caller has nothing
			 * further to schedule: `createIndexerState`'s cycle prunes the state of
			 * every generation it holds, so a store that states a FLOOR physically
			 * drops the versions below it instead of only refusing to answer about
			 * them. A floor is what `{blocks: N}` states and what `revert-only` states
			 * ALONGSIDE a `finalityDepth` (that kind keeps superseded versions exactly
			 * as long as reorg revert needs them, and the depth is how long that is);
			 * `unbounded`, and `revert-only` with no depth, state none and nothing is
			 * ever dropped.
			 *
			 * ## Reorg safety and NO history: write `revert-only`, not a small window
			 *
			 * `revert-only` is how this configuration says "survive a reorg, keep no
			 * history", and it is the setting to reach for when that is what the app
			 * wants. It is a `retention` value like any other, so it is available on
			 * this default IndexedDB backend and not only on the light store that is
			 * `revert-only` by construction (ADR-0023).
			 *
			 * It also SAYS so, before any read: a `revert-only` store reports
			 * `capabilities.asOf === false`, so an app that turns out to need history
			 * learns it at startup from the store's own report rather than from a
			 * refused read halfway through a session. (`asOf` is reported separately
			 * from `retention` because the two fail differently: a window answers
			 * inside itself and refuses outside it, while a store that reconstructs no
			 * history refuses everywhere.)
			 *
			 * **A small window is not a substitute for it**, and the reason is measured
			 * rather than stylistic. Retention is counted in BLOCK NUMBERS and never in
			 * updates (ADR-0019), and on the real measured stream (the launched
			 * stratagems game on Base, `work/notes/findings/sqlite-in-the-browser.md`)
			 * event-bearing blocks are median **429 blocks apart**, max 1,226,194. So
			 * `{blocks: 64}` typically holds exactly ONE of them, the tip's, and often
			 * none: what it buys is a store that refuses almost every historical read
			 * while looking configured for history. `revert-only` asks for the same
			 * thing honestly, and reports it.
			 *
			 * **What `revert-only` still guarantees is the reorg half.** Revert keeps
			 * working, because its floor is the finality depth: the superseded versions
			 * a revert reopens are exactly the ones it keeps (`retentionFloor`). That
			 * is why `finalityDepth` belongs beside it -- it is the depth the revert is
			 * protected to, and the floor the scheduled prune deletes against.
			 */
			retention?: RetentionSetting;
			/**
			 * The reorg depth this deployment protects against, in block numbers.
			 *
			 * Required beside a `{blocks: N}` window, and load-bearing beside
			 * `revert-only`, where it is the whole of what that store keeps and
			 * therefore its prune floor.
			 */
			finalityDepth?: number;
			/**
			 * Never hold two IndexedDB transactions open at once. **Off by default, and
			 * a workaround for a WebKit defect rather than a correctness setting.**
			 *
			 * On WebKit -- measured on an iPhone 12 running Safari 18.3.1, and on a
			 * recent upstream build -- a worker that ends while it has BOTH a
			 * `readwrite` and a `readonly` transaction in flight can wedge the whole
			 * database PERMANENTLY: `indexedDB.open` keeps succeeding and every
			 * transaction after it hangs for ever, in the tab as much as in a
			 * replacement worker, across a reload and a new tab, with `deleteDatabase`
			 * blocked. Since a browser may evict a worker at any time (ADR-0082), an
			 * app that folds in a worker can lose its local index with no recovery but
			 * a different database name. A worker that never holds two transactions at
			 * once did not reproduce it in 1,000 runs.
			 *
			 * **It is not free, and it buys nothing on Chromium or Firefox.** A
			 * single-request read costs a third to nearly double what it did on every
			 * engine, because the commit round trip is the same size as the read; a
			 * listing barely moves, because its requests share one transaction. The
			 * numbers are in
			 * `work/notes/findings/webkit-does-not-abort-a-terminated-workers-indexeddb-transaction.md`.
			 *
			 * **Nothing decides this for you**, deliberately: inside a worker a WebKit
			 * engine cannot be identified at all. Decide it in the TAB, where
			 * `navigator.vendor === 'Apple Computer, Inc.'` and `'GestureEvent' in
			 * window` both identify WebKit (checked on an iPhone against Safari, Chrome
			 * for iOS and Firefox for iOS -- all three are WebKit, all three are
			 * caught), and pass the answer to the worker that builds the store.
			 */
			oneTransactionAtATime?: boolean;
	  }
	| ({
			/**
			 * The state IN MEMORY (`MemoryStateStore`), optionally saved as a snapshot to
			 * IndexedDB now and then: for an app whose state need not outlive the tab on its
			 * own, an offline world above all (the stream on disk is re-folded on a reload).
			 * See `createMemoryStateStore`, which this calls.
			 */
			backend: 'memory';
	  } & MemoryStateStoreOptions)
	| {
			/**
			 * Any other backend: a function from the processor's declarations to a
			 * store.
			 *
			 * This is the whole of "choosing another backend is a configuration
			 * change": `@etherfold/state-store-patch` for a tab that only needs current
			 * state and reorg safety, `MemoryStateStore` in a test, or something a host
			 * wrote itself. What it may not be is a backend this package has to know
			 * about, which is what keeps the browser package from importing every store
			 * that exists.
			 */
			backend: BrowserStateStoreFactory;
	  };

/**
 * The store, migrated and ready.
 *
 * `migrate` is called here (it is idempotent everywhere) so that a host gets
 * something it can read from, rather than a store that throws on first use for a
 * reason it has to learn.
 */
export async function createBrowserStateStore(
	declarations: readonly EntityDeclaration[],
	config: BrowserStateStoreConfig = {},
): Promise<StateStoreBackend> {
	if (config.backend === 'memory') {
		const memory = await createMemoryStateStore(declarations, config);
		await memory.migrate();
		return memory;
	}
	const store =
		typeof config.backend === 'function'
			? await config.backend(declarations)
			: new IndexedDBStateStore(declarations, {
					databaseName: config.databaseName,
					retention: config.retention,
					finalityDepth: config.finalityDepth,
					oneTransactionAtATime: config.oneTransactionAtATime,
				});
	await store.migrate();
	return store;
}
