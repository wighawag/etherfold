import type {
	Abi,
	EventProcessor,
	GenerationContext,
	GenerationId,
	GenerationRecord,
	GenerationRegistry,
	HeldGeneration,
	Indexer,
	IndexerGeneration,
	IndexingSource,
	LastSync,
	ExistingStream,
	PromotionConfig,
	UsedPromotionConfig,
	ProvidedStreamConfig,
	ProvidedIndexerConfig,
	StateMovedDetach,
	StateMovedHandler,
	TxInclusionQuery,
	TxInclusionVerdict,
} from '@etherfold/core';
import {
	checkTxInclusion as checkTxInclusionAgainst,
	generationDigestOf,
	isRetryable,
	openIndexer,
	openMemoryGenerationRegistry,
	sameGeneration,
} from '@etherfold/core';
import {pruneBudget, type StateStore, type WritableStateStore} from '@etherfold/state-store';
import {demoteToReader, isStoreWriterChanged, type Demotion, type DemotionReason} from './demotion.js';
import {
	electionFor,
	followDocumentVisibility,
	foregroundTakeoverOf,
	leaderAnnouncement,
	leaderIsDisplaceable,
	openReader,
	readerContextOf,
	readerGenerationOf,
	readerProgress,
	standForElection,
	tabElectionName,
	watchForBackgroundedLeader,
	type Candidacy,
	type ReaderState,
	type TabElection,
	type TabElectionRole,
	type TabElectionState,
	type TabVisibility,
	type TakeoverReason,
} from './tabElection.js';
import {openStateMovedChannel, type StateMovedAcrossTabs} from './stateMovedAcrossTabs.js';
import {derivedProgress, hostGenerationOf, hostGenerationsOf, type HostBacking} from './host/cases.js';
import {executionScopeName, type HostAccess} from './host/endpoint.js';
import type {HostGeneration, HostProgress, HostReconfigure, SyncPhase} from './host/envelope.js';
import {sameProgress} from './host/envelope.js';
import {portErrorOf, type PortError} from './host/errors.js';
import {hostOnThisThread, type MainThreadHosting} from './host/mainThread.js';
import type {HostQueryContext, HostQueryOptions} from './host/query.js';
import {cursorsOf, pacingAfterCycle, phaseAfterCycle} from './host/pacing.js';
import {moduleProcessorIdentity} from './moduleIdentity.js';
import {generationSpecOf} from './generationSpec.js';
import type {InstantiatedProcessorBundle, ProcessorBundleSource} from './processorBundle.js';
import type {BrowserPublicationOptions, PublicationSnapshot, PublicationState} from './publication.js';
import {
	createPublishedStart,
	type BrowserStreamSeedOptions,
	type PublishedStart,
	type SnapshotSwitchHost,
	type StreamSeedState,
} from './publishedStart.js';
import {BROWSER_GENERATION_CAPS} from './storage/generation/OnIndexedDB.js';
import type {ClaimPatience} from './utils/claim.js';
import {createRootStore, createStore} from './utils/stores.js';
import {ReactHooks, useStores} from 'use-stores';
import type {EIP1193CoreProvider} from 'eip-1193';
import {formatLastSync} from './utils/format.js';
import {logs} from 'named-logs';
import {wait} from './utils/time.js';
const namedLogger = logs('@etherfold/browser');

export type ExtendedLastSync<ABI extends Abi> = LastSync<ABI> & {
	numBlocksProcessedSoFar: number;
	/**
	 * How far the fold has got across the span THIS indexer covers, 0 to 100.
	 *
	 * Derived by `derivedProgress`, the same function the port publishes from, so
	 * this hook and a tab holding a port cannot disagree about how far the fold
	 * has got. Where the port leaves the figure ABSENT -- before the first fetch a
	 * container publishes a cursor of `0` of `0`, so it has learnt no tip -- this
	 * field is typed non-optional and reads `0`: "nothing known yet", never a full
	 * bar and never `NaN`.
	 */
	syncPercentage: number;
	/**
	 * How far the fold has got across the WHOLE CHAIN, 0 to 100.
	 *
	 * Rarely what an application wants, and deliberately not carried across the
	 * port for that reason: a deployment whose contract starts at block 20,000,000
	 * reads 99.9% from its first fetch. `syncPercentage` is the one with a
	 * denominator an app means. `0` before a tip has been learnt.
	 */
	totalPercentage: number;
};

export type ErrorCode = string;

/**
 * How many versions ONE scheduled prune may delete, where the application names
 * no budget of its own.
 *
 * A prune costs time proportional to what it DROPS, which is the whole reason
 * ADR-0022 makes it a call the host schedules rather than something `applyBlock`
 * does on its way past -- so a host that schedules one still has to decide how
 * much of the backlog a single cycle pays for. This is that decision for a
 * BROWSER TAB, and the axis it is chosen on is responsiveness rather than any
 * cap a platform imposes (a Worker has one, and `d1PruneBudget` computes it; a
 * tab does not).
 *
 * The number: the IndexedDB prototype's FULL-SCAN prune took 6.3 s at 62,553
 * versions (`work/notes/findings/sqlite-in-the-browser.md`), so ~0.3 ms per
 * version is a safe over-estimate for the shipped store, which walks an index
 * instead. A thousand versions is therefore a fraction of a second of database
 * work against an auto-index loop that rests at four seconds, and it drains the
 * whole measured workload's unbounded footprint (29,393 versions) in about
 * thirty cycles rather than in one long stall. A steady-state cycle deletes a
 * handful and never reaches it.
 *
 * It bounds ONE PASS and never the total: an incomplete pass leaves the rest for
 * the next cycle, which is what keeps a large backlog off any single one.
 */
export const DEFAULT_PRUNE_BUDGET = 1000;

/**
 * A GENERATION THAT IS NOT ANSWERING READS, and how far its fold has got.
 *
 * The FACT and the DISTANCE, and nothing beyond them. Whether a second
 * generation existing means the answers on screen should be rendered, dimmed or
 * hidden is not something this library can know: only the developer knows
 * whether their reconfigure made the old answers WRONG or merely INCOMPLETE, so
 * a library that decided would be deciding wrong half the time (story 5 of
 * `a-reconfigure-is-not-an-outage`). It reports; the app decides.
 */
export type GenerationProgress = {
	/** WHICH generation. The same record `promote` takes, so a report is actionable. */
	readonly record: GenerationRecord;
	/**
	 * Whether it FOLLOWS a stream another generation writes rather than fetching
	 * its own -- which is what the common reconfigure (a processor change) makes,
	 * and what makes it free.
	 */
	readonly follows: boolean;
	/**
	 * How far its fold has got, or `undefined` before it has loaded.
	 *
	 * Absent rather than `0`, because "it has folded nothing yet" and "it is level
	 * at block 0" are different claims and an app that dims on progress must be
	 * able to tell them apart.
	 */
	readonly lastToBlock?: number;
	/**
	 * How far BEHIND the generation that is answering reads, in blocks: `0` means
	 * level (or ahead, which `manual` allows).
	 *
	 * `undefined` when either cursor is unknown. A percentage is deliberately not
	 * reported: which span to divide by is a presentation decision (the whole
	 * chain, the catch-up, the last reconfigure), and this `lastToBlock` together
	 * with `SyncingState.lastSync` carries the numbers for any of them.
	 */
	readonly blocksBehind?: number;
};

/**
 * The stream-seed vocabulary and the options a host starts from are shared by
 * every hosting shape, so they live with the one implementation
 * (`publishedStart.ts`) and are re-exported here, where an app has always
 * imported them from.
 */
export type {BrowserStreamSeedOptions, StreamSeedDirection, StreamSeedState} from './publishedStart.js';

export type SyncingState<ABI extends Abi> = {
	waitingForProvider: boolean;
	autoIndexing: boolean;
	loading: boolean;
	processingFetchedLogs: boolean;
	fetchingLogs: boolean;
	catchingUp: boolean;
	numRequests?: number;
	lastSync?: ExtendedLastSync<ABI>;
	error?: {message: string; id: ErrorCode; code?: number};
	/**
	 * EVERY generation this indexer holds that is NOT answering reads, with how far
	 * each has caught up (story 5).
	 *
	 * Empty while there is only one generation, which is the ordinary state of an
	 * app that has not reconfigured. A generation LEAVES this list the moment the
	 * canonical pointer names it -- it is then the thing being read, not a
	 * successor to it -- and the generation the pointer moved OFF enters it, because
	 * it is retained (that is what makes moving the pointer BACK a revert) and
	 * because "a generation you could revert to exists" is the same fact reported
	 * the same way.
	 */
	nonCanonicalGenerations: readonly GenerationProgress[];
	/**
	 * WHAT HAPPENED TO THE STREAM SEED this hook was asked to install, or ABSENT
	 * where none was asked for.
	 *
	 * Additive, and its own field rather than a second meaning for an existing one:
	 * an app that never seeds sees `undefined` here for ever and nothing else about
	 * this store changes. See `StreamSeedState`.
	 *
	 * It reports the install THIS hook ran at `init`, into the stream the indexer
	 * was initialised on. A reconfigure that moves the indexer to a DIFFERENT
	 * stream does not re-run an install and does not clear this, so on that path it
	 * goes on describing the stream the app booted on -- which is the honest reading
	 * of a boot-time fact, and the reason it is not cleared alongside `lastSync`:
	 * the common reconfigure (a processor change) keeps the very stream this
	 * describes, and clearing there would drop a true report.
	 */
	streamSeed?: StreamSeedState;
	/**
	 * WHAT THE PUBLICATION INDEX this hook was pointed at GAVE the generation it built
	 * at `init`, or ABSENT where no `publication` option was given (ADR-0095).
	 *
	 * `found` names the snapshot `createState` was handed; `refused` says why there
	 * was none (no entry for this generation, an entry only for ANOTHER stream, or no
	 * index reachable at any location), and the tab indexes from the chain exactly as
	 * it does with no snapshot. Its own field and not `error`, on the ground
	 * `streamSeed` is: it is an ordinary outcome and never gates the boot. It reports
	 * the LOOKUP; the install is the app's `openAndBootstrap` outcome, and the seed's
	 * is `streamSeed`. See `PublicationState`.
	 */
	publication?: PublicationState;
	/**
	 * THIS TAB IS NO LONGER A WRITER, and WHY -- or ABSENT while it still is.
	 *
	 * The visible half of the demotion (`demoteToReader`): a writer whose mutation
	 * was refused, or that was told it lost the write duty, stops fetching and folding
	 * and goes on ANSWERING READS. Without this field an app following the documented
	 * `createState` example would get a tab that silently stopped indexing for ever,
	 * which is the quiet failure the writer guard exists to end.
	 *
	 * It is its own field and NOT `error`, on exactly the ground `streamSeed` is: an
	 * app that renders `error` as a fault would render a crash for a state change,
	 * and `acknowledgeError()` does not fit an outcome nothing can acknowledge away.
	 * The data on screen is still correct -- it is the store's, and the store is being
	 * written by whoever holds it now -- so the honest rendering is "this tab is
	 * reading" rather than a broken app.
	 *
	 * It is reported for the INDEXER and not per generation, because the claim it
	 * reports is a fact about one unit of STORAGE (ADR-0075) and the shipped pattern
	 * hands one store to every generation (ADR-0077): a demotion that applied to one
	 * generation of a shared store and not to its neighbours would be a claim no
	 * backend makes.
	 *
	 * It CLEARS on `dispose()`, because a later `init` builds new generations over
	 * whatever the factories hand back -- which is where becoming a writer again
	 * happens, since a store that has lost is never re-claimed (ADR-0077).
	 */
	demotion?: Demotion;
	/**
	 * WHAT THE TAB ELECTION MADE OF THIS TAB, or ABSENT where the app did not opt in
	 * (ADR-0097). `reader`: another tab holds the lock and indexes, this one answers
	 * reads from the shared store, `lastSync` stays empty, and the leader's progress
	 * is on the port (`mainThreadHost()`, `HostProgress`). `writer`: this tab holds
	 * the lock and indexes, with `tookOver` once it became the writer after another
	 * tab went away.
	 */
	election?: TabElectionState;
};

export type StatusState = {
	/**
	 * WHICH PHASE the indexer is in, which is where applications already switch to
	 * choose what to render.
	 *
	 * `InstallingStreamSeed` is the boot phase a published **stream seed** is
	 * written to the keeper in. It is here, beside the phases an app already
	 * handles, so that the boot becomes visible without every app learning a new
	 * field; WHAT the install then did is `SyncingState.streamSeed`, because a phase
	 * says what is happening and not what happened. The phase LEAVES this value the
	 * moment the install reaches a terminal outcome, back to `Idle` until the load
	 * moves it on -- an indexer that has finished installing and not yet been asked
	 * to load really is idle.
	 */
	state:
		| 'Idle'
		| 'InstallingStreamSeed'
		| 'Loading'
		| 'FetchingEventStream'
		| 'ProcessingEventStream'
		| 'CatchingUp'
		| 'IndexingLatest';
};

/**
 * What the hook needs from a deployment's processor.
 *
 * Structural rather than an import of `EntityEventProcessor`, so that
 * `@etherfold/browser` does not have to depend on one entity runtime in order to
 * type the path. `EntityEventProcessor` (`@etherfold/processor-entities`)
 * satisfies it; so would anything else that runs an entity processor against a
 * store.
 *
 * `state` is a READ HANDLE and not a state object: there is no initial state to
 * CREATE, because the state is already in the store and is read back through the
 * handle. The handle exists the moment the processor does, has stable identity,
 * and is what `load` and `process` hand back.
 *
 * There used to be a second shape here -- a `ProcessorKind` tag discriminating
 * this from the free-form `EventProcessorWithInitialState` a `KeepState` keeper
 * persisted whole. That path is gone (ADR-0037), so the tag discriminates
 * nothing and the call shape is the processor itself.
 */
export type EntityEventProcessorLike<ABI extends Abi, ProcessResultType, ProcessorConfig> = EventProcessor<
	ABI,
	ProcessResultType
> & {
	readonly state: ProcessResultType;
	configure(config: ProcessorConfig): void;
};

/**
 * THE SHAPE of this hook: the factories that BUILD a generation, rather than one
 * already-built processor over one already-built store.
 *
 * An indexer holds any number of **generations** -- a stream plus a fold over it
 * -- and one of them is canonical and answers every read. So it cannot be handed
 * a constructed processor and a constructed store: each generation folds into
 * its OWN state, and the container has to be able to build the next one.
 *
 * ```ts
 * const indexer = createIndexerState({
 *   // the signal bounds the CLAIM, so a storage that never answers is a refusal
 *   // an app can render rather than a wait with no end (see `createState`)
 *   createState: async (context, {signal}) =>
 *     openForWriting(await createBrowserStateStore(myProcessor.entities), {signal}),
 *   createProcessor: (store) => fromEntityProcessor(myProcessor)(store),
 * });
 * ```
 *
 * The order is `createState` then `createProcessor`, and it is the order a
 * generation's IDENTITY forces: the stream half is known from the source and the
 * stream config, and the FOLD half is `processorIdentity` where the arrival
 * derived one and the processor's own declared hash where it did not, so the
 * processor has to exist before the generation can be named -- which means the
 * state cannot be keyed on the finished name. The factories are per generation
 * instead, so the caller's own closure is what distinguishes this generation's
 * store from the next one's.
 *
 * There used to be a second accepted shape -- `createIndexerState(fromEntityProcessor(p)(store))`,
 * one already-built processor over one already-built store, which meant exactly
 * one generation. It is DELETED: an indexer that holds generations cannot be
 * handed one, so keeping it would have been a second call shape that could never
 * reach what the first one is for.
 */
export type BrowserGenerationSpec<ABI extends Abi, ProcessResultType, ProcessorConfig = undefined> = {
	/**
	 * Where THIS generation's state lives, CLAIMED. Called once, before its
	 * processor.
	 *
	 * It hands back a `WritableStateStore`, which is what `openForWriting` returns
	 * and the only way to obtain one: folding is writing, so the factory that builds
	 * a generation's store is where the claim is taken (ADR-0077). A reader never
	 * comes through here, which is the whole point of the narrowing -- a tab that only
	 * renders holds the store as a `StateStore` and cannot mutate it.
	 *
	 * The claim is per STORE INSTANCE and `openForWriting` is idempotent over one, so
	 * the shipped `createState: () => store` shape (one instance for every generation)
	 * takes ONE claim and every generation writes through it.
	 *
	 * ## FORWARD THE SIGNAL TO `openForWriting`
	 *
	 * ```ts
	 * createState: async (context, {signal}) =>
	 *   openForWriting(await createBrowserStateStore(processor.entities), {signal}),
	 * ```
	 *
	 * Taking a claim is one round trip to the storage, and a storage that never
	 * answers makes it hang for ever -- which is not hypothetical: on WebKit a
	 * database can be left permanently unable to run any transaction, and an
	 * unbounded claim there is an application stuck in `waiting` with nothing to
	 * render (`work/notes/findings/webkit-does-not-abort-a-terminated-workers-indexeddb-transaction.md`).
	 * The signal is this indexer's patience for the CLAIM and nothing else.
	 *
	 * **Give it to the CLAIM, not to everything this factory does.** It is sized for
	 * a single transaction (`claimWithinSeconds`, ten by default), so wrapping a
	 * snapshot download or a long migration in it would refuse a healthy deployment
	 * on a slow connection. Those have their own timeouts to state.
	 *
	 * Forwarding is a convention and not a guarantee, because a factory is the
	 * application's code: the signal is handed over, and an implementation that
	 * ignores it goes back to waiting for ever. That is the price of the factory
	 * being the app's, and it is why this is documented at every call site rather
	 * than enforced at one.
	 */
	createState: (
		context: GenerationContext,
		patience: ClaimPatience,
		/**
		 * The PUBLISHED BUNDLE this generation runs, present exactly when the spec
		 * names a `processorBundle`: it has already arrived by the time the state is
		 * built, so a store can be declared from the entities the bundle's own
		 * processor declares rather than from a second copy the app imported.
		 */
		bundle?: InstantiatedProcessorBundle,
		/**
		 * THE STATE SNAPSHOT A PUBLICATION INDEX NAMES FOR THIS GENERATION, present
		 * exactly when the hook was given a `publication` option, this is the generation
		 * built at `init`, and the index has an entry for it (ADR-0095). It is the two
		 * arguments the existing bootstrap takes, so the factory starts from it through
		 * `openAndBootstrap(backend, published.locations, {processor: published.processor})`,
		 * the snapshot-only mode. Absent, the factory opens its store as it would with no
		 * snapshot, and why is on `SyncingState.publication`.
		 */
		published?: PublicationSnapshot,
	) => WritableStateStore | Promise<WritableStateStore>;
	/**
	 * THE READER FACTORY: where a tab that does NOT index reads this state from
	 * (ADR-0097, D2). Optional, and it is half of the tab election's opt-in: the
	 * election runs only when the host is also given a `tabElection` name.
	 *
	 * It hands back the SAME storage `createState` would open, opened for READING
	 * (`openForReading`), plus the read handle over it -- no claim, no processor, no
	 * fetch. Derive it and `createState` from ONE store constructor, so the two can
	 * never name different databases (`stateFactoriesFrom`, `@etherfold/processor-entities`):
	 *
	 * ```ts
	 * ...stateFactoriesFrom({
	 *   open: (context, entities) => createBrowserStateStore(entities, {databaseName: `app-${context.stream}`}),
	 *   entities: processor.entities,
	 * }),
	 * ```
	 *
	 * Written by hand it is the same constructor with `openForReading`:
	 * `openForReading(await createBrowserStateStore(processor.entities, {databaseName: `app-${context.stream}`}))`
	 * and `{store, state: new EntityStateView(store)}`.
	 *
	 * A tab that does not hold the election's lock is built from this at once: its
	 * reads answer the shared store the leader writes, it follows the leader's
	 * state-moved signal and progress, and it queues for the lock. When it wins, it
	 * becomes the writer through `createState` exactly as a fresh start does
	 * (ADR-0078). The `bundle` is the published bundle where the spec runs one, as
	 * `createState` is handed it.
	 */
	openState?: (
		context: GenerationContext,
		bundle?: InstantiatedProcessorBundle,
	) => ReaderState<ProcessResultType> | Promise<ReaderState<ProcessResultType>>;
	/**
	 * The fold, over that state. The FACTORY, not its result: `processorIdentity` NAMES the generation.
	 *
	 * The third argument is the PUBLISHED BUNDLE this generation runs, present
	 * exactly when the spec names a `processorBundle`: its `processor` is the
	 * authoring object the bundle's own bytes made, which the factory wraps in the
	 * entity runtime over `state` the way it would wrap an imported one
	 * (`new EntityEventProcessor(state, bundle.processor)`). A module arrival is
	 * handed `undefined` and ignores it.
	 */
	createProcessor: (
		state: WritableStateStore,
		context: GenerationContext,
		bundle?: InstantiatedProcessorBundle,
	) =>
		| EntityEventProcessorLike<ABI, ProcessResultType, ProcessorConfig>
		| Promise<EntityEventProcessorLike<ABI, ProcessResultType, ProcessorConfig>>;
	/**
	 * THE IDENTITY THIS GENERATION WAS HANDED, where the ARRIVAL derived one: the
	 * fold half of the generation this spec registers.
	 *
	 * ADR-0086: an author cannot STATE a processor's identity, so it comes from what
	 * the processor IS. A tab running a published BUNDLE is named by the SHA-256 of
	 * those octets, which `processorBundle` derives from the bytes it runs (use that
	 * rather than supplying a hash here, which ADR-0095 refuses: a hash handed in
	 * beside a module names bytes the tab does not run), and an edited handler is a
	 * different generation whether or not anybody remembered to say so. Nothing here
	 * or below looks INSIDE the value -- it is COMPARED and RENDERED, and nothing in
	 * the tree parses one -- so neither this hook nor the container cares which
	 * arrival derived it.
	 *
	 * It is handed straight to `GenerationSpec.processorIdentity`
	 * (`@etherfold/core`) and is ALSO what this hook keys its own per-generation
	 * store record on, so the name the registry files and the name the scheduled
	 * prune looks a store up by cannot be two different values.
	 *
	 * ABSENT says only that no arrival named this fold before it was built: a tab
	 * handed a MODULE derives one from the module's handler sources the moment
	 * `createProcessor` has returned (`moduleProcessorIdentity`), and a module that
	 * cannot be named that way is refused rather than left nameless.
	 *
	 * It is PER GENERATION, which is why it sits here beside the factories rather
	 * than among the options: two generations given one identity would be ONE
	 * registry record, ONE state namespace and one fold of a stream two specs asked
	 * to fold separately.
	 */
	processorIdentity?: string;
	/**
	 * THE BUNDLE ARRIVAL: run the processor bundle a build PUBLISHED, fetched from
	 * `url`, and name this generation by the SHA-256 of those bytes (ADR-0095).
	 *
	 * The host fetches the bytes, hashes them exactly as `etherfold build` does,
	 * refuses them if they are not self-contained, and instantiates the processor
	 * FROM THOSE BYTES -- inside the worker, where the host is one -- before it builds
	 * this generation's state. The instantiated bundle is handed to `createProcessor`
	 * as its third argument, and its identity is what the generation is registered
	 * under, so a snapshot published for that bundle is one this tab can use.
	 *
	 * A refusal (`ProcessorBundleRefusedError`, with the refusal's `reason`) stops
	 * the host before anything is claimed or folded: `init` rejects with it on the
	 * main thread, and a worker host reports it as `phase: 'refused'` with the
	 * failure a tab reads across the port. A strict Content-Security-Policy is one of
	 * those refusals, `forbidden-by-policy`, and names the policy.
	 *
	 * It EXCLUDES `processorIdentity`: the identity of a bundle is derived from the
	 * bytes that run, never supplied beside them, and a spec naming both is refused
	 * as a wiring mistake. Development keeps the MODULE arrival (hot updates, the
	 * module identity); this is what a deployed tab runs.
	 */
	processorBundle?: ProcessorBundleSource;
	/**
	 * Which generations this indexer holds and which one is canonical.
	 *
	 * Defaults to a MEMORY registry under `BROWSER_GENERATION_CAPS`, because this
	 * hook knows no indexer NAME and a durable registry is addressed under one --
	 * inventing a name here would fork the discriminator the stream address
	 * already carries. A tab that holds one generation re-registers it on every
	 * boot and loses nothing by that; an app that keeps a superseded generation to
	 * move the pointer BACK to wants a durable one and passes
	 * `openGenerationRegistryOnIndexedDB(name, {dropState})`.
	 */
	registry?: GenerationRegistry;
};

type InitFunction<ABI extends Abi, ProcessorConfig = undefined> = ProcessorConfig extends undefined
	? (indexerSetup: {
			provider: EIP1193CoreProvider;
			source: IndexingSource<ABI>;
			config?: ProvidedIndexerConfig<ABI>;
		}) => Promise<void>
	: (
			indexerSetup: {
				provider: EIP1193CoreProvider;
				source: IndexingSource<ABI>;
				config?: ProvidedIndexerConfig<ABI>;
			},
			processorConfig: ProcessorConfig,
		) => Promise<void>;

/**
 * THE BROWSER INDEXING HOOK, AND THE MAIN-THREAD **indexer host** (ADR-0082).
 *
 * ```ts
 * // the state (and its cursor) live in a store the app chose, and a GENERATION
 * // builds its own: the hook is handed the factories, not their results
 * const indexer = createIndexerState({
 *   // the signal bounds the CLAIM, so a storage that never answers is a refusal
 *   // an app can render rather than a wait with no end (see `createState`)
 *   createState: async (context, {signal}) =>
 *     openForWriting(await createBrowserStateStore(myProcessor.entities), {signal}),
 *   createProcessor: (store) => fromEntityProcessor(myProcessor)(store),
 * });
 * ```
 *
 * ## It is a HOST, and `mainThreadHost()` is the port to it
 *
 * A **host** owns a **container** and drives it; three **hosting shapes** exist
 * in a browser and they differ ONLY in how a port is obtained. This function is
 * the MAIN-THREAD one -- it owns the container, opens the store for WRITING and
 * runs the loop -- so an app that wants the port surface rather than the
 * reactive triple joins a wire to it and never constructs a second indexer:
 *
 * ```ts
 * const port = connectToIndexerHost(indexer.mainThreadHost(), {watch: false});
 * ```
 *
 * What that buys is that the code an app writes AGAINST the port is identical
 * across the three shapes, so moving the fold into a worker later is a change to
 * one line of wiring. What it COSTS here is the whole reason a dedicated worker
 * is the default: the fold runs on the UI thread, so a tab that hosts its own
 * indexer janks while it renders.
 *
 * There is deliberately no second main-thread constructor beside this one
 * (ADR-0082). `serveIndexerHost` is the WORKER hosts' driver, reached through
 * `hostIndexerInThisWorker` / `hostIndexerInThisSharedWorker` from inside a
 * worker entry point; what runs on this thread is this function.
 *
 * ## Where the state is persisted, and by whom
 *
 * NOT here, and not by a keeper this hook holds. The processor persists through
 * the store it CLAIMED, which writes the sync cursor in the SAME transaction as the
 * block it describes (ADR-0027) -- which is why the cursor lives behind the
 * storage seam at all. The invariant that buys is that a processor's state and
 * its cursor never diverge: a reader never comes back to state that has advanced
 * past its recorded position, or the reverse, however the tab died.
 *
 * This used to be one of two persistence models, the other being a `KeepState`
 * keeper that wrote `{state, lastSync}` as one blob because a blob has no
 * transaction to join. That path is deleted (ADR-0037), and with it the `kind`
 * tag that told the two apart and the `keepState` option that fed one of them.
 *
 * ## And what a RELOAD does
 *
 * The state comes back from the STORE, so how far it survives is a property of
 * the backend the application chose: versioned rows in IndexedDB (the default,
 * ADR-0024) resume from the cursor, and `@etherfold/state-store-patch` is
 * memory-only by design (ADR-0023) and starts over. That is not a defect of the
 * light store; it reports `durability: 'memory-only'` in its capabilities, which
 * the read handle exposes, so an app can learn it at startup instead of from an
 * empty tab.
 */
export function createIndexerState<ABI extends Abi, ProcessResultType, ProcessorConfig = undefined>(
	spec: BrowserGenerationSpec<ABI, ProcessResultType, ProcessorConfig>,
	options?: {
		catchupThreshold?: number;
		trackNumRequests?: boolean;
		logRequests?: boolean;
		keepStream?: ExistingStream<ABI>;
		/**
		 * INSTALL A PUBLISHED STREAM SEED into `keepStream` at `init`, before the
		 * generation loads.
		 *
		 * The documented default way to seed a stream, and a convenience over calling
		 * `installStreamSeed` yourself: this hook sequences the call and publishes what
		 * it did on `syncing.streamSeed` and `status.state`. See
		 * `BrowserStreamSeedOptions` for the trust contract, which is the caller's.
		 *
		 * It needs a `keepStream`, because a seed is a stream and there is nothing to
		 * install into without one; asking for a seed with no keeper RAISES at `init`
		 * rather than being reported as a refusal, since it is a wiring mistake in the
		 * caller's own source and no location makes it right.
		 */
		seed?: BrowserStreamSeedOptions;
		/**
		 * START FROM A PUBLICATION INDEX (`publication.json`, ADR-0095): the list of
		 * locations a build publishes one at, failed over between in order.
		 *
		 * At `init` the hook reads the first index any location serves and picks the
		 * STATE SNAPSHOT entry for the generation it builds, by that generation's stream
		 * digest AND processor identity: the entry is handed to `createState` (its fourth
		 * argument), which starts from it through the existing bootstrap. An entry for
		 * this processor over another stream is refused by name and nothing is
		 * installed. The STREAM SEED the index lists for this stream is installed into
		 * `keepStream` ONLY when `seed` asks for it; by default only the index and the
		 * snapshot are fetched. What the lookup gave is on `syncing.publication`.
		 *
		 * The snapshot entry is chosen by identity before the state is built, so the
		 * generation needs one by then: run the published bundle (`processorBundle`).
		 */
		publication?: BrowserPublicationOptions;
		/**
		 * HOW LONG A RETURNING TAB MAY SPEND CATCHING UP before it starts from the
		 * published snapshot instead, in seconds (ADR-0096). Defaults to
		 * `DEFAULT_CATCH_UP_WITHIN_SECONDS` (thirty).
		 *
		 * It applies to a tab that already HOLDS local state and whose `publication`
		 * names a snapshot for its generation further along than that state. Such a tab
		 * catches up from its own cursor; after every advance it estimates how long the
		 * rest of the gap to the tip will take, from the blocks the advances so far
		 * covered and the time they took, and if that estimate exceeds this budget it
		 * ABANDONS the catch-up: the generation is built again with `createState` handed
		 * `replaceLocal: true`, the existing install wipes the local state and installs the
		 * snapshot, and indexing resumes from the snapshot's cursor. The switch is
		 * reported on `syncing.publication` as `switched` / `over-budget`, with the
		 * estimate and this budget.
		 *
		 * `'always'` means always catch up yourself, however long it takes. The snapshot
		 * is then taken only on a failure no catch-up survives: a node that refuses the
		 * catch-up as an archive refusal (`ArchiveRefusedError`), which switches a tab
		 * with a usable snapshot whatever this says (`switched` / `archive-refused`), and
		 * is reported exactly as before where there is none.
		 *
		 * ONE value. Choosing it per chain (a slow chain or a rate-limited node wants a
		 * smaller one) is the APP's business, for instance from its deployment tooling's
		 * chain info: this package carries no per-chain table. A fresh tab is unaffected,
		 * since it starts from the snapshot anyway.
		 */
		catchUpWithinSeconds?: number | 'always';
		/**
		 * WHEN the canonical pointer moves to a generation added beside the live one.
		 *
		 * PASSED THROUGH and never defaulted here. `on-catch-up` is the default in
		 * every runtime, and this hook deliberately does not select one of its own:
		 * the axis that would justify a browser-specific value is DEVELOPMENT versus
		 * PRODUCTION, and nothing in a browser build can detect which it is in, so a
		 * runtime default would be a guess with `immediate`'s consequences. A
		 * developer who wants their edit to answer straight away says
		 * `{promotion: {policy: 'immediate'}}`; a shipped app says nothing and gets
		 * the safe one.
		 */
		promotion?: PromotionConfig;
		/**
		 * How many versions ONE of this loop's scheduled prunes may delete. Defaults
		 * to `DEFAULT_PRUNE_BUDGET`.
		 *
		 * The budget is per PASS, and the loop comes back on its next cycle for
		 * whatever a pass could not finish, so this is a smoothness knob rather than a
		 * limit on what is reclaimed. Lower it for a tab doing animation work beside
		 * its indexing; raise it for one that has just been given a window after
		 * running unbounded and wants the backlog gone sooner.
		 *
		 * What it is NOT is a way to turn pruning off. A store prunes because its
		 * retention states a FLOOR, and a deployment that wants nothing dropped says
		 * so where retention is configured (`unbounded`, which is the default) rather
		 * than by starving the schedule -- a store bounded in what it answers and
		 * unbounded in what it holds is strictly worse than either honest position.
		 */
		pruneBudget?: number;
		/**
		 * How long this indexer waits for a generation's WRITER CLAIM, in seconds.
		 * Defaults to `DEFAULT_CLAIM_WITHIN_SECONDS` (ten).
		 *
		 * It is handed to `createState` as a signal to forward to `openForWriting`,
		 * and it exists because a claim CAN hang: a store whose storage never answers
		 * leaves an application in `waiting` for ever with nothing to render
		 * (`utils/claim.ts` says why, and which engine made it necessary). Ten seconds
		 * is a thousand times a healthy claim.
		 *
		 * Raise it for a storage that is genuinely slow to take a claim. It does NOT
		 * bound the rest of `createState` -- a snapshot install is not measured by it
		 * -- and it cannot be enforced, because the factory is the application's: a
		 * `createState` that ignores the signal waits exactly as long as it used to.
		 */
		claimWithinSeconds?: number;
		/**
		 * ONE TAB INDEXES AND THE OTHERS READ (ADR-0097): the name of the Web Lock the
		 * app's tabs elect their indexing tab with. ON only together with the spec's
		 * reader factory (`openState`) and where `navigator.locks` exists; otherwise this
		 * hook behaves exactly as it did without it.
		 *
		 * A tab that finds the lock free is the writer and `init` resolves as it always
		 * did. A tab that finds it held is built from `openState` instead: `init`
		 * resolves with no container, `state` answers from the shared store, reads over
		 * `mainThreadHost()` answer from it too, and the port reports the LEADER's
		 * progress. `startAutoIndexing()` is remembered rather than run, and every
		 * advance answers `undefined`. When the lock is released (the leader's tab closed
		 * or crashed) this tab takes over: it builds its generation through
		 * `createState`, claims, and indexes forward from the stored cursor, starting the
		 * auto-index loop if it was asked for.
		 *
		 * With `foregroundTakeover` on (the default), this tab's `document.visibilityState`
		 * decides the rest: a reader visible past the settle time while the leader is
		 * hidden takes the lease, and a leader whose lease is taken DEMOTES
		 * (`syncing.demotion.reason === 'lease-lost'`), abandons its in-flight batch,
		 * reads again from `openState` and queues for the lock once more.
		 */
		tabElection?: TabElection;
		// Optional factory used to construct the underlying IndexerGeneration. Receives the same
		// arguments (already request-tracked/logged provider, configured processor, source, config)
		// that would otherwise be passed to `new IndexerGeneration(...)`. Useful for injecting a
		// subclass, a shared instance, or a spy/fake in tests. Defaults to
		// `new IndexerGeneration(...)`.
		//
		// The processor arrives as the `EventProcessor` the core drives, which is all
		// `new IndexerGeneration(...)` takes. This is the container's
		// `createGeneration`: one of these is built per generation.
		//
		// The fifth argument is the IDENTITY this generation was registered under --
		// what the arrival supplied, or the processor's own declared hash where none did
		// (ADR-0086). Forward it (`{processorIdentity}` on `IndexerGenerationOptions`)
		// or the engine this factory builds answers to a different name than the
		// registry filed. A four-parameter factory still compiles, which is exactly why
		// it is said here: nothing but this sentence would warn a caller that dropped it.
		createIndexer?: (
			provider: EIP1193CoreProvider,
			processor: EventProcessor<ABI, ProcessResultType>,
			source: IndexingSource<ABI>,
			config: ProvidedIndexerConfig<ABI>,
			processorIdentity: string,
		) => IndexerGeneration<ABI, ProcessResultType>;
	},
) {
	const {
		$state: $syncing,
		set: setSyncing,
		readable: readableSyncing,
	} = createStore<SyncingState<ABI>>({
		waitingForProvider: true,
		loading: false,
		autoIndexing: false,
		catchingUp: false,
		fetchingLogs: false,
		processingFetchedLogs: false,
		numRequests: options?.trackNumRequests ? 0 : undefined,
		nonCanonicalGenerations: [],
	});

	/**
	 * The budget every scheduled prune spends, validated HERE rather than on the
	 * first cycle that would have used it.
	 *
	 * It is the seam's own check (`pruneBudget`, `@etherfold/state-store`), so a
	 * nonsense budget is refused in the same words wherever it is written -- and it
	 * lands where the app configured it instead of becoming a logged failure once
	 * per cycle for ever. Zero in particular is refused rather than read as "do
	 * nothing": a caller that computed a budget wrongly would otherwise watch a
	 * prune run on schedule while the store grew.
	 */
	const scheduledPruneBudget = pruneBudget({maxVersions: options?.pruneBudget ?? DEFAULT_PRUNE_BUDGET});

	const {set: setStatus, readable: readableStatus} = createStore<StatusState>({state: 'Idle'});
	/**
	 * There is nothing to publish until `init` has built the generation.
	 *
	 * The state is a READ HANDLE onto a store, and neither exists before the
	 * factories have been called -- which is the whole point of taking factories.
	 * `init` publishes the container's INDIRECT handle the moment it does.
	 */
	const {set: setState, readable: readableState} = createRootStore<ProcessResultType>(undefined as ProcessResultType);

	/** The container this hook drives, once `init` has opened it. */
	let indexer: Indexer<ABI, ProcessResultType> | undefined;
	/**
	 * WHICH OF THE FIVE COARSE THINGS THE FOLD IS DOING, as a **port** reports it.
	 *
	 * Kept beside `status.state` rather than derived from it, because the two answer
	 * different questions and one of them would be WRONG if translated. `StatusState`
	 * carries this thread's finer vocabulary (`FetchingEventStream`,
	 * `ProcessingEventStream`) and reaches `IndexingLatest` through
	 * `catchupThreshold`, which is a presentation smoothing knob -- twenty blocks from
	 * the tip is "latest" for a UI that would otherwise flicker. `SyncPhase.at-tip` is
	 * the DRIVER's own condition -- every generation the container holds is level with
	 * its tip, as `host/pacing.ts` decides it for all three hosting shapes -- and
	 * nothing else, which is what every hosting shape means by it. Deriving one from
	 * the other would make a port say "live" over a fold that is still fetching.
	 */
	let hostPhase: SyncPhase = 'waiting';
	/** WHY the loop stopped, where it stopped on something waiting cannot fix. */
	let hostFailure: PortError | undefined;
	/** How many times this hook was stopped, read as a stamp across the first load (see `startAutoIndexing`). */
	let stops = 0;
	/** How many times this hook was disposed, read as a stamp across a run's retries (see `indexToLatest`). */
	let disposals = 0;
	/** What the last attempt met and the loop is waiting to ask again, as `HostProgress.retrying` reports it. */
	let hostRetrying: PortError | undefined;
	/** Every wire a `mainThreadHost()` handed out and has not been let go of. */
	const wires = new Set<MainThreadHosting>();
	/**
	 * WHO IS LISTENING FOR THE **state-moved signal**, held HERE rather than on the
	 * container.
	 *
	 * The same forwarder the worker hosts keep (`host/serve.ts`), and it spans the
	 * same gap from the other side: a port to this thread can be obtained BEFORE
	 * `init` has opened a container, and the container is REPLACED by a later
	 * `init` after a `dispose`. A subscriber holds this set, which outlives both, so
	 * a tab is not obliged to re-attach around a lifecycle it cannot see.
	 *
	 * It is a FORWARDER and never a second producer: what a handler is called with
	 * is the value `@etherfold/core` published, by reference (ADR-0083).
	 */
	const stateMovedHandlers = new Set<StateMovedHandler>();
	/** This hook's ONE subscription to its container's signal, while a container exists. */
	let detachFromContainer: StateMovedDetach | undefined;
	/** The processor configuration `init` was given, so a generation added later is built with it. */
	let processorConfigUsed: ProcessorConfig | undefined;
	/** The auto-index cycle in flight, so a STOP can resolve once it has LANDED. */
	let cycling: Promise<void> | undefined;

	/**
	 * A READ ACROSS THE PORT MAY ARRIVE BEFORE THE FIRST STORE EXISTS, and waits
	 * rather than being refused.
	 *
	 * The same rule the worker hosts follow, for the same reason: waiting is the
	 * honest answer to "read me the rows" while the store is moments away, and what
	 * must never happen is waiting FOREVER -- so a `dispose()` before any `init`
	 * rejects it and a later `init` gives it a fresh one.
	 */
	let announceFirstState!: () => void;
	let refuseFirstState!: (error: unknown) => void;
	let firstState!: Promise<void>;
	function expectFirstState(): void {
		firstState = new Promise<void>((resolve, reject) => {
			announceFirstState = resolve;
			refuseFirstState = reject;
		});
		// Nobody may ever read, and a promise that rejects with no handler is a warning
		// in every runtime this ships to.
		firstState.catch(() => undefined);
	}
	expectFirstState();

	/**
	 * THE TAB ELECTION (ADR-0097), resolved once: `undefined` unless the app named one
	 * AND gave a reader factory AND this runtime has `navigator.locks`, which is what
	 * keeps every other configuration exactly as it was.
	 */
	const election = electionFor(options?.tabElection, spec.openState !== undefined);
	/** This tab's place in the election, from `init` to `dispose`. */
	let candidacy: Candidacy | undefined;
	/** Where the leader publishes and the readers listen, under the election's name. */
	let electionChannel: StateMovedAcrossTabs | undefined;
	/** The READER this tab is built from while another tab holds the lock. */
	let reading: ReaderState<ProcessResultType> | undefined;
	/** The reader seat being built, which a takeover waits for. */
	let seating: Promise<void> | undefined;
	/** Stop following the leader's channel (the reader's two subscriptions). */
	let stopFollowing: (() => void) | undefined;
	/** The leader's last report, which is what a reader's port reports. */
	let leaderProgress: HostProgress | undefined;
	/** The generation the leader last named on the state-moved signal, which a reader's queries report. */
	let leaderGeneration: string | undefined;
	/** The context a reader seat was opened for, which names its generation before the leader has. */
	let readerContext: GenerationContext | undefined;
	/** The last report this tab published as the leader, so a repeat is not posted. */
	let publishedAsLeader: HostProgress | undefined;
	/** `startAutoIndexing()` was asked of a reader, so a takeover starts the loop. */
	let wantsAutoIndexing = false;
	/** THE FOREGROUND TAKEOVER (ADR-0097, D4 as amended): its settle time, or `undefined` where it is off. */
	const foreground = foregroundTakeoverOf(election);
	/** This tab's visibility, followed from `document` while the foreground takeover is on. */
	let ownVisibility: TabVisibility | undefined;
	let stopFollowingVisibility: (() => void) | undefined;
	/** The settle timer a READER runs, which takes the lease from a backgrounded leader. */
	let settle: ReturnType<typeof watchForBackgroundedLeader> | undefined;
	/**
	 * WHICH TENURE this tab is in: bumped on every takeover and every displacement,
	 * so a fresh start that was displaced before it finished knows it is stale.
	 */
	let tenure = 0;

	/**
	 * THIS TAB'S SEAT, as `syncing.election` reports it: the role and why, plus the
	 * visibility a leader publishes for the foreground takeover.
	 */
	function setSeat(
		role: TabElectionRole,
		how: {tookOver?: boolean; takeoverReason?: TakeoverReason; displaced?: boolean} = {},
	): void {
		setSyncing({election: seatOf(role, how)});
	}
	function seatOf(
		role: TabElectionRole,
		how: {tookOver?: boolean; takeoverReason?: TakeoverReason; displaced?: boolean},
	): TabElectionState {
		return {
			name: election!.name,
			role,
			tookOver: how.tookOver ?? false,
			...(how.takeoverReason ? {takeoverReason: how.takeoverReason} : {}),
			...(how.displaced ? {displaced: true} : {}),
			...(foreground && ownVisibility ? {visibility: ownVisibility} : {}),
		};
	}
	/** The visibility moved: the same seat, re-reported, and the leader re-publishes it. */
	function refreshSeat(): void {
		const current = $syncing.election;
		if (!current) return;
		setSyncing({election: seatOf(current.role, current)});
		publishToPort();
	}

	/** A reader: it holds a reader seat and no container. */
	function isReading(): boolean {
		return reading !== undefined && !indexer;
	}

	/** Tell every attached wire where the fold is, if it MOVED. See `ServedCases.publish`. */
	function publishToPort(): void {
		for (const wire of wires) wire.publish();
		// THE LEADER PUBLISHES; it is not polled. Only a tab that holds the lock and a
		// container says where the fold is, and a repeat is not posted.
		if (electionChannel && $syncing.election?.role === 'writer') {
			// Before the container is open, the SEAT alone, so a visible reader hears that a
			// leader exists during its fresh start rather than taking the silence for a
			// frozen tab.
			const report = indexer
				? hostProgress()
				: leaderAnnouncement({host: 'main-thread', scope: executionScopeName()}, $syncing.election);
			if (!publishedAsLeader || !sameProgress(publishedAsLeader, report)) {
				publishedAsLeader = report;
				electionChannel.publishProgress(report);
			}
		}
	}

	/** Move the port's phase and say so. A move to the phase it is already in posts nothing. */
	function enterHostPhase(next: SyncPhase): void {
		hostPhase = next;
		publishToPort();
	}
	// `ReturnType<typeof setTimeout>` rather than `number`: this module is browser
	// code, but its own test tooling puts node's typings in scope, and the handle is
	// only ever passed back to `clearTimeout`, which takes either.
	let indexingTimeout: ReturnType<typeof setTimeout> | undefined;
	/**
	 * A new head was announced while a cycle was in flight, so the next rest is
	 * skipped once (see `wakeAutoIndexing`).
	 */
	let headAnnounced = false;
	/** The loop is waiting out the pause after a retryable failure, which a head does not end. */
	let retryPending = false;
	let autoIndexingInterval: number = 4;

	/**
	 * WHETHER THIS TAB HAS STOPPED BEING A WRITER, and why. `undefined` while it is one.
	 *
	 * Held here as well as published on `syncing`, because it GATES every path that
	 * would write: a demoted tab that re-entered `setupIndexing` would load, fold and
	 * be refused all over again -- which is the loop the demotion exists to end. It
	 * is one-way for the life of this container: a writer never re-claims a store it
	 * lost (ADR-0077), so it is cleared only by `dispose`, after which a new `init`
	 * builds new generations over whatever the factories hand back.
	 */
	let demotion: Demotion | undefined;

	/**
	 * How many times the canonical pointer has moved.
	 *
	 * Read as a STAMP across an advance, to answer "did the pointer move while that
	 * call was running?". A cycle the pointer moved in returns the cursor of the
	 * generation that was canonical when it STARTED (`Indexer.indexMore` resolves
	 * the canonical generation before its loop), and publishing that afterwards
	 * would put the RETIRED generation's cursor back into `syncing` -- undoing the
	 * container's own re-publish, and leaving `checkTxInclusion` answering from a
	 * window nothing maintains.
	 */
	let promotions = 0;

	/**
	 * WHERE EACH GENERATION'S STATE LIVES, so the cycle can prune what this
	 * indexer holds.
	 *
	 * Keyed by the generation the store belongs to, because that is the thing that
	 * comes and goes: a generation dropped on promotion takes its state with it,
	 * and a hook holding every store it ever built would go on pruning a database
	 * that was deleted underneath it. The key is the generation's own identity
	 * (`{stream, processor}`), computed from exactly what the container registers.
	 *
	 * It is recorded rather than asked for, because there is nothing to ask: the
	 * container hands out a `HeldGeneration` carrying the record, the engine and
	 * the fold, and deliberately not the store -- a generation's state is the
	 * caller's own object, built by the caller's own factory. This hook CALLED that
	 * factory, so it is the one place that knows.
	 *
	 * Which is also the limit of what it can know: a store handed in ALREADY BUILT,
	 * which is what `updateProcessor` takes, was not built through a factory here.
	 * That is the same store in the ordinary case (a hot reload rebuilds the
	 * processor over the tab's existing database), and a swap onto a genuinely
	 * different store is prunable again after the next `init`.
	 */
	const statesByGeneration = new Map<string, WritableStateStore>();

	/** A generation's identity as a map key: the two halves the registry records. */
	function generationKey(id: {stream: string; processor: string}): string {
		return `${id.stream}/${id.processor}`;
	}

	// Serializes reconfiguration (updateIndexer/updateProcessor) so that overlapping calls
	// (e.g. a slow deploy's source change racing a processor change, in either order) run one fully
	// settled then the next, in arrival order, instead of interleaving their reset/reinit/load phases
	// on the same indexer instance.
	let reconfigureQueue: Promise<unknown> = Promise.resolve();
	function serializeReconfigure<T>(fn: () => Promise<T>): Promise<T> {
		// chain after the previous reconfigure regardless of whether it succeeded or failed
		const run = reconfigureQueue.then(fn, fn);
		// keep the chain alive even if this step rejects (so a failure does not poison the queue)
		reconfigureQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/**
	 * The two factories, as the container takes them: state first, then the fold
	 * over it.
	 *
	 * Shared by `init` and `addGeneration`, so a generation added beside the live
	 * one is built exactly as the first one was -- including the read HANDLE
	 * (`stateOf`), which is what lets the container answer from a generation that
	 * has folded nothing yet, and which is what a just-promoted generation IS.
	 */
	/** See the option, and `utils/claim.ts` for why a host owns this number at all. */
	const claimWithinSeconds = options?.claimWithinSeconds;

	function generationSpecFor(
		createState: BrowserGenerationSpec<ABI, ProcessResultType, ProcessorConfig>['createState'],
		createProcessor: BrowserGenerationSpec<ABI, ProcessResultType, ProcessorConfig>['createProcessor'],
		processorConfig?: ProcessorConfig,
		arrival?: {processorIdentity?: string; processorBundle?: ProcessorBundleSource},
		source?: IndexingSource<ABI>,
		/**
		 * The snapshot the publication names, for the ONE generation `init` builds (and
		 * builds again on a switch). See `PublishedStart.snapshotFor`.
		 */
		snapshotFor?: ReturnType<PublishedStart<ABI>['snapshotFor']>,
	) {
		// ONE translation for every host (`generationSpec.ts`): what is this hook's own is
		// WHERE it records a generation's store, so the scheduled prune and the port's
		// reads find it.
		return generationSpecOf<ABI, ProcessResultType, ProcessorConfig>({
			createState,
			createProcessor,
			processorConfig,
			arrival,
			source,
			claimWithinSeconds,
			snapshotFor,
			recordState(id, state) {
				// The FIRST one wins: overwriting would point this at a store nothing writes
				// to and quietly stop pruning the one that is growing.
				const key = generationKey(id);
				if (!statesByGeneration.has(key)) {
					statesByGeneration.set(key, state);
				}
			},
		});
	}

	/**
	 * THE POINTER MOVED, so what this hook derived from the retired generation goes
	 * with it.
	 *
	 * `syncing.lastSync` is not decoration: `checkTxInclusion` answers from it, and
	 * the retired generation's unconfirmed window would report a transaction as
	 * INCLUDED that the generation now answering has not reached -- which is the
	 * double-counted optimistic update the whole verdict exists to prevent. So it is
	 * dropped here, and the container re-publishes the new canonical generation's
	 * own cursor immediately after IF it has one. Where it has none (an `immediate`
	 * promotion, which is canonical before it has caught up), nothing replaces it
	 * and `checkTxInclusion` answers `unknown` / `not-synced` -- which is the honest
	 * answer rather than a missing one.
	 */
	function onPromoted(promoted: GenerationRecord) {
		promotions++;
		clearSyncingStateForReconfigure();
		// The promoted generation is passed IN rather than read back, because this
		// fires BEFORE the container applies the move on the read path (that is the
		// whole point of the callback: a consumer drops what it derived from the
		// retired generation before it is told to re-read). Asking `indexer.canonical`
		// here would still answer with the generation being superseded, and the one
		// just promoted would be reported as a successor to itself.
		reportGenerationProgress(promoted);
	}

	/**
	 * WHICH GENERATIONS ARE NOT ANSWERING READS, and how far each has caught up.
	 *
	 * Derived from the container on demand rather than accumulated here: it already
	 * keeps every generation's cursor (the promotion trigger is a comparison
	 * between two of them), and a second copy in this hook would be a second thing
	 * to keep true across promotion, revert and drop.
	 *
	 * `canonicalNow` exists for the one caller that knows better than the container
	 * does -- see `onPromoted`.
	 */
	function reportGenerationProgress(canonicalNow?: GenerationRecord) {
		if (!indexer) {
			setSyncing({nonCanonicalGenerations: []});
			return;
		}
		const generations = indexer.generations;
		// `canonical` is a generation and never nothing: `init` opens the container with
		// a spec, and a container that could not resolve a canonical generation refuses
		// to open at all rather than holding none.
		const canonical = canonicalNow ?? indexer.canonical.record;
		const isCanonical = (record: GenerationRecord) => sameGeneration(record, canonical);
		const canonicalCursor = generations.find((generation) => isCanonical(generation.record))?.lastSync?.lastToBlock;
		setSyncing({
			nonCanonicalGenerations: generations
				.filter((generation) => !isCanonical(generation.record))
				.map((generation) => {
					const lastToBlock = generation.lastSync?.lastToBlock;
					return {
						record: generation.record,
						follows: generation.follows,
						lastToBlock,
						// floored at zero: a generation AHEAD of the canonical one (which `manual`
						// allows) is not behind by a negative number, it is not behind. The two
						// cursors are both reported for an app that needs the exact relation.
						blocksBehind:
							lastToBlock === undefined || canonicalCursor === undefined
								? undefined
								: Math.max(0, canonicalCursor - lastToBlock),
					};
				}),
		});
	}

	async function init(
		indexerSetup: {
			provider: EIP1193CoreProvider;
			source: IndexingSource<ABI>;
			config?: ProvidedIndexerConfig<ABI>;
		},
		processorConfig?: ProcessorConfig,
	) {
		if (indexer || reading || candidacy) {
			throw new Error(`already initialised`);
		}
		if (election) {
			// ONE TAB INDEXES (ADR-0097). A tab that finds the lock free leads from the
			// start and goes on exactly as a tab with no election; one that finds it held
			// is built from the reader factory and waits in the queue.
			electionChannel = openStateMovedChannel(tabElectionName(election));
			if (foreground) {
				// THE TAB'S OWN VISIBILITY, read here because this IS the tab. A scope with no
				// document reports none, and a leader reporting none is never displaced.
				settle = watchForBackgroundedLeader({
					settleMs: foreground.settleMs,
					eligible: () =>
						isReading() &&
						$syncing.election?.role === 'reader' &&
						ownVisibility === 'visible' &&
						leaderIsDisplaceable(leaderProgress),
					take: () => candidacy?.takeFromBackgroundedLeader(),
				});
				stopFollowingVisibility = followDocumentVisibility((visibility) => {
					ownVisibility = visibility;
					refreshSeat();
					settle?.reconsider();
				});
			}
			const standing = standForElection(election, {
				onTakeover: (reason) => void takeOver(standing, indexerSetup, processorConfig, reason),
				onDisplaced: () => void stepDown(standing, indexerSetup, processorConfig),
			});
			candidacy = standing;
			if (!(await standing.atOnce)) {
				if (candidacy !== standing) return;
				seating = seatAsReader(indexerSetup, processorConfig);
				return seating;
			}
			tenure++;
			setSeat('writer');
			publishToPort();
		}
		return initAsWriter(indexerSetup, processorConfig);
	}

	/**
	 * A READER SEAT (ADR-0097, D2): the shared store opened for reading through the
	 * app's `openState`, published on `state`, answering reads over the port, and
	 * following the leader over the election channel. No claim, no processor, no
	 * fetch, so nothing here can demote the tab that is writing.
	 */
	async function seatAsReader(
		indexerSetup: {source: IndexingSource<ABI>; config?: ProvidedIndexerConfig<ABI>},
		processorConfig?: ProcessorConfig,
	): Promise<void> {
		processorConfigUsed = processorConfig;
		const context = readerContextOf(indexerSetup.source, {...indexerSetup.config});
		const seat = await openReader(spec.openState!, context, spec.processorBundle);
		reading = seat;
		readerContext = context;
		setState(seat.state);
		const channel = electionChannel!;
		const detachMoved = channel.onStateMoved((moved) => {
			// The handle is the same object; publishing it again is what tells a subscriber
			// of `state` to re-read, exactly as a fold's own update does.
			if (reading) setState(reading.state);
			leaderGeneration = moved.generation;
			for (const handler of [...stateMovedHandlers]) handler(moved);
		});
		const detachProgress = channel.onProgress((progress) => {
			leaderProgress = progress;
			publishToPort();
			settle?.reconsider();
		});
		stopFollowing = () => {
			detachMoved();
			detachProgress();
			leaderProgress = undefined;
			leaderGeneration = undefined;
		};
		setSyncing({waitingForProvider: false});
		// A DISPLACED leader keeps saying so while it reads, until it takes over again.
		if ($syncing.election?.role !== 'reader') setSeat('reader');
		announceFirstState();
		publishToPort();
		settle?.reconsider();
	}

	/**
	 * THE LOCK WAS RELEASED TO THIS TAB: the leader's tab or worker went away. Become
	 * the writer through the ordinary fresh start (ADR-0078's recovery path): build the
	 * generation through `createState`, claim, load the stored cursor and index
	 * forward from it.
	 */
	async function takeOver(
		standing: Candidacy,
		indexerSetup: Parameters<typeof initAsWriter>[0],
		processorConfig?: ProcessorConfig,
		reason: TakeoverReason = 'leader-gone',
	): Promise<void> {
		const mine = ++tenure;
		await seating?.catch(() => undefined);
		// Disposed (or re-initialised) while queued: this is somebody else's election now.
		// Displaced again while the seat was being built: the lease is not this tab's.
		if (candidacy !== standing || indexer || tenure !== mine) return;
		settle?.reconsider();
		stopFollowing?.();
		stopFollowing = undefined;
		try {
			// A NEW CLAIM, so a demotion this tab met when its lease was last taken does not
			// survive it: `createState` is called again, which is ADR-0077's "a demoted
			// writer becomes one again by claiming again".
			demotion = undefined;
			setSyncing({demotion: undefined});
			setSeat('writer', {tookOver: true, takeoverReason: reason});
			// Heard by the other tabs at once, before the container opens.
			publishToPort();
			await initAsWriter(indexerSetup, processorConfig);
			if (tenure !== mine) {
				// DISPLACED DURING THE FRESH START: what it built is let go at once.
				letGoOfTheWriter();
				return;
			}
			reading = undefined;
			publishToPort();
			namedLogger.info(
				reason === 'leader-backgrounded'
					? `this tab TOOK THE LEASE of election "${election!.name}" from a backgrounded leader`
					: `this tab TOOK OVER as the indexing tab of election "${election!.name}"`,
			);
			if (wantsAutoIndexing) {
				await startAutoIndexing(autoIndexingInterval);
			}
		} catch (error) {
			if (tenure !== mine) return;
			namedLogger.error(`this tab won the tab election and could not start indexing`, error);
			setSyncing({error: {message: (error as Error)?.message ?? String(error), id: 'TAKEOVER_FAILED'}});
		}
	}

	/**
	 * A VISIBLE TAB TOOK THE LEASE (ADR-0097, D4 as amended): stop writing through the
	 * ordinary demotion (the in-flight batch is abandoned, the cursor dropped, the
	 * reason `lease-lost`), let go of the container, and read again from `openState`,
	 * following the new leader. The candidacy has already queued for the lock again,
	 * so this tab takes over once more when that tab goes away.
	 */
	function stepDown(
		standing: Candidacy,
		indexerSetup: Parameters<typeof initAsWriter>[0],
		processorConfig?: ProcessorConfig,
	): void {
		if (candidacy !== standing) return;
		tenure++;
		const wasIndexing = $syncing.autoIndexing || wantsAutoIndexing;
		// The reader seat FIRST, synchronously: from here this tab publishes nothing as the
		// leader, so a stale report of its own cannot reach the other tabs.
		setSeat('reader', {displaced: true});
		if (indexer) {
			demote('lease-lost', {keepCandidacy: true});
			letGoOfTheWriter();
		}
		// Remembered, so a later takeover starts the loop again.
		wantsAutoIndexing = wasIndexing;
		seating = seatAsReader(indexerSetup, processorConfig).catch((error) => {
			namedLogger.error(`a displaced leader could not open its reader`, error);
		});
	}

	/**
	 * LET GO OF THE CONTAINER a displaced writer held: its callbacks, its stores and
	 * everything derived from them. Its store stays readable through the reader seat
	 * that replaces it, which opens the same storage through `openState`.
	 */
	function letGoOfTheWriter(): void {
		if (indexingTimeout) {
			clearTimeout(indexingTimeout);
			indexingTimeout = undefined;
		}
		if (indexer) {
			indexer.disableProcessing();
			indexer.onLoad = undefined;
			indexer.onLastSyncUpdated = undefined;
			indexer.onStateUpdated = undefined;
			indexer.onPromoted = undefined;
		}
		detachFromContainer?.();
		detachFromContainer = undefined;
		indexer = undefined;
		statesByGeneration.clear();
		boot = undefined;
		publishedStart.reset();
		publishedAsLeader = undefined;
		hostPhase = 'waiting';
		setSyncing({
			autoIndexing: false,
			loading: false,
			catchingUp: false,
			fetchingLogs: false,
			processingFetchedLogs: false,
			lastSync: undefined,
			nonCanonicalGenerations: [],
		});
	}

	async function initAsWriter(
		indexerSetup: {
			provider: EIP1193CoreProvider;
			source: IndexingSource<ABI>;
			config?: ProvidedIndexerConfig<ABI>;
		},
		processorConfig?: ProcessorConfig,
	) {
		processorConfigUsed = processorConfig;
		const config = {...{}, keepStream: options?.keepStream, ...(indexerSetup.config || {})};
		const source = indexerSetup.source;

		// THE PUBLICATION INDEX AND THE SEED, before the generation is built: the seed the
		// index lists (when asked for) is installed there, and the snapshot entry is chosen
		// when the generation's state is built, by the identity it is registered under.
		// The same code every hosting shape runs (`publishedStart.ts`).
		await publishedStart.prepare({source, config});

		let provider: EIP1193CoreProvider = indexerSetup.provider;

		if (options?.trackNumRequests && !options.logRequests) {
			// only trackNumRequest
			provider = new Proxy(indexerSetup.provider, {
				get(target, p, receiver) {
					if (p === 'request') {
						return (args: {method: string; params?: readonly unknown[]}) => {
							if (options.trackNumRequests) {
								setSyncing({numRequests: ($syncing.numRequests || 0) + 1});
							}
							return target[p](args as any);
						};
					}
					return (target as any)[p];
				},
			});
		} else if (options?.logRequests) {
			provider = new Proxy(indexerSetup.provider, {
				get(target, p, receiver) {
					if (p === 'request') {
						return async (args: {method: string; params?: readonly unknown[]}) => {
							if (options.trackNumRequests) {
								setSyncing({numRequests: ($syncing.numRequests || 0) + 1});
							}
							if (options.logRequests) {
								console.log(JSON.stringify(args));
							}
							let response;
							try {
								response = await target[p](args as any);
								console.log(`  =>`, JSON.stringify(response));
							} catch (err) {
								console.error(`  error:`, err);
								throw err;
							}
							return response;
						};
					}
					return (target as any)[p];
				},
			});
		}

		boot = {
			registry: spec.registry ?? (await openMemoryGenerationRegistry(BROWSER_GENERATION_CAPS)),
			provider,
			source,
			config,
			processorConfig,
		};
		await openContainer(boot, false);
		setSyncing({waitingForProvider: false});
		// The container is open, so the generation it was given has been built and its
		// state recorded: a read across the port that was waiting can be answered. The
		// chain answered too, so this host is no longer WAITING on a provider -- the same
		// moment `waitingForProvider` is cleared, which is the rule every shape follows.
		announceFirstState();
		enterHostPhase('loading');
		// One generation and it is canonical, so this reports nothing -- but it reports
		// nothing from the CONTAINER, rather than leaving the initial value standing
		// for a container that may have been opened over a durable registry.
		reportGenerationProgress();
	}

	/**
	 * WHAT `init` BUILT THE CONTAINER FROM, kept so the generation can be built AGAIN
	 * when a returning tab abandons its catch-up for the snapshot (`switchHost`, `publishedStart.switchTo`).
	 */
	type Boot = {
		registry: GenerationRegistry;
		provider: EIP1193CoreProvider;
		source: IndexingSource<ABI>;
		config: ProvidedIndexerConfig<ABI>;
		processorConfig: ProcessorConfig | undefined;
	};
	let boot: Boot | undefined;
	/**
	 * WHAT THIS HOOK STARTS FROM: the publication index, the stream seed and the
	 * returning-tab switch, as every hosting shape runs them (`publishedStart.ts`).
	 *
	 * Built HERE, so a budget that cannot mean one is refused where the app configured
	 * it rather than on the first cycle that reads it. What is this hook's own is where
	 * the outcomes are published: its stores, and every wire a `mainThreadHost()` holds,
	 * so a tab reading the port is told what a tab reading `syncing` is.
	 */
	const publishedStart = createPublishedStart<ABI>(
		{
			...(options?.seed ? {seed: options.seed} : {}),
			...(options?.publication ? {publication: options.publication} : {}),
			...(options?.catchUpWithinSeconds !== undefined ? {catchUpWithinSeconds: options.catchUpWithinSeconds} : {}),
		},
		{
			publication(state) {
				setSyncing({publication: state});
				publishToPort();
			},
			streamSeed(state) {
				setSyncing({streamSeed: state});
				publishToPort();
			},
			installingSeed(installing) {
				setStatus({state: installing ? 'InstallingStreamSeed' : 'Idle'});
			},
		},
	);

	/**
	 * OPEN THE CONTAINER over the generation `init` names, and wire it to this hook.
	 *
	 * Called by `init`, and AGAIN by a switch to the snapshot with `replaceLocal`, which is
	 * the whole difference: the same registry, the same factories, and `createState`
	 * handed a snapshot it is told to install over the local state. There is one
	 * install and it is the app's (`openAndBootstrap`, ADR-0096).
	 */
	async function openContainer(from: Boot, replaceLocal: boolean): Promise<void> {
		// Build the generation here, because a generation's state and its fold are
		// this hook's to construct, not the caller's to have constructed. The registry
		// is what holds WHICH generations exist and which one is canonical.
		indexer = await openIndexer<ABI, ProcessResultType>({
			registry: from.registry,
			provider: from.provider,
			source: from.source,
			config: from.config,
			...(options?.promotion ? {promotion: options.promotion} : {}),
			generations: [
				generationSpecFor(
					spec.createState,
					spec.createProcessor,
					from.processorConfig,
					spec,
					undefined,
					publishedStart.snapshotFor(replaceLocal),
				),
			],
			createGeneration: options?.createIndexer,
		});
		publishedStart.containerOpened();
		indexer.onPromoted = onPromoted;
		// ONE subscription to the fold, taken as the container is built so that a tab
		// which subscribed before `init` hears this fold's very first block. Fanned out
		// to whoever is listening, because several wires may hold this one host.
		detachFromContainer = indexer.onStateMoved((moved) => {
			for (const handler of [...stateMovedHandlers]) handler(moved);
			// THE LEADER TELLS THE READERS (ADR-0097): the value the fold published, unchanged.
			electionChannel?.publish(moved);
		});
		// Published straight away, and it is the INDIRECT handle: a subscriber that
		// keeps what it is handed keeps something that follows the canonical pointer.
		setState(indexer.state);
	}

	let lastLastToBlock: number;
	function setLastSync(lastSync: LastSync<ABI>) {
		if (!lastSync) {
			return;
		}
		if (!indexer) {
			throw new Error(`no indexer`);
		}
		const startingBlock = indexer.defaultFromBlock;
		const latestBlock = lastSync.latestBlock;
		const lastToBlock = lastSync.lastToBlock;
		lastLastToBlock = lastToBlock;

		// ONE derivation, shared with the port (`derivedProgress`), rather than a second
		// copy of the arithmetic beside it. The copy that used to live here divided by a
		// tip the container had not learnt yet: before the first fetch the cursor is `0`
		// of `0`, so `lastToBlock / latestBlock` was `NaN` and the span was NEGATIVE
		// (`latestBlock - startingBlock`, with `startingBlock` the source's start block).
		// An app binding a progress bar rendered that.
		//
		// Where the port reports a figure as ABSENT below a learnt tip, these fields are
		// typed non-optional, so they read `0` -- "nothing known yet". `0` rather than
		// `100` is the load-bearing half: with no tip, an empty span is indistinguishable
		// from a finished one, and telling an app it is DONE before a single log is asked
		// for is the worse of the two lies.
		const derived = derivedProgress(lastSync, startingBlock);

		const lastSyncObject = formatLastSync(lastSync);
		lastSyncObject.numBlocksProcessedSoFar = derived.numBlocksProcessedSoFar ?? 0;
		lastSyncObject.syncPercentage = derived.syncPercentage ?? 0;
		lastSyncObject.totalPercentage =
			latestBlock > 0 ? Math.min(100, Math.floor((lastToBlock * 1000000) / latestBlock) / 10000) : 0;

		setSyncing({lastSync: lastSyncObject});
		// THE PUSH CADENCE, and the whole of it: the cursor moved, so a tab holding a
		// port is told. Tied to APPLIED WORK and never to a timer.
		publishToPort();
	}

	// Clears the browser-layer syncing state that gates `setupIndexing` (its early-return on
	// `$syncing.lastSync`) so that after a reconfiguration (updateIndexer/updateProcessor) the next
	// indexMore/auto-index re-runs setupIndexing cleanly against the new source/config and recomputes
	// progress against the (possibly new) defaultFromBlock.
	function clearSyncingStateForReconfigure() {
		setSyncing({lastSync: undefined});
		// NOTE: we intentionally do NOT touch `status` here.
		// - If indexing resumes (auto-index tick or a manual indexMore), the next setupIndexing() ->
		//   load() emits `Loading` (and onward) via onLoad, so the status corrects itself.
		// - If nothing is called after the reconfigure, the indexer really is idle now (lastSync is
		//   undefined), so arguably `Idle` would be the most correct resting status. We avoid forcing
		//   either `Loading` (a lie if no reload follows, e.g. a no-reset updateIndexer) or `Idle` (a
		//   flicker if a reload does follow) and let the actual next operation set the truthful status.
	}

	async function setupIndexing(): Promise<LastSync<ABI>> {
		if ($syncing.lastSync) {
			return $syncing.lastSync;
		}
		if (!indexer) {
			throw new Error(`no indexer`);
		}
		indexer.onLoad = async (loadingState) => {
			if (loadingState === 'Loading') {
				setStatus({state: 'Loading'});
				enterHostPhase('loading');
			} else if (loadingState === 'FetchingEventStream') {
				setSyncing({fetchingLogs: true});
				setStatus({state: 'FetchingEventStream'});
			} else if (loadingState === 'ProcessingEventStream') {
				setSyncing({fetchingLogs: false, processingFetchedLogs: true});
				setStatus({state: 'ProcessingEventStream'});
			} else if (loadingState === 'Loaded') {
				setSyncing({processingFetchedLogs: false});
				setSyncing({catchingUp: true});
				setStatus({state: 'CatchingUp'});
				// Loaded, and BEHIND BY AN UNKNOWN AMOUNT: no advance has answered yet, so
				// the cursor's own numbers may still be the `0` of `0` a container publishes
				// before it has fetched. Only an advance can say `at-tip`.
				enterHostPhase('catching-up');
			}
			await wait(0.001); // allow propagation if the whole proces is synchronous
		};
		indexer.onLastSyncUpdated = (lastSync) => {
			// should we also wait ?
			setLastSync(lastSync);
			setCatchup(lastSync);
		};
		indexer.onStateUpdated = (state) => {
			setState(state);
		};

		setSyncing({loading: true});
		try {
			const lastSync = await indexer.load();
			// a failure to load an earlier attempt published is over; any other error is not this one's to clear
			setSyncing({loading: false, ...($syncing.error?.id === 'FAILED_TO_LOAD' ? {error: undefined} : {})});
			// A load is an advance for every generation -- for a follower it is the whole
			// re-fold of the stored stream -- so it is where a successor first has a cursor.
			reportGenerationProgress();
			return lastSync;
		} catch (err) {
			// A REFUSED WRITER is not a failed load: the load did everything it could and
			// another writer holds the store. It is reported as a demotion by whoever
			// called this, so publishing `error` here too would render a fault for a state
			// change -- and `loading` still has to come down either way.
			setSyncing({
				loading: false,
				// a cursor published half way through is not a loaded one, and the gate above
				// would take it for one and never load again
				lastSync: undefined,
				...(isStoreWriterChanged(err) ? {} : {error: {message: 'Failed to load', id: 'FAILED_TO_LOAD'}}),
			});
			throw err;
		}
	}

	/**
	 * WHAT THIS HOOK DOES TO SWITCH TO THE SNAPSHOT, and nothing else (ADR-0096): let
	 * go of the container folding the local state, and open it again over the
	 * generation `init` built with `createState` handed `replaceLocal: true`. The
	 * decision, and whether the switch took, are `publishedStart`'s, shared with every
	 * hosting shape.
	 */
	const switchHost: SnapshotSwitchHost<ABI> = {
		get container() {
			// Only a container `init` opened can be rebuilt from what `init` was given.
			return boot ? indexer : undefined;
		},
		get demoted() {
			return demotion !== undefined;
		},
		letGo(open) {
			// Nothing it does from here is kept, and its callbacks close over this hook's
			// stores.
			open.disableProcessing();
			open.onLoad = undefined;
			open.onLastSyncUpdated = undefined;
			open.onStateUpdated = undefined;
			open.onPromoted = undefined;
			detachFromContainer?.();
			detachFromContainer = undefined;
			statesByGeneration.clear();
			clearSyncingStateForReconfigure();
		},
		async reopen() {
			await openContainer(boot!, true);
			const loaded = await setupIndexing();
			reportGenerationProgress();
			setLastSync(loaded);
			setCatchup(loaded);
			return loaded;
		},
	};

	/**
	 * ONE advance, published unless the pointer moved during it.
	 *
	 * The skip is not an optimisation: the value this returns belongs to whichever
	 * generation was canonical when the cycle started, and after a promotion that is
	 * the RETIRED one. The container publishes the new canonical generation's own
	 * cursor at the move (or publishes none, when it has none yet), and that is what
	 * `syncing` must be left holding.
	 */
	async function advanceOnce(): Promise<LastSync<ABI>> {
		if (!indexer) {
			throw new Error(`no indexer`);
		}
		const stamp = promotions;
		// The advance, and the returning-tab switch where it applies (ADR-0096): a
		// switched answer is the cursor the REBUILT container loaded, already published.
		const {lastSync, switched} = await publishedStart.advance(indexer, switchHost, () => promotions !== stamp);
		if (switched) return lastSync;
		if (promotions === stamp) {
			setLastSync(lastSync);
			setCatchup(lastSync);
		}
		// ONE rule for "at the tip", and it is the rule the DRIVER rests on rather than
		// `catchupThreshold` beside it: a port saying `at-tip` while a loop went on
		// fetching would be two answers to one question, and an app would be told "live"
		// over an incomplete fold. It lives in `host/pacing.ts` so that this host and the
		// worker host cannot answer it differently -- and it is asked of every generation
		// the container holds, so a successor still rebuilding says `catching-up` even
		// while the generation answering reads is level.
		hostRetrying = undefined;
		enterHostPhase(phaseAfterCycle(indexer));
		// Unconditionally, unlike the cursor above: this is read from the container as
		// it stands NOW, so a pointer that moved during the cycle is already accounted
		// for rather than something to skip.
		reportGenerationProgress();
		// LAST, and outside every apply: the blocks are already stored and the cursor
		// is already published, so what the delete delays is this cycle's return and
		// never a block's own transaction (ADR-0022).
		await pruneScheduled();
		return lastSync;
	}

	/**
	 * RECLAIM WHAT THE RETENTION NO LONGER COVERS: one bounded pass per cycle, over
	 * the state of every generation this indexer holds.
	 *
	 * The half of retention that a browser deployment was missing. A window bounds
	 * what a READ may ask about from the moment it is configured; this is what
	 * bounds the BYTES, and ADR-0022 makes it an explicit call a HOST schedules --
	 * so without a caller a tab got the refusals of a bounded store and the
	 * footprint of an unbounded one, on a device under a quota, for as long as it
	 * stayed open.
	 *
	 * ## Why it is called UNCONDITIONALLY
	 *
	 * It is a no-op wherever there is no floor, which ADR-0022 states precisely so
	 * that a host may schedule one without asking what it is holding. And the
	 * question could not be answered here anyway: the trigger is a FLOOR and not a
	 * window -- `retentionFloor` returns one for `revert-only` too, wherever a
	 * finality depth was stated -- while the capability report carries no depth. A
	 * host that branched on `retention.kind === 'window'` would leave a
	 * `revert-only` deployment, which is the setting a browser app wanting reorg
	 * safety and no history is told to prefer, refusing every historical read while
	 * retaining every version for ever.
	 *
	 * ## Why it is not the store's own business
	 *
	 * Because it costs time proportional to what it drops, and WHICH cycle pays is
	 * a scheduling decision a store cannot make for a tab, a backfilling CLI and a
	 * long-running server at once. Here it is the cycle, after the advance: a
	 * bounded pass, and whatever it could not finish is the next cycle's. A tab
	 * that ran unbounded for a month before a window was configured therefore
	 * reclaims its backlog over cycles instead of stalling on one delete, and the
	 * report says which of the two just happened (`complete`).
	 *
	 * A failed prune does not fail the cycle. Indexing is what the tab is for, and
	 * a delete that could not run is a store that stayed larger than it asked to be
	 * -- worth saying out loud, and not worth stopping for.
	 */
	async function pruneScheduled(): Promise<void> {
		if (!indexer) {
			return;
		}
		// A SET, because two generations may legitimately fold into one store (a
		// caller's `createState` that hands back the object it captured, which is what
		// a hot reload wants), and pruning it twice in one cycle would spend the
		// budget twice for nothing.
		const states = new Set<WritableStateStore>();
		for (const held of indexer.generations) {
			const state = statesByGeneration.get(generationKey(held.record));
			if (state) {
				states.add(state);
			}
		}
		for (const state of states) {
			try {
				const report = await state.prune({maxVersions: scheduledPruneBudget});
				if (!report.complete) {
					// The one thing the report decides here is whether this is worth saying:
					// a pass that spent its whole budget and left more below the floor is a
					// store still converging, which looks identical from outside to a store
					// that is not being pruned at all. It is not an error and nothing waits on
					// it: the next cycle continues from where this one stopped.
					namedLogger.info(
						`pruned ${report.versionsDeleted} versions at or below block ${report.floor}, and the budget of ` +
							`${scheduledPruneBudget} stopped the pass before the store reached its floor. The next cycle ` +
							`continues.`,
					);
				}
			} catch (err) {
				if (isStoreWriterChanged(err)) {
					// NOT a failed prune: the store is saying this writer no longer holds it, and
					// a delete against a floor computed from a tip somebody else is moving is
					// exactly what it must not do. Raised rather than logged, so the one refusal
					// handler demotes -- swallowing it here would leave a tab that had learnt it
					// lost and carried on indexing until its next write said so again.
					throw err;
				}
				namedLogger.error(`failed to prune the state of a generation this indexer holds`, err);
			}
		}
	}

	/**
	 * STOP BEING A WRITER, and publish that.
	 *
	 * The mechanism is `demoteToReader` (`./demotion.ts`) and none of it is here:
	 * this names WHAT this hook's writer is made of -- the loop to stop, the cursor
	 * to drop, the stores to narrow -- and publishes the result where an app already
	 * subscribes. The refusal handler and the caller-driven `demoteToReader()` verb
	 * both come through here, so there is one code path and one published outcome
	 * whichever way this tab learnt that it lost.
	 *
	 * Demoting twice is the first demotion: the second reason would overwrite a true
	 * report with a later one (a lease released AFTER a write was refused is the
	 * ordinary order), and nothing is left to stop.
	 */
	function demote(reason: DemotionReason, how: {keepCandidacy?: boolean} = {}): Demotion {
		if (demotion) {
			return demotion;
		}
		demotion = demoteToReader(
			{
				stopFolding() {
					stopAutoIndexing();
					// unconditionally, exactly as `dispose` does: a tick may have armed one
					// between the stop and here.
					if (indexingTimeout) {
						clearTimeout(indexingTimeout);
						indexingTimeout = undefined;
					}
					// EVERY generation, which is what this verb already means on the container:
					// the claim that was taken is the STORAGE's, and the shipped pattern folds
					// every generation into one store.
					indexer?.disableProcessing();
				},
				forgetCursor() {
					// `checkTxInclusion` answers from this window and `setupIndexing` gates on
					// it; both would be reasoning about a store this tab no longer moves.
					setSyncing({lastSync: undefined});
				},
				stores: () => statesByGeneration.values(),
			},
			reason,
		);
		// A DEMOTED TAB GIVES THE ELECTION'S LOCK BACK (ADR-0097): it will never write
		// again in this container, and holding the lock would stop a reader tab taking
		// over when whoever displaced this one goes away. Not when the lock was TAKEN from
		// this tab (`stepDown`): it no longer holds it, and it queues again to read.
		if (!how.keepCandidacy) candidacy?.resign();
		// The transient flags go with it: nothing is loading, fetching or catching up any
		// more, and leaving one standing would leave a spinner on screen for ever.
		setSyncing({
			demotion,
			loading: false,
			fetchingLogs: false,
			processingFetchedLogs: false,
			catchingUp: false,
		});
		// `Idle` for the reason a refused stream seed leaves it there: the PHASE says
		// what is happening, and nothing is. WHAT happened is `syncing.demotion`.
		setStatus({state: 'Idle'});
		return demotion;
	}

	/**
	 * Run one step of the indexing loop AS A WRITER, and demote instead of throwing
	 * where the store refused this one.
	 *
	 * Every driver goes through here, because the refusal can surface from any step
	 * that writes -- `load()` re-folds, an empty cycle still writes the cursor -- and
	 * a driver that recognised it in one place and retried it in another would spin
	 * against a store that will never accept it again. `undefined` means DEMOTED and
	 * means nothing else: every other failure is thrown, exactly as before.
	 */
	async function whileWriting<T>(step: () => Promise<T>): Promise<T | undefined> {
		// A READER of the tab election answers nothing too: another tab is indexing, and
		// this one advances nothing until it holds the lock (ADR-0097).
		if (demotion || isReading()) {
			return undefined;
		}
		try {
			return await step();
		} catch (err) {
			if (!isStoreWriterChanged(err)) {
				throw err;
			}
			demote('write-refused');
			return undefined;
		}
	}

	async function indexMore(): Promise<LastSync<ABI> | undefined> {
		return whileWriting(async () => {
			await setupIndexing();
			return advanceOnce();
		});
	}

	async function indexMoreAndCatchupIfNeeded(wanted?: () => boolean): Promise<LastSync<ABI> | undefined> {
		const lastSync = await whileWriting(async () => {
			await setupIndexing();
			if (!indexer) {
				throw new Error(`no indexer`);
			}
			return advanceOnce();
		});

		if (!lastSync) {
			return undefined;
		}

		// THE CANONICAL CURSOR, deliberately, and NOT the container-wide rule in
		// `host/pacing.ts`. The two ask different questions and only look alike: pacing
		// asks "is there work to do" (over every generation, so a successor rebuilding
		// is work), while this asks "is the state a caller READS current" -- which is
		// the canonical generation and nothing else. Widening it would make a caller
		// awaiting this wait out a successor's entire rebuild for a state it can
		// already read.
		if (lastSync.lastToBlock !== lastSync.latestBlock) {
			return indexToLatest(wanted);
		}

		return lastSync;
	}

	function setCatchup(lastSync: LastSync<ABI>) {
		if (lastSync.latestBlock - lastSync.lastToBlock > (options?.catchupThreshold || 20)) {
			if (!$syncing.catchingUp) {
				setSyncing({catchingUp: true});
				setStatus({state: 'CatchingUp'});
			}
		} else {
			if ($syncing.catchingUp) {
				setSyncing({catchingUp: false});
				setStatus({state: 'IndexingLatest'});
			}
		}
	}

	/**
	 * Index to the tip, retrying a TRANSIENT failure on a timer -- and stopping on
	 * everything else.
	 *
	 * The distinction is the whole reason `whileWriting` exists here: this loop
	 * swallows failures and comes back a second later, which is right for a rate
	 * limit and catastrophic for a refusal that will be repeated for ever.
	 *
	 * There are two kinds of "else" and they leave by different doors. A DEMOTED run
	 * answers `undefined` and returns; `syncing.demotion` says why. A NON-RETRYABLE
	 * refusal (`isRetryable`, read structurally off the error) is re-thrown to the
	 * caller, because it is neither transient nor a lost race: the store is telling
	 * this writer that the write itself is wrong -- a height the tip has passed, a
	 * block already recorded -- and a store does not move on its own, so the same
	 * offer is refused identically for ever. Swallowing it here is what turned a
	 * permanent refusal into a silent infinite re-fetch.
	 */
	async function indexToLatest(wanted: () => boolean = () => true): Promise<LastSync<ABI> | undefined> {
		let lastSync: LastSync<ABI> | undefined;
		// Whether this hook was disposed since, or the loop that asked stopped: a run retrying
		// past either would ask for ever. Not the container's identity, which a switch to the
		// snapshot changes under a run that goes on.
		const stamp = disposals;
		const over = () => disposals !== stamp || demotion !== undefined || !wanted();
		/** Nothing is being retried any more: said, since a refusal ends the run without an advance to say it. */
		const refused = () => {
			hostRetrying = undefined;
			publishToPort();
		};
		/** Say what was met and wait a second. False where there is nothing left to retry for. */
		const pause = async (err: unknown): Promise<boolean> => {
			if (over()) return false;
			reportRetrying(err);
			await new Promise((resolve) => setTimeout(resolve, 1000));
			return !over();
		};

		try {
			lastSync = await whileWriting(async () => {
				const loaded = await setupIndexing();
				setLastSync(loaded);
				setCatchup(loaded);
				if (!indexer) {
					throw new Error(`no indexer`);
				}
				return advanceOnce();
			});
		} catch (err) {
			if (!isRetryable(err)) {
				refused();
				throw err;
			}
			return (await pause(err)) ? indexToLatest(wanted) : undefined;
		}

		if (!lastSync) {
			// demoted, here or before this call: there is no cursor to answer with and
			// nothing to wait for.
			return undefined;
		}

		// Canonical-scoped for the reason given in `indexMoreAndCatchupIfNeeded`: this
		// verb's promise is "the state you read is current", so it is finished when the
		// generation answering reads is level. Each `advanceOnce` still advances EVERY
		// generation, so a successor catches up alongside; it is simply not what this
		// loop waits for.
		while (lastSync.lastToBlock !== lastSync.latestBlock) {
			try {
				const advanced = await whileWriting(() => advanceOnce());
				if (!advanced) {
					return undefined;
				}
				lastSync = advanced;
			} catch (err) {
				if (!isRetryable(err)) {
					refused();
					throw err;
				}
				if (!(await pause(err))) return undefined;
			}
		}

		return lastSync;
	}

	async function startAutoIndexing(intervalInSeconds = 4): Promise<boolean> {
		autoIndexingInterval = intervalInSeconds;
		if (isReading()) {
			// REMEMBERED, not run: another tab holds the election's lock and is indexing.
			// The loop starts when this tab takes over (ADR-0097).
			wantsAutoIndexing = true;
			return true;
		}
		// A demoted tab does not start indexing again on being asked to: it becomes a
		// writer again by CLAIMING again (a new store, a new `init`), and a loop started
		// here would fetch a chain in order to be refused by every write it made.
		const stamp = stops;
		let failedToLoad: unknown;
		try {
			if (!(await whileWriting(() => setupIndexing()))) {
				return false;
			}
		} catch (err) {
			// A LOAD THAT WAITING MAY FIX is the loop's to ask again, exactly as the worker
			// host's driver does, and `syncing.error` says so meanwhile. What waiting cannot
			// fix, and a hook with nothing to load, is thrown to the caller.
			if (!isRetryable(err) || !indexer) throw err;
			failedToLoad = err;
		}
		// STOPPED, DEMOTED OR DISPOSED WHILE IT LOADED: each of them says no further request is
		// made, and starting the loop now would undo it.
		if (stops !== stamp) return false;
		if (!$syncing.autoIndexing) {
			// A NEW ATTEMPT CLEARS THE OLD REFUSAL, exactly as the worker host's
			// `startIndexing` does (`host/serve.ts`): `hostFailure` describes the loop that
			// STOPPED, and it was only ever cleared on dispose, so a restarted loop reported
			// a moving phase with a stale failure still attached to it.
			hostFailure = undefined;
			// a head announced to the PREVIOUS loop is not this one's to act on
			headAnnounced = false;
			if (failedToLoad !== undefined) {
				setSyncing({autoIndexing: true});
				retryAfterPause(failedToLoad);
			} else {
				_auto_index();
			}
			return true;
		} else {
			return false;
		}
	}

	/**
	 * BRING THE NEXT CYCLE FORWARD, for a loop that is resting between cycles.
	 *
	 * Only ever shortens a wait: it does nothing when the loop is not running, and
	 * nothing when a cycle is already in flight (that cycle re-arms on its own when
	 * it lands, and it will see whatever was just added). So it cannot make two
	 * cycles overlap.
	 */
	function kickAutoIndexing(): void {
		if (!$syncing.autoIndexing) return;
		// A cycle in flight still holds the id of the timer that STARTED it, so the id
		// alone cannot say "resting": re-arming here would start a second cycle beside
		// the running one. That cycle re-arms on its own when it lands.
		if (cycling) return;
		if (indexingTimeout === undefined) return;
		clearTimeout(indexingTimeout);
		indexingTimeout = setTimeout(_auto_index, 1);
	}

	/**
	 * THERE IS A NEW HEAD (the port's `wake` case, and `wake` on this hook): end the
	 * rest now, or, when a cycle is in flight, skip the rest after it once.
	 *
	 * The second half is what `kickAutoIndexing` does not need and a head does: a
	 * generation added mid-cycle is seen by that cycle, while a block mined after the
	 * cycle asked for the tip is not, and resting on it would sit out a whole
	 * interval with a block to fold. Many wakes during one cycle are one flag.
	 */
	function wakeAutoIndexing(): void {
		if (!$syncing.autoIndexing) return;
		// the RETRY pause after a failure is not cut short: a failing loop would
		// otherwise retry once per receipt instead of once per interval, as the worker
		// host's does not either. The head is remembered for the cycle the retry runs.
		if (cycling || retryPending) {
			headAnnounced = true;
			return;
		}
		kickAutoIndexing();
	}

	function stopAutoIndexing(): boolean {
		wantsAutoIndexing = false;
		stops++;
		hostRetrying = undefined;
		if ($syncing.autoIndexing) {
			if (indexingTimeout) {
				clearTimeout(indexingTimeout);
			}
			setSyncing({
				autoIndexing: false,
			});
			publishToPort();
			return true;
		} else {
			return false;
		}
	}

	/**
	 * Throw the computed state away and rebuild it from the start block.
	 *
	 * A one-line delegation, because the CONTAINER publishes the discard
	 * (`Indexer.publishDiscard`, `@etherfold/core`): `reset` IS a discard, and the
	 * copy this hook holds goes at the same moment the fold's does, through the
	 * ordinary state notification. This hook used to fill that silence itself, back
	 * when it could be handed one already-built processor and there was no container
	 * underneath to know.
	 */
	function reset() {
		if (!indexer) {
			throw new Error(`no indexer`);
		}
		return indexer.reset();
	}

	// Tear down the indexer-state so it can be safely dropped (e.g. SPA navigation / component
	// unmount). It:
	//  1. stops the auto-index loop and clears any armed timer (otherwise the self-re-arming
	//     `setTimeout(_auto_index, ...)` keeps firing forever, holding the closure alive);
	//  2. detaches the indexer callbacks (onLoad/onLastSyncUpdated/onStateUpdated) which close over
	//     the stores, so the stores become unreachable;
	//  3. drops the indexer reference and resets the browser-layer syncing/status state.
	// It is idempotent (safe to call more than once). After dispose(), `init(...)` may be called
	// again to re-initialise — note this opens a NEW container and calls the generation factories
	// again, so how much is a fresh start is the caller's: a `createState` that hands back a store
	// it captured (which is what a hot reload wants) reuses that store and whatever it holds.
	function dispose() {
		// 1. stop auto-indexing and unconditionally clear the timer (a tick may have armed it).
		disposals++;
		stopAutoIndexing();
		if (indexingTimeout) {
			clearTimeout(indexingTimeout);
			indexingTimeout = undefined;
		}

		// 2. detach callbacks that close over the stores.
		if (indexer) {
			indexer.onLoad = undefined;
			indexer.onLastSyncUpdated = undefined;
			indexer.onStateUpdated = undefined;
			indexer.onPromoted = undefined;
		}
		// The subscription to the CONTAINER goes with the container; the tabs' own
		// handlers do NOT, because a port outlives a `dispose` and a later `init` opens
		// a container this same wire goes on answering from.
		detachFromContainer?.();
		detachFromContainer = undefined;

		// The tab election goes with the container: the lock is given back (so a reader
		// tab takes over at once), the queue is left, and the channel is closed.
		candidacy?.resign();
		candidacy = undefined;
		settle?.stop();
		settle = undefined;
		stopFollowingVisibility?.();
		stopFollowingVisibility = undefined;
		ownVisibility = undefined;
		stopFollowing?.();
		stopFollowing = undefined;
		electionChannel?.close();
		electionChannel = undefined;
		reading = undefined;
		seating = undefined;
		leaderProgress = undefined;
		publishedAsLeader = undefined;
		wantsAutoIndexing = false;

		// 3. drop the indexer reference and reset browser-layer state so a later init() starts clean.
		indexer = undefined;
		// The port's view goes back to where it started, and a read that was waiting for
		// a store this container will now never build is REJECTED rather than left
		// hanging. A wire is NOT closed here: a port belongs to whoever obtained it, and
		// a later `init` builds a container this same wire goes on answering from.
		refuseFirstState(
			new Error(`this indexer was disposed, so it holds no store to read from. Call init(...) to build one again.`),
		);
		expectFirstState();
		hostFailure = undefined;
		processorConfigUsed = undefined;
		hostPhase = 'waiting';
		// A DEMOTION does not survive this, and that is the only way back: a later
		// `init` calls the factories again, and a writer becomes one again by CLAIMING
		// again (ADR-0077). A `createState` that hands back the store this one LOST is
		// refused again on its first write, and demotes again -- which is correct: a
		// backend never re-mints a claim it has committed (ADR-0075), so re-indexing
		// means a new store.
		demotion = undefined;
		// The stores go with it: a later `init` calls the factories again, and holding
		// the previous container's states here would keep pruning them (and keep them
		// reachable) long after nothing is indexing into them.
		statesByGeneration.clear();
		// What a switch to the snapshot would rebuild from is THIS container's `init`, and a
		// later `init` gets its own try.
		boot = undefined;
		publishedStart.reset();
		setSyncing({
			waitingForProvider: true,
			loading: false,
			autoIndexing: false,
			catchingUp: false,
			fetchingLogs: false,
			processingFetchedLogs: false,
			lastSync: undefined,
			error: undefined,
			demotion: undefined,
			election: undefined,
			nonCanonicalGenerations: [],
			// The install this hook reports is the one IT ran, at `init`. A later `init`
			// runs its own (or none), so carrying the previous one across a dispose would
			// report a stream a second container may never have been pointed at.
			streamSeed: undefined,
			// The same: the lookup reported is the one THIS container's `init` made.
			publication: undefined,
		});
		setStatus({state: 'Idle'});
		publishToPort();
	}

	/**
	 * Does the state in `$state` already account for these transactions?
	 *
	 * The reconciliation an app needs before it lays an optimistic update over
	 * indexed state: applied twice, a non-idempotent update (a counter, a balance,
	 * an append) is wrong. See `checkTxInclusion` in `@etherfold/core` for what the
	 * verdicts mean, why the caller's own receipt cannot answer this, and what it
	 * cannot tell you.
	 *
	 * Answered against the CURRENT cursor and the indexer's own configured finality
	 * depth, so a caller never has to keep a second copy of either. The pairing with
	 * `$state` is close but not transactional: the core writes the state through the
	 * processor BEFORE it publishes the cursor, and this hook then sets `syncing`
	 * before `state`, so within one synchronous update the cursor can be one
	 * statement ahead of the `state` store and never behind. That direction is the
	 * safe one -- an overlay dropped a moment early flickers, one dropped late is
	 * counted twice -- and a subscriber that reads both after the update sees them
	 * agree.
	 */
	function checkTxInclusion(queries: readonly TxInclusionQuery[]): Record<string, TxInclusionVerdict> {
		return checkTxInclusionAgainst($syncing.lastSync, queries, indexer ? indexer.finalityDepth : 0);
	}

	/**
	 * ONE TURN OF THE AUTO-INDEX LOOP, held so a STOP can wait for it to LAND.
	 *
	 * The promise is what makes `IndexerPort.stopIndexing` honest on this shape: a
	 * caller that has been answered knows no further chain request will be made and
	 * that the cursor is where a completed cycle would have left it. `stopAutoIndexing`
	 * keeps its own synchronous shape -- it clears a timer, which is what an app that
	 * drives the loop by hand asks for -- so this is beside it rather than inside it.
	 */
	function _auto_index(): void {
		const run: Promise<void> = _auto_index_cycle().finally(() => {
			// only its OWN record: the cycle clears it itself once its rest is armed
			if (cycling === run) cycling = undefined;
		});
		cycling = run;
	}

	/** Run the next cycle after one interval, since the last attempt met something waiting may fix, and say so. */
	function retryAfterPause(err: unknown): void {
		namedLogger.error(`ERROR, retry in ${autoIndexingInterval} seconds`, err);
		retryPending = true;
		indexingTimeout = setTimeout(_auto_index, autoIndexingInterval * 1000);
		reportRetrying(err);
	}

	/** SAID on the port and not only in a log: a host that is failing is otherwise indistinguishable from a slow one. */
	function reportRetrying(err: unknown): void {
		hostRetrying = portErrorOf(err);
		publishToPort();
	}

	async function _auto_index_cycle() {
		retryPending = false;
		setSyncing({autoIndexing: true});
		publishToPort();
		// The container this cycle drives: one let go of while the cycle was in flight (a
		// displaced leader's) must not re-arm a loop over whatever replaced it.
		const driving = indexer;
		try {
			const cursorsBefore = cursorsOf(indexer);
			const lastSync = await indexMoreAndCatchupIfNeeded(() => $syncing.autoIndexing);
			if (indexer !== driving) return;
			if (!lastSync) {
				// DEMOTED. The loop is not re-armed: this tab reads from here on, and
				// `demote` has already stopped it, dropped the cursor and said so. Re-arming
				// would fetch a chain every four seconds in order to be refused by every
				// write it made.
				return;
			}
			// STOPPED WHILE THIS CYCLE WAS IN FLIGHT, so it is not re-armed.
			//
			// `stopAutoIndexing` clears the timer that would have started the NEXT cycle,
			// which is the whole of a stop when the loop is resting -- but a stop that
			// arrives mid-cycle has no timer to clear, and re-arming here would restart the
			// loop a caller had just switched off. That was invisible while nothing waited
			// on a stop; `IndexerPort.stopIndexing` promises that no chain request is made
			// after it answers, and this is what makes the promise true on this shape.
			if (!$syncing.autoIndexing) {
				return;
			}
			// THE REST DECISION, taken in `host/pacing.ts` so that this loop and the worker
			// host's cannot disagree about it. What stays here is the part that is
			// genuinely this driver's: the rest is a re-armed TIMER rather than an awaited
			// promise, which is why `kickAutoIndexing` exists to bring it forward.
			const announced = headAnnounced;
			headAnnounced = false;
			// the cycle's work is done: from here a wake or a kick must meet the TIMER
			// being armed, not a cycle in flight (the promise is only cleared a microtask
			// later, in `_auto_index`)
			cycling = undefined;
			if (pacingAfterCycle(indexer, cursorsBefore).rest && !announced) {
				// everything this container holds is level (or nothing moved): let's wait
				indexingTimeout = setTimeout(_auto_index, autoIndexingInterval * 1000);
			} else {
				// something is still short of its tip and the last cycle advanced it, so
				// let's sync quickly again
				indexingTimeout = setTimeout(_auto_index, 1);
			}
		} catch (err) {
			if (indexer !== driving) return;
			if (!isRetryable(err)) {
				// NOT RE-ARMED, and this is the one branch that must not be a retry.
				//
				// The error says waiting cannot help: the store refused this write because
				// the write is wrong about the store (a height its tip has passed, a block
				// already recorded), and a store does not move on its own. Re-arming here
				// re-fetches the whole range from the node every cycle in order to be
				// refused identically, for ever, with the cursor pinned where it was --
				// work that is invisible because each attempt merely fails again.
				//
				// It is deliberately NOT a demotion: that means "you lost a race, become a
				// reader", while this means "the caller is wrong, revert first or stop".
				// Both stop the loop, and an app must be able to tell them apart, so this
				// one leaves `syncing.demotion` alone and reports through `syncing.error`.
				//
				// A LOAD may be what was refused, on an attempt after one that only failed
				// (`startAutoIndexing`): `setupIndexing` has published that under its own id,
				// which stays, since no write was made.
				const refusedLoad = $syncing.error?.id === 'FAILED_TO_LOAD';
				namedLogger.error(
					refusedLoad
						? `STOPPED auto-indexing: the load was refused and waiting cannot change that, so the loop is not re-armed.`
						: `STOPPED auto-indexing: the store refused a write and waiting cannot change that, so the loop is not ` +
								`re-armed. Fix what is being offered (a reorged height must be REVERTED before its replacement is ` +
								`applied) and start indexing again.`,
					err,
				);
				setSyncing({
					autoIndexing: false,
					error: {
						message: (err as Error)?.message ?? String(err),
						id: refusedLoad ? 'FAILED_TO_LOAD' : 'WriteRefused',
					},
				});
				// A host that merely stopped reporting is indistinguishable from a slow one
				// (ADR-0082), so a tab holding a port is told WHY rather than left to infer it
				// from a number that stopped moving.
				hostFailure = portErrorOf(err);
				hostRetrying = undefined;
				enterHostPhase('refused');
				return;
			}
			// Not re-armed either where a stop landed while the failing cycle was in
			// flight: a transient failure is worth retrying, and a caller that switched
			// indexing off is not asking for one.
			if (!$syncing.autoIndexing) {
				return;
			}
			cycling = undefined;
			retryAfterPause(err);
			return;
		}
	}

	// -------------------------------------------------------------------------
	// THE MAIN-THREAD HOST (ADR-0082): the same nine questions every shape answers.
	// -------------------------------------------------------------------------

	/**
	 * WHERE THE FOLD HAS GOT TO, in the vocabulary the port carries.
	 *
	 * A TRANSLATION of what this hook already holds and never a second source of
	 * truth: the cursor is `syncing.lastSync`, the derived figures come from the same
	 * `derivedProgress` a worker host uses (so an app moving between shapes binds the
	 * same names to the same meanings), and `scope` is MEASURED rather than declared,
	 * which is what lets a test assert that the UI thread IS doing the fold here.
	 */
	function hostProgress(): HostProgress {
		if (isReading() && $syncing.election) {
			// A READER reports the LEADER's figures under its own name (ADR-0097).
			return readerProgress(
				{host: 'main-thread', scope: executionScopeName(), indexing: false},
				leaderProgress,
				$syncing.election,
			);
		}
		const lastSync = $syncing.lastSync;
		return {
			...($syncing.election ? {election: $syncing.election} : {}),
			host: 'main-thread',
			scope: executionScopeName(),
			// The DRIVER, which on this shape is the auto-index loop. An app driving
			// `indexMore()` by hand is not "indexing" in the sense a port means: nothing is
			// advancing the fold on its own.
			indexing: $syncing.autoIndexing,
			phase: hostPhase,
			...(lastSync ? {lastToBlock: lastSync.lastToBlock, latestBlock: lastSync.latestBlock} : {}),
			...(lastSync ? derivedProgress(lastSync, indexer?.defaultFromBlock ?? 0) : {}),
			...(hostFailure ? {failure: hostFailure} : {}),
			...(hostRetrying ? {retrying: hostRetrying} : {}),
			// What this hook STARTED FROM, as the port reports it in every shape: the same
			// values `syncing` carries, so a tab reading the port is told what a tab reading
			// the stores is.
			...($syncing.publication ? {publication: $syncing.publication} : {}),
			...($syncing.streamSeed ? {streamSeed: $syncing.streamSeed} : {}),
		};
	}

	/**
	 * THE STORE A READ IS ANSWERED FROM: the one the CANONICAL generation folds
	 * into.
	 *
	 * Resolved per read rather than captured once, because the pointer moves: a
	 * promotion makes another generation the one that answers, and a read served from
	 * the retired one would be answering from a fold nobody is advancing. The
	 * `StateStore` narrowing is what the port is handed -- this hook holds the
	 * writable handle and nothing that crosses can reach the mutating half.
	 */
	async function storeForReads(): Promise<StateStore> {
		return (await servedState()).store;
	}

	/** The store reads are answered from, with its generation's digest where this tab holds a container. */
	async function servedState(): Promise<{store: StateStore; generation?: string}> {
		await firstState;
		// A READER answers from the shared store it opened for reading (ADR-0097).
		if (reading && !indexer) return {store: reading.store};
		const canonical = indexer?.canonical.record;
		const state = canonical && statesByGeneration.get(generationKey(canonical));
		if (!state) {
			throw new Error(
				`this host holds no state for the generation that answers reads, so there is nothing to read from. A ` +
					`generation's store is built by the factory this indexer was given, and the canonical generation's was not.`,
			);
		}
		return {store: state, generation: generationDigestOf(canonical)};
	}

	/**
	 * WHAT A QUERY IS ANSWERED FROM (ADR-0099): the store and its generation in ONE
	 * step, so they cannot disagree across a promotion. A reader names the
	 * generation its leader named (`readerGenerationOf`).
	 */
	async function queryContext(): Promise<HostQueryContext> {
		const served = await servedState();
		if (served.generation !== undefined) return {store: served.store, generation: served.generation};
		if (!readerContext) throw new Error(`this tab is not reading yet, so it has no generation to name.`);
		const generation = await readerGenerationOf(leaderGeneration, readerContext, spec);
		return {store: served.store, generation};
	}

	/**
	 * WHAT THIS HOST ANSWERS, as every hosting shape answers it.
	 *
	 * The nine questions of `HostBacking` and nothing else. Everything a tab can
	 * OBSERVE -- the envelope, the case dispatch, the row projection, the refusals and
	 * the push cadence -- is `host/cases.ts`'s and is the same code the worker hosts
	 * run, which is what makes "one implementation, three hosting shapes" a fact about
	 * one module rather than three files that agree (ADR-0082).
	 */
	const hostBacking: HostBacking = {
		progress: hostProgress,
		async startIndexing(): Promise<HostProgress> {
			// The container is what a driver drives, and a tab may ask for one while `init`
			// is still opening it. Awaiting is the same answer a read gets: it is moments
			// away, and an indexer that never opens one rejects with what stopped it rather
			// than leaving the call hanging.
			await firstState;
			await startAutoIndexing(autoIndexingInterval);
			return hostProgress();
		},
		wake: wakeAutoIndexing,
		async stopIndexing(): Promise<HostProgress> {
			stopAutoIndexing();
			// AWAITED rather than signalled, which is the whole of the promise this call
			// makes: when it answers, no chain request is in flight and none will be made,
			// and the cursor is where a completed cycle would have left it.
			const running = cycling;
			if (running) await running;
			return hostProgress();
		},
		async reconfigure(source): Promise<HostReconfigure> {
			await firstState;
			// SERIALISED with this hook's own reconfiguring verbs, and not merely with other
			// port calls: building a generation beside the live one and swapping the
			// canonical one's processor are two ways of asking for the same thing, and
			// interleaving them would run one against the other's half-applied state.
			return serializeReconfigure(async () => {
				if (!indexer) {
					throw new Error(`no indexer setup, call init`);
				}
				const open = indexer;
				const before = open.generations.map((generation) => generation.record);
				const held = await open.add(
					generationSpecFor(
						spec.createState,
						spec.createProcessor,
						processorConfigUsed,
						spec,
						// The ABI is NARROWED here and nowhere else, exactly as the worker hosts
						// narrow it: the envelope is not generic, and a tab and its host come out of
						// ONE build. Handed to the builder rather than spread over what it returns,
						// because a spread would freeze the identity it fills in (see there).
						source as IndexingSource<ABI>,
					),
				);
				// A promotion may already have happened (`immediate`), and the generation list
				// an app renders has moved either way.
				reportGenerationProgress();
				publishToPort();
				return {
					generation: hostGenerationOf(held, open),
					added: !before.some((record) => sameGeneration(record, held.record)),
				};
			});
		},
		generations(): readonly HostGeneration[] {
			return indexer ? hostGenerationsOf(indexer) : [];
		},
		async promotion(): Promise<UsedPromotionConfig> {
			await firstState;
			// Nothing is defaulted at this boundary: there is one default everywhere and it
			// lives with the type it belongs to (`CONTEXT.md`, *canonical pointer*).
			return indexer!.promotion;
		},
		checkTxInclusion,
		storeForReads,
		queryContext,
		onStateMoved(handler) {
			stateMovedHandlers.add(handler);
			return () => {
				stateMovedHandlers.delete(handler);
			};
		},
	};

	return {
		syncing: {
			subscribe: readableSyncing.subscribe,
			get $state() {
				return readableSyncing.$state;
			},
		},
		state: {
			subscribe: readableState.subscribe,
			get $state() {
				return readableState.$state;
			},
		},
		status: {
			subscribe: readableStatus.subscribe,
			get $state() {
				return readableStatus.$state;
			},
		},
		checkTxInclusion,
		/**
		 * OBTAIN A PORT TO THE INDEXER RUNNING ON THIS THREAD: the MAIN-THREAD
		 * **hosting shape** (ADR-0082).
		 *
		 * ```ts
		 * const indexer = createIndexerState({createState, createProcessor});
		 * await indexer.init({provider, source});
		 * const port = connectToIndexerHost(indexer.mainThreadHost(), {watch: false});
		 * ```
		 *
		 * The third of the three shapes, and the only one that constructs nothing: the
		 * two worker shapes obtain a port by BUILDING a host (`dedicatedWorkerHost`,
		 * `sharedWorkerHost`, each handed the line that constructs a worker), while the
		 * host on this thread is THIS OBJECT and already exists. That asymmetry is the
		 * decision, not an accident: a top-level `mainThreadHost(spec)` would be a second
		 * way to build a main-thread indexer with no rule for choosing between them.
		 *
		 * What crosses is what crosses to a worker, because the wire is a real
		 * `MessageChannel`: the same envelope, the same structured-clone refusals, the
		 * same four reads projected by the same code. What an app writes AGAINST the port
		 * is therefore identical across the three shapes, which is what makes moving the
		 * fold off the UI thread later a change to one line of wiring.
		 *
		 * ## Three things worth knowing before reaching for it
		 *
		 * **The fold is on the UI thread.** That is the cost, and it is why the guide
		 * leads with a dedicated worker.
		 *
		 * **Pass `{watch: false}`.** A host on this thread cannot die independently of the
		 * tab holding the port, so the liveness probe has nothing to find; the access
		 * carries no `reopen` either, so a port that somehow concluded a death would
		 * honestly report `restarting: false`.
		 *
		 * **It may be called more than once**, and each call is its own wire with its own
		 * subscription -- the same thing a SharedWorker does for several tabs. Letting a
		 * port go (`close()`) releases only that wire; the indexer goes on folding,
		 * because it belongs to the app and not to the port. `dispose()` is what stops it.
		 *
		 * **It answers queries only if told how** (ADR-0099): pass `{query}` (for
		 * GraphQL, `graphqlQueryHandler()` from `@etherfold/graphql/worker`) and hold
		 * `workerExecutor(port)`; without it the port's `query` is refused.
		 */
		mainThreadHost(options: HostQueryOptions = {}): HostAccess {
			const wire = hostOnThisThread(hostBacking, (released) => wires.delete(released), options);
			wires.add(wire);
			return wire.access;
		},
		init: init as InitFunction<ABI, ProcessorConfig>,
		/**
		 * RECONFIGURE WITHOUT AN OUTAGE: build a generation BESIDE the live one.
		 *
		 * This is what a reconfigure is under the generation model, and it is why one
		 * is not an outage: the new generation folds alongside the canonical one,
		 * which goes on answering every read until the promotion policy moves the
		 * pointer (stories 1 and 3). A generation on the SAME stream -- a processor
		 * change, which is the common case -- fetches not one log: it re-folds the
		 * stream that is already there and then follows it (ADR-0044).
		 *
		 * Distinct from `updateProcessor`, which reconfigures the canonical generation
		 * IN PLACE and therefore still costs the discard-and-rebuild it always did.
		 *
		 * When the pointer moves is the POLICY's (`promotion`), not this call's:
		 * `on-catch-up` (the default everywhere) moves it once the new generation
		 * reaches the cursor the canonical one had, `immediate` moves it here and now,
		 * and `manual` waits for `promote`.
		 */
		addGeneration(
			generation: {
				createState: BrowserGenerationSpec<ABI, ProcessResultType, ProcessorConfig>['createState'];
				createProcessor: BrowserGenerationSpec<ABI, ProcessResultType, ProcessorConfig>['createProcessor'];
				/**
				 * WHAT NAMES THIS GENERATION, from the arrival that produced it: the same
				 * value `init` takes and with the same meaning (ADR-0086). A reconfigure is a
				 * NEW fold beside the live one, so it arrives on its own and carries its own
				 * identity rather than inheriting the running generation's.
				 */
				processorIdentity?: BrowserGenerationSpec<ABI, ProcessResultType, ProcessorConfig>['processorIdentity'];
				/** A published bundle to run instead, named by its own bytes (see `BrowserGenerationSpec.processorBundle`). */
				processorBundle?: BrowserGenerationSpec<ABI, ProcessResultType, ProcessorConfig>['processorBundle'];
			},
			processorConfig?: ProcessorConfig,
		): Promise<HeldGeneration<ABI, ProcessResultType>> {
			if (!indexer) {
				throw new Error(`no indexer setup, call init`);
			}
			// Serialized with the reconfiguring verbs: building a generation and swapping
			// the canonical one's processor are two ways of asking for the same thing, and
			// interleaving them would run one against the other's half-applied state.
			return serializeReconfigure(async () => {
				if (!indexer) {
					throw new Error(`no indexer setup, call init`);
				}
				const held = await indexer.add(
					generationSpecFor(generation.createState, generation.createProcessor, processorConfig, generation),
				);
				// Reported from the moment it EXISTS, before it has folded anything: an app
				// that hides its answers during a rebuild must be able to do so from the
				// reconfigure, not from the first cursor the successor happens to publish.
				// (Under `immediate` the successor is canonical already, so this reports the
				// generation it superseded instead -- which is the same fact, the other way up.)
				reportGenerationProgress();
				// WAKE A RESTING LOOP. The generation just added has a whole history to fold,
				// and the loop is resting precisely BECAUSE everything was level a moment ago.
				// Without this it sits out the remainder of the interval before giving the
				// successor its first cycle -- a rest the app pays for work it has just asked
				// for. The worker host does the same thing through `wakeFromRest`
				// (`src/host/serve.ts`); here the rest IS the timer, so re-arming it now is
				// the whole of it.
				kickAutoIndexing();
				return held;
			});
		},
		/**
		 * MOVE THE CANONICAL POINTER by hand: forwards it promotes, backwards it
		 * REVERTS.
		 *
		 * Never gated by the promotion policy, under any of its values: the policy
		 * decides the move this library makes ON ITS OWN, and `manual` means "only when
		 * asked" rather than "never". The revert is exact and costs no re-index, because
		 * the generation it names was never touched.
		 */
		promote(id: GenerationId): Promise<GenerationRecord> {
			if (!indexer) {
				throw new Error(`no indexer setup, call init`);
			}
			return indexer.promote(id);
		},
		/**
		 * STOP BEING A WRITER: drop the cursor, stop fetching, go on answering reads.
		 *
		 * **It is not the inverse of `promote`.** That moves the canonical POINTER
		 * between generations of this indexer; this drops the WRITE DUTY over the
		 * storage they fold into, and every generation is a reader afterwards.
		 *
		 * The hook calls it for itself when the store refuses a write
		 * (`'write-refused'`), which is a lost race and not an application error. A
		 * caller calls it with `'lease-lost'` when this tab is told another one holds
		 * the write duty -- the one code path for both, which is what leader election
		 * needs of this package (`work/specs/tasked/one-tab-indexes-and-the-others-read.md`)
		 * and the whole of what it needs.
		 *
		 * It is ONE-WAY for this container: a store that lost is never re-claimed
		 * (ADR-0077), so indexing again means `dispose()` and a fresh `init` over a
		 * store built fresh -- which re-reads everything, as it must.
		 */
		demoteToReader(reason: DemotionReason = 'lease-lost'): Demotion {
			return demote(reason);
		},
		/** WHY this tab stopped writing, or `undefined` while it still is one. */
		get demotion(): Demotion | undefined {
			return demotion;
		},
		/** Every generation this indexer holds, in the order it built them. */
		get generations(): readonly HeldGeneration<ABI, ProcessResultType>[] {
			return indexer ? indexer.generations : [];
		},
		/** The generation that answers reads right now. */
		get canonical(): HeldGeneration<ABI, ProcessResultType> | undefined {
			return indexer ? indexer.canonical : undefined;
		},
		/**
		 * The promotion policy in force, resolved.
		 *
		 * Reported rather than re-derived, so "which value is this app running under"
		 * is answered by the container that applies it and not by a second copy of the
		 * default living here. `undefined` before `init`, because the container that
		 * holds it does not exist yet.
		 */
		get promotion(): UsedPromotionConfig | undefined {
			return indexer ? indexer.promotion : undefined;
		},
		// wrapped, so what a caller passes (an event, from a handler) is not taken for `wanted`
		indexToLatest: () => indexToLatest(),
		indexMore,
		indexMoreAndCatchupIfNeeded: () => indexMoreAndCatchupIfNeeded(),
		startAutoIndexing,
		stopAutoIndexing,
		/**
		 * THERE IS A NEW HEAD: fold now instead of finishing the rest at the tip.
		 *
		 * For a chain the app controls, called after each receipt (see
		 * `IndexerPort.wake`, which reaches this same function on this shape). Does
		 * nothing unless auto-indexing is on; a call during a cycle skips the rest
		 * after it once.
		 */
		wake: wakeAutoIndexing,
		reset,
		dispose,
		/**
		 * Swap the processor in place.
		 *
		 * It takes the same shape the hook does, so a live-reload that rebuilds a
		 * processor does not have to unwrap it by hand. The core is handed the
		 * `EventProcessor` and decides whether the state survives by comparing the two
		 * folds' IDENTITIES -- the one running here, and the one derived from the module
		 * being handed over. An edited handler is therefore a different fold and the swap
		 * is APPLIED, with no `version` to bump and nothing for an author to remember;
		 * a save that changed nothing is the same fold and is SKIPPED, which the outcome
		 * says (`stateDiscarded: false`) rather than leaving a developer guessing.
		 *
		 * When the core does discard, `$state` is republished at that moment rather
		 * than left holding the old value until the next event overwrites it -- a wait
		 * that used to be unbounded, since a processor swapped in against a freshly
		 * redeployed contract has nothing to replay. The CONTAINER is what does that
		 * now (`Indexer.publishDiscard`, `@etherfold/core`), so it reaches every
		 * consumer of one and not this hook's subscribers alone.
		 *
		 * ## WHY THERE IS NO `processorIdentity` HERE, when a generation spec has one
		 *
		 * ADR-0086 derives an identity PER ARRIVAL, and what arrives at this call is a
		 * MODULE OBJECT a dev server handed the tab: there are no bytes to hash, so an
		 * app cannot supply what a bundle's arrival supplies, and letting it state one
		 * anyway would be the author-declared identity coming back through the one door
		 * left open -- silent, by construction, whenever it is wrong. So this call derives
		 * the identity ITSELF, from the module's handler sources
		 * (`moduleProcessorIdentity`, which records what that derivation survives and why
		 * a dev server is the only runtime it is sound in), and takes nothing from the
		 * caller but the processor and `{force}`.
		 *
		 * `{force: true}` is what an integrator reaches for when they know the fold
		 * changed in a way the SOURCE TEXT does not carry -- an edited helper the handler
		 * imports, or behaviour decided by a captured value. It costs the same full
		 * rebuild a different identity costs.
		 */
		updateProcessor(
			newProcessor: EntityEventProcessorLike<ABI, ProcessResultType, ProcessorConfig>,
			options?: {force?: boolean},
		) {
			if (!indexer) {
				throw new Error(`no indexer setup, call init`);
			}
			// Serialize against any other in-flight reconfigure so overlapping update* calls do not
			// interleave their reset/reinit/load phases.
			return serializeReconfigure(async () => {
				if (!indexer) {
					throw new Error(`no indexer setup, call init`);
				}
				// The MODULE arrival's identity, derived HERE and never accepted from the app. A
				// module whose handlers have no readable source is REFUSED rather than named
				// something no edit could move (`moduleProcessorIdentity`).
				//
				// FIRST, before the loop is paused: this refusal is about the processor handed
				// over and not about the deployment, so a tab that meets it is left exactly as it
				// was -- still folding, still answering -- rather than stopped by a call that
				// never began.
				const arrived = moduleProcessorIdentity(newProcessor);
				// Pause the auto-index loop so a timer tick cannot race the core reinit
				// (which would throw `Blocked` and trigger noisy retries). Resume after.
				const wasAutoIndexing = $syncing.autoIndexing;
				if (wasAutoIndexing) {
					stopAutoIndexing();
				}
				try {
					const outcome = await indexer.updateProcessor(newProcessor, {...options, processorIdentity: arrived});
					// On success only (option b): clear stale syncing state so setupIndexing() re-runs.
					// Must run before resuming auto-indexing so the resumed loop does not early-return
					// on the stale lastSync.
					clearSyncingStateForReconfigure();
					// Forwarded, not swallowed: whether the state survived is the caller's
					// decision to act on too (a hot-reload handler choosing between carrying on
					// and telling the user its data is being rebuilt).
					return outcome;
				} catch (err) {
					setSyncing({error: {message: 'Failed to update processor', id: 'FAILED_TO_UPDATE_PROCESSOR'}});
					throw err;
				} finally {
					if (wasAutoIndexing) {
						await startAutoIndexing(autoIndexingInterval);
					}
				}
			});
		},
		updateIndexer(update: {
			provider?: EIP1193CoreProvider;
			source?: IndexingSource<ABI>;
			streamConfig?: ProvidedStreamConfig;
		}) {
			if (!indexer) {
				throw new Error(`no indexer setup, call init`);
			}
			// Serialize against any other in-flight reconfigure so overlapping update* calls do not
			// interleave their reset/reinit/load phases.
			return serializeReconfigure(async () => {
				if (!indexer) {
					throw new Error(`no indexer setup, call init`);
				}
				// Pause the auto-index loop so a timer tick cannot race the core reinit
				// (which would throw `Blocked` and trigger noisy retries). Resume after.
				const wasAutoIndexing = $syncing.autoIndexing;
				if (wasAutoIndexing) {
					stopAutoIndexing();
				}
				try {
					// The container publishes the discard if there was one: a new source at the
					// same address is the redeploy case, and it is the one where the stale copy
					// was most dangerous -- the state on screen was computed from the events of
					// the implementation that is no longer deployed.
					const outcome = await indexer.updateIndexer(update);
					// On success only (option b): clear stale syncing state so setupIndexing() re-runs
					// cleanly for the new source/config instead of early-returning with old progress.
					// Must run before resuming auto-indexing.
					clearSyncingStateForReconfigure();
					return outcome;
				} catch (err) {
					setSyncing({error: {message: 'Failed to update indexer', id: 'FAILED_TO_UPDATE_INDEXER'}});
					throw err;
				} finally {
					if (wasAutoIndexing) {
						await startAutoIndexing(autoIndexingInterval);
					}
				}
			});
		},
		withHooks(react: ReactHooks) {
			const {useReadable} = useStores(react);
			return {
				...this,
				useState: () => useReadable(this.state, false),
				useSyncing: () => useReadable(this.syncing, false),
				useStatus: () => useReadable(this.status, false),
			};
		},
	};
}
