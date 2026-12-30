/**
 * THE ENVELOPE: one request/response shape with correlation, and the surfaces
 * multiplexed on it as CASES.
 *
 * ADR-0082 decides the shape and this is it: a new call is a CASE rather than a
 * new channel, so the store proxy, the control calls and (in another spec) the
 * query executor all ride the same two messages. `PortCases` is where a later
 * task adds its key; nothing else about the boundary moves when it does.
 *
 * ## Why there is no protocol VERSION
 *
 * `protocol` is a NAMESPACE and not a version. Both ends of this port come out of
 * ONE build -- the tab's bundle and the worker entry are compiled together from
 * the same source tree by the app's bundler -- so a version number would be a
 * compatibility promise nothing is in a position to keep, and the failure it
 * would pretend to handle (an old tab talking to a new worker) cannot occur. What
 * the tag IS for is a shared endpoint: a worker scope receives whatever anybody
 * posts to it, and a message that is not ours must be IGNORED rather than
 * answered with an error about an unknown case.
 */
import type {TabElectionState, TabVisibility} from '../tabElection.js';
import type {
	Abi,
	GenerationRecord,
	IndexingSource,
	ReconfigureReport,
	StateMoved,
	TxInclusionQuery,
	TxInclusionVerdict,
	UsedPromotionConfig,
} from '@etherfold/core';
import type {EntityId, EntityIdPrefix, Listing, NormalizedEntity} from '@etherfold/state-store';
import type {PublicationState} from '../publication.js';
import type {StreamSeedState} from '../publishedStart.js';
import type {PortError} from './errors.js';
import type {HostSettings} from './settings.js';

export type {PortError} from './errors.js';

/** The namespace every message on this port carries. See the module note above. */
export const INDEXER_PORT_PROTOCOL = 'etherfold/indexer-port';

/**
 * WHICH EXECUTION CONTEXT owns the container, as the three shapes ADR-0082 names.
 *
 * All three are spelled out here from the first one being built, because the set
 * is closed and is already named in `CONTEXT.md`: a shape is a way of obtaining a
 * port (`HostAccess`), so adding one adds no member to any other type.
 */
export type HostingShape = 'dedicated-worker' | 'shared-worker' | 'main-thread';

/**
 * WHICH OF THE FIVE COARSE THINGS THE FOLD IS DOING, as a tab renders them.
 *
 * The set is closed and it is deliberately COARSE. `SyncingState` and
 * `StatusState` carry the main thread's finer vocabulary -- `fetchingLogs`,
 * `processingFetchedLogs`, `InstallingStreamSeed`, `FetchingEventStream`,
 * `ProcessingEventStream` -- and those are the load's own sub-steps, visible on
 * this thread because a hook holds the container and gets its callbacks for
 * free. Across a port each of them would be a message, so what crosses is what
 * an app CHANGES ITS SCREEN FOR: a spinner, a progress bar, a blank wait, an
 * explanation.
 *
 * The one distinction that costs nothing to keep and everything to lose is
 * `catching-up` against `at-tip`, because that is the difference between
 * "syncing, 400 blocks behind" and "live".
 */
export type SyncPhase =
	/**
	 * Nothing has been asked of the chain yet, or the container is still opening.
	 * `SyncingState.waitingForProvider` under its own name, and it LEAVES this
	 * value the moment the container is open (the same moment that field is
	 * cleared on the main thread).
	 */
	| 'waiting'
	/** The load is running: reading the cursor, re-folding a stored stream. */
	| 'loading'
	/**
	 * Folding towards a tip it has not reached. This is where `blocksBehindTip`
	 * and `syncPercentage` are the numbers worth rendering.
	 *
	 * It is also the phase a host is in between the load finishing and the first
	 * ADVANCE answering, because at that moment the fold is behind by an unknown
	 * amount rather than level: a cursor that has loaded and not yet fetched reads
	 * `0` of `0` (see `lastToBlock`), and reporting THAT as `at-tip` is the trap
	 * this phase exists to keep an app out of.
	 */
	| 'catching-up'
	/**
	 * Level with the tip, as an ADVANCE reported it, and a claim about the WHOLE
	 * CONTAINER: every generation it holds is level with its own tip, not merely the
	 * one that answers reads. A host rebuilding a successor beside a level canonical
	 * generation is `catching-up`, because it is.
	 *
	 * It is the driver's own rest condition and not a second definition beside it --
	 * one function decides both, in `host/pacing.ts`, for all three hosting shapes.
	 */
	| 'at-tip'
	/**
	 * The driver STOPPED on something waiting cannot fix, and `failure` says what.
	 *
	 * A phase rather than an absence, because a host that merely stopped reporting
	 * is indistinguishable from a slow one, which is where "is it broken?" comes
	 * from (ADR-0082).
	 */
	| 'refused';

/**
 * WHERE THE FOLD HAS GOT TO, and the evidence of WHERE IT IS RUNNING.
 *
 * The minimum surface that proves the path end to end: a tab that gets an answer
 * at all has proof the host is alive (which is why there is no `alive` field --
 * an answer IS that fact), and the two block numbers are how far the fold has
 * got and how far it has to go.
 *
 * ## It is ONE value, delivered two ways
 *
 * The `progress` case ANSWERS it to a tab that asked, and the `progress` PUSH
 * carries the same type to a tab that subscribed. There is deliberately not a
 * second, richer shape for the pushed one: two progress types on one port would
 * be two things to keep in step, and the answer to "what did I miss" would
 * differ from the answer to "where are we now".
 *
 * ## The derived figures are the HOST's, computed once
 *
 * `createIndexerState` computes a blocks-processed count and a percentage for
 * the main-thread case, and those are what an app actually binds to a progress
 * bar, so they cross rather than being recomputed on the tab from a third block
 * number. It is the same placement the rows take (`declaredRow` runs in the
 * host): one implementation rather than two that agree by inspection.
 *
 * What is NOT reused is the WORD `blocksBehind`. `GenerationProgress.blocksBehind`
 * already means how far a non-canonical generation is behind the CANONICAL one,
 * which is a different question with a different answer, so the distance to the
 * chain tip is `blocksBehindTip` and says which tip in its name.
 */
export type HostProgress = {
	/** WHICH hosting shape is answering, as the entry point that obtained the port named it. */
	readonly host: HostingShape;
	/**
	 * WHAT `globalThis` IS where this answer was computed:
	 * `'DedicatedWorkerGlobalScope'` in a worker, `'Window'` on the main thread.
	 *
	 * Measured rather than declared, so "the UI thread is not doing the fold" is a
	 * fact a test can assert on instead of a timing threshold. See
	 * `executionScopeName`.
	 */
	readonly scope: string;
	/** Whether the host's DRIVER is running: `false` before it starts and after it stops. */
	readonly indexing: boolean;
	/** WHICH of the five coarse things the fold is doing. See `SyncPhase`. */
	readonly phase: SyncPhase;
	/**
	 * How far the fold has got. Absent until the container has published a cursor.
	 *
	 * THE TRAP, which is the container's and is reported rather than re-decided
	 * here: a generation that has loaded and not yet FETCHED publishes `0` for both
	 * of these -- it has folded nothing and has not learnt a tip. So equality alone
	 * does not mean CAUGHT UP, it means "as far as this cursor knows", and a tab
	 * rendering a progress figure has to know which of the two it is looking at. It
	 * is left as the container's own figures deliberately: inventing a third value
	 * here to disambiguate would be a second meaning of a cursor. What DOES
	 * disambiguate the two is `phase`, which is `loading` or `catching-up` until an
	 * ADVANCE has said otherwise, and the derived figures below, which are absent
	 * until a tip has been learnt at all.
	 */
	readonly lastToBlock?: number;
	/** The chain tip as of that advance. Absent until the container has published a cursor. */
	readonly latestBlock?: number;
	/**
	 * HOW MANY BLOCKS BEHIND THE CHAIN TIP the fold is: the number in "syncing, 400
	 * blocks behind", and `0` at the tip.
	 *
	 * Named for the tip it measures against, because `blocksBehind` is taken:
	 * `GenerationProgress.blocksBehind` is how far a non-canonical generation is
	 * behind the CANONICAL one.
	 *
	 * This and the two figures below are ABSENT TOGETHER until a tip has been
	 * learnt (`latestBlock > 0`), because every one of them is a statement about a
	 * distance to a tip and a host that has not fetched knows of none. Absent
	 * rather than `0`: "level" and "unknown" are different claims, and an app that
	 * renders a progress bar from a `0` it was handed before the first fetch shows
	 * a full one.
	 */
	readonly blocksBehindTip?: number;
	/**
	 * How many blocks this fold has got through, counted from the block it STARTS
	 * at (the source's earliest `startBlock`) rather than from where this session
	 * resumed.
	 *
	 * `createIndexerState`'s `numBlocksProcessedSoFar`, under its own name and by
	 * its own rule, because it is the numerator of the progress bar an app already
	 * draws and the two paths should not disagree about what the word counts.
	 */
	readonly numBlocksProcessedSoFar?: number;
	/**
	 * The same span as a PERCENTAGE, to four decimal places, exactly as
	 * `createIndexerState` rounds it.
	 *
	 * `100` where there is nothing to process (a tip at or below the block the fold
	 * starts at), which is the truthful reading of a fold with no span rather than
	 * the division by zero the main-thread version performs there.
	 */
	readonly syncPercentage?: number;
	/**
	 * WHY the driver stopped, where it stopped on a failure rather than on a
	 * request.
	 *
	 * Reported rather than thrown, for the reason a demotion is: the tab asked how
	 * far the fold got, and "it stopped, here is why" is the answer to that
	 * question. A host that silently reported `indexing: false` for ever would be
	 * indistinguishable from one that had not started.
	 */
	readonly failure?: PortError;
	/**
	 * WHAT THE DRIVER IS RETRYING, while it is: a failure waiting may fix (a
	 * timeout, a rate limit), met by the last attempt and gone as soon as one works.
	 *
	 * The host has NOT stopped, which is what `failure` says, so this is its own
	 * field and an app does not have to act on it. What it is for is the case that
	 * lasts: a host in `loading`, or in `catching-up` with a cursor that stands
	 * still, that has something to say about why.
	 */
	readonly retrying?: PortError;
	/**
	 * WHAT THE PUBLICATION INDEX GAVE THIS HOST, or ABSENT where it was given no
	 * `publication` (ADR-0095): `SyncingState.publication`, carried across.
	 *
	 * The same value in every hosting shape, so a tab reading the port renders the
	 * lookup (`found`, or `refused` with why) and a returning tab's switch
	 * (`switched`, ADR-0096) exactly as a tab reading the main thread's stores does.
	 * Its own field and not `failure`, on the ground `SyncingState.publication` is
	 * not `error`: no outcome here stops the host.
	 */
	readonly publication?: PublicationState;
	/**
	 * WHAT HAPPENED TO THE STREAM SEED this host was asked to install, or ABSENT
	 * where none was asked for: `SyncingState.streamSeed`, carried across.
	 *
	 * A refusal is DATA and the host starts anyway (ADR-0064). An install that
	 * THROWS leaves `installing` standing and stops the host, which reports it as
	 * `failure`.
	 */
	readonly streamSeed?: StreamSeedState;
	/**
	 * WHAT THE LAST HOT UPDATE THIS HOST TOOK DID, or ABSENT where it has taken none.
	 *
	 * A worker host takes an edited processor from the worker entry's OWN
	 * `import.meta.hot.accept` (`IndexerHost.reconfigureFromHotUpdate`): the module
	 * arrives inside the worker, so the call is made there and no tab made it. This
	 * is how a tab learns the verdict anyway, on the push it already listens to.
	 * See `HostHotUpdate`.
	 */
	readonly hotUpdate?: HostHotUpdate;
	/**
	 * WHAT THE TAB ELECTION MADE OF THIS HOST, or ABSENT where the app did not opt
	 * in (ADR-0097): `reader` while another tab holds the lock and indexes, `writer`
	 * once this host holds it, and `tookOver` once it became the writer after
	 * waiting behind a tab that went away.
	 *
	 * A READER's block figures and `phase` are the LEADER's, heard over the election
	 * channel (a leader publishes; it is not polled), so a tab that is not indexing
	 * renders "syncing, 400 blocks behind" from the same report the indexing tab
	 * renders. `host` and `scope` stay this host's own.
	 */
	readonly election?: TabElectionState;
};

/**
 * THE LAST HOT UPDATE A HOST TOOK, as a tab is told it.
 *
 * `report` is the `ReconfigureReport` the call answered, BY VALUE: the same
 * three verdicts the main thread's `reconfigureFromHotUpdate` answers, because
 * the host answers it with that very function, and a tab's reload indicator
 * branches on one contract whichever thread the fold runs on (ADR-0085).
 *
 * `count` is how many hot updates this host has taken, so two saves that answer
 * the same verdict (`unchanged` twice, or the same `failed`) are two things that
 * happened rather than one push suppressed as a repeat. It counts from this
 * host's start, and a restarted host starts again from nothing, as it starts its
 * generations again.
 */
export type HostHotUpdate = {
	readonly count: number;
	readonly report: ReconfigureReport;
};

/**
 * ONE GENERATION THIS HOST HOLDS, and how far its fold has got.
 *
 * The FOUR FIELDS `GenerationProgress` already carries (`@etherfold/browser`'s
 * own vocabulary for this, published on `SyncingState.nonCanonicalGenerations`)
 * under their existing names and rules, plus the one thing a LIST of every
 * generation needs that a list of the OTHERS did not: which of them is answering
 * reads. A main-thread app moving to a port therefore binds the same words to
 * the same meanings.
 *
 * It REPORTS and it does not decide, exactly as that type does: whether a second
 * generation existing means the answers on screen should be rendered, dimmed or
 * hidden is something only the app knows, because only the app knows whether its
 * reconfigure made the old answers WRONG or merely INCOMPLETE.
 */
export type HostGeneration = {
	/** WHICH generation: the stream it folds, the processor that folds it, and when it was registered. */
	readonly record: GenerationRecord;
	/**
	 * Whether this is the one ANSWERING READS -- the **canonical pointer**, as this
	 * host's container resolves it.
	 *
	 * A flag per entry rather than a separate id beside the list, so a tab cannot
	 * hold a pointer that names nothing in the list it came with.
	 */
	readonly canonical: boolean;
	/**
	 * Whether it FOLLOWS a stream another generation writes rather than fetching
	 * its own.
	 *
	 * REPORTED and never chosen (ADR-0044): it is a consequence of sharing a
	 * stream. It is also what a reconfigure COSTS, said in one field -- a generation
	 * that follows re-folds logs that are already on disk, and one that does not has
	 * to ask the node for them again.
	 */
	readonly follows: boolean;
	/**
	 * How far its fold has got, or absent before it has loaded.
	 *
	 * Absent rather than `0`, because "it has folded nothing yet" and "it is level
	 * at block 0" are different claims and an app that dims on progress has to tell
	 * them apart.
	 */
	readonly lastToBlock?: number;
	/**
	 * How far BEHIND the generation that answers reads, in blocks: `0` means level
	 * (or ahead, which `manual` allows).
	 *
	 * Absent when either cursor is unknown. Behind the CANONICAL generation and not
	 * behind the chain tip -- which is the distance `HostProgress.blocksBehindTip`
	 * carries, under a name that says which tip it measures against precisely so
	 * these two cannot be confused.
	 */
	readonly blocksBehind?: number;
};

/**
 * WHAT A RECONFIGURE DID, as the tab is told.
 *
 * A reconfigure under the generation model ADDS a generation beside the live one
 * rather than resetting the live one, so what there is to report is the
 * generation that now exists and whether asking for it created anything.
 *
 * Deliberately NOT `@etherfold/core`'s `ReconfigureOutcome`, which is a
 * different question's answer: that one rides out of `updateIndexer`, the
 * IN-PLACE verb, and says whether the fold it reconfigured was DISCARDED and
 * what the source comparison decided. Nothing is discarded here -- that is the
 * whole of what "a reconfigure is not an outage" means -- so there is no reset
 * verdict to carry, and the two names are kept apart so neither is read as the
 * other.
 */
export type HostReconfigure = {
	/** The generation that folds the source as asked for, and where it has got to. */
	readonly generation: HostGeneration;
	/**
	 * Whether this reconfigure CREATED that generation, or RESOLVED to one the host
	 * already held.
	 *
	 * `false` is the "nothing moved" answer and it is an ordinary one: a source
	 * whose hashable shape did not change (a regenerated ABI that only added a
	 * function, an object rebuilt from the same bytes) names the generation that is
	 * already running, and the container resolves to it rather than putting a second
	 * engine over one state. A tab that would otherwise render "rebuilding" for a
	 * reconfigure that changed nothing can tell the two apart.
	 */
	readonly added: boolean;
};

/**
 * ONE ROW, as the port carries it: the DECLARED columns and nothing else.
 *
 * It is projected in the HOST, by the same `declaredRow` the same-thread surface
 * projects with, which is what makes the rows a tab gets the rows a same-thread
 * caller gets rather than two shapes that agree by inspection. Version columns
 * (`_lower`, `_upper`) are storage and never cross; an unlisted declared field
 * crosses as `null`, exactly as the store wrote it.
 *
 * Untyped here on purpose: the envelope carries the entity NAME as a string,
 * and the TYPES come from the declarations an app already wrote, applied on the
 * tab side by `createPortReadSurface`. Typing the wire off a generic would type
 * nothing -- the host answers for whatever entity it was asked about.
 */
export type PortRow = Record<string, unknown>;

/**
 * EVERY SURFACE THE PORT CARRIES, as a map from case name to what it takes and
 * what it answers.
 *
 * A later task adds a key and gets its request typed, its response typed and its
 * clone-safety checked, with no change to the transport, the correlation or
 * either end's plumbing -- which is the property ADR-0082 asked for, and which
 * the four reads below are the first demonstration of.
 *
 * ## The store's FOUR reads, as four cases
 *
 * One case per read rather than one `read` case with a verb inside it: the
 * requests differ in what they carry (an id or a prefix, with or without a
 * block), so a single case would be a union a host has to narrow by hand, and
 * the envelope's own dispatch already is that narrowing. The names are the
 * seam's own (`getCurrent` / `getAsOf` / `listCurrent` / `listAsOf`), so there
 * is one vocabulary from the store, through the port, to the surface a tab
 * holds.
 *
 * There are FOUR and there will not be a fifth: the seam has no predicate and no
 * ordering, because a handler runs once per event on a substrate with no query
 * planner (ADR-0021). Richer queries arrive on this same port as the EXECUTOR
 * `the-same-query-runs-against-a-worker-and-a-server` defines, which owns its
 * own serialisation -- not as more methods on this proxy.
 *
 * ## The LIFECYCLE calls, as cases of their own
 *
 * `startIndexing`, `stopIndexing`, `reconfigure`, `generations` and `promotion`
 * are the control half of ADR-0082's "status and control" surface, and they are
 * REQUESTS WITH ANSWERS rather than fire-and-forget messages: a tab that asks for
 * a reconfigure learns whether it was accepted, what it created, or -- through the
 * refusal path -- why not. There is deliberately no case that advances the fold by
 * ONE step: a round trip per cycle is the polling this port replaced, and the
 * driver that does the advancing lives in the host.
 */
export type PortCases = {
	/** How far the fold has got. Takes nothing. */
	readonly progress: {readonly request: undefined; readonly response: HostProgress};
	/**
	 * ARE YOU STILL THERE? The one case whose ANSWER is its entire content.
	 *
	 * It carries nothing and answers nothing, because the only fact being asked for
	 * is that something answered at all. A port PROBES with it when its host has
	 * been silent (`IndexerPortOptions.watch`), and a probe that goes unanswered is
	 * how a tab learns the host died -- which is the only way it CAN learn, since no
	 * browser fires an event when it evicts a dedicated worker.
	 *
	 * Deliberately not `progress`, which would answer this too. What is polled here
	 * is LIVENESS and never STATUS: status is PUSHED (ADR-0082), and a port that
	 * asked for a cursor on a timer would be the polling that decision exists to
	 * replace, with the cost merely moved to the other end of the wire.
	 */
	readonly ping: {readonly request: undefined; readonly response: undefined};
	/**
	 * THIS TAB IS, OR IS NOT, ON SCREEN: `document.visibilityState`, told to the host
	 * so a worker host can take part in the tab election's FOREGROUND TAKEOVER
	 * (ADR-0097, D4 as amended), since a worker has no document of its own.
	 *
	 * Sent by the port itself, from a scope that has a `document`, after the
	 * `connect` and on every `visibilitychange` (and again to a restarted host).
	 * Answered with nothing. A host that does not take part ignores it: the
	 * main-thread host (it reads the document it runs beside), a SharedWorker host
	 * (one indexer for every tab, not a background tab), and any host with the
	 * takeover off or no election at all.
	 */
	readonly visibility: {readonly request: {readonly visibility: TabVisibility}; readonly response: undefined};
	/**
	 * WHAT THE TAB HANDS ITS HOST WHEN IT CONNECTS: the cloneable settings, and the
	 * chain as a `MessagePort` speaking `@eip-1193/over-port` (ADR-0082, amended).
	 *
	 * Sent by the port itself, FIRST, on every host it obtains (the first one and
	 * every restart), so it is ahead of anything else on the wire and a restarted
	 * host is told again what the dead one was told. The `provider` port rides in
	 * the TRANSFER list, which is why this is the one request whose payload is not a
	 * plain clone.
	 *
	 * Answered with where the fold is, or refused naming the fields that disagree
	 * (`HostSettingsConflictError`). A main-thread host refuses it outright: it
	 * takes its provider and settings from `init`, on the thread that holds them.
	 */
	readonly connect: {
		readonly request: {readonly settings: HostSettings; readonly provider?: MessagePort};
		readonly response: HostProgress;
	};
	/**
	 * START THE DRIVER, and answer where the fold is now.
	 *
	 * Starting a host that is already indexing is an ANSWER and not a refusal:
	 * "index" is a state a caller asks for rather than an edge it triggers, so a
	 * settings screen that asks twice, or two components that each ask once, leave
	 * the host in the state they both asked for. What comes back says which state
	 * that is (`HostProgress.indexing`). One arriving while a STOP is still being
	 * honoured waits for that stop to land and then starts afresh, so the pair
	 * cannot race into a host that was asked to index and is not.
	 */
	readonly startIndexing: {readonly request: undefined; readonly response: HostProgress};
	/**
	 * STOP THE DRIVER, and answer where the fold stopped.
	 *
	 * It ANSWERS WHEN THE CYCLE IN FLIGHT HAS FINISHED, which is what makes it
	 * honest: no chain request is made after this response is posted, and the cursor
	 * is where a completed cycle would have left it rather than somewhere half a
	 * cycle in. A cut-off cycle is not on offer at all -- the cursor is written in
	 * the same transaction as the block it describes (ADR-0027), so the consistent
	 * thing to do with an advance already under way is to let it land.
	 */
	readonly stopIndexing: {readonly request: undefined; readonly response: HostProgress};
	/**
	 * THERE IS A NEW HEAD: stop resting at the tip and fold now.
	 *
	 * For a chain the app CONTROLS (a node in the tab, a node in the app, a local
	 * dev chain), where the tab learns of a block the moment it is mined, because it
	 * just got the receipt. Without it the driver finds the block on its next tip
	 * poll, which is `tipIntervalInSeconds` (four by default) after the last one, and
	 * a board that waits on the fold waits that long (conquest-bootstrap-spikes,
	 * spike 8 and spike 11 Q6: 3.9 s of lag with the default rest, 9 to 16 ms woken).
	 *
	 * A HINT and never an advance: the driver still decides what a cycle fetches and
	 * whether to rest after it, so this is not the advance-by-one-step case the note
	 * above refuses. A wake arriving MID-CYCLE is remembered, and the next rest is
	 * skipped once, because the block it announces may have been mined after that
	 * cycle asked for the tip. Any number of wakes during one cycle cost ONE more
	 * cycle, so waking on every receipt is safe. A host that is not indexing, or that
	 * is reading for another tab's leader, ignores it.
	 *
	 * Answered with nothing, and sent without waiting for anything: the answer comes
	 * back as soon as the hint is recorded, not when the fold lands.
	 */
	readonly wake: {readonly request: undefined; readonly response: undefined};
	/**
	 * THIS TAB IS LETTING GO: quiet the host if nothing else holds it, and say
	 * whether it did.
	 *
	 * Posted by the port itself on its way out (`IndexerPort.close`), never by an
	 * app, and deliberately NOT a `stopIndexing`: that one is an app asking for the
	 * fold to stop, meant for the host, and a SharedWorker host must honour it for
	 * every tab. This one is a tab leaving, and a host several tabs hold must not
	 * stop for it while the others stay.
	 *
	 * The HOST answers it as a stop, always, because a host is never told how many
	 * tabs hold it (ADR-0082): what reaches it is only what its endpoint forwards.
	 * So the decision is the shape's. A dedicated worker, a main-thread wire and the
	 * LAST tab of a SharedWorker forward it, and the host stops once the cycle in
	 * flight has landed and answers `quiesced: true`, which is the only quiet a shape
	 * may kill a host on (`HostAccess.close`). A SharedWorker tab that is NOT the
	 * last is detached where it attached (`sharedWorker.ts`) and answered
	 * `quiesced: false` there, and the fold goes on for the others.
	 */
	readonly letGo: {readonly request: undefined; readonly response: {readonly quiesced: boolean}};
	/**
	 * RECONFIGURE THE SOURCE: fold it in a generation BESIDE the live one.
	 *
	 * The SOURCE and nothing else, because the source is the only half of a
	 * generation that is DATA. A generation is a stream and a fold over it; the fold
	 * is code, so changing it is a new worker bundle rather than a message (ADR-0082),
	 * and the stream CONFIG is one mutable value on the one keeper a container holds,
	 * so it is not settable per generation (`GenerationSpec.source`).
	 *
	 * What the host does with it is the generation machinery unchanged: the new
	 * generation folds beside the canonical one, which goes on answering every read,
	 * and the **canonical pointer** moves when the promotion policy says so --
	 * `on-catch-up` once the new fold reaches the cursor the live one has,
	 * `immediate` at once, `manual` never on its own.
	 *
	 * A REFUSAL crosses as the refusal it is (`GenerationCapReachedError`, which is
	 * the one this case meets), carrying its own fields: see `PortError`. What the
	 * new generation meets later, while it FOLDS, is reported on `progress` like any
	 * other driver failure.
	 */
	readonly reconfigure: {
		readonly request: {readonly source: IndexingSource<Abi>};
		readonly response: HostReconfigure;
	};
	/**
	 * EVERY GENERATION THIS HOST HOLDS, in the order it built them, with the one
	 * answering reads marked.
	 *
	 * Asked rather than pushed: a generation list changes when a caller
	 * RECONFIGURES or a pointer moves, which is a handful of times in a session, and
	 * pushing it would be a second signal to keep in step with one nobody is
	 * watching between reconfigures.
	 */
	readonly generations: {readonly request: undefined; readonly response: readonly HostGeneration[]};
	/**
	 * THE PROMOTION POLICY IN FORCE, as the container resolved it.
	 *
	 * Reported rather than re-derived, and NOTHING IS DEFAULTED AT THIS BOUNDARY:
	 * there is one default everywhere (`on-catch-up`), it lives with the type it
	 * belongs to, and a second copy of it in the browser -- or in the tab, one step
	 * further out -- is how two runtimes come to disagree about which value an app is
	 * running under (`CONTEXT.md`, *canonical pointer*).
	 */
	readonly promotion: {readonly request: undefined; readonly response: UsedPromotionConfig};
	/**
	 * DOES THE INDEXED STATE ALREADY ACCOUNT FOR THESE TRANSACTIONS? One verdict
	 * per hash, from the window the host's canonical generation maintains.
	 *
	 * A LIST in, a record out, because an app with a pending queue asks about the
	 * QUEUE: a call per transaction would be a round trip per transaction for a
	 * question every one of them answers off the same window, built once per call
	 * (`indexWindow`).
	 *
	 * ## The verdict crosses WHOLE, and must never become a boolean
	 *
	 * `TxInclusionVerdict` is `@etherfold/core`'s own type, carried unchanged: a
	 * STATUS and the BASIS for it. Narrowing it at this boundary would destroy the
	 * distinction the type exists for -- `unknown` has two causes (`not-synced`,
	 * `window-not-covering`) and an app renders those differently from an honest
	 * `absent`, because dropping an optimistic update on "I cannot tell" is the
	 * double-count this whole surface exists to prevent.
	 *
	 * `minedAtBlock` crosses PER QUERY and is not decoration: the window is SPARSE,
	 * so `absent` means only "not in the window", and a caller holding a RECEIPT
	 * closes that through the `below-window` branch. A tab is exactly where a
	 * caller has a receipt.
	 *
	 * ## A SNAPSHOT, and deliberately not a subscription
	 *
	 * It is answered against the state at the moment of the call, so an app
	 * watching a transaction ASKS AGAIN rather than being handed something live.
	 * The window moves as the fold advances and as reorgs are concluded, and a
	 * verdict pushed at a tab would be a second progress signal with the same
	 * cadence as the one already on this port -- `progress` is what tells an app
	 * that asking again is worth it.
	 */
	readonly checkTxInclusion: {
		readonly request: {readonly queries: readonly TxInclusionQuery[]};
		readonly response: Record<string, TxInclusionVerdict>;
	};
	/**
	 * START PUSHING progress to this tab, and answer where the fold is NOW.
	 *
	 * The current value comes back as the RESPONSE rather than as a push chasing
	 * it, which is what makes a tab that attached half way through a fold correct
	 * immediately: there is no window in which it holds nothing, and no race
	 * between a first push and the answer to a question it also asked.
	 *
	 * Named for WHAT it subscribes to rather than taking a topic argument, on the
	 * same ground the four reads are four cases: the envelope's dispatch already is
	 * that narrowing, and a later push would otherwise make one case's response
	 * type depend on its request's contents.
	 */
	readonly subscribeToProgress: {readonly request: undefined; readonly response: HostProgress};
	/**
	 * STOP PUSHING progress to this tab.
	 *
	 * The host stops POSTING, rather than the tab stopping listening: an
	 * unsubscribed tab that still received the messages would be paying the cost
	 * the push cadence exists to bound.
	 */
	readonly unsubscribeFromProgress: {readonly request: undefined; readonly response: undefined};
	/**
	 * START PUSHING THE **state-moved signal** to this tab, and answer NOTHING.
	 *
	 * The pair beside `subscribeToProgress`, and the one place the two differ is
	 * the RESPONSE, which is empty here on purpose. Progress is a STATE -- "where
	 * is the fold now" has an answer at every instant, so a subscriber is handed it
	 * and is correct immediately. The signal is an EVENT: what it says is that a
	 * block was applied AT A MOMENT, and replaying the last one at a tab that
	 * attached afterwards would tell it something moved when nothing did, under a
	 * token it has never held (ADR-0083: best-effort, at-most-once, and the
	 * producer holds NOTHING per client).
	 *
	 * So a tab that attaches part way through a fold is told nothing until the
	 * fold NEXT moves, and what it does in the meantime is READ -- through the four
	 * reads it already holds, which answer from where the fold is now. That is the
	 * same residual ADR-0083 records for every transport: a reader on a quiet chain
	 * learns nothing until a block moves, and buffering per client to close it is
	 * the one thing the signal must not do.
	 */
	readonly subscribeToStateMoved: {readonly request: undefined; readonly response: undefined};
	/**
	 * STOP PUSHING the signal to this tab.
	 *
	 * The host stops POSTING, exactly as `unsubscribeFromProgress` does, and with
	 * the same consequence one level down: the host lets go of its own subscription
	 * to the container's signal when the last tab lets go of this one.
	 */
	readonly unsubscribeFromStateMoved: {readonly request: undefined; readonly response: undefined};
	/**
	 * WHAT THE HOST'S STORE WAS BUILT WITH, so a tab's surface can be checked
	 * against it.
	 *
	 * The same-thread surface compares its declarations with the store's at
	 * CONSTRUCTION and refuses a disagreement naming both (`assertDeclaredBy`),
	 * because a surface generated from a stale copy types its rows off columns the
	 * store does not have. A port cannot answer that question synchronously, so it
	 * is asked here -- once, when a surface is built -- and the refusal lands on
	 * the first read instead of on the constructor.
	 */
	readonly declarations: {readonly request: undefined; readonly response: readonly NormalizedEntity[]};
	/** One entity at the tip, or `undefined` if it is absent. */
	readonly getCurrent: {
		readonly request: {readonly entity: string; readonly id: EntityId};
		readonly response: PortRow | undefined;
	};
	/** One entity as of a block NUMBER. Refused, never answered from the tip, outside retention. */
	readonly getAsOf: {
		readonly request: {readonly entity: string; readonly id: EntityId; readonly at: number};
		readonly response: PortRow | undefined;
	};
	/** The rows of an id PREFIX at the tip, ascending, bounded by a REQUIRED limit. */
	readonly listCurrent: {
		readonly request: {readonly entity: string; readonly prefix: EntityIdPrefix; readonly limit: number};
		readonly response: Listing<PortRow>;
	};
	/** The same listing as of a block NUMBER. */
	readonly listAsOf: {
		readonly request: {
			readonly entity: string;
			readonly prefix: EntityIdPrefix;
			readonly at: number;
			readonly limit: number;
		};
		readonly response: Listing<PortRow>;
	};
	/**
	 * ONE QUERY, handed to the handler the host's entry injected, and its answer
	 * (ADR-0099). GENERIC: the request and the answer are opaque here, because this
	 * package carries the case and never the query language (`host/query.ts`). The
	 * GraphQL executor on this port is `workerExecutor` in `@etherfold/graphql/worker`,
	 * which owns its own serialisation, so its answers are the bytes every other
	 * executor answers.
	 *
	 * A host whose entry passed no handler REFUSES it, naming the missing handler.
	 */
	readonly query: {readonly request: {readonly request: unknown}; readonly response: unknown};
};

/**
 * EVERY MESSAGE THE HOST SENDS THAT NOBODY ASKED FOR, as a map from push name to
 * what it carries.
 *
 * The third message kind, and the reason it exists is ADR-0082's "status is
 * PUSHED, and the control surface NARROWS": reproducing the main thread's
 * reactive triple across a port would mean either polling on a timer somebody
 * invented or duplicating state in every tab. So the host says when something
 * CHANGED, and an app builds whatever reactive wrapper its framework wants over
 * that signal (`createProgressReadable` is the one for the common case).
 *
 * A push is SUBSCRIBED TO, never broadcast: nothing is posted until a tab asks,
 * and `unsubscribeFromProgress` stops it. A later push adds a key here and its
 * own subscribe/unsubscribe pair of cases.
 *
 * Deliberately NOT a cross-tab mechanism. This is a host telling ITS OWN tab how
 * it is doing; how a READER tab in another window learns that state moved is
 * `a-reader-learns-when-the-state-moved`'s decision.
 */
export type PortPushes = {
	/**
	 * WHERE THE FOLD HAS GOT TO, pushed when it CHANGED.
	 *
	 * The cadence is APPLIED WORK and never a timer: the container publishes a
	 * cursor per applied batch, and that is what moves this. A value identical to
	 * the last one pushed is not sent at all, so a host resting at the tip is
	 * silent rather than emitting a heartbeat an app would have to ignore.
	 */
	readonly progress: HostProgress;
	/**
	 * THE STATE MOVED: the **state-moved signal** ADR-0083 decides, carried across
	 * this port UNCHANGED.
	 *
	 * `@etherfold/core`'s own `StateMoved` and deliberately not a browser-flavoured
	 * variant of it: the same notion crosses a `MessagePort`, a `BroadcastChannel`
	 * and a server's stream, so an app that later points at a remote indexer writes
	 * ONE handler. The transports are adapters over the shape; the shape is not the
	 * transport's to widen or to narrow, and it is plain data, so it crosses a
	 * structured clone as itself.
	 *
	 * ONE per block the CANONICAL fold applied, plus one per retraction, and
	 * nothing else -- so a host resting at the tip is silent, because nothing moved.
	 * It is deliberately NOT merged with `progress`: both are "the host telling the
	 * tab something", and they answer different questions at different cadences.
	 * Progress is how far the fold has got (a state, re-reported when the phase or
	 * the cursor moved, including at a load or a refusal, where no block was
	 * applied); this says WHAT MOVED so a reader can invalidate narrowly, and a
	 * reader's whole rule is the token comparison ADR-0083 states.
	 */
	readonly stateMoved: StateMoved;
};

export type PortPushName = keyof PortPushes & string;
export type PortPushValue<Name extends PortPushName> = PortPushes[Name];

/**
 * WHICH PAIR OF CASES TURNS EACH PUSH ON AND OFF, declared ONCE beside the push
 * map itself.
 *
 * A push is SUBSCRIBED TO and never broadcast, so every one of them has a
 * subscribe/unsubscribe pair of cases (named for what they subscribe to, on the
 * same ground the four reads are four cases). This states that pairing as DATA
 * because a second place has to know it: a SharedWorker is handed a wire per
 * client, so the filter that decides WHICH clients a push goes to lives in that
 * shape (`sharedWorker.ts`) and would otherwise be a hand-written list of case
 * names drifting one push behind this map.
 *
 * A later push adds a key to `PortPushes`, its own pair of cases, and one line
 * here -- and the `satisfies` below is what makes forgetting the line a compile
 * error rather than a tab that subscribes and is never posted to.
 */
export const PORT_PUSH_SUBSCRIPTIONS = {
	progress: {subscribe: 'subscribeToProgress', unsubscribe: 'unsubscribeFromProgress'},
	stateMoved: {subscribe: 'subscribeToStateMoved', unsubscribe: 'unsubscribeFromStateMoved'},
} as const satisfies {
	readonly [Name in PortPushName]: {readonly subscribe: PortCaseName; readonly unsubscribe: PortCaseName};
};

/** The push this case SUBSCRIBES to, or `undefined` where it subscribes to nothing. */
export function pushSubscribedBy(name: string): PortPushName | undefined {
	return (Object.keys(PORT_PUSH_SUBSCRIPTIONS) as PortPushName[]).find(
		(push) => PORT_PUSH_SUBSCRIPTIONS[push].subscribe === name,
	);
}

/** The push this case UNSUBSCRIBES from, or `undefined` where it unsubscribes from nothing. */
export function pushUnsubscribedBy(name: string): PortPushName | undefined {
	return (Object.keys(PORT_PUSH_SUBSCRIPTIONS) as PortPushName[]).find(
		(push) => PORT_PUSH_SUBSCRIPTIONS[push].unsubscribe === name,
	);
}

/**
 * A host saying something unprompted.
 *
 * It carries NO correlation id, and that absence is the shape of the thing: an
 * id correlates an answer with a question, and nobody asked.
 *
 * Written as a mapped type so that the whole of it is a DISCRIMINATED UNION on
 * `push`: a tab narrows a push by its name and gets the value that name carries,
 * with no cast, and that stays true when a later task adds a second name.
 */
export type PortPush<Name extends PortPushName = PortPushName> = {
	[Named in Name]: {
		readonly protocol: typeof INDEXER_PORT_PROTOCOL;
		readonly kind: 'push';
		readonly push: Named;
		readonly value: PortPushValue<Named>;
	};
}[Name];

export type PortCaseName = keyof PortCases & string;
export type PortRequestPayload<Case extends PortCaseName> = PortCases[Case]['request'];
export type PortResponseValue<Case extends PortCaseName> = PortCases[Case]['response'];

/** A tab asking. `id` is the correlation, and it is unique per port rather than globally. */
export type PortRequest<Case extends PortCaseName = PortCaseName> = {
	readonly protocol: typeof INDEXER_PORT_PROTOCOL;
	readonly kind: 'request';
	readonly id: number;
	readonly case: Case;
	readonly payload: PortRequestPayload<Case>;
};

/**
 * A host answering, carrying the case it answers as well as the id.
 *
 * The case is redundant for correlation and is there for the REFUSAL path: a
 * response that could not be built, or could not be cloned, names the surface it
 * belongs to rather than an opaque number.
 */
export type PortResponse<Case extends PortCaseName = PortCaseName> = {
	readonly protocol: typeof INDEXER_PORT_PROTOCOL;
	readonly kind: 'response';
	readonly id: number;
	readonly case: Case;
} & ({readonly ok: true; readonly value: PortResponseValue<Case>} | {readonly ok: false; readonly error: PortError});

function isOurs(value: unknown): value is {protocol: string; kind: string} {
	if (typeof value !== 'object' || value === null) return false;
	const message = value as {protocol?: unknown; kind?: unknown};
	return message.protocol === INDEXER_PORT_PROTOCOL && typeof message.kind === 'string';
}

/** Ours, and CORRELATED: the two kinds that pair a question with its answer. */
function isEnvelope(value: unknown): value is {protocol: string; kind: string; id: number} {
	return isOurs(value) && typeof (value as {id?: unknown}).id === 'number';
}

/**
 * WHETHER TWO REPORTS SAY THE SAME THING, which is how a push that carries no
 * news is suppressed.
 *
 * Field by field rather than by serialising both, because the equality is the
 * one this decides on: `failure` is compared on what a tab acts on (its name and
 * its message) and never on the host's stack, which is a string the same failure
 * can spell differently and which nothing renders.
 *
 * It lives HERE, beside the type it is about, rather than beside the push that
 * first needed it: BOTH transports that carry a report suppress a repeat with it
 * -- the host's push over the port, and the cross-tab channel a reader is told
 * on -- and "the same report" has to mean one thing in both. Keeping it in
 * `cases.ts` would also have tied a tab that holds NO host, and imports only
 * `openStateMovedAcrossTabs`, to the module that serves every case.
 */
export function sameProgress(a: HostProgress, b: HostProgress): boolean {
	return (
		a.host === b.host &&
		a.scope === b.scope &&
		a.indexing === b.indexing &&
		a.phase === b.phase &&
		a.lastToBlock === b.lastToBlock &&
		a.latestBlock === b.latestBlock &&
		a.blocksBehindTip === b.blocksBehindTip &&
		a.numBlocksProcessedSoFar === b.numBlocksProcessedSoFar &&
		a.syncPercentage === b.syncPercentage &&
		a.failure?.name === b.failure?.name &&
		a.failure?.message === b.failure?.message &&
		a.retrying?.name === b.retrying?.name &&
		a.retrying?.message === b.retrying?.message &&
		// Small plain values that change a handful of times per boot, so comparing
		// their serialisations is exact and cheap.
		JSON.stringify(a.publication) === JSON.stringify(b.publication) &&
		JSON.stringify(a.streamSeed) === JSON.stringify(b.streamSeed) &&
		// A count per hot update, so a repeated verdict is still news.
		a.hotUpdate?.count === b.hotUpdate?.count &&
		a.election?.role === b.election?.role &&
		a.election?.tookOver === b.election?.tookOver &&
		a.election?.takeoverReason === b.election?.takeoverReason &&
		a.election?.displaced === b.election?.displaced &&
		// What a visible reader decides the foreground takeover on, so a change is news.
		a.election?.visibility === b.election?.visibility
	);
}

/** Ours and a request. Anything else on the endpoint belongs to somebody else. */
export function isPortRequest(value: unknown): value is PortRequest {
	return isEnvelope(value) && value.kind === 'request';
}

/** Ours and a response. */
export function isPortResponse(value: unknown): value is PortResponse {
	return isEnvelope(value) && value.kind === 'response';
}

/**
 * Ours and a push.
 *
 * It carries no `id`, so it is recognised by its own `push` NAME instead: a
 * message with neither a correlation id nor a push name is not something this
 * port sent.
 */
export function isPortPush(value: unknown): value is PortPush {
	return isOurs(value) && value.kind === 'push' && typeof (value as {push?: unknown}).push === 'string';
}
