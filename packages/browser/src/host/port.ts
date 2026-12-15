import type {
	Abi,
	IndexingSource,
	StateMoved,
	TxInclusionQuery,
	TxInclusionVerdict,
	UsedPromotionConfig,
} from '@etherfold/core';
import {logs} from 'named-logs';
import {assertClonable} from './clone.js';
import {listen, type HostAccess} from './endpoint.js';
import {
	INDEXER_PORT_PROTOCOL,
	isPortPush,
	isPortResponse,
	type HostGeneration,
	type HostProgress,
	type HostReconfigure,
	type HostingShape,
	type PortCaseName,
	type PortRequest,
	type PortRequestPayload,
	type PortResponseValue,
} from './envelope.js';
import {errorFromPort} from './errors.js';
import {handOverProvider, type IndexerProvider, type ProviderHandover} from './provider.js';
import type {PortStateReads} from './reads.js';
import {
	backoffFor,
	IndexerHostDiedError,
	IndexerPortClosedError,
	resolvePortOptions,
	type HostDeath,
	type IndexerPortOptions,
} from './restart.js';
import type {HostSettings} from './settings.js';
import {followDocumentVisibility, type TabVisibility} from '../tabElection.js';

/**
 * WHAT A TAB SAYS WHEN IT CONNECTS: how the port looks after the host's lifetime
 * (`IndexerPortOptions`), and what it hands the host.
 *
 * ```ts
 * const indexer = connectToIndexerHost(
 *   dedicatedWorkerHost(() => new Worker(new URL('./indexer.worker.ts', import.meta.url), {type: 'module'})),
 *   {provider: window.ethereum, settings: {source, config, publication: {locations: [PUBLICATION]}}},
 * );
 * ```
 *
 * The two are the provider and the cloneable settings a worker entry may LEAVE
 * OUT, the way `webevm`'s `createWorkerNode({worker, ...options})` passes its
 * options with the connection: a worker entry holds the code, and the tab holds
 * what it only knows at run time. They are sent FIRST, on every host this port
 * obtains, so a restarted host is told again.
 */
export type IndexerConnectOptions = IndexerPortOptions & {
	/**
	 * THE CHAIN, for a host whose entry built none: a provider object this tab serves
	 * (a wallet), a `MessagePort` served elsewhere (a node in another worker, so
	 * requests go worker to worker), or a function returning such a port, called
	 * once per host. See `IndexerProvider`.
	 */
	readonly provider?: IndexerProvider;
	/** What the host folds with, where its entry left it out. See `HostSettings`. */
	readonly settings?: HostSettings;
	/**
	 * BE TOLD WHETHER EACH HOST TOOK WHAT THIS TAB HANDED IT: called once per host
	 * this port obtains (the first, and every restart), with where the fold is where
	 * it was accepted, or with the refusal where it was not (by `name`:
	 * `HostSettingsConflictError`, whose `fields` name the settings that disagree;
	 * or the reason the settings or the provider could not be handed over at all).
	 *
	 * A refusal is ALSO logged, since it is a disagreement between a worker entry and
	 * the tab that comes out of the same build, and an app that passed no callback
	 * must not be left with a host waiting for ever and nothing said. Not called
	 * where nothing is handed over.
	 */
	readonly onConnect?: (outcome: ConnectOutcome) => void;
};

/** What one host did with what a tab handed it. See `IndexerConnectOptions.onConnect`. */
export type ConnectOutcome =
	| {readonly accepted: true; readonly progress: HostProgress}
	| {readonly accepted: false; readonly error: Error};

const namedLogger = logs('@etherfold/browser');

/**
 * THE PORT: the typed boundary a tab holds onto a host that is not its own
 * thread.
 *
 * Every verb here is a CASE on the envelope, except `onProgress` and
 * `onStateMoved`, which are the two things that travel the other way: PUSHES the
 * host sends unprompted (ADR-0082 for the first, ADR-0083 for the second, which
 * answers a different question at a different cadence and is deliberately not
 * merged into it). What is not here is as much the point as what is: a tab holds no
 * store, no container and no processor, so there is nothing on this type that
 * could mutate the state the host is folding into. The writer/reader split
 * (ADR-0077, ADR-0079) reaches across the boundary as a fact of the TYPE rather
 * than as a rule anybody has to remember -- the host opened the store for
 * WRITING, and what a tab can name is this.
 *
 * What a tab reads WITH is `reads` below: the store's four reads, proxied, with
 * nothing beside them that could write. A tab may also open the same store for
 * READING itself (`openForReading`), which the same-origin IndexedDB default
 * makes possible -- the port is what makes the surface work for a store a tab
 * cannot open, and what keeps an app from having to know which of the two it is
 * in.
 */
export type IndexerPort = {
	/** WHICH hosting shape this port leads to, as the access that built it named it. */
	readonly host: HostingShape;
	/**
	 * How far the host's fold has got.
	 *
	 * Answering at all is proof the host is ALIVE, which is why nothing here says
	 * so separately. A host that has stopped reports why in `failure` instead of
	 * leaving a tab to infer it from a number that stopped moving.
	 */
	progress(): Promise<HostProgress>;
	/**
	 * BE TOLD where the fold has got to, whenever it MOVES. Returns the detach.
	 *
	 * This is the channel ADR-0082 decides on: status is PUSHED, and an app builds
	 * whatever reactive wrapper its framework wants over this signal --
	 * `createProgressReadable(port)` is the one this package ships for the common
	 * case. Nothing here polls, and nothing on a timer moves it: the host posts
	 * when a batch has been APPLIED or the phase changed, and posts nothing when
	 * the report would repeat the last one.
	 *
	 * ```ts
	 * const stop = indexer.onProgress(({phase, blocksBehindTip}) => {
	 *   banner.textContent = phase === 'at-tip' ? 'live' : `syncing, ${blocksBehindTip} blocks behind`;
	 * });
	 * ```
	 *
	 * The listener is called with WHERE THE FOLD IS NOW as soon as the host
	 * answers, so a tab that attached half way through a fold renders the truth
	 * without waiting for the next batch to land.
	 *
	 * A SUBSCRIPTION and not a slot: several listeners may hold it at once, and
	 * each releases its own -- unlike the container's `onLastSyncUpdated` and its
	 * neighbours, which are single assignable callbacks on an object only the host
	 * can reach. When the LAST one lets go, the host is told to stop posting, so an
	 * unsubscribed tab stops receiving pushes rather than merely ignoring them.
	 */
	onProgress(listener: (progress: HostProgress) => void): () => void;
	/**
	 * BE TOLD THE STATE MOVED, so this tab RE-READS at the right moment instead of
	 * polling on an interval it invented. Returns the detach.
	 *
	 * The **state-moved signal** ADR-0083 decides, delivered across the port
	 * unchanged: one notification per block the host's canonical fold APPLIED, and
	 * one per RETRACTION, carrying what a reader needs to decide what to throw away.
	 * The same value crosses every transport -- this port, a `BroadcastChannel` from
	 * an indexing tab, a server's stream -- so an app that later points at a remote
	 * indexer keeps this handler.
	 *
	 * A reader's whole rule is two lines:
	 *
	 * ```ts
	 * let held: string | undefined;
	 * const stop = indexer.onStateMoved((moved) => {
	 *   if (moved.coherence !== held) {held = moved.coherence; return queryClient.invalidateQueries();}
	 *   if (moved.kind === 'applied') for (const entity of moved.entities) queryClient.invalidateQueries({queryKey: [entity]});
	 * });
	 * ```
	 *
	 * It is NOT `onProgress`, and the difference is which question each answers: how
	 * far the fold has got is a STATE a progress bar renders, and this is WHAT MOVED
	 * so a cache can invalidate narrowly. A host resting at the tip pushes neither,
	 * because nothing moved.
	 *
	 * ## A tab that attaches part way through is told NOTHING until the next block
	 *
	 * Unlike `onProgress`, whose listener is called with where the fold is as soon
	 * as the host answers, this one is silent until the fold moves again: a
	 * notification is an EVENT about a moment, so there is nothing current to be
	 * handed, and replaying the last one would say a block just landed when it
	 * landed some time ago. What a freshly attached tab does instead is READ, which
	 * is what it was going to do with the notification anyway. Delivery is
	 * best-effort and the producer holds nothing per client (ADR-0083), so a missed
	 * notification is repaired by the next one plus the coherence token.
	 */
	onStateMoved(listener: (moved: StateMoved) => void): () => void;
	/**
	 * BE TOLD THAT THE HOST DIED. Returns the detach.
	 *
	 * Browsers evict workers, so this is an expected event with a defined outcome
	 * rather than a failure nobody handled (ADR-0082): the app is TOLD, every call in
	 * flight rejects with an `IndexerHostDiedError`, the port starts another host, and
	 * the fold resumes from the cursor the store already holds (ADR-0027). Nothing is
	 * lost but the questions that were in the air.
	 *
	 * ```ts
	 * indexer.onHostDeath(({attempt, restarting}) => {
	 *   banner.textContent = restarting ? 'the indexer restarted' : `the indexer keeps failing (${attempt} times)`;
	 * });
	 * ```
	 *
	 * AN EVENT rather than something to infer, because silence is the worst
	 * available outcome: a stalled app and a slow app look identical from outside,
	 * and that is where "is it broken?" reports come from. Nothing polls for it --
	 * the port watches the host (`IndexerPortOptions.watch`) and tells whoever asked.
	 *
	 * It is NOT `HostProgress.failure`, and the difference decides what an app should
	 * do: a failure is a host that is alive and whose DRIVER stopped on something
	 * waiting cannot fix, so it still answers reads. This is the host being gone.
	 */
	onHostDeath(listener: (death: HostDeath) => void): () => void;
	/**
	 * START INDEXING, and answer where the fold is now.
	 *
	 * What a settings screen turns back on. Asking a host that is already indexing
	 * is an ANSWER rather than a refusal, because this names a STATE and not an
	 * edge: two components that each ask once leave the host in the state they both
	 * asked for.
	 */
	startIndexing(): Promise<HostProgress>;
	/**
	 * STOP INDEXING, and answer where the fold stopped.
	 *
	 * What a backgrounded tab or a settings screen calls so an app stops burning a
	 * user's rate limit. It RESOLVES WHEN THE CYCLE IN FLIGHT HAS LANDED, so a
	 * caller that has been answered knows no further chain request will be made and
	 * that the cursor is where a completed cycle would have left it -- a stopped
	 * indexer resumes without re-indexing and without skipping.
	 *
	 * Stopping a host that is not indexing answers where it is and changes nothing.
	 */
	stopIndexing(): Promise<HostProgress>;
	/**
	 * THERE IS A NEW HEAD: tell the host to fold now instead of finishing its rest.
	 *
	 * For a chain the app controls, where the tab knows of a block the moment it is
	 * mined (it just got the receipt): call it after each receipt and the fold
	 * follows the chain within a cycle rather than within `tipIntervalInSeconds`.
	 * Safe to call as often as blocks come: wakes during one cycle cost one more
	 * cycle, and a wake mid-cycle is not lost (see the `wake` case). Resolves when the
	 * host has RECORDED the hint, not when the fold lands; watch `onStateMoved` for
	 * that. A remote chain is still polled, so a tab that never calls this loses
	 * nothing.
	 */
	wake(): Promise<void>;
	/**
	 * RECONFIGURE THE SOURCE, and be told what that produced.
	 *
	 * A reconfigure is not an outage: the new generation folds BESIDE the live one,
	 * which goes on answering every read until the promotion policy moves the
	 * **canonical pointer** (`promotion()` reports which policy is in force). Nothing
	 * is discarded, and a source whose hashable shape did not move resolves to the
	 * generation that is already running rather than rebuilding anything
	 * (`HostReconfigure.added`).
	 *
	 * ```ts
	 * const {generation, added} = await indexer.reconfigure({source: nextSource});
	 * if (added && !generation.follows) banner.textContent = 'refetching this contract\u2019s history';
	 * ```
	 *
	 * The SOURCE is the only half of a generation that can cross: the fold is code,
	 * so changing it is a new worker bundle rather than a message (ADR-0082).
	 * A REFUSAL -- the generation caps, which is the one this call meets -- rejects
	 * it carrying its own name and its own fields, so an app branches on the refusal
	 * rather than reading its sentence. What the new generation then meets while it
	 * FOLDS (a node on another chain, a refused write) reaches the tab where every
	 * other driver failure does, on `progress`.
	 */
	reconfigure(update: {readonly source: IndexingSource<Abi>}): Promise<HostReconfigure>;
	/**
	 * EVERY GENERATION THE HOST HOLDS, with the one answering reads marked and each
	 * one's progress.
	 *
	 * Asked rather than pushed, because a generation list moves when somebody
	 * RECONFIGURES or a pointer moves and not while a fold advances -- which is also
	 * why a tab that has just reconfigured is the one that asks.
	 */
	generations(): Promise<readonly HostGeneration[]>;
	/**
	 * THE PROMOTION POLICY IN FORCE, as the host's container resolved it.
	 *
	 * Nothing is defaulted on this side. There is one default everywhere
	 * (`on-catch-up`) and it lives with the type it belongs to, so a value invented
	 * here would be a second answer to "which policy is this app running under"
	 * (`CONTEXT.md`, *canonical pointer*).
	 */
	promotion(): Promise<UsedPromotionConfig>;
	/**
	 * DOES THE STATE THIS APP IS ABOUT TO RENDER ALREADY ACCOUNT FOR THESE
	 * TRANSACTIONS?
	 *
	 * The reconciliation an app needs before it lays an OPTIMISTIC update over
	 * indexed state: applied on top of a state that already contains it, a
	 * non-idempotent update (a counter, a balance, an append) is counted twice.
	 * See `checkTxInclusion` in `@etherfold/core` for what the verdicts mean, why
	 * the caller's own receipt cannot answer this, and what it cannot tell you.
	 *
	 * ```ts
	 * const verdicts = await indexer.checkTxInclusion(pending.map(({hash, block}) => ({txHash: hash, minedAtBlock: block})));
	 * for (const {hash} of pending) {
	 *   if (verdicts[hash].status === 'included') overlay.drop(hash); // the fold has it: stop predicting it
	 * }
	 * ```
	 *
	 * THE WHOLE PENDING SET IN ONE CALL, because that is how an app holding one
	 * uses it: one round trip, and one verdict per hash keyed as it was asked for.
	 *
	 * The verdict crosses WHOLE -- a STATUS and the BASIS for it -- and reading the
	 * status alone is the mistake to avoid. `unknown` has two causes (nothing is
	 * synced yet; the fold is so far behind the tip that its window says nothing
	 * about the region asked about), and both mean KEEP the optimistic update,
	 * where an honest `absent` means the fold has looked and not found it.
	 * `minedAtBlock` is per query and is what a caller holding a RECEIPT passes to
	 * close the sparse window's two limits, through the `below-window` branch.
	 *
	 * A SNAPSHOT and not a subscription: it is answered from where the fold is at
	 * the moment of the call, so an app watching a transaction ASKS AGAIN -- when
	 * `onProgress` says the fold moved, which is exactly when the answer can have
	 * changed.
	 */
	checkTxInclusion(queries: readonly TxInclusionQuery[]): Promise<Record<string, TxInclusionVerdict>>;
	/**
	 * THE STORE'S FOUR READS, served by the host from the store its canonical
	 * generation folds into.
	 *
	 * Untyped here, by entity NAME, exactly as `EntityStateView` is on this thread:
	 * what an app should hold is the TYPED surface generated from its own
	 * declarations over these, which is `createPortReadSurface(port, entities)`.
	 *
	 * There is nothing beside them that could mutate, and that is a fact of this
	 * type rather than a rule to remember: the host opened the store for WRITING
	 * and what crosses is four reads (ADR-0077, ADR-0082).
	 */
	readonly reads: PortStateReads;
	/**
	 * ONE QUERY, answered by the query handler the host's entry injected (ADR-0099).
	 *
	 * Opaque here, because this package carries the case and never the query
	 * language: what an app holds is an EXECUTOR over this, `workerExecutor(port)`
	 * from `@etherfold/graphql/worker`, which sends a GraphQL request and normalises
	 * a closed port (`IndexerPortClosedError`) or a dead host (`IndexerHostDiedError`)
	 * to the one transport-failure shape. A host whose entry passed no handler
	 * refuses it, naming the missing handler.
	 */
	query(request: unknown): Promise<unknown>;
	/**
	 * Stop holding the host.
	 *
	 * Every call still in flight REJECTS: a hung promise is the worst available
	 * outcome, because a stalled app and a slow app look identical from outside
	 * (ADR-0082). What `close` does to the host itself is the hosting shape's
	 * business -- a dedicated worker belongs to the tab that made it and is
	 * terminated; a SharedWorker serving other tabs is not.
	 */
	close(): void;
};

/**
 * HOLD A HOST that is not this thread.
 *
 * ```ts
 * const indexer = connectToIndexerHost(
 *   dedicatedWorkerHost(new Worker(new URL('./indexer.worker.ts', import.meta.url), {type: 'module'})),
 * );
 * const {lastToBlock, latestBlock} = await indexer.progress();
 * ```
 *
 * It knows nothing about workers. The first argument is the ONE thing a hosting
 * shape differs in, which is why choosing a shape is a different call rather than
 * a flag threaded through this one.
 *
 * ## It also owns the host's LIFETIME
 *
 * A host can stop existing -- browsers evict workers -- and the four things that
 * then happen are this function's (ADR-0082): the app is TOLD (`onHostDeath`),
 * every call in flight REJECTS with an `IndexerHostDiedError`, another host is
 * STARTED through the shape's own `reopen`, and the fold RESUMES from the cursor
 * without anything here telling it where to start (ADR-0027). The second argument
 * is what a tab may say about that; the defaults are in `resolvePortOptions` and
 * are meant to be left alone.
 */
export function connectToIndexerHost(access: HostAccess, options?: IndexerConnectOptions): IndexerPort {
	const lifetime = resolvePortOptions(options);
	/** What was asked, and WHICH CASE it was asked on, so a refusal can name it. */
	type Pending = {resolve: (value: never) => void; reject: (error: unknown) => void; case: PortCaseName};
	const pending = new Map<number, Pending>();
	let nextId = 1;
	let closed = false;

	/**
	 * THE ACCESS CURRENTLY HELD, which is not the one this port was built with once
	 * a host has died: a restart REPLACES it with what the shape's `reopen`
	 * answered.
	 */
	let held = access;
	/** Whether the corpse has already been let go, so `close` does not release it twice. */
	let released = false;
	/** NOTHING IS ANSWERING: the host died, and a restart is either pending or not coming. */
	let dead = false;
	/** The last death, which is what a call made while `dead` is rejected with. */
	let lastDeath: HostDeath | undefined;
	/** How many deaths IN A ROW. Forgotten once a host has been alive long enough to have settled. */
	let deaths = 0;
	/** When this port last heard anything OF ITS OWN from the host. The whole of what a watch reads. */
	let heardAt = Date.now();
	let probing = false;
	let watchTimer: ReturnType<typeof setTimeout> | undefined;
	let restartTimer: ReturnType<typeof setTimeout> | undefined;
	let settleTimer: ReturnType<typeof setTimeout> | undefined;
	/** Tell a restarted host this tab's visibility, set once the port is built. */
	let tellAgainOnRestart: (() => void) | undefined;

	/**
	 * A timer that must not hold a runtime open on its own.
	 *
	 * `unref` is node's and is absent in a browser, which is the runtime this is
	 * actually for -- but a port is built in node tests too, and a liveness watch that
	 * kept the process alive would turn a finished test into a hang.
	 */
	function unattended(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
		(timer as unknown as {unref?: () => void}).unref?.();
		return timer;
	}

	/**
	 * WHO IS LISTENING, and the LAST THING THE HOST SAID.
	 *
	 * The value is held for one reason: a listener added while a subscription is
	 * already open has missed the answer that opened it, and would otherwise render
	 * nothing until the fold next moved (which, at the tip, is never). It is the
	 * host's own last word verbatim and is replaced wholesale, never merged into --
	 * a tab that MAINTAINED a progress object would be the duplicated state ADR-0082
	 * refuses.
	 */
	const listeners = new Set<(progress: HostProgress) => void>();
	let latest: HostProgress | undefined;

	function announce(progress: HostProgress): void {
		latest = progress;
		for (const listener of listeners) listener(progress);
	}

	/**
	 * WHO IS LISTENING for the **state-moved signal**, and deliberately NO "last
	 * thing the host said" beside it.
	 *
	 * The absence is the decision. Progress keeps its last value because a listener
	 * added while a subscription is open has missed the answer that opened it and
	 * would otherwise render nothing until the fold next moved. A notification is
	 * not a value to render: it is a thing that HAPPENED, and handing a late
	 * listener the previous one would have it invalidate for a block it may already
	 * have read (ADR-0083).
	 */
	const movedListeners = new Set<(moved: StateMoved) => void>();

	function tellOfTheMove(moved: StateMoved): void {
		// By REFERENCE, exactly as it arrived: the value that crossed is the value core
		// produced, and nothing at this end composes another.
		for (const listener of [...movedListeners]) listener(moved);
	}

	const deathListeners = new Set<(death: HostDeath) => void>();

	/**
	 * TELL THE HOST THIS TAB IS LETTING GO, and say whether it was QUIETED.
	 *
	 * A stop is the only quiet this port can establish: when the host answers
	 * `quiesced: true`, the cycle in flight has LANDED and no other will start
	 * (`serve.ts`), so the store has no write of the fold's in flight. That is the
	 * precondition a shape needs before it may kill its host, and the difference
	 * between a clean shutdown and a database wedged for ever.
	 *
	 * It is posted as `letGo` and NOT as `stopIndexing`, because a host other tabs
	 * still hold must not stop for this one (a SharedWorker's): the shape answers
	 * `quiesced: false` for such a tab and the fold goes on. See the case on the
	 * envelope.
	 *
	 * It does NOT go through `request()`, because by the time this runs the port is
	 * closed and every caller's promise has already been refused; this is the port's
	 * own bookkeeping and no app is waiting for it. It is bounded, because a host
	 * that does not answer must not keep a page's teardown pending -- an unanswered
	 * stop is simply `false`, which means the host is let go rather than killed.
	 */
	function quiesce(access: HostAccess): Promise<boolean> {
		if (!access.close) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			const id = nextId++;
			let done = false;
			const finish = (quiesced: boolean) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				stopWaiting();
				resolve(quiesced);
			};
			// The watch interval, which is already this port's answer to "how long is a
			// host allowed to say nothing", or a plain second where watching is off.
			// Deliberately not a new tunable: the same silence means the same thing here
			// as it does to the probe.
			const withinMs = (lifetime.watch?.everyInSeconds ?? 1) * 1000;
			const timer = setTimeout(() => finish(false), withinMs);
			const stopWaiting = listen(access.endpoint, (data: unknown) => {
				if (isPortResponse(data) && data.id === id) {
					finish(data.ok && data.case === 'letGo' && (data.value as PortResponseValue<'letGo'>).quiesced);
				}
			});
			try {
				access.endpoint.postMessage({
					protocol: INDEXER_PORT_PROTOCOL,
					kind: 'request',
					id,
					case: 'letGo',
					payload: undefined,
				} satisfies PortRequest<'letGo'>);
			} catch {
				// An endpoint that cannot be posted to is already gone, which is the same
				// answer as one that does not reply.
				finish(false);
			}
		});
	}

	function receive(data: unknown): void {
		if (isPortPush(data)) {
			// HEARD, and only from a message that is OURS: a shared scope carries whatever
			// anybody posts to it, and somebody else's traffic is not evidence that this
			// host is alive.
			heardAt = Date.now();
			// Narrowed by NAME, which is what makes a second push a `case` here rather
			// than a cast.
			if (data.push === 'progress') announce(data.value);
			else if (data.push === 'stateMoved') tellOfTheMove(data.value);
			return;
		}
		if (!isPortResponse(data)) return;
		heardAt = Date.now();
		const waiting = pending.get(data.id);
		// An answer to a call nobody is waiting for: a response that arrived after
		// its caller gave up. Dropped rather than raised -- there is no caller to
		// raise it to.
		if (!waiting) return;
		pending.delete(data.id);
		if (data.ok) {
			(waiting.resolve as (value: unknown) => void)(data.value);
		} else {
			waiting.reject(errorFromPort(data.error));
		}
	}

	let stopListening = listen(held.endpoint, receive);

	/**
	 * WHAT THIS TAB HANDS EACH HOST IT OBTAINS, and what it serves for the current one.
	 *
	 * `handover` is the provider as handed to the CURRENT host: released when that
	 * host dies or the port closes, so a wallet this tab served for a dead host is not
	 * served for ever. `providerUsed` is what refuses to hand a bare `MessagePort` to
	 * a second host, since it was transferred to the first.
	 */
	const handsOver = options?.provider !== undefined || options?.settings !== undefined;
	let handover: ProviderHandover | undefined;
	let providerUsed = false;

	/**
	 * PREPARE THE `connect` FOR A HOST: the settings checked for cloneability (naming
	 * the field), and the provider handed over. Throws, before anything is sent, on
	 * the two things a tab can get wrong: an unclonable setting, and a provider that
	 * cannot be handed over (again).
	 */
	function prepareConnect(): {payload: PortRequestPayload<'connect'>; transfer: Transferable[]} | undefined {
		if (!handsOver) return undefined;
		const settings = options?.settings ?? {};
		assertClonable(settings, `the settings handed to connectToIndexerHost()`);
		handover?.release();
		handover = undefined;
		if (options?.provider === undefined) return {payload: {settings}, transfer: []};
		handover = handOverProvider(options.provider, providerUsed);
		providerUsed = true;
		return {payload: {settings, provider: handover.port}, transfer: [handover.port]};
	}

	function sendConnect(prepared: NonNullable<ReturnType<typeof prepareConnect>>): void {
		request('connect', prepared.payload, prepared.transfer).then(
			(progress) => options?.onConnect?.({accepted: true, progress}),
			(error: unknown) => refused(error),
		);
	}

	function refused(error: unknown): void {
		// A port CLOSED (or a host that died) before the answer is not a refusal: the
		// tab let go, or the restart hands everything over again.
		if (closed || error instanceof IndexerHostDiedError) return;
		const failure = error instanceof Error ? error : new Error(String(error));
		namedLogger.error(`the indexer host did not take the provider and settings this tab handed it`, failure);
		options?.onConnect?.({accepted: false, error: failure});
	}

	/**
	 * WATCH THE HOST, which is the only way a tab can learn it died.
	 *
	 * No browser fires an event when it evicts a dedicated worker, and
	 * `Worker.terminate()` is silent by construction, so what is left is silence and
	 * a question. The rule is one line: if the host has said NOTHING for an interval,
	 * PROBE it, and if the probe is not answered within another, it is gone. A host
	 * that is folding, answering or pushing is visibly alive and is never asked.
	 *
	 * What is watched is LIVENESS and never STATUS. Asking for `progress` on a timer
	 * would answer this question too and would be exactly the polling ADR-0082
	 * replaced with a push, with the cost moved to the other end of the wire.
	 */
	function watch(): void {
		if (!lifetime.watch || closed || dead) return;
		const everyMs = lifetime.watch.everyInSeconds * 1000;
		watchTimer = unattended(
			setTimeout(() => {
				watchTimer = undefined;
				if (closed || dead) return;
				if (Date.now() - heardAt < everyMs) {
					watch();
					return;
				}
				void probe(everyMs).then(watch);
			}, everyMs),
		);
	}

	/** Ask the one question whose ANSWER is its whole content, and conclude a death if none comes. */
	async function probe(withinMs: number): Promise<void> {
		if (probing || closed || dead) return;
		probing = true;
		let waited: ReturnType<typeof setTimeout> | undefined;
		const answered = request('ping', undefined).then(
			() => true,
			() => false,
		);
		const alive = await Promise.race([
			answered,
			new Promise<boolean>((resolve) => {
				waited = unattended(setTimeout(() => resolve(false), withinMs));
			}),
		]);
		clearTimeout(waited);
		probing = false;
		if (!alive && !closed && !dead) died();
	}

	/**
	 * THE HOST IS GONE. Let the corpse go, reject the calls, tell the app, start
	 * another one -- IN THAT ORDER.
	 *
	 * **It used to KILL the corpse here, and that was the wrong instinct.** The
	 * argument was that releasing the unresponsive host first means two hosts never
	 * write to one store. But that safety never came from the kill: it comes from
	 * the writer claim (ADR-0075), which neither blocks nor expires, so a writer
	 * killed mid-block leaves a store the next claim simply takes over and a corpse
	 * that somehow lived is REFUSED at its next mutation. The kill was belt on top
	 * of braces.
	 *
	 * And it was a belt with a hole in it. A death is concluded from SILENCE -- a
	 * host that did not answer a probe -- so the host being killed is overwhelmingly
	 * likely to be one that was BUSY rather than one that was gone, and killing a
	 * busy host is how a database gets permanently wedged on WebKit
	 * (`work/notes/findings/webkit-does-not-abort-a-terminated-workers-indexeddb-transaction.md`).
	 * The port was manufacturing the very failure mode it exists to survive.
	 *
	 * So a suspected corpse is ABANDONED: `close` is told it is not quiesced, and a
	 * shape that would otherwise kill declines to. What that costs is an idle thread
	 * until the page goes away, since a dedicated worker cannot outlive its
	 * document. What it buys is that a wrong guess about a slow host is no longer
	 * able to destroy the user's local index.
	 */
	function died(): void {
		const attempt = ++deaths;
		const restarting = Boolean(held.reopen) && attempt <= lifetime.restart.attempts;
		const restartInSeconds = restarting ? backoffFor(attempt, lifetime.restart) : undefined;
		dead = true;
		clearTimeout(watchTimer);
		clearTimeout(settleTimer);
		watchTimer = undefined;
		settleTimer = undefined;

		const corpse = held;
		stopListening();
		released = true;
		// What this tab served for the dead host is let go of with it.
		handover?.release();
		handover = undefined;
		try {
			// NOT quiesced, and that is the whole point: this host answered nothing, so
			// nothing is known about what it had in flight.
			corpse.close?.({quiesced: false});
		} catch (error) {
			// Letting go of something that has already gone is not a failure worth raising
			// at an app, and the restart below must happen either way.
			namedLogger.error(`the indexer port could not release the host it is replacing`, error);
		}

		const death: HostDeath = {
			cause: 'unresponsive',
			attempt,
			restarting,
			...(restartInSeconds === undefined ? {} : {restartInSeconds}),
			// The APP's calls. A probe is this port's own bookkeeping, and counting it
			// would report a rejection to an app that never made a call.
			rejected: [...pending.values()].filter((waiting) => waiting.case !== 'ping').length,
		};
		lastDeath = death;
		// The last report described a host that no longer exists, so it is DROPPED
		// rather than handed to the next listener that attaches -- the same choice the
		// host makes when a promotion retires the generation its cursor belonged to.
		latest = undefined;
		for (const [id, waiting] of pending) {
			pending.delete(id);
			waiting.reject(new IndexerHostDiedError(death, waiting.case));
		}
		for (const listener of [...deathListeners]) listener(death);

		if (restarting) {
			restartTimer = unattended(setTimeout(() => restart(corpse), (restartInSeconds ?? 0) * 1000));
		} else {
			namedLogger.error(
				`the indexer host died ${attempt} time(s) in a row and is not being restarted; this port holds nothing.`,
			);
		}
	}

	/**
	 * OBTAIN A PORT AGAIN, to a host that is new and knows nothing.
	 *
	 * There is nothing to hand it: where the fold got to is in the store, written in
	 * the same transaction as the block it describes (ADR-0027), so a host that
	 * starts reads the cursor and carries on. A port that told one where to resume
	 * from would be a second opinion about a question only the store can answer.
	 *
	 * What IS restored is this tab's own subscription, because that belongs to the
	 * tab rather than to the host that happened to be serving it: an app that had to
	 * re-attach after every restart would be holding exactly the lifecycle this is
	 * hiding.
	 */
	function restart(previous: HostAccess): void {
		restartTimer = undefined;
		if (closed) return;
		let prepared: ReturnType<typeof prepareConnect>;
		let preparing = true;
		try {
			// What the dead host was handed, handed again, BEFORE a host is started: a
			// provider that cannot be handed over twice means a host that could never
			// fold, and starting one would only leave it waiting.
			prepared = prepareConnect();
			preparing = false;
			held = previous.reopen!();
		} catch (error) {
			handover?.release();
			handover = undefined;
			// Said as what it is where it is the HANDOVER that failed (a bare port handed
			// to a host that died cannot be handed to the next); the restart is abandoned
			// either way.
			if (preparing) refused(error);
			namedLogger.error(`the indexer port could not start another host, so this one holds nothing`, error);
			const abandoned: HostDeath = {cause: 'unresponsive', attempt: deaths, restarting: false, rejected: 0};
			lastDeath = abandoned;
			for (const listener of [...deathListeners]) listener(abandoned);
			return;
		}
		stopListening = listen(held.endpoint, receive);
		released = false;
		dead = false;
		heardAt = Date.now();
		if (prepared) sendConnect(prepared);
		// The new host is told what the dead one was: whether this tab is on screen.
		tellAgainOnRestart?.();
		// ALIVE LONG ENOUGH IS FORGIVEN: the budget bounds a crash LOOP, not the number
		// of evictions a tab open all day may survive.
		settleTimer = unattended(
			setTimeout(() => {
				deaths = 0;
			}, lifetime.restart.settledAfterInSeconds * 1000),
		);
		watch();
		if (listeners.size > 0) {
			// The answer IS the new host's current progress, so a subscriber is told where
			// things stand now rather than waiting for the resumed fold to move.
			request('subscribeToProgress', undefined).then(announce, () => undefined);
		}
		if (movedListeners.size > 0) {
			// RESTORED for the same reason: the subscription belongs to the TAB and not to
			// the host that happened to be serving it. What the new host publishes is what
			// its resumed fold applies from the cursor on -- and nothing about the blocks the
			// dead one had already applied, which is the same best-effort limit a missed
			// notification has.
			void request('subscribeToStateMoved', undefined).catch(() => undefined);
		}
	}

	function request<Case extends PortCaseName>(
		name: Case,
		payload: PortRequestPayload<Case>,
		transfer?: Transferable[],
	): Promise<PortResponseValue<Case>> {
		if (closed) {
			return Promise.reject(new IndexerPortClosedError(name, false));
		}
		if (dead && lastDeath) {
			// REFUSED NOW, and by the same type the calls in flight got. A call made while
			// a restart is under way has no host to reach, and holding it until one exists
			// would be the silent retry ADR-0082 refuses: a caller that wants to ask again
			// is told it can, and is not left waiting to find out.
			return Promise.reject(new IndexerHostDiedError(lastDeath, name));
		}
		const id = nextId++;
		const message: PortRequest<Case> = {
			protocol: INDEXER_PORT_PROTOCOL,
			kind: 'request',
			id,
			case: name,
			payload,
		};
		return new Promise<PortResponseValue<Case>>((resolve, reject) => {
			// REFUSED HERE, naming the field, rather than thrown out of `postMessage`
			// naming an object. Inside the promise, so the caller's own call REJECTS: a
			// method that answers a promise everywhere else must not throw past an
			// `await ... .catch(...)` on the one input it refuses.
			// A request that TRANSFERS (the `connect`, whose provider port is not a clone)
			// had what is cloned checked where it was prepared.
			if (!transfer) assertClonable(payload, `the '${name}' request`);
			pending.set(id, {resolve: resolve as (value: never) => void, reject, case: name});
			try {
				if (transfer && transfer.length > 0) held.endpoint.postMessage(message, transfer);
				else held.endpoint.postMessage(message);
			} catch (error) {
				pending.delete(id);
				reject(error);
			}
		});
	}

	// FIRST on the wire, so every request an app makes after this is answered by a
	// host that already has what the tab handed it.
	try {
		const prepared = prepareConnect();
		if (prepared) sendConnect(prepared);
	} catch (error) {
		// Reported on the next turn, so an `onConnect` never fires before the call that
		// registered it has returned the port.
		queueMicrotask(() => refused(error));
	}

	watch();

	/**
	 * THIS TAB'S VISIBILITY, TOLD TO ITS HOST (the `visibility` case): what a worker
	 * host needs for the tab election's foreground takeover, since a worker has no
	 * document. Only where this scope HAS a document (a tab), and never awaited: a
	 * host that does not take part answers and ignores it.
	 */
	let visibility: TabVisibility | undefined;
	const tellVisibility = () => {
		if (!visibility || closed || dead) return;
		void request('visibility', {visibility}).catch(() => undefined);
	};
	const stopFollowingVisibility = followDocumentVisibility((now) => {
		visibility = now;
		tellVisibility();
	});
	tellAgainOnRestart = tellVisibility;

	return {
		host: access.host,
		progress: () => request('progress', undefined),
		onHostDeath(listener) {
			deathListeners.add(listener);
			return () => {
				deathListeners.delete(listener);
			};
		},
		onProgress(listener) {
			const first = listeners.size === 0;
			listeners.add(listener);
			if (first) {
				// The answer IS the current progress, so there is no window in which a
				// freshly attached tab holds nothing and no race with a first push.
				request('subscribeToProgress', undefined).then(announce, () => {
					// A port closed before the host answered. The caller's own `close` is
					// what rejected it, and there is no call here to report it to.
				});
			} else if (latest) {
				// Already subscribed, so this listener missed the answer that opened it.
				// Asynchronously, so a listener never fires before the call that added it
				// returned its detach.
				const known = latest;
				queueMicrotask(() => {
					if (listeners.has(listener)) listener(known);
				});
			}
			return () => {
				if (!listeners.delete(listener)) return;
				if (listeners.size > 0 || closed) return;
				latest = undefined;
				// The HOST stops posting, rather than this end stopping listening: a tab
				// that went on receiving what it unsubscribed from would still be paying
				// for it. Nothing awaits this -- there is no answer worth having.
				void request('unsubscribeFromProgress', undefined).catch(() => undefined);
			};
		},
		onStateMoved(listener) {
			const first = movedListeners.size === 0;
			movedListeners.add(listener);
			if (first) {
				// Nothing is done with the ANSWER, because there is none: what this asks for
				// is that the host start posting. A second listener asks for nothing at all,
				// and is told nothing until the fold next moves -- see the type's own note.
				void request('subscribeToStateMoved', undefined).catch(() => {
					// A port closed, or a host that died, before the host answered. The caller's
					// own `close` is what rejected it, and there is no call here to report it to.
				});
			}
			return () => {
				if (!movedListeners.delete(listener)) return;
				if (movedListeners.size > 0 || closed) return;
				// The HOST stops posting, rather than this end stopping listening: a tab that
				// went on receiving what it unsubscribed from would still be paying for it.
				void request('unsubscribeFromStateMoved', undefined).catch(() => undefined);
			};
		},
		startIndexing: () => request('startIndexing', undefined),
		stopIndexing: () => request('stopIndexing', undefined),
		wake: () => request('wake', undefined),
		reconfigure: (update) => request('reconfigure', {source: update.source}),
		generations: () => request('generations', undefined),
		promotion: () => request('promotion', undefined),
		checkTxInclusion: (queries) => request('checkTxInclusion', {queries}),
		query: (asked) => request('query', {request: asked}),
		reads: {
			declarations: () => request('declarations', undefined),
			getCurrent: (entity, id) => request('getCurrent', {entity, id}),
			getAsOf: (entity, id, at) => request('getAsOf', {entity, id, at}),
			listCurrent: (entity, prefix, limit) => request('listCurrent', {entity, prefix, limit}),
			listAsOf: (entity, prefix, at, limit) => request('listAsOf', {entity, prefix, at, limit}),
		},
		/**
		 * THE TAB IS DONE WITH THIS INDEXER.
		 *
		 * Returns at once, and finishes letting go in the background, because the
		 * host is asked to STOP before it is released. An app calling this on unmount
		 * is the commonest way a worker is ended mid-fold, and ending a worker
		 * mid-fold is what can wedge its IndexedDB database for ever on WebKit. A
		 * `letGo` answered `quiesced: true` is a promise that the cycle in flight
		 * landed and no other will start (see `serve.ts`), which is exactly the quiet
		 * a shape needs before it may kill anything. A host other tabs still hold (a
		 * SharedWorker's) is not stopped for this one: it answers `quiesced: false`
		 * and goes on folding for them.
		 *
		 * Everything the APP can observe still happens synchronously: no further
		 * events, and every call in flight rejected now rather than when the host gets
		 * round to answering.
		 */
		close() {
			if (closed) return;
			closed = true;
			stopFollowingVisibility?.();
			listeners.clear();
			movedListeners.clear();
			deathListeners.clear();
			latest = undefined;
			// A CLOSE IS NOT A DEATH: the tab asked for this one, so there is nobody to
			// tell and nothing to restart -- a port that started a host here would build
			// one for an app that has gone.
			clearTimeout(watchTimer);
			clearTimeout(restartTimer);
			clearTimeout(settleTimer);
			for (const [id, waiting] of pending) {
				pending.delete(id);
				waiting.reject(new IndexerPortClosedError(waiting.case, true));
			}
			if (released) {
				stopListening();
				handover?.release();
				return;
			}
			const letting = held;
			const serving = handover;
			void quiesce(letting).then((quiesced) => {
				stopListening();
				// AFTER the stop: the cycle a stop waits to land may be waiting on this very
				// provider, and a provider let go of first would hold the stop open.
				serving?.release();
				try {
					letting.close?.({quiesced});
				} catch (error) {
					namedLogger.error(`the indexer port could not release the host it was closing`, error);
				}
			});
		},
	};
}
