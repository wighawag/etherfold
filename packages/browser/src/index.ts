export * from './IndexerState.js';

/**
 * THE HOT-UPDATE ARRIVAL: hand this tab the processor its own dev server just
 * gave it, so a handler edit keeps the warm fold (ADR-0085).
 *
 * A FREE FUNCTION and deliberately not a method on the hook, for two reasons.
 * An app's `if (import.meta.hot)` block is eliminated from a production build,
 * and a free function goes with it, so a deployment carries no dev-only
 * machinery; and it reaches for nothing private, so it is an adapter in front of
 * `addGeneration` rather than privileged access to it.
 *
 * NOTHING HERE SUBSCRIBES. There is no reference to `import.meta.hot` in this
 * package: noticing a change is the application's job, exactly as it is on the
 * server side where the watcher stays outside the process. The bundler is the
 * watcher and it already exists.
 */
/**
 * THE BUNDLE ARRIVAL: run the processor bundle a build PUBLISHED, named by the
 * SHA-256 of the bytes this tab fetched and runs (ADR-0095) -- the browser
 * counterpart of `loadProcessorArtifact`. A host takes it as
 * `BrowserGenerationSpec.processorBundle`; `loadProcessorBundle` is the same load
 * for an app that drives it itself.
 */
export {
	loadProcessorBundle,
	ProcessorBundleRefusedError,
	type InstantiatedProcessorBundle,
	type LoadProcessorBundleOptions,
	type ProcessorBundleLocation,
	type ProcessorBundleOutcome,
	type ProcessorBundlePolicyViolation,
	type ProcessorBundleRefusalReason,
	type ProcessorBundleSource,
	type RefusedProcessorBundle,
} from './processorBundle.js';

/**
 * THE PUBLICATION INDEX ARRIVAL: start from what a build published (ADR-0095). A
 * hook takes it as `createIndexerState`'s `publication` option and hands the chosen
 * snapshot to `createState`; `readPublicationIndex` and `publishedSnapshotFor` are
 * the same lookup for an app that drives it itself. The index DOCUMENT is
 * `@etherfold/core`'s (`PublicationIndex`), re-exported below.
 */
export {
	DEFAULT_CATCH_UP_WITHIN_SECONDS,
	publishedSeedLocationsFor,
	publishedSnapshotFor,
	readPublicationIndex,
	type BrowserPublicationOptions,
	type PublicationRefusalReason,
	type PublicationSnapshot,
	type PublicationState,
	type ReadPublication,
	type SnapshotSwitchReason,
} from './publication.js';

export {reconfigureFromHotUpdate, type HotUpdatableIndexer, type HotUpdateGeneration} from './hotUpdate.js';

/**
 * LOSING IS A DEMOTION: the one function a writer calls when it stops being one,
 * whether the store refused it or a lease was lost. `isStoreWriterChanged` is
 * deliberately NOT published: the demotion is what this package offers, and a
 * second way to ASK the question invites a second answer to it.
 */
export {demoteToReader, type DemotableWriter, type Demotion, type DemotionReason} from './demotion.js';

/**
 * WHERE THE INDEXER RUNS, and what a tab holds when it is not here (ADR-0082).
 *
 * A **host** owns a **container** and drives it; a tab holds a **port** to it.
 * `hostIndexerInThisWorker` is what an app's five-line worker entry point calls,
 * and `connectToIndexerHost(dedicatedWorkerHost(worker))` is what its tab calls.
 */
export * from './host/index.js';

/**
 * THE SAME SIGNAL, BETWEEN TABS: the **state-moved signal** over a
 * `BroadcastChannel`, scoped to the store it is about (ADR-0083), so a window
 * that is not doing the indexing is not a stale window.
 *
 * An ADAPTER over the notions the port already carries, and not a second one:
 * `indexer.onStateMoved(tabs.publish)` and `indexer.onProgress(tabs.publishProgress)`
 * in a tab that holds a host, and `tabs.onStateMoved(...)` /
 * `createProgressReadable(tabs)` in every tab. ONE channel for both, because a
 * reader tab needs one ear open and not two.
 */
export {
	STATE_MOVED_CHANNEL_PROTOCOL,
	openStateMovedAcrossTabs,
	stateMovedChannelName,
	type CrossTabStateStorage,
	type StateMovedAcrossTabs,
} from './stateMovedAcrossTabs.js';

export {
	DEFAULT_FOREGROUND_SETTLE_MS,
	TAB_ELECTION_PROTOCOL,
	tabElectionName,
	type ForegroundTakeover,
	type ReaderState,
	type TabElection,
	type TabElectionRole,
	type TabElectionState,
	type TabVisibility,
	type TakeoverReason,
} from './tabElection.js';

export {simple_hash} from '@etherfold/core';
/**
 * Re-exported because this package's own public signatures NAME it: `createState`
 * is handed a `GenerationContext`, and a caller that cannot name the type cannot
 * write the factory with an explicit annotation. It is also the value the state
 * must be keyed on -- two generations sharing one storage location are one store
 * -- so it is exactly the type a consumer reaches for.
 */
export type {GenerationContext} from '@etherfold/core';
// where a browser deployment's state lives (the storage seam)
export * from './storage/state-store/BrowserStateStore.js';
export * from './storage/state-store/MemoryStateStore.js';
export * from './storage/keyval.js';
export * from './storage/stream/OnIndexedDB.js';
// which generations this indexer holds, and which one answers reads
export * from './storage/generation/OnIndexedDB.js';

// convenience : export type from @etherfold/core and incidently from abitype

// TODO
// typescript 5 export type * from '@etherfold/core';
export type {
	AllContractData,
	ContractData,
	IndexingSource,
	// ONE generation: one stream, one processor, one state. An indexer HOLDS these
	// and points at the one that answers reads; `createIndexerState` opens that
	// container, so this type is here for a caller that names the engine (a
	// `createIndexer` factory, a spy) rather than one that builds an indexer.
	IndexerGeneration,
	EventBlock,
	EventProcessor,
	StreamFetcher,
	ProvidedIndexerConfig,
	UsedIndexerConfig,
	UsedStreamConfig,
	ProvidedStreamConfig,
	LastSync,
	LoadingState,
	LogEvent,
	// WHAT AN ARRIVAL DID: `registered`, `unchanged` or `failed`. Named here
	// because `reconfigureFromHotUpdate` answers one, and a caller that cannot name
	// the type cannot annotate the value it branches on. It lives in
	// `@etherfold/core` because the admin upload route answers the SAME shape from
	// another package, and one contract across the arrivals is the claim (ADR-0085).
	ReconfigureReport,
	LogParseConfig,
	// What an ARGUMENT FILTER is written in: a caller that cannot name a rule
	// cannot annotate one (ADR-0062).
	FilterRule,
	ArgumentFilter,
	ExistingStream,
	// WHERE a published stream seed is fetched from, and WHY one was not installed.
	// This package's own public surface names both -- `createIndexerState`'s `seed`
	// option takes the locations, and `SyncingState.streamSeed` publishes the
	// reason -- so an app that renders a refusal can annotate what it is handed.
	// The install itself is `installStreamSeed` in `@etherfold/core`, which is
	// where its trust contract is stated and where it stays: an application may
	// drive it directly, and a second entry point here would be a second place for
	// that contract to be read from.
	NotInstalledReason,
	StreamSeedLocation,
	// THE PUBLICATION INDEX a `publication` option points at, and the entries it names:
	// `PublicationSnapshot.entry` is one, so a caller rendering it can annotate it.
	PublicationIndex,
	PublishedStateSnapshot,
	PublishedStreamSeed,
	// What the KEEPER seam speaks, both halves of it: a browser keeper is written
	// against these, and a caller that cannot name them cannot annotate one.
	StoredLogEvent,
	StoredLastSync,
	StoredEventBlock,
	TxInclusionQuery,
	TxInclusionStatus,
	TxInclusionBasis,
	TxInclusionVerdict,
} from '@etherfold/core';
