import type {
	Abi,
	Indexer,
	IndexingSource,
	LastSync,
	PromotionConfig,
	ProvidedIndexerConfig,
	ReconfigureReport,
	StateMovedDetach,
	StateMovedHandler,
	TxInclusionQuery,
	TxInclusionVerdict,
	UsedPromotionConfig,
} from '@etherfold/core';
import {
	checkTxInclusion as checkTxInclusionAgainst,
	isRetryable,
	openIndexer,
	generationDigestOf,
	openMemoryGenerationRegistry,
	sameGeneration,
} from '@etherfold/core';
import type {GenerationRegistry} from '@etherfold/core';
import {type StateStore, type WritableStateStore} from '@etherfold/state-store';
import type {EIP1193CoreProvider} from 'eip-1193';
import {providerOverPort, type ProviderOverPort} from '@eip-1193/over-port';
import {logs} from 'named-logs';
import {generationSpecOf} from '../generationSpec.js';
import {reconfigureFromHotUpdate, type HotUpdatableIndexer, type HotUpdateGeneration} from '../hotUpdate.js';
import type {BrowserGenerationSpec} from '../IndexerState.js';
import type {PublicationState} from '../publication.js';
import {
	createPublishedStart,
	type PublishedStart,
	type PublishedStartOptions,
	type SnapshotSwitchHost,
	type StreamSeedState,
} from '../publishedStart.js';
import {BROWSER_GENERATION_CAPS} from '../storage/generation/OnIndexedDB.js';
import {derivedProgress, hostGenerationsOf, hostGenerationOf, serveHostCases, type HostBacking} from './cases.js';
import {executionScopeName, type HostAccess} from './endpoint.js';
import {cursorsOf, pacingAfterCycle} from './pacing.js';
import type {HostGeneration, HostHotUpdate, HostProgress, HostReconfigure, SyncPhase} from './envelope.js';
import {portErrorOf, type PortError} from './errors.js';
import type {HostQueryContext, HostQueryHandler} from './query.js';
import {HostSettingsConflictError, hostSettingsOf, settleHostSettings, type HostSettings} from './settings.js';
import {sameProgress} from './envelope.js';
import {openStateMovedChannel, type StateMovedAcrossTabs} from '../stateMovedAcrossTabs.js';
import {
	electionFor,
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
} from '../tabElection.js';

const namedLogger = logs('@etherfold/browser');

/**
 * THE WORKER HOSTS' DRIVER: it owns a **container**, DRIVES it, and answers a
 * **port** through the shared case body.
 *
 * It knows NOTHING about workers. It is handed a `HostAccess` -- a wire plus the
 * name of the shape that produced it -- and everything a TAB observes is served
 * by `cases.ts`, which every shape reaches (ADR-0082: "three hosting shapes ...
 * differ ONLY in how a port is obtained"). `dedicatedWorker.ts` and
 * `sharedWorker.ts` hold the only CODE in this package that names a worker
 * constructor, and all that code does is produce one of those accesses.
 *
 * ## What it is NOT
 *
 * It is not the MAIN-THREAD host. That one is `createIndexerState`, adapted
 * (ADR-0082, `mainThread.ts`): a tab that hosts its own indexer already has a
 * container, an auto-index loop, a scheduled prune, demotion and three reactive
 * stores, and it serves the port from THOSE rather than opening a second
 * container beside them. What the two share is `HostBacking` and everything
 * behind it, which is the whole of what crosses, plus how a generation is BUILT
 * (`generationSpec.ts`) and what a host STARTS FROM (`publishedStart.ts`: the
 * publication index, the stream seed and the returning-tab switch), so a
 * worker-hosted tab starts where a main-thread one does.
 */

/**
 * WHAT AN APP HANDS ITS HOST, wherever the host runs.
 *
 * It is the generation spec `createIndexerState` already takes, PLUS what that
 * function takes at `init` (a provider, a source, a config).
 *
 * ## What the entry must hold, and what a tab may hand over instead
 *
 * The CODE must be here: `createState`, `createProcessor`, a processor module, a
 * `keepStream`. Code cannot be cloned, so it is imported where the fold runs
 * (ADR-0082). The PROVIDER and the cloneable SETTINGS (`HostSettings`: `source`,
 * `config`, `publication`, `catchUpWithinSeconds`, `seed`, `promotion`) may be
 * here OR come from the tab that connects (`connectToIndexerHost(access,
 * {provider, settings})`): a provider crosses as a `MessagePort` speaking
 * `@eip-1193/over-port`, which is how a wallet's provider, or a node running in
 * ANOTHER worker, reaches a worker-hosted indexer.
 *
 * The host STARTS once it has a provider and a source, from wherever they came.
 * An entry that holds both starts at once, as it always did; one that leaves
 * either out WAITS (`phase: 'waiting'`) for a tab to hand it over. A value given
 * in both places, or sent by a tab once the host has started, must AGREE with the
 * one held, or the tab's connect is refused naming the fields
 * (`HostSettingsConflictError`, see `settleHostSettings`).
 */
export type HostedIndexerSpec<ABI extends Abi, ProcessResultType, ProcessorConfig = undefined> = BrowserGenerationSpec<
	ABI,
	ProcessResultType,
	ProcessorConfig
> &
	/**
	 * WHAT THE HOST STARTS FROM, under the names `createIndexerState` takes them:
	 * `publication`, `catchUpWithinSeconds`, `seed` and the `keepStream` a seed is
	 * installed into. All of it runs INSIDE the host, from what the worker entry
	 * passes, and what it did reaches the tab on `HostProgress.publication` and
	 * `HostProgress.streamSeed`. A `keepStream` in `config` wins over this one, as it
	 * does on the main thread.
	 */
	PublishedStartOptions<ABI> & {
		/**
		 * The chain, built HERE (from an RPC URL, say), or LEFT OUT for the tab that
		 * connects to hand over as a port. Given in both places, the tab's is refused.
		 */
		provider?: EIP1193CoreProvider;
		/** What to fold. Left out, the host waits for a tab to send it (`HostSettings.source`). */
		source?: IndexingSource<ABI>;
		config?: ProvidedIndexerConfig<ABI>;
		/** Passed through and never defaulted here, exactly as `createIndexerState` passes it through. */
		promotion?: PromotionConfig;
		/** The processor's own configuration, where it takes one. */
		processorConfig?: ProcessorConfig;
		/**
		 * How long the driver rests once the fold is AT THE TIP, in seconds. Defaults
		 * to four, which is `createIndexerState`'s auto-index interval.
		 */
		tipIntervalInSeconds?: number;
		/**
		 * How long this host waits for a generation's WRITER CLAIM, in seconds.
		 * Defaults to `DEFAULT_CLAIM_WITHIN_SECONDS` (ten).
		 *
		 * Handed to `createState` as a signal to forward to `openForWriting`. A claim
		 * that never lands is the difference between a host that REFUSES -- which this
		 * one reports as `phase: 'refused'` with a `failure` the tab reads over the
		 * port -- and one that says `waiting` for ever. See `utils/claim.ts`.
		 */
		claimWithinSeconds?: number;
		/**
		 * ONE TAB INDEXES AND THE OTHERS READ (ADR-0097): the name of the Web Lock this
		 * app's hosts elect their indexing host with. ON only together with the spec's
		 * reader factory (`openState`) and where the worker has `navigator.locks`;
		 * otherwise this host behaves exactly as it did without it.
		 *
		 * The lock is taken HERE, inside the worker that indexes, so the browser
		 * releases it when that worker (or the tab that owns it) dies, crash included.
		 * A host that finds it held is a READER: it answers reads from `openState`'s
		 * store, forwards the leader's state-moved signal and reports the leader's
		 * progress (`HostProgress.election`), and queues. When the lock is released it
		 * builds its generation through `createState`, claims, and indexes forward from
		 * the stored cursor. A SharedWorker host takes the same lock through the same
		 * code, uncontended by its own tabs, which is what lets it and dedicated-worker
		 * hosts of one app share one election.
		 *
		 * The FOREGROUND TAKEOVER (`TabElection.foregroundTakeover`, on by default) is
		 * driven by the visibility the tab reports over the port (`connectToIndexerHost`
		 * does, from `document`): a dedicated-worker reader whose tab stayed visible past
		 * the settle time while the leader is hidden takes the lease, and a leader whose
		 * lease is taken stops its driver, abandons its in-flight batch, lets go of its
		 * container and reads again. A SHAREDWORKER host does not take part: it is one
		 * indexer for all its tabs rather than a background tab, so it publishes no
		 * visibility (and is never displaced) and never takes the lease.
		 */
		tabElection?: TabElection;
		/**
		 * THE QUERY HANDLER this host answers the port's `query` case with (ADR-0099),
		 * or absent for a host that answers no query. OPT-IN, so a worker bundle that
		 * does not query carries no query language: for GraphQL, pass
		 * `graphqlQueryHandler()` from `@etherfold/graphql/worker`, and hold
		 * `workerExecutor(port)` in the tab. See `HostQueryHandler`.
		 *
		 * Code, so it is the entry's to pass and never a tab's to send.
		 */
		query?: HostQueryHandler;
	};

/**
 * What the entry point that obtained the port gets back.
 *
 * Generic over what the entry's spec was, because one of its verbs takes CODE
 * (`reconfigureFromHotUpdate`, a processor of this host's own ABI). The
 * defaults are `any` so that a bare `IndexerHost` still names EVERY host, as it
 * did before the verb existed: code that only starts, stops and disposes one
 * need not spell its ABI, and a narrower default would refuse every host whose
 * processor is typed.
 */
export type IndexerHost<ABI extends Abi = any, ProcessResultType = any, ProcessorConfig = any> = {
	/** How far the fold has got, as the port reports it. The same value the `progress` case answers. */
	progress(): HostProgress;
	/**
	 * START THE DRIVER. The same call the `startIndexing` case serves, so an entry
	 * point that wants to decide for itself has the verb its tab has.
	 *
	 * Starting a driver that is already running changes nothing and answers where
	 * the fold is. One arriving while a STOP is being honoured waits for that stop
	 * to land and then starts afresh, so the two cannot race into a host that was
	 * asked to index and is not.
	 */
	startIndexing(): Promise<HostProgress>;
	/**
	 * STOP THE DRIVER, resolving once the cycle in flight has LANDED: no chain
	 * request is made after this resolves, and the cursor is where a completed cycle
	 * would have left it.
	 */
	stopIndexing(): Promise<HostProgress>;
	/**
	 * THERE IS A NEW HEAD: the same call the `wake` case serves, for an entry point
	 * that learns of blocks itself (a node running in this worker, say) rather than
	 * through a tab.
	 */
	wake(): void;
	/**
	 * TAKE THE PROCESSOR THIS WORKER'S OWN DEV SERVER JUST HANDED IT, folding it
	 * BESIDE the live generation: the guide's hot-reload axis one, where the fold
	 * runs in a worker.
	 *
	 * Call it from the worker ENTRY's own `import.meta.hot.accept(...)` handler,
	 * with the module that handler receives. Under Vite a module worker is an HMR
	 * client in its own right, so the edited module arrives HERE, where the fold
	 * runs, and never has to cross a port
	 * (`work/notes/findings/a-module-worker-receives-hmr-under-vite.md`):
	 *
	 * ```ts
	 * const host = hostIndexerInThisWorker({createState, createProcessor, keepStream});
	 * if (import.meta.hot) {
	 *   let saves = 0;
	 *   import.meta.hot.accept('./processor.js', (module) => {
	 *     if (!module) return;
	 *     const next = module.tokenProcessor;
	 *     void host.reconfigureFromHotUpdate({
	 *       // ITS OWN store: the successor folds beside the incumbent.
	 *       createState: async (context, {signal}) =>
	 *         openForWriting(
	 *           await createBrowserStateStore(next.entities, {databaseName: `app-${context.stream}-${++saves}`}),
	 *           {signal},
	 *         ),
	 *       createProcessor: (state) => fromEntityProcessor(next)(state),
	 *     });
	 *   });
	 * }
	 * ```
	 *
	 * It IS `reconfigureFromHotUpdate` (`hotUpdate.ts`), run against this host's
	 * container, so it answers the same three verdicts the main thread's does and
	 * for the same reasons: `registered` (the successor folds beside the incumbent,
	 * which answers every read until the promotion policy moves the pointer),
	 * `unchanged` (the handler sources are the fold already running) and `failed`
	 * (the save did not build, and the host is exactly as it was). The processor is
	 * built HERE, from the module this worker's own module graph received, so its
	 * identity is the module arrival's derivation over what this worker
	 * instantiated (ADR-0086) and nothing a tab computed.
	 *
	 * It is a METHOD here where the main thread's is a free function, and the
	 * difference is what a tab needs: nobody on the tab's side made this call, so
	 * the host PUBLISHES the verdict (`HostProgress.hotUpdate`) and every tab it
	 * serves reads it off the progress push. It is serialised with a tab's
	 * `reconfigure`, as the main thread serialises its reconfiguring verbs.
	 *
	 * A development path only: `processorBundle` and a production build never
	 * reach it, and this package still subscribes to nothing.
	 */
	reconfigureFromHotUpdate(
		generation: HotUpdateGeneration<ABI, ProcessResultType, ProcessorConfig>,
		processorConfig?: ProcessorConfig,
	): Promise<ReconfigureReport>;
	/**
	 * Stop driving and stop answering.
	 *
	 * It does NOT close the endpoint: what owns the wire is whatever obtained it,
	 * and a worker that closed its own scope here would take the port down under a
	 * tab that is still holding it.
	 */
	dispose(): void;
};

/**
 * OPEN A CONTAINER, DRIVE IT, AND ANSWER THE PORT.
 *
 * Returns as soon as it is listening; opening the container and folding are
 * under way by then and their failures are REPORTED through `progress` rather
 * than thrown at a caller that has already been handed its host. That is the
 * same choice the demotion path makes and for the same reason: a tab whose host
 * failed to open must be able to ask why, and an exception raised inside a worker
 * entry point reaches nobody.
 *
 * IT STARTS INDEXING, because a host exists in order to fold and a worker entry
 * point that had to say so twice would be a line every app writes identically.
 * A tab turns it off and on again over the port (`stopIndexing` / `startIndexing`),
 * and stopping the DRIVER never closes the CONTAINER: a stopped host still
 * answers reads from the store its canonical generation folds into.
 *
 * ## It is NOT the way to build a main-thread indexer
 *
 * It is reached from a WORKER entry point (`hostIndexerInThisWorker`,
 * `hostIndexerInThisSharedWorker`, both of which refuse to run in a document),
 * and it is exported so a deployment can write a hosting shape this package does
 * not ship. Calling it on the UI thread with a wire of your own would open a
 * SECOND container beside `createIndexerState`, over the same store, and the
 * first thing anybody would see is a writer being refused (ADR-0075): there is
 * ONE main-thread path and it is that function, adapted (ADR-0082).
 */
export function serveIndexerHost<ABI extends Abi, ProcessResultType, ProcessorConfig = undefined>(
	entry: HostedIndexerSpec<ABI, ProcessResultType, ProcessorConfig>,
	access: HostAccess,
): IndexerHost<ABI, ProcessResultType, ProcessorConfig> {
	const scope = executionScopeName();
	const tipInterval = entry.tipIntervalInSeconds ?? 4;

	/**
	 * WHAT THIS HOST FOLDS WITH, once it has a provider and a source: the entry's
	 * spec with the settings a tab handed over merged in (`settleHostSettings`).
	 * Undefined while the host is WAITING for them; everything that reads it runs
	 * after `untilSettled`.
	 */
	type Settled = HostedIndexerSpec<ABI, ProcessResultType, ProcessorConfig> & {
		provider: EIP1193CoreProvider;
		source: IndexingSource<ABI>;
	};
	let spec: Settled = undefined as unknown as Settled;
	let settledAlready = false;
	/** The settings held so far: the entry's, then whatever tabs added before the start. */
	let settings: HostSettings = hostSettingsOf(entry as HostSettings);
	/** The provider held so far: the entry's, or the one a tab handed over. */
	let provider: EIP1193CoreProvider | undefined = entry.provider;
	/** The provider a TAB handed over, which this host owns and lets go of on dispose. */
	let tabProvider: ProviderOverPort | undefined;
	let announceSettled: (() => void) | undefined;
	let refuseSettled: ((error: unknown) => void) | undefined;
	const settled = new Promise<void>((resolve, reject) => {
		announceSettled = resolve;
		refuseSettled = reject;
	});
	// Nobody may ever wait on it: a host disposed before any tab connected rejects it.
	settled.catch(() => undefined);
	/** Drivers waiting for a tab's settings, woken on the settle, a stop or a dispose. */
	const waitingForSettings = new Set<() => void>();

	/** Start folding with what is held, if that is now enough. */
	function settleIfReady(): void {
		if (settledAlready || !provider || !settings.source) return;
		settledAlready = true;
		spec = {...entry, ...(settings as Partial<Settled>), provider} as Settled;
		announceSettled?.();
		for (const wake of [...waitingForSettings]) wake();
	}

	/**
	 * WAIT FOR A TAB TO HAND OVER WHAT THE ENTRY LEFT OUT, unless a stop or a
	 * dispose comes first. The driver's own wait, so `stopIndexing` on a host that
	 * never got a provider answers instead of hanging.
	 */
	function untilSettledOrStopped(): Promise<void> {
		if (settledAlready) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const wake = () => {
				waitingForSettings.delete(wake);
				resolve();
			};
			waitingForSettings.add(wake);
		});
	}

	/**
	 * A TAB CONNECTED, handing over its settings and maybe the chain.
	 *
	 * Checked in full before anything is applied, so a refused connect changes
	 * nothing: see `settleHostSettings` for the rule, which is that neither side
	 * wins and a disagreement is refused by name.
	 */
	function connect(sent: HostSettings, port: MessagePort | undefined): HostProgress {
		if (disposed) {
			port?.close();
			throw new Error(`this indexer host was disposed, so it takes no connect.`);
		}
		let merged: HostSettings;
		try {
			if (port && provider) {
				throw new HostSettingsConflictError(
					['provider'],
					entry.provider
						? `was built by the worker entry, and a tab handed one over too`
						: `was already handed over by a tab, and a host folds through one`,
				);
			}
			merged = settleHostSettings(settings, sent, settledAlready);
		} catch (error) {
			// Refused, so the port is not going to be used: closing it tells whatever serves
			// it, where the engine fires a `close` event.
			port?.close();
			throw error;
		}
		settings = merged;
		if (port) {
			tabProvider = providerOverPort(port);
			provider = tabProvider;
		}
		settleIfReady();
		return progress();
	}
	/** The shared case body, attached below once the backing it serves exists. */
	let served: {publish(): void; stop(): void} | undefined;
	const publish = () => {
		served?.publish();
		// THE LEADER PUBLISHES; it is not polled (ADR-0097). Only a host that holds the
		// lock and a container says where the fold is, and a repeat is not posted.
		if (electionChannel && role === 'writer') {
			// Before the container is open, the SEAT alone, so a visible reader hears that a
			// leader exists during its fresh start rather than taking the silence for a
			// frozen tab.
			const report = container ? progress() : leaderAnnouncement({host: access.host, scope}, electionState()!);
			if (!publishedAsLeader || !sameProgress(publishedAsLeader, report)) {
				publishedAsLeader = report;
				electionChannel.publishProgress(report);
			}
		}
	};

	// -------------------------------------------------------------------------
	// THE TAB ELECTION (ADR-0097). All of it is inert where `election` is undefined.
	// -------------------------------------------------------------------------
	const election = electionFor(entry.tabElection, entry.openState !== undefined);
	let candidacy: Candidacy | undefined;
	let electionChannel: StateMovedAcrossTabs | undefined;
	/** Which seat this host holds, once it has stood. */
	let role: TabElectionRole | undefined;
	let tookOver = false;
	/** The reader this host is built from while another host holds the lock. */
	let reading: ReaderState<ProcessResultType> | undefined;
	let leaderProgress: HostProgress | undefined;
	/** The generation the leader last named on the state-moved signal, which a reader's queries report. */
	let leaderGeneration: string | undefined;
	let publishedAsLeader: HostProgress | undefined;
	let stopFollowing: (() => void) | undefined;
	let seatTaken: Promise<void> | undefined;
	/** This host holds the lock (always, where there is no election). */
	let electedAlready = election === undefined;
	let announceElected: (() => void) | undefined;
	let refuseElected: ((error: unknown) => void) | undefined;
	/** Resolved when this host holds the lock; replaced when a visible tab takes it away. */
	let elected!: Promise<void>;
	function expectElection(): void {
		elected = new Promise<void>((resolve, reject) => {
			announceElected = resolve;
			refuseElected = reject;
		});
		elected.catch(() => undefined);
	}
	expectElection();
	if (electedAlready) announceElected?.();
	/**
	 * THE FOREGROUND TAKEOVER (ADR-0097, D4 as amended), off for a SharedWorker host:
	 * it is one indexer for every tab it serves and is not a background tab.
	 */
	const foreground = access.host === 'shared-worker' ? undefined : foregroundTakeoverOf(election);
	/** What this host's tab last reported of its visibility over the port. */
	let ownVisibility: TabVisibility | undefined;
	let takeoverReason: TakeoverReason | undefined;
	/** A visible tab took the lease from this host, which now reads. */
	let displaced = false;
	/** Bumped on every takeover and displacement, so a drive over a lost lease knows it is stale. */
	let tenure = 0;
	const settle = foreground
		? watchForBackgroundedLeader({
				settleMs: foreground.settleMs,
				eligible: () =>
					role === 'reader' &&
					reading !== undefined &&
					ownVisibility === 'visible' &&
					leaderIsDisplaceable(leaderProgress),
				take: () => candidacy?.takeFromBackgroundedLeader(),
			})
		: undefined;
	let announceReader: ((store: StateStore) => void) | undefined;
	let refuseReader: ((error: unknown) => void) | undefined;
	const readerReady = new Promise<StateStore>((resolve, reject) => {
		announceReader = resolve;
		refuseReader = reject;
	});
	readerReady.catch(() => undefined);

	function electionState(): TabElectionState | undefined {
		return election && role
			? {
					name: election.name,
					role,
					tookOver,
					...(tookOver && takeoverReason ? {takeoverReason} : {}),
					...(displaced ? {displaced: true} : {}),
					...(foreground && ownVisibility ? {visibility: ownVisibility} : {}),
				}
			: undefined;
	}

	/** THE TAB SAID WHETHER IT IS ON SCREEN. Ignored where the foreground takeover is off. */
	function reportVisibility(visibility: TabVisibility): void {
		if (!foreground || disposed || ownVisibility === visibility) return;
		ownVisibility = visibility;
		publish();
		settle?.reconsider();
	}

	/**
	 * STAND, ONCE: ask for the lock; a host that finds it free leads from the start
	 * and goes on exactly as a host with no election, one that finds it held is built
	 * from the reader factory and follows the leader until the lock is released to it.
	 */
	function takeSeat(): Promise<void> {
		seatTaken ??= (async () => {
			const standing = election!;
			electionChannel = openStateMovedChannel(tabElectionName(standing));
			candidacy = standForElection(standing, {
				onTakeover: (reason) => becomeWriter(true, reason),
				onDisplaced: () => stepDown(),
			});
			if (await candidacy.atOnce) {
				becomeWriter(false);
				return;
			}
			if (disposed || electedAlready) return;
			role = 'reader';
			publish();
			await seatAsReader();
		})();
		return seatTaken;
	}

	/** READ the shared store and follow the leader, until the lock is this host's. */
	async function seatAsReader(): Promise<void> {
		const seat = await openReader(spec.openState!, readerContextOf(spec.source, spec.config), spec.processorBundle);
		if (electedAlready || disposed) return;
		reading = seat;
		announceReader?.(seat.store);
		const channel = electionChannel!;
		const detachMoved = channel.onStateMoved((moved) => {
			leaderGeneration = moved.generation;
			for (const handler of [...stateMovedHandlers]) handler(moved);
		});
		const detachProgress = channel.onProgress((heard) => {
			leaderProgress = heard;
			publish();
			settle?.reconsider();
		});
		stopFollowing = () => {
			detachMoved();
			detachProgress();
			leaderProgress = undefined;
			leaderGeneration = undefined;
		};
		publish();
		settle?.reconsider();
	}

	/** THE LOCK IS THIS HOST'S: stop following, and let the driver build the writer. */
	function becomeWriter(took: boolean, reason?: TakeoverReason): void {
		if (electedAlready || disposed) return;
		electedAlready = true;
		tenure++;
		role = 'writer';
		tookOver = took;
		takeoverReason = took ? reason : undefined;
		displaced = false;
		settle?.reconsider();
		stopFollowing?.();
		stopFollowing = undefined;
		announceElected?.();
		for (const wake of [...waitingForSettings]) wake();
		if (took) {
			namedLogger.info(
				reason === 'leader-backgrounded'
					? `this host TOOK THE LEASE of election "${election!.name}" from a backgrounded leader`
					: `this host TOOK OVER as the indexing host of election "${election!.name}"`,
			);
		}
		publish();
	}

	/**
	 * A VISIBLE TAB TOOK THE LEASE: stop the driver where it stands (its in-flight
	 * batch is abandoned, never applied), let go of the container and the cursor, and
	 * read again. The candidacy has already queued for the lock once more, so the
	 * driver waits for it and makes ADR-0078's fresh start when it is granted.
	 */
	function stepDown(): void {
		if (disposed || !electedAlready) return;
		tenure++;
		electedAlready = false;
		expectElection();
		role = 'reader';
		tookOver = false;
		takeoverReason = undefined;
		displaced = true;
		const letGo = container;
		container = undefined;
		opening = undefined;
		statesByGeneration.clear();
		phase = 'waiting';
		if (letGo) {
			letGo.disableProcessing();
			letGo.onLastSyncUpdated = undefined;
			letGo.onStateUpdated = undefined;
			letGo.onLoad = undefined;
			letGo.onPromoted = undefined;
		}
		detachFromContainer?.();
		detachFromContainer = undefined;
		lastSync = undefined;
		publishedAsLeader = undefined;
		wakeFromRest?.();
		namedLogger.warn(
			`a visible tab TOOK THE LEASE of election "${election!.name}" from this backgrounded host: it has stopped ` +
				`fetching and folding, abandoned its in-flight batch, and reads the store the new leader writes. It takes ` +
				`over again when that tab goes away.`,
		);
		publish();
		// A read arriving before the seat is open waits for it (`storeForReads`).
		void seatAsReader().catch((error) => namedLogger.error(`a displaced host could not open its reader`, error));
	}

	/** Wait for the lock, unless a stop or a dispose comes first. */
	function untilElectedOrStopped(): Promise<void> {
		if (electedAlready) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const wake = () => {
				waitingForSettings.delete(wake);
				resolve();
			};
			waitingForSettings.add(wake);
		});
	}

	let container: Indexer<ABI, ProcessResultType> | undefined;
	let lastSync: LastSync<ABI> | undefined;
	let indexing = false;
	let failure: PortError | undefined;
	/** What the last attempt met and the driver is waiting to ask again, as `HostProgress.retrying` reports it. */
	let retrying: PortError | undefined;
	/** This host is FINISHED: disposed, and answering nothing ever again. */
	let disposed = false;
	/**
	 * A STOP WAS ASKED FOR, which is a different thing from being disposed: the
	 * container stays open, the store stays readable and the driver can be started
	 * again.
	 *
	 * Read by the driver loop AND by the retry wait, so a stop asked for while a
	 * transient failure is being slept off is honoured then rather than a second
	 * later.
	 */
	let stopRequested = false;
	/** The driver loop, while one is running. `stopIndexing` awaits it, which is what makes a stop honest. */
	let driving: Promise<void> | undefined;
	/** Cut short whatever the driver is RESTING on, so a stop does not wait out a tip interval. */
	let wakeFromRest: (() => void) | undefined;
	/** Cut short the TIP rest only, which is what a new head is a reason to end (`wake`). */
	let wakeFromTipRest: (() => void) | undefined;
	/**
	 * A new head was announced while no tip rest was running, so the NEXT tip rest
	 * is skipped once: the head may have been mined after the cycle in flight asked
	 * for the tip, and resting on it would sit out a whole interval with a block to
	 * fold.
	 */
	let headAnnounced = false;
	/** The container, opened ONCE and held open across a stop. See `openContainer`. */
	let opening: Promise<Indexer<ABI, ProcessResultType>> | undefined;
	/** The reconfigures, run one after another in arrival order. See `reconfigure`. */
	let reconfiguring: Promise<unknown> = Promise.resolve();
	/**
	 * Nothing has been asked of the chain yet. It is the same starting claim
	 * `createIndexerState` publishes as `waitingForProvider: true`, and it is
	 * cleared at the same moment: when the container is open.
	 */
	let phase: SyncPhase = 'waiting';
	/** What the publication index gave this host, as `HostProgress.publication` reports it. */
	let publication: PublicationState | undefined;
	/** What the stream-seed install did, as `HostProgress.streamSeed` reports it. */
	let streamSeed: StreamSeedState | undefined;
	/** The last hot update this host took, as `HostProgress.hotUpdate` reports it. */
	let hotUpdate: HostHotUpdate | undefined;
	/**
	 * WHAT THIS HOST STARTS FROM (`publishedStart.ts`), the same code the main-thread
	 * host runs. Built inside the first open rather than here, so a budget that cannot
	 * mean one is REPORTED as this host's failure rather than thrown at a worker entry
	 * point, where it would reach nobody.
	 */
	let start: PublishedStart<ABI> | undefined;
	/** The registry the first open used, so a switch to the snapshot opens the SAME one again. */
	let registry: GenerationRegistry | undefined;
	/** How many times the canonical pointer moved, read as a stamp across an advance. */
	let promotions = 0;
	/** Reconfigures between their start and their answer: a switch waits for none of them to be mid-add. */
	let reconfiguresInFlight = 0;
	/** A switch to the snapshot in flight, which a reconfigure waits for before it adds to a container. */
	let switching: Promise<unknown> | undefined;

	/**
	 * WHICH STORE EACH GENERATION FOLDS INTO, so a read is answered by the
	 * generation that is ANSWERING READS.
	 *
	 * Recorded here for the same reason `createIndexerState` records it: a
	 * generation's state is the caller's own object, built by the caller's own
	 * factory, and this is the one place that CALLED that factory. A host holds
	 * several of them as soon as a tab RECONFIGURES, so resolving the CANONICAL one
	 * per read is what stops a tab being answered from a generation the pointer has
	 * moved off -- which is the staleness the container's own indirect handle exists
	 * to prevent.
	 */
	const statesByGeneration = new Map<string, WritableStateStore>();
	/**
	 * WHO IS LISTENING FOR THE **state-moved signal**, held HERE rather than on the
	 * container.
	 *
	 * A tab may subscribe before this host has opened a container -- it returns as
	 * soon as it is LISTENING, and opening is under way by then -- so there is a
	 * moment with a subscriber and nothing to subscribe TO. This set is what spans
	 * it: the container's own notifications are forwarded into it as soon as it is
	 * open, which is before it has folded anything, so a tab that subscribed first
	 * hears the fold's very first block.
	 *
	 * It is a FORWARDER and never a second producer: nothing is buffered, nothing is
	 * replayed, nothing is composed, and what a handler is called with is the value
	 * `@etherfold/core` published, by reference (ADR-0083).
	 */
	const stateMovedHandlers = new Set<StateMovedHandler>();
	/** This host's ONE subscription to its container's signal, while a container exists. */
	let detachFromContainer: StateMovedDetach | undefined;
	const generationKey = (id: {stream: string; processor: string}) => `${id.stream}/${id.processor}`;
	/**
	 * The FIRST state built for a generation wins, exactly as the container resolves
	 * a generation it already holds rather than adding a second engine over it.
	 *
	 * Shared by the boot generation and by every one a RECONFIGURE adds, so a read
	 * answered from a promoted generation is answered from the store that
	 * generation's own factory built.
	 */
	const recordState = (id: {stream: string; processor: string}, state: WritableStateStore) => {
		const key = generationKey(id);
		if (!statesByGeneration.has(key)) statesByGeneration.set(key, state);
	};

	/**
	 * THIS HOST'S GENERATION, as every host builds one (`generationSpec.ts`): the
	 * boot generation with the snapshot a publication names, or one a reconfigure adds
	 * on its own source.
	 */
	function generationFor(source?: IndexingSource<ABI>, snapshotFor?: ReturnType<PublishedStart<ABI>['snapshotFor']>) {
		return generationSpecOf<ABI, ProcessResultType, ProcessorConfig>({
			createState: spec.createState,
			createProcessor: spec.createProcessor,
			processorConfig: spec.processorConfig,
			arrival: spec,
			source,
			claimWithinSeconds: spec.claimWithinSeconds,
			recordState,
			snapshotFor,
		});
	}

	/**
	 * A READ MAY ARRIVE BEFORE THE FIRST STORE EXISTS, and waits rather than being
	 * refused.
	 *
	 * The host returns as soon as it is LISTENING, and opening the container is
	 * under way by then, so a tab that connects and reads immediately would
	 * otherwise race the open. Waiting is the honest answer to "read me the rows":
	 * the store is moments away. What must never happen is waiting FOREVER, so a
	 * host that stops before it ever built one rejects this with the failure that
	 * stopped it -- a hung promise is the worst available outcome (ADR-0082).
	 */
	let announceFirstState: (() => void) | undefined;
	let refuseFirstState: ((error: unknown) => void) | undefined;
	const firstState = new Promise<void>((resolve, reject) => {
		announceFirstState = resolve;
		refuseFirstState = reject;
	});
	// Nobody may ever read, and a promise that rejects with no handler is a warning
	// in every runtime this ships to.
	firstState.catch(() => undefined);

	/**
	 * REST, unless something asks the driver to stop first.
	 *
	 * The two places a driver waits -- the tip interval and the pause between
	 * retries -- are the two places a stop would otherwise take seconds to be
	 * honoured, for no reason: nothing is in flight during either, so there is
	 * nothing to let land.
	 */
	function rest(seconds: number, atTip = false): Promise<void> {
		if (atTip && headAnnounced) {
			headAnnounced = false;
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			const finish = () => {
				clearTimeout(timer);
				wakeFromRest = undefined;
				wakeFromTipRest = undefined;
				resolve();
			};
			const timer = setTimeout(finish, seconds * 1000);
			wakeFromRest = finish;
			// the retry pause is deliberately NOT woken by a head: a host that is failing
			// would otherwise retry once per receipt instead of once a second.
			if (atTip) wakeFromTipRest = finish;
		});
	}

	/**
	 * A NEW HEAD EXISTS (the `wake` case): end the tip rest now, or, when a cycle is
	 * in flight, skip the next one.
	 *
	 * Ignored where nothing is driving: a stopped host is not asked to start by a
	 * block, and a reader's leader is in another tab. Many wakes in one cycle are one
	 * flag, so they cost one more cycle and never a cycle each.
	 */
	function wake(): void {
		if (disposed || stopRequested || !indexing || role === 'reader') return;
		if (wakeFromTipRest) wakeFromTipRest();
		else headAnnounced = true;
	}

	function progress(): HostProgress {
		const seat = electionState();
		if (seat && role === 'reader') {
			// A READER reports the LEADER's figures under its own name (ADR-0097).
			return readerProgress({host: access.host, scope, indexing}, leaderProgress, seat);
		}
		return {
			...(seat ? {election: seat} : {}),
			host: access.host,
			scope,
			indexing,
			phase,
			...(lastSync ? {lastToBlock: lastSync.lastToBlock, latestBlock: lastSync.latestBlock} : {}),
			...(lastSync ? derivedProgress(lastSync, foldStartsAt()) : {}),
			...(failure ? {failure} : {}),
			...(retrying ? {retrying} : {}),
			...(publication ? {publication} : {}),
			...(streamSeed ? {streamSeed} : {}),
			...(hotUpdate ? {hotUpdate} : {}),
		};
	}

	/**
	 * WHICH BLOCK THIS FOLD STARTS AT, which is the origin every derived figure is
	 * measured from.
	 *
	 * Read from the container per report rather than captured, for the reason the
	 * read store is: a reconfigure moves it, and a percentage measured from the
	 * block the PREVIOUS source started at is wrong in a way nothing on screen
	 * would reveal. It is only ever asked for once a cursor exists, and a cursor is
	 * the canonical generation's own, so there is a current generation to ask.
	 */
	function foldStartsAt(): number {
		return container?.defaultFromBlock ?? 0;
	}

	/** Move the phase and say so. A move to the phase it is already in posts nothing. */
	function enter(next: SyncPhase): void {
		phase = next;
		publish();
	}

	/**
	 * THE STORE A READ IS ANSWERED FROM: the one the CANONICAL generation folds
	 * into.
	 *
	 * Resolved per read rather than captured once, because the pointer moves: a
	 * promotion makes another generation the one that answers, and a read served
	 * from the retired one would be answering from a fold nobody is advancing. The
	 * `StateStore` narrowing is what the port hands the read path -- the host holds
	 * the writable handle and nothing here can reach the mutating half.
	 */
	async function storeForReads(): Promise<StateStore> {
		return (await servedState()).store;
	}

	/**
	 * WHAT A QUERY IS ANSWERED FROM: the store a read is, and the generation it
	 * belongs to, resolved in ONE step so they cannot disagree across a promotion.
	 * A reader names the generation its leader named (`readerGenerationOf`).
	 */
	async function queryContext(): Promise<HostQueryContext> {
		const served = await servedState();
		if (served.generation !== undefined) return {store: served.store, generation: served.generation};
		const generation = await readerGenerationOf(leaderGeneration, readerContextOf(spec.source, spec.config), spec);
		return {store: served.store, generation};
	}

	/** The store reads are answered from, with its generation's digest where this host holds a container. */
	async function servedState(): Promise<{store: StateStore; generation?: string}> {
		if (election && role === 'reader') return {store: reading ? reading.store : await readerReady};
		if (election && !container) {
			// A READER answers from the shared store it opened for reading (ADR-0097),
			// until this host holds a container of its own.
			const store = await Promise.race([readerReady, firstState.then(() => undefined)]);
			if (store && !container) return {store};
		}
		await firstState;
		const canonical = container?.canonical.record;
		const state = canonical && statesByGeneration.get(generationKey(canonical));
		if (!state) {
			throw new Error(
				`this host holds no state for the generation that answers reads, so there is nothing to read from. A ` +
					`generation's store is built by the factory this host was given, and the canonical generation's was not.`,
			);
		}
		return {store: state, generation: generationDigestOf(canonical)};
	}

	/**
	 * Retry what waiting can fix, and stop on what it cannot.
	 *
	 * The same distinction `createIndexerState`'s loop draws (`isRetryable`): a
	 * rate limit is transient, while a store refusing the write it is being
	 * offered is a refusal a store does not change its mind about, and retrying
	 * that one re-fetches a chain for ever in order to be refused identically.
	 */
	async function withRetries<T>(step: () => Promise<T>, alive: () => boolean = () => true): Promise<T | undefined> {
		// every way out of here ends the retry: an answer, a refusal, a stop, a displacement
		try {
			while (!disposed && !stopRequested && alive()) {
				try {
					return await step();
				} catch (error) {
					if (!isRetryable(error)) throw error;
					namedLogger.error(`the indexer host hit a transient failure; retrying in a second`, error);
					// SAID on the port and not only in a log: a host that is failing is otherwise
					// indistinguishable from a slow one (ADR-0082)
					retrying = portErrorOf(error);
					publish();
					await rest(1);
				}
			}
			return undefined;
		} finally {
			retrying = undefined;
		}
	}

	/**
	 * OPEN THE CONTAINER, ONCE, whether or not a driver is running.
	 *
	 * Opening is not indexing, and the two are separated for the reason a STOPPED
	 * host still answers: what a tab reads from is the store the canonical
	 * generation folds into, and a host that closed its container when a settings
	 * screen switched indexing off would take the app's data down with the fold.
	 * So the container opens once and stays open until the host is DISPOSED, and
	 * start/stop move the DRIVER over it.
	 *
	 * Memoised on the promise rather than on the value, so a `startIndexing` racing
	 * the opening one cannot open a second container over the same store.
	 */
	function openContainer(): Promise<Indexer<ABI, ProcessResultType>> {
		opening ??= (async () => {
			// A tab may ask for something that needs the container (a read, a reconfigure)
			// before the host has what it folds with; it waits, as a read waits for the
			// first store, and a host disposed first rejects it.
			await settled;
			// A READER builds no container: only the host holding the election's lock
			// claims and folds (ADR-0097). Always already true with no election.
			await elected;
			start = createPublishedStart<ABI>(spec, {
				publication(state) {
					publication = state;
					publish();
				},
				streamSeed(state) {
					streamSeed = state;
					publish();
				},
			});
			// The keeper a seed is installed into, merged as `createIndexerState` merges it.
			const config: ProvidedIndexerConfig<ABI> = {
				...(spec.keepStream ? {keepStream: spec.keepStream} : {}),
				...(spec.config ?? {}),
			};
			// THE PUBLICATION INDEX AND THE SEED, before the generation is built, exactly as
			// on the main thread: the seed is installed before anything loads, and the
			// snapshot entry is chosen when the generation's state is built.
			await start.prepare({source: spec.source, config});
			registry = spec.registry ?? (await openMemoryGenerationRegistry(BROWSER_GENERATION_CAPS));
			const opened = await openOver(config, false);
			// The container is open, so the generation it was given has been built and
			// its state is recorded: a read that was waiting can be answered.
			announceFirstState?.();
			// The chain answered, so this host is no longer WAITING on a provider -- the
			// same moment `createIndexerState` clears `waitingForProvider`.
			enter('loading');
			return opened;
		})();
		return opening;
	}

	/**
	 * OPEN A CONTAINER over the generation this host builds, and wire it to the host.
	 *
	 * Called by the first open, and AGAIN by a switch to the snapshot with
	 * `replaceLocal`, which is the whole difference: the same registry, the same
	 * factories, and `createState` handed a snapshot it is told to install over the
	 * local state (ADR-0096).
	 */
	async function openOver(config: ProvidedIndexerConfig<ABI>, replaceLocal: boolean) {
		const opened = await openIndexer<ABI, ProcessResultType>({
			registry: registry!,
			provider: spec.provider,
			source: spec.source,
			config,
			...(spec.promotion ? {promotion: spec.promotion} : {}),
			generations: [generationFor(undefined, start?.snapshotFor(replaceLocal))],
		});
		container = opened;
		start?.containerOpened();
		opened.onLastSyncUpdated = (updated) => {
			// THE PUSH CADENCE, and the whole of it: the container publishes a cursor
			// per APPLIED BATCH, so a batch that landed is a push and nothing else is.
			lastSync = updated;
			publish();
		};
		// ONE subscription to the fold, taken as the container opens and fanned out to
		// whoever is listening on this host's port. Taken here rather than per tab
		// because a container is what a host HAS: a shared host serving several tabs
		// holds one handler on its fold and not one per client.
		detachFromContainer = opened.onStateMoved((moved) => {
			for (const handler of [...stateMovedHandlers]) handler(moved);
			// THE LEADER TELLS THE READERS (ADR-0097): the value the fold published, unchanged.
			electionChannel?.publish(moved);
		});
		opened.onPromoted = () => {
			promotions++;
			// THE POINTER MOVED, so the cursor this host was reporting belongs to a
			// generation that no longer answers anything. Dropped rather than kept, for
			// the reason `createIndexerState` drops it: a figure derived from the retired
			// fold would describe a fold nobody is reading from. The container publishes
			// the new canonical generation's own cursor immediately after this, where it
			// has one -- and where it has none (an `immediate` promotion is canonical
			// before it has caught up) reporting nothing is the honest answer.
			lastSync = undefined;
			publish();
		};
		return opened;
	}

	/**
	 * WHAT THIS HOST DOES TO SWITCH TO THE SNAPSHOT, and nothing else (ADR-0096): let
	 * go of the container folding the local state, and open it again with
	 * `createState` handed `replaceLocal: true`. Whether to, and whether it took, are
	 * `publishedStart`'s, which the main-thread host runs too.
	 */
	const switchHost: SnapshotSwitchHost<ABI> = {
		get container() {
			// Not while a reconfigure is ADDING a generation: rebuilding the container under
			// it would drop what it is adding. The next advance asks again.
			return reconfiguresInFlight > 0 ? undefined : container;
		},
		demoted: false,
		letGo(open) {
			open.disableProcessing();
			open.onLastSyncUpdated = undefined;
			open.onStateUpdated = undefined;
			open.onLoad = undefined;
			open.onPromoted = undefined;
			detachFromContainer?.();
			detachFromContainer = undefined;
			statesByGeneration.clear();
			lastSync = undefined;
		},
		async reopen() {
			const config: ProvidedIndexerConfig<ABI> = {
				...(spec.keepStream ? {keepStream: spec.keepStream} : {}),
				...(spec.config ?? {}),
			};
			const reopened = openOver(config, true);
			// A reconfigure arriving from here on adds to the container the switch built,
			// and waits for it rather than racing it.
			opening = reopened;
			switching = reopened;
			try {
				const loaded = await (await reopened).load();
				lastSync = loaded;
				publish();
				return loaded;
			} finally {
				switching = undefined;
			}
		},
	};

	/** ONE TENURE AS THE WRITER: open, load, and advance until a stop, a dispose or a displacement. */
	async function driveTenure(term: number): Promise<void> {
		const current = () => !disposed && !stopRequested && term === tenure;
		const opened = await openContainer();
		if (!current()) return;

		const loaded = await withRetries(() => opened.load(), current);
		if (!current()) return;
		if (loaded) lastSync = loaded;
		// Loaded, and BEHIND BY AN UNKNOWN AMOUNT: no advance has answered yet, so
		// the cursor's own numbers may still be the `0` of `0` a container publishes
		// before it has fetched. Only an advance can say `at-tip`.
		enter('catching-up');

		while (current()) {
			const before = cursorsOf(container);
			// The advance, and the returning-tab switch where it applies (ADR-0096), as the
			// main-thread host takes it. Read from `container` on every attempt, because a
			// switch replaces it.
			const advanced = await withRetries(() => {
				const stamp = promotions;
				return start!.advance(container!, switchHost, () => promotions !== stamp);
			}, current);
			if (!advanced || !current()) return;
			lastSync = advanced.lastSync;
			// The phase and the rest are ONE decision, taken in `pacing.ts` so that this
			// driver and the main-thread one cannot answer it differently. What is left
			// here is the part that is genuinely this driver's: a rest it can be WOKEN
			// from, which is how a reconfigure starts its successor at once instead of
			// paying out the remainder of an interval.
			const {phase, rest: shouldRest} = pacingAfterCycle(container, before);
			enter(phase);
			if (shouldRest) {
				// An advance straight away would be an `eth_blockNumber` per turn of the
				// event loop against a provider a browser user is rate-limited on.
				await rest(tipInterval, true);
			}
		}
	}

	/** THE DRIVER: load, then advance until something stops it. */
	async function drive(): Promise<void> {
		try {
			// WAITING for a tab to hand over what the entry left out (a provider, a
			// source), which is `phase: 'waiting'` until it does. A stop or a dispose ends
			// the wait, so neither hangs on a host no tab has connected to.
			await untilSettledOrStopped();
			if (disposed || stopRequested) return;
			// ONE TENURE PER TURN: a host whose lease a visible tab takes goes back to
			// waiting for the lock and, when it is granted, makes a fresh start.
			for (;;) {
				if (election) {
					// ONE TAB INDEXES (ADR-0097): stand, and read until the lock is this host's.
					await takeSeat();
					await untilElectedOrStopped();
					if (disposed || stopRequested) return;
				}
				const term = tenure;
				try {
					await driveTenure(term);
				} catch (error) {
					// DISPLACED mid-cycle: whatever the abandoned cycle met (a cancelled fetch, a
					// write refused under the new leader's claim) is not this host's failure.
					if (term === tenure) throw error;
				}
				if (disposed || stopRequested || term === tenure) return;
			}
		} catch (error) {
			failure = portErrorOf(error);
			phase = 'refused';
			// A read waiting for a store that will now never exist is answered with what
			// stopped the host, rather than left hanging.
			refuseFirstState?.(error);
			namedLogger.error(`the indexer host STOPPED: nothing waiting can fix what it was refused`, error);
			// A host that stopped indexing gives the election's lock back, so another tab's
			// host can index rather than every tab waiting behind one that cannot.
			candidacy?.resign();
		} finally {
			indexing = false;
			driving = undefined;
			// A subscriber is TOLD the driver stopped, on every way out. Silence is the
			// one thing a stalled host and a slow one look identical in (ADR-0082).
			publish();
		}
	}

	/**
	 * START THE DRIVER, and say where the fold is.
	 *
	 * A host that is already indexing is LEFT INDEXING and answers: this names a
	 * state a caller wants the host to be in, not an edge it fires, so asking twice
	 * is asking for what is already true. A DISPOSED host is refused, because there
	 * is nothing left to start -- it has stopped listening and released its
	 * container's callbacks.
	 */
	async function startIndexing(): Promise<HostProgress> {
		if (disposed) {
			throw new Error(
				`this indexer host was disposed, so there is nothing left to start. Build a host again to index again.`,
			);
		}
		if (stopRequested && driving) {
			// A STOP IS BEING HONOURED, so this waits for it to land and then starts
			// afresh. Without the wait the two would race: the stopping loop would
			// unwind after this call had decided there was already one running, and a
			// host that was asked to index would sit there not indexing.
			await driving;
		}
		if (driving) return progress();
		stopRequested = false;
		// A NEW ATTEMPT CLEARS THE OLD REFUSAL. `failure` describes the drive that
		// STOPPED, so carrying it into the next one hands a tab `phase: 'at-tip'` with a
		// stale failure attached, and an app renders an error over a fold that is running.
		// The phase moves on when the driver does; this has to move with it, because the
		// two are read together and only one of them was being reset.
		failure = undefined;
		indexing = true;
		// a head announced to the PREVIOUS driver is not this one's to act on
		headAnnounced = false;
		publish();
		driving = drive();
		return progress();
	}

	/**
	 * STOP THE DRIVER, once the cycle in flight has LANDED.
	 *
	 * It AWAITS the loop rather than signalling it, and that await is the whole of
	 * the promise this call makes: when it answers, no chain request is in flight
	 * and none will be made. A cycle is never cut in half, so the cursor is where a
	 * completed cycle would have left it -- which is what lets a stopped indexer
	 * resume without re-indexing and without skipping (ADR-0027 writes the cursor in
	 * the same transaction as the block it describes, so there is no window where
	 * the two disagree).
	 *
	 * Stopping a host that is not indexing is an ANSWER, not a refusal, on the same
	 * ground as starting a started one.
	 */
	async function stopIndexing(): Promise<HostProgress> {
		stopRequested = true;
		// Nothing is in flight while the driver rests, so a stop asked for during a tip
		// interval is honoured now rather than at the end of it.
		wakeFromRest?.();
		for (const wake of [...waitingForSettings]) wake();
		const running = driving;
		if (running) await running;
		indexing = false;
		publish();
		return progress();
	}

	/**
	 * RECONFIGURE: fold the new source in a generation BESIDE the live one.
	 *
	 * The generation machinery does the whole of it and this is the ASK reaching it
	 * from a tab: `Indexer.add` builds the generation on the source it is given,
	 * registers it, and applies the promotion policy -- so the canonical generation
	 * goes on answering every read until the new fold is ready, and a source that
	 * hashes to a generation already held RESOLVES to it instead of putting a second
	 * engine over one state.
	 *
	 * SERIALISED against other reconfigures for the reason `createIndexerState`
	 * serialises its own: two of them in flight would each decide against a
	 * generation set the other is changing, and the cap that refuses the second one
	 * is counted over that set. It is NOT serialised against the driver, which is
	 * the container's own business: a generation added mid-cycle is picked up by the
	 * next one, because `indexMore` iterates a copy.
	 */
	async function reconfigure(source: IndexingSource<ABI>): Promise<HostReconfigure> {
		return inTurn(() => addGeneration(source));
	}

	/**
	 * RUN ONE REQUEST TO ADD A GENERATION, in arrival order behind the others: a
	 * tab's `reconfigure` and a worker entry's hot update alike, which are two ways
	 * of asking for the same thing.
	 */
	function inTurn<T>(step: () => Promise<T>): Promise<T> {
		const run = reconfiguring.then(
			() => whileAdding(step),
			() => whileAdding(step),
		);
		// The queue survives a refusal: one caller's cap refusal must not poison the
		// next caller's turn.
		reconfiguring = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async function whileAdding<T>(step: () => Promise<T>): Promise<T> {
		// A reconfigure needs the container, and a tab may ask for one while the host is
		// still opening. Awaiting it is the same answer a read gets: the container is
		// moments away, and a host that never opens one rejects with what stopped it
		// rather than leaving the call hanging.
		// A SWITCH TO THE SNAPSHOT replaces the container, so one in flight is waited out
		// and the container it built is the one added to.
		if (switching) await switching.catch(() => undefined);
		reconfiguresInFlight++;
		try {
			return await step();
		} finally {
			reconfiguresInFlight--;
		}
	}

	/**
	 * THIS HOST, AS `reconfigureFromHotUpdate` NEEDS AN INDEXER: what it holds, and a
	 * way to register a generation beside it.
	 *
	 * The generation is built exactly as a tab's reconfigure builds one
	 * (`generationSpecOf`), with two differences that ARE the arrival: it takes the
	 * factories the worker entry was just handed rather than the entry's own, and it
	 * names no identity and no bundle, so the fold is named by the module arrival's
	 * derivation over the processor built here (`moduleProcessorIdentity`). It keeps
	 * the stream the host already folds (no `source`), so the successor FOLLOWS it.
	 */
	const hotUpdatable: HotUpdatableIndexer<ABI, ProcessResultType, ProcessorConfig> = {
		get generations() {
			return container?.generations ?? [];
		},
		async addGeneration(generation, processorConfig) {
			if (disposed) {
				throw new Error(`this indexer host was disposed, so it takes no hot update.`);
			}
			const opened = await openContainer();
			const held = await opened.add(
				generationSpecOf<ABI, ProcessResultType, ProcessorConfig>({
					createState: generation.createState,
					createProcessor: generation.createProcessor,
					processorConfig,
					claimWithinSeconds: spec.claimWithinSeconds,
					recordState,
				}),
			);
			// As a tab's reconfigure does: the successor has a stream to re-fold, now.
			wakeFromRest?.();
			publish();
			return held;
		},
	};

	/**
	 * THE HOT UPDATE, as the worker entry hands it over: the main thread's own
	 * `reconfigureFromHotUpdate`, against this host, with the verdict PUBLISHED.
	 *
	 * The container is waited for FIRST, so the generations the verdict is read
	 * against are the ones this host holds rather than the empty list of a host still
	 * opening: a save of the fold already running is `unchanged`, never a second
	 * `registered`. A host that cannot open answers `failed` with what stopped it, by
	 * letting the add below meet the same refusal. A host still WAITING for a tab's
	 * provider or source holds the update until one connects, as a tab's own
	 * `reconfigure` would wait.
	 */
	function reconfigureFromHotUpdateHere(
		generation: HotUpdateGeneration<ABI, ProcessResultType, ProcessorConfig>,
		processorConfig?: ProcessorConfig,
	): Promise<ReconfigureReport> {
		return inTurn(async () => {
			await openContainer().catch(() => undefined);
			const report = await reconfigureFromHotUpdate(hotUpdatable, generation, processorConfig);
			hotUpdate = {count: (hotUpdate?.count ?? 0) + 1, report};
			publish();
			return report;
		});
	}

	async function addGeneration(source: IndexingSource<ABI>): Promise<HostReconfigure> {
		const opened = await openContainer();
		const before = opened.generations.map((generation) => generation.record);
		// The spec is handed the SOURCE rather than spread into an object carrying one:
		// spreading would freeze the identity it fills in (see `generationSpecOf`).
		const held = await opened.add(generationFor(source));
		// WAKE A RESTING DRIVER. The generation just added has a whole history to fetch,
		// and the driver is resting precisely BECAUSE everything was level a moment ago.
		// Without this it would sit out the remainder of the tip interval before giving
		// the successor its first advance, which on the default four seconds is a rest
		// the app pays for work it has just asked for. The driver re-reads the generation
		// set on its next turn (`indexMore` iterates a copy), so there is nothing to
		// serialise against here.
		wakeFromRest?.();
		// A promotion may already have happened (`immediate`), and the generation list a
		// tab renders has moved either way.
		publish();
		return {
			generation: hostGenerationOf(held, opened),
			added: !before.some((record) => sameGeneration(record, held.record)),
		};
	}

	/**
	 * EVERY GENERATION, as the port reports them: the container's own records and
	 * cursors, with the canonical one marked.
	 *
	 * Read afresh per call rather than accumulated, exactly as
	 * `createIndexerState` derives `nonCanonicalGenerations`: the container already
	 * keeps every generation's cursor (its promotion trigger is a comparison between
	 * two of them), and a copy here would be a second thing to keep true across a
	 * promotion, a revert and a drop.
	 */
	function generations(): readonly HostGeneration[] {
		return container ? hostGenerationsOf(container) : [];
	}

	/**
	 * DOES THE STATE THIS HOST IS FOLDING INTO ALREADY ACCOUNT FOR THESE
	 * TRANSACTIONS?
	 *
	 * The same two arguments `createIndexerState` answers this from, read HERE so
	 * that a tab never has to keep a second copy of either: the cursor this host is
	 * currently reporting, and the finality depth its container actually runs with
	 * (`resolveStreamConfig` fills that one in, so it is not derivable from the
	 * config an app passed). The rule itself is `@etherfold/core`'s and is neither
	 * re-implemented nor adjusted on the way across.
	 *
	 * ## It does not WAIT for the container, and that is the answer rather than a
	 * shortcut
	 *
	 * A read waits for the first store, because "read me the rows" has no honest
	 * answer until there is a store. This question DOES have one: a host that has
	 * not synced anything says `unknown`/`not-synced`, which is a verdict an app
	 * renders (keep the optimistic update; nothing here can tell you otherwise).
	 * Waiting would turn the cheapest true answer into a call that hangs for as long
	 * as a provider takes to respond, and the caller is a UI thread laying out a
	 * pending queue.
	 *
	 * The same reasoning is what makes this honest across a PROMOTION: the cursor is
	 * dropped when the pointer moves (`onPromoted`), so what is answered from is
	 * the window the generation that ANSWERS READS maintains, or nothing at all --
	 * never a window nobody is maintaining any more.
	 */
	function checkTxInclusion(queries: readonly TxInclusionQuery[]): Record<string, TxInclusionVerdict> {
		return checkTxInclusionAgainst(lastSync, queries, container ? container.finalityDepth : 0);
	}

	/**
	 * THE POLICY IN FORCE, from the container that APPLIES it.
	 *
	 * Nothing is defaulted here and nothing may be: there is one default everywhere
	 * and it lives with the type it belongs to, so a value invented at this boundary
	 * would be a second copy of the answer to "which policy is this app running
	 * under" (`CONTEXT.md`, *canonical pointer*). `spec.promotion` is passed through
	 * to the container un-defaulted for the same reason.
	 */
	async function promotion(): Promise<UsedPromotionConfig> {
		return (await openContainer()).promotion;
	}

	/**
	 * WHAT THIS HOST ANSWERS, as every shape's host answers it.
	 *
	 * The nine questions and nothing else: the envelope, the dispatch, the
	 * projections and the push cadence are `cases.ts`'s and are the same code the
	 * main-thread host runs (ADR-0082).
	 */
	const backing: HostBacking = {
		progress,
		startIndexing,
		stopIndexing,
		wake,
		// The ABI is NARROWED here and nowhere else. The envelope is not generic -- the
		// same reason the rows it carries are not -- and a tab and its host come out of
		// ONE build (see the envelope's note on why there is no protocol version), so
		// the source a tab sends is a source this host's own ABI types were compiled
		// against.
		reconfigure: (source) => reconfigure(source as IndexingSource<ABI>),
		generations,
		promotion,
		checkTxInclusion,
		storeForReads,
		queryContext,
		connect,
		reportVisibility,
		onStateMoved(handler) {
			stateMovedHandlers.add(handler);
			return () => {
				stateMovedHandlers.delete(handler);
			};
		},
	};
	served = serveHostCases(access, backing, {query: entry.query});

	// An entry that holds a provider and a source starts with them now, exactly as it
	// always did; one that left either out waits for a tab's `connect`.
	settleIfReady();

	// Nothing awaits the first start: a host exists in order to fold, and its
	// failures are REPORTED through `progress` rather than thrown at an entry point
	// that has already been handed its host.
	void startIndexing();

	return {
		progress,
		startIndexing,
		stopIndexing,
		wake,
		reconfigureFromHotUpdate: reconfigureFromHotUpdateHere,
		dispose() {
			disposed = true;
			stopRequested = true;
			wakeFromRest?.();
			for (const wake of [...waitingForSettings]) wake();
			indexing = false;
			refuseFirstState?.(new Error(`this indexer host was disposed, so it holds no store to read from.`));
			refuseSettled?.(new Error(`this indexer host was disposed before a tab handed it a provider and a source.`));
			refuseElected?.(new Error(`this indexer host was disposed before it held the tab election's lock.`));
			refuseReader?.(new Error(`this indexer host was disposed, so it holds no store to read from.`));
			// The lock is given back at once, so a reader tab takes over now rather than
			// when this worker is finally collected.
			candidacy?.resign();
			settle?.stop();
			stopFollowing?.();
			stopFollowing = undefined;
			electionChannel?.close();
			// The provider a TAB handed over is this host's to let go of: requests still
			// waiting on it reject rather than hang. One the entry built is the entry's.
			tabProvider?.close();
			served?.stop();
			stateMovedHandlers.clear();
			detachFromContainer?.();
			detachFromContainer = undefined;
			if (container) {
				container.onLastSyncUpdated = undefined;
				container.onStateUpdated = undefined;
				container.onLoad = undefined;
				container.onPromoted = undefined;
			}
		},
	};
}
