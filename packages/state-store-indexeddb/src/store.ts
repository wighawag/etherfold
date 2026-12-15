import {
	assertListingLimit,
	assertRetained,
	blockAlreadyRecorded,
	blockHashAlreadyRecorded,
	blockNotAboveTip,
	boundedListing,
	decodeFieldValues,
	encodeFieldValues,
	idValues,
	mustGet,
	normalizeBlockHash,
	normalizeEntities,
	pruneBudget,
	pruneRecord,
	resolveRetention,
	retentionEnforcementOf,
	retentionFloor,
	StoreWriterChangedError,
	StoreWriteRefusedError,
	writerToken,
	type BlockPointer,
	type EntityDeclaration,
	type EntityId,
	type EntityIdPrefix,
	type Listing,
	type Mutation,
	type NormalizedEntity,
	type PruneOptions,
	type PruneReport,
	type Retention,
	type RetentionEnforcement,
	type RetentionOptions,
	type RetentionSetting,
	type StateStoreBackend,
	type StateStoreCapabilities,
	type CursorWrite,
	type SeamRecordKey,
	type BlockUpdate,
} from '@etherfold/state-store';
import {indexedDBAccessor, type IndexedDBAccessor, type IndexedDBAccessorOptions} from './accessor.js';
import {committed, openDatabase, request, stepper, walk} from './idb.js';
import {
	above,
	asOfRange,
	BLOCKS,
	CURRENT,
	CURRENT_LOWER_INDEX,
	CURSORS,
	HASH_INDEX,
	KEY_LAYOUT_SINCE,
	listingRange,
	LOWER_INDEX,
	rowKey,
	rowOfVersionKey,
	SCHEMA_VERSION,
	SEAM,
	UPPER_INDEX,
	versionKey,
	VERSIONS,
	WRITER_KEY,
	type BlockRecord,
	type CurrentRecord,
	type VersionRecord,
} from './keys.js';

/** The database a store opens when the host does not name one. */
export const DEFAULT_DATABASE_NAME = 'etherfold-state';

export type IndexedDBStateStoreOptions = RetentionOptions & {
	/**
	 * The IndexedDB database to keep this state in. Defaults to
	 * `etherfold-state`.
	 *
	 * It is the identity of the state, so two stores sharing a name are ONE store
	 * (which is what makes several tabs of one app work) and two UNRELATED
	 * indexers sharing a name would write into each other. An origin running more
	 * than one processor names them apart here.
	 */
	readonly databaseName?: string;
	/**
	 * What the deployment asks this store to keep. Defaults to `unbounded`.
	 *
	 * Validated at construction rather than at the first read it would have
	 * answered wrongly: a window below the finality depth is refused here, naming
	 * both numbers. What is set is what gets REPORTED, because this store enforces
	 * both halves of it: a read outside the window is refused, and `prune` drops
	 * the versions the window no longer covers.
	 */
	readonly retention?: RetentionSetting;
	/**
	 * Refuse to have two transactions open on this database at once.
	 *
	 * **A workaround for someone else's defect, OFF by default, and never decided
	 * here.** This backend does not sniff an engine and will not: the defect is
	 * WebKit's, and a WebKit engine cannot be identified from inside a worker at all
	 * (`navigator.vendor` is `[Exposed=Window]`; `GestureEvent` and friends are DOM
	 * objects a `DedicatedWorkerGlobalScope` does not have). The caller decides. See
	 * `work/notes/findings/webkit-does-not-abort-a-terminated-workers-indexeddb-transaction.md`.
	 *
	 * ## What it changes
	 *
	 * Normally a read returns as soon as its REQUEST succeeds and leaves its
	 * `readonly` transaction to auto-commit behind it, which is what every
	 * IndexedDB wrapper does and is perfectly legal. Two consequences: a read's
	 * transaction is briefly still open under whatever the caller does next, and
	 * two callers can have transactions in flight at once.
	 *
	 * With this set, every read awaits its transaction's COMMIT before returning,
	 * and every operation queues behind the previous one, so this store never has
	 * more than one transaction open.
	 *
	 * ## Why anyone would want that
	 *
	 * On WebKit -- measured on an iPhone 12 running Safari 18.3.1, and on a recent
	 * upstream build -- ending a worker that has a `readwrite` AND a `readonly`
	 * transaction in flight wedges the whole database PERMANENTLY: `open` keeps
	 * succeeding and every transaction after it hangs for ever, in every context,
	 * across a reload and a new tab, with `deleteDatabase` blocked. A worker that
	 * never holds two transactions at once did not reproduce it in 1,000 runs.
	 *
	 * ## What it costs, measured
	 *
	 * A transaction-commit round trip is the same order of magnitude as a small read
	 * itself, so a single-request read costs a THIRD to nearly DOUBLE what it did
	 * (`packages/browser/spikes/commitWaitCost.spec.ts`, 8 paired repeats):
	 * `getCurrent` x1.37 chromium / x1.84 firefox / x1.37 webkit, `getAsOf` x1.48 /
	 * x1.88 / x1.33, and a fold under concurrent read load x1.11 / x1.21 / x1.11. A
	 * `listCurrent` barely moves (x1.03 to x1.16) because its many requests share
	 * one transaction, which is the shape of the whole cost: it is charged per
	 * TRANSACTION, so it taxes patterns made of many small reads.
	 *
	 * It buys nothing at all on Chromium or Firefox, which do not have the defect.
	 * That asymmetry is why this is not simply on for everybody.
	 *
	 * ## How a caller decides
	 *
	 * In the TAB, where detection works and where the app already constructs its
	 * worker. `navigator.vendor === 'Apple Computer, Inc.'` and `'GestureEvent' in
	 * window` both identify WebKit there, and both were checked on an iPhone against
	 * Safari, Chrome for iOS and Firefox for iOS -- all three are WebKit and all
	 * three are caught, which a test for "Safari" would not manage reliably. Pass the
	 * answer down to the worker and set this from it.
	 */
	readonly oneTransactionAtATime?: boolean;
	/**
	 * The IndexedDB implementation to open the database through. Defaults to the
	 * global one.
	 *
	 * For a test running under `fake-indexeddb`, or a host that has its own
	 * factory. It is not a way to make this store work off a browser: the point of
	 * this backend is the engine underneath it.
	 */
	readonly indexedDB?: IDBFactory;
};

/**
 * Entity state as versioned rows in IndexedDB: the browser backend.
 *
 * Every version of every entity carries `lower` (valid from, inclusive) and
 * `upper` (valid until, exclusive): the live one as a row of `current` with its
 * `lower`, a closed one as a record of `versions` with both (`keys.ts`), the same
 * ranges `@etherfold/state-store-sqlite` keeps as columns, so "the state at block
 * N" is a key range rather than a replay and a reorg is two range scans rather
 * than an undo log. The declaration is `{name, id, fields}` and the store owns
 * everything else.
 *
 * ## Why IndexedDB, and what would change the answer
 *
 * Measured, not preferred: on the real workload (the launched stratagems game on
 * Base) IndexedDB beat wasm SQLite on writes by 1.6x to 6.9x and on reads by 4x
 * to 14x, on every engine that can run both, and WebKit cannot run the SQLite
 * route at all. The four things that would have to be true at once for the
 * answer to change, and the five things that would overturn it, are in
 * **ADR-0024**, from `work/notes/findings/sqlite-in-the-browser.md`.
 *
 * What this is NOT is a speed-up over the whole-state blob it replaced
 * (`keepStateOnIndexedDB`, deleted with the free-form path by ADR-0037), which
 * was the FASTEST writer at today's sizes (2.0 ms/block on Chromium against 45.6
 * for row-level writes at 4,072 live rows).
 * What row-level writes buy is history, reorg revert, a cold start that reads
 * only what it needs, and a write cost proportional to what CHANGED rather than
 * to total state. Sold as a speed-up, the first benchmark contradicts it.
 *
 * ## Two rules this implementation lives by
 *
 * **One block is one transaction**, so a block applies whole or not at all, and
 * two tabs writing the same database serialise instead of interleaving.
 *
 * **Inside a transaction, await only IndexedDB.** A promise resolved from an
 * IndexedDB event continues in the same microtask checkpoint and the transaction
 * is still active; anything else lets it auto-commit under code that thinks it
 * still owns it. See `idb.ts`.
 *
 * Those two rules are also the whole of why this backend can enforce a SINGLE
 * WRITER exactly rather than best-effort: the writer token is read and checked
 * in the same serialisable `readwrite` transaction that performs the write, so
 * there is no window between the check and the write for a second tab to land
 * in. See `writer.ts` at the seam and ADR-0075.
 */
export class IndexedDBStateStore implements StateStoreBackend {
	readonly databaseName: string;
	private readonly entities: ReadonlyMap<string, NormalizedEntity>;
	private readonly provided: Retention;
	private readonly finalityDepth: number | undefined;
	private readonly factory: IDBFactory | undefined;
	private connection: Promise<IDBDatabase> | undefined;
	/** See `oneTransactionAtATime`. */
	private readonly oneAtATime: boolean;
	/**
	 * This writer's claim on the database, minted by its first mutation and never
	 * re-minted: a writer that lost the store stays refused, because silently
	 * re-claiming would let two writers take it in turns and corrupt exactly the
	 * state this guard exists to protect.
	 */
	private token: string | undefined;
	/**
	 * Whether a transaction CARRYING the claim has committed.
	 *
	 * Separate from the token because a transaction can abort for reasons of its
	 * own -- a duplicate height is the ordinary one -- and it takes the claim down
	 * with it. Until one commits, this writer has not written, so its next
	 * mutation claims again; after one does, the check is all that stands between
	 * it and a rival. The SQL backend keeps the same two fields for the same
	 * reason, so the two answer identically.
	 */
	private claimed = false;

	constructor(declarations: Iterable<EntityDeclaration>, options: IndexedDBStateStoreOptions = {}) {
		this.entities = normalizeEntities(declarations);
		// resolved at CONSTRUCTION: a retention below the finality floor is a
		// configuration error, and it should land where it was configured rather
		// than on the first read that would have been served wrongly.
		this.provided = resolveRetention(options.retention, options);
		this.finalityDepth = options.finalityDepth;
		this.databaseName = options.databaseName ?? DEFAULT_DATABASE_NAME;
		this.factory = options.indexedDB;
		this.oneAtATime = options.oneTransactionAtATime ?? false;
	}

	get declarations(): ReadonlyMap<string, NormalizedEntity> {
		return this.entities;
	}

	/**
	 * What was configured, because this store enforces all of it.
	 *
	 * `unbounded` by default. A window is reported as a window: reads outside it
	 * are refused by `getAsOf` / `listAsOf` at all times, and `prune` drops the
	 * versions it no longer covers. `revert-only` refuses every historical read
	 * while `revertTo` keeps working.
	 *
	 * Readable before `migrate`, and before the database is even opened, which is
	 * the point of a capability report: a caller learns what history it can have
	 * at startup rather than from a wrong answer later.
	 */
	get capabilities(): StateStoreCapabilities {
		return {retention: this.provided, asOf: this.provided.kind !== 'revert-only', singleWriter: true};
	}

	/**
	 * Open the database, creating the object stores and indexes the first time.
	 *
	 * Idempotent and safe on every boot: the schema is FIXED (see `keys.ts`), so
	 * declaring another entity is not a migration here and cannot be blocked by a
	 * second open tab.
	 */
	async migrate(): Promise<void> {
		await this.database();
	}

	/**
	 * Read the writer token and either CLAIM the database or check this writer
	 * still holds it -- inside the caller's transaction, before it writes.
	 *
	 * This is the whole mechanism, and it is short because the substrate does the
	 * hard part: a `readwrite` transaction serialises across tabs, so this check
	 * and the writes that follow it are one indivisible unit and a rival's claim
	 * is either wholly before it (we are refused) or wholly after it (it is
	 * refused). There is no window, so there is no timing assumption.
	 *
	 * The first mutation through a handle claims UNCONDITIONALLY, taking the store
	 * from whoever held it. That is what makes a crashed writer harmless: there is
	 * no lease to expire, nothing to clear by hand, and the next writer waits for
	 * nothing. The loser finds out at its next mutation, which is the point.
	 */
	private async claimOrCheck(tx: IDBTransaction, settled: Promise<void>, operation: string): Promise<void> {
		const claimed = this.claimed;
		const held = claimed ? ((await request(tx.objectStore(SEAM).get(WRITER_KEY))) as string | undefined) : undefined;
		this.claimOrCheckWith(tx, settled, claimed, held, operation);
	}

	/**
	 * `claimOrCheck` over a token the caller has ALREADY read in this transaction
	 * (`held`, read only when `claimed` said a claim had committed), so a write path
	 * that batches its reads (`applyBlock`) claims and checks in the same round trip
	 * as the rest.
	 */
	private claimOrCheckWith(
		tx: IDBTransaction,
		settled: Promise<void>,
		claimed: boolean,
		held: string | undefined,
		operation: string,
	): void {
		if (!claimed) {
			this.token ??= writerToken();
			tx.objectStore(SEAM).put(this.token, WRITER_KEY);
			// only a COMMITTED claim is a claim; the rejection is swallowed because
			// the caller is being told what happened in better words already.
			settled.then(
				() => (this.claimed = true),
				() => undefined,
			);
			return;
		}
		if (held !== this.token) throw abort(tx, settled, new StoreWriterChangedError(operation));
	}

	/**
	 * Close the connection.
	 *
	 * Not part of the seam, and needed anyway: a browser cannot delete a database
	 * while a connection is open, and a test that leaves one open blocks the next
	 * one. The store reopens on the next call.
	 */
	async close(): Promise<void> {
		const connection = this.connection;
		this.connection = undefined;
		if (connection) (await connection).close();
	}

	/**
	 * Apply one block: the block record plus every mutation, as ONE transaction.
	 *
	 * Every mutation is resolved against the declarations BEFORE the transaction
	 * is opened, so a mutation naming an entity that was never declared leaves the
	 * store exactly as it found it and leaves the block's height free.
	 *
	 * Re-applying a height, or a second hash claiming one, is refused rather than
	 * written: two versions of one business key open at once is a state every
	 * later read would have to pick between. A reorged height is REVERTED and then
	 * re-applied.
	 *
	 * So is a height that is not ABOVE the recorded tip, which is the same rule one
	 * step wider: the caller reverts to the fork before it applies the branch that
	 * replaces it, so every apply lands above what the store holds, and an offer at
	 * or below the tip is a writer working from a position this store has passed --
	 * a backgrounded tab resuming on a stale cursor is the ordinary way to get one.
	 * The tip is read from the BLOCKS store inside this same transaction, which is
	 * what makes it a genuine compare-and-swap: another tab's revert cannot lower it
	 * between the read and the write, because a `readwrite` transaction serialises
	 * across connections. An EMPTY store has no tip and admits any height.
	 *
	 * Two mutations of ONE business key in one block resolve to the last of them,
	 * because a version is keyed by `(id, lower)` and a block opens at most one
	 * version per key here. The SQL backend keeps both (its version identity is a
	 * surrogate row id) and the extra one is a zero-width version no read can ever
	 * return, so the two backends answer identically; they differ only in what they
	 * store. `MutationContext` coalesces per business key anyway, so this is only
	 * reachable by calling `applyBlock` directly.
	 *
	 * The optional `cursor` is written inside that same transaction, which is the
	 * point of the cursor living behind the seam at all: the block and the record
	 * of having reached it commit together or neither does. See `cursor.ts`.
	 */
	async applyBlock(block: BlockPointer, mutations: readonly Mutation[] = [], cursor?: CursorWrite): Promise<void> {
		await this.applyInOneTransaction([{block, mutations}], cursor, 'applyBlock');
	}

	/**
	 * Apply several blocks as ONE transaction, the cursor riding the last: what a
	 * fold catching up hands over (`applyEventStream` in
	 * `@etherfold/processor-entities` feature-detects it), so a range of blocks
	 * costs two round trips and one commit instead of two and one per block.
	 *
	 * Each block is judged exactly as `applyBlock` judges it (its height and hash
	 * not recorded, above the tip and above the block before it in this call), and
	 * a refusal of ANY of them refuses the whole call with the store untouched.
	 * The blocks must ASCEND, refused before any I/O, as the SQL backend's
	 * `applyBlocks` refuses them.
	 */
	async applyBlocksAtomically(updates: readonly BlockUpdate[], cursor?: CursorWrite): Promise<void> {
		for (let index = 1; index < updates.length; index++) {
			const [previous, next] = [updates[index - 1].block.number, updates[index].block.number];
			if (next <= previous) {
				throw new Error(
					`the blocks handed to \`applyBlocksAtomically\` must ASCEND: block ${next} follows block ${previous}. A ` +
						`store's blocks only ever move forward, so applying them together can only mean what applying them ` +
						`one at a time means if the sequence is in the order they happened.`,
				);
			}
		}
		if (updates.length === 0) {
			if (cursor) await this.writeCursor(cursor.key, cursor.value);
			return;
		}
		await this.applyInOneTransaction(updates, cursor, 'applyBlocksAtomically');
	}

	/**
	 * The one write path of both verbs above: every block's checks and every live
	 * row the blocks touch read in ONE round trip, then every write.
	 */
	private async applyInOneTransaction(
		updates: readonly {block: BlockPointer; mutations: readonly Mutation[]}[],
		cursor: CursorWrite | undefined,
		operation: string,
	): Promise<void> {
		const plannedBlocks = updates.map(({block, mutations}) => ({
			block,
			hash: normalizeBlockHash(block.hash),
			planned: mutations.map((mutation) => {
				const entity = mustGet(this.entities, mutation.entity);
				const id = idValues(entity, mutation.id);
				// checked AND encoded before the transaction opens: a semantic field is
				// held in its canonical encoding (ADR-0098) and decoded on the way out.
				const stored = mutation.type === 'upsert' ? encodeFieldValues(entity, mutation.values) : undefined;
				const key = rowKey(entity, mutation.id);
				return {mutation, entity, key, name: keyIdentity(key), id, stored};
			}),
		}));
		// two blocks of ONE call claiming one hash would trip the unique index at
		// commit, as an `AbortError` naming nothing: refused here, in words
		const hashes = new Map<string, number>();
		for (const {block, hash} of plannedBlocks) {
			const other = hashes.get(hash);
			if (other !== undefined) {
				throw new StoreWriteRefusedError(
					`block hash ${hash} is claimed by two blocks of one call, ${other} and ${block.number}: a hash names one block.`,
				);
			}
			hashes.set(hash, block.number);
		}

		const db = await this.database();
		const tx = db.transaction([CURRENT, VERSIONS, BLOCKS, CURSORS, SEAM], 'readwrite');
		const current = tx.objectStore(CURRENT);
		const versions = tx.objectStore(VERSIONS);
		const blocks = tx.objectStore(BLOCKS);
		const settled = committed(tx);

		// EVERY READ IN ONE ROUND TRIP. The writer token, each block's checks and the
		// live row of each key the blocks touch are all issued at once and awaited
		// together, rather than one after the other: requests in a transaction are
		// answered in order without the page in between, so this is one trip from the
		// page to the storage process and back instead of one per read. On a phone a
		// trip is the expensive part of a block (conquest-bootstrap-spikes spike 11 Q6;
		// `packages/browser/spikes/foldWriteCost.spec.ts` counts them). Nothing is
		// written until every answer is in, so the checks below still refuse with the
		// store untouched.
		// one read per business key, however many times the blocks touch it
		const keys = new Map<string, IDBValidKey[]>();
		for (const {planned} of plannedBlocks) for (const {name, key} of planned) if (!keys.has(name)) keys.set(name, key);
		// whether this writer had claimed when it READ the token: a claim committing
		// while this call awaits must not make it compare a token it never read
		const claimedAtRead = this.claimed;
		const [held, checks, tipCursor, previous] = await Promise.all([
			claimedAtRead ? (request(tx.objectStore(SEAM).get(WRITER_KEY)) as Promise<string | undefined>) : undefined,
			Promise.all(
				plannedBlocks.map(({block, hash}) =>
					Promise.all([
						request(blocks.get(block.number)) as Promise<BlockRecord | undefined>,
						request(blocks.index(HASH_INDEX).getKey(hash)),
					]),
				),
			),
			// one cursor, backwards over the primary key: a single key read and no scan
			request(blocks.openCursor(null, 'prev')),
			Promise.all([...keys.values()].map((key) => request(current.get(key)) as Promise<CurrentRecord | undefined>)),
		]);

		// FIRST, so a writer that has lost the store is told THAT rather than whatever
		// the block checks below would have said about a state it no longer has any
		// business writing to. A writer that has not claimed yet claims here.
		this.claimOrCheckWith(tx, settled, claimedAtRead, held, operation);

		const tip = tipCursor ? (tipCursor.key as number) : undefined;
		for (const [index, {block, hash}] of plannedBlocks.entries()) {
			const [recorded, claimed] = checks[index];
			if (recorded) {
				throw abort(tx, settled, blockAlreadyRecorded(block.number));
			}
			if (claimed !== undefined) {
				throw abort(tx, settled, blockHashAlreadyRecorded(hash, claimed as number));
			}
			// AFTER the two above, so the ordinary caller bug -- re-applying a block --
			// keeps the message that names it, and this one answers the case those
			// cannot: a height the tip has passed and nothing ever recorded. The blocks
			// ascend, so only the first can be at or below the tip.
			if (tip !== undefined && block.number <= tip) {
				throw abort(tx, settled, blockNotAboveTip(block.number, tip));
			}
		}

		// the live row of each key AS THE BLOCKS SO FAR LEAVE IT, so a later mutation
		// of one key closes what an earlier one wrote, exactly as reading it back
		// after the earlier write would have
		const live = new Map<string, CurrentRecord | undefined>(
			[...keys.keys()].map((name, index) => [name, previous[index]]),
		);
		for (const {block, hash, planned} of plannedBlocks) {
			for (const {mutation, entity, key, name, id, stored} of planned) {
				const before = live.get(name);
				// close the live version AT this block (the range is half-open, so it is
				// readable as of every block below this one), as a CLOSED version: the live
				// one is kept only in `current` (see `keys.ts`). A version this same block
				// opened is never closed into history: it was live as of no block at all.
				if (before && before.lower !== block.number) {
					versions.put(
						{lower: before.lower, upper: block.number, values: before.values} satisfies VersionRecord,
						versionKey(key, before.lower),
					);
				}
				if (mutation.type === 'upsert') {
					const record: CurrentRecord = {lower: block.number, values: completeRow(entity, id, stored)};
					current.put(record, key);
					live.set(name, record);
				} else if (before) {
					// a delete is ONLY the close: no version is opened, so the entity is
					// absent from this block onward and fully readable as of any earlier one.
					current.delete(key);
					live.set(name, undefined);
				}
			}
			blocks.put({number: block.number, hash, timestamp: block.timestamp} satisfies BlockRecord);
		}
		if (cursor) tx.objectStore(CURSORS).put(cursor.value, cursor.key);
		await settled;
	}

	/**
	 * A READ's transaction, awaited to COMMIT -- but only when
	 * `oneTransactionAtATime` is set.
	 *
	 * The promise has to be MADE at the same moment as the transaction, because
	 * attaching `oncomplete` after the first request has resolved can miss the
	 * event entirely and wait for ever. It is deliberately not made at all when the
	 * option is off: an unobserved rejection would surface as an unhandled one.
	 */
	private commitIfSerialising(tx: IDBTransaction): Promise<void> | undefined {
		return this.oneAtATime ? committed(tx) : undefined;
	}

	/** The opaque string last written under `key`, or `undefined`. See `cursor.ts`. */
	async readCursor(key: string): Promise<string | undefined> {
		const db = await this.database();
		const tx = db.transaction(CURSORS, 'readonly');
		const settled = this.commitIfSerialising(tx);
		const value = (await request(tx.objectStore(CURSORS).get(key))) as string | undefined;
		await settled;
		return value;
	}

	/**
	 * Move a cursor with no block behind it. See `StateStoreBackend.writeCursor`.
	 *
	 * Guarded like every other mutation, and this is the path the guard exists
	 * for most: there is no block record here to refuse a stale writer
	 * incidentally, so this is how a position moves BACKWARDS silently.
	 */
	async writeCursor(key: string, value: string): Promise<void> {
		const db = await this.database();
		const tx = db.transaction([CURSORS, SEAM], 'readwrite');
		const settled = committed(tx);
		await this.claimOrCheck(tx, settled, 'writeCursor');
		tx.objectStore(CURSORS).put(value, key);
		await settled;
	}

	/** Forget it. Deleting a key that is not there is the no-op the contract asks for. */
	async clearCursor(key: string): Promise<void> {
		const db = await this.database();
		const tx = db.transaction([CURSORS, SEAM], 'readwrite');
		const settled = committed(tx);
		await this.claimOrCheck(tx, settled, 'clearCursor');
		tx.objectStore(CURSORS).delete(key);
		await settled;
	}

	/**
	 * The seam's own record under `key`, out of the object store the CALLER cannot
	 * reach. See `records.ts` at the seam and `SEAM` in `keys.ts`.
	 *
	 * A READ, so it opens a `readonly` transaction and never claims: this is what
	 * `openSnapshotAware` calls on every boot, including in a tab that only
	 * renders.
	 */
	async readSeamRecord(key: SeamRecordKey): Promise<string | undefined> {
		const db = await this.database();
		const tx = db.transaction(SEAM, 'readonly');
		const settled = this.commitIfSerialising(tx);
		const value = (await request(tx.objectStore(SEAM).get(key))) as string | undefined;
		await settled;
		return value;
	}

	/** Write one of the seam's records, guarded like every other mutation. */
	async writeSeamRecord(key: SeamRecordKey, value: string): Promise<void> {
		const db = await this.database();
		const tx = db.transaction(SEAM, 'readwrite');
		const settled = committed(tx);
		await this.claimOrCheck(tx, settled, 'writeSeamRecord');
		tx.objectStore(SEAM).put(value, key);
		await settled;
	}

	/**
	 * Forget one of the seam's records. Deleting a key that is not there is the
	 * no-op the contract asks for -- and is how `openForWriting` claims.
	 */
	async clearSeamRecord(key: SeamRecordKey): Promise<void> {
		const db = await this.database();
		const tx = db.transaction(SEAM, 'readwrite');
		const settled = committed(tx);
		await this.claimOrCheck(tx, settled, 'clearSeamRecord');
		tx.objectStore(SEAM).delete(key);
		await settled;
	}

	/** One entity as it stands at the tip: one `get` against the live set. */
	async getCurrent<T = Record<string, unknown>>(entity: string, id: EntityId): Promise<T | undefined> {
		const declaration = mustGet(this.entities, entity);
		const db = await this.database();
		const tx = db.transaction(CURRENT, 'readonly');
		const settled = this.commitIfSerialising(tx);
		const record = (await request(tx.objectStore(CURRENT).get(rowKey(declaration, id)))) as CurrentRecord | undefined;
		await settled;
		return record && (decodeFieldValues(declaration, {...record.values, _lower: record.lower, _upper: null}) as T);
	}

	/**
	 * One entity as of a block number, or a refusal.
	 *
	 * The refusal is the seam's (`assertRetained`) and it comes BEFORE the read: a
	 * historical read this store's declared retention does not cover throws rather
	 * than answering, because an as-of read quietly served from the tip is a
	 * plausible wrong number nothing downstream can tell apart from a true one.
	 *
	 * The read is the live row and one cursor walked BACKWARDS over the CLOSED
	 * versions of this business key that opened at or before the block asked about,
	 * both issued in one round trip. The live row answers when it had opened by
	 * then; otherwise the newest closed version that had opened does, unless it had
	 * already been closed by then.
	 */
	async getAsOf<T = Record<string, unknown>>(entity: string, id: EntityId, at: number): Promise<T | undefined> {
		const declaration = mustGet(this.entities, entity);
		await assertRetained(this.capabilities, at, () => this.tip());
		const db = await this.database();
		const tx = db.transaction([CURRENT, VERSIONS], 'readonly');
		const settled = this.commitIfSerialising(tx);
		const key = rowKey(declaration, id);
		const [live, cursor] = await Promise.all([
			request(tx.objectStore(CURRENT).get(key)) as Promise<CurrentRecord | undefined>,
			request(tx.objectStore(VERSIONS).openCursor(asOfRange(key, at), 'prev')),
		]);
		await settled;
		if (live && live.lower <= at) {
			return decodeFieldValues(declaration, {...live.values, _lower: live.lower, _upper: null}) as T;
		}
		if (!cursor) return undefined;
		const version = cursor.value as VersionRecord;
		if (version.upper !== null && version.upper <= at) return undefined;
		return decodeFieldValues(declaration, {...version.values, _lower: version.lower, _upper: version.upper}) as T;
	}

	/**
	 * The children of an id PREFIX at the tip: one `IDBKeyRange` cursor over the
	 * live set, bounded by the limit.
	 *
	 * The range is `bound([entity, ...prefix], [entity, ...prefix, []])`, which is
	 * every key starting with the prefix and nothing else, so this is an indexed
	 * range scan and never a scan with a filter over it. That is the whole reason
	 * the seam's only set read has this exact shape (ADR-0021), and it is asserted
	 * rather than assumed in `test/listing-access-path.test.ts`.
	 */
	async listCurrent<T = Record<string, unknown>>(
		entity: string,
		prefix: EntityIdPrefix,
		limit: number,
	): Promise<Listing<T>> {
		const declaration = mustGet(this.entities, entity);
		const range = listingRange(declaration, prefix);
		assertListingLimit(declaration, limit);

		const db = await this.database();
		const tx = db.transaction(CURRENT, 'readonly');
		const settled = this.commitIfSerialising(tx);
		const rows: T[] = [];
		// one MORE than the limit, which is how `truncated` is a fact rather than a
		// guess a caller has to make from `rows.length`.
		await walk(tx.objectStore(CURRENT).openCursor(range), (cursor) => {
			const record = cursor.value as CurrentRecord;
			rows.push(decodeFieldValues(declaration, {...record.values, _lower: record.lower, _upper: null}) as T);
			return rows.length > limit ? 'stop' : 'continue';
		});
		await settled;
		return boundedListing(rows, limit);
	}

	/**
	 * The same listing as of a block number: the children that were live THEN.
	 *
	 * The same range over the live rows and over the CLOSED versions at once, merged
	 * by row: both are ordered by the row's key (a version's key is the row's with
	 * the block it opened at after it), so the walk visits each business key once,
	 * in ascending id order, and emits the one of its versions live at the block
	 * asked about, if any, without sorting anything.
	 */
	async listAsOf<T = Record<string, unknown>>(
		entity: string,
		prefix: EntityIdPrefix,
		at: number,
		limit: number,
	): Promise<Listing<T>> {
		const declaration = mustGet(this.entities, entity);
		const range = listingRange(declaration, prefix);
		assertListingLimit(declaration, limit);
		await assertRetained(this.capabilities, at, () => this.tip());

		const db = await this.database();
		const compare = this.keyOrder();
		const tx = db.transaction([CURRENT, VERSIONS], 'readonly');
		const settled = this.commitIfSerialising(tx);
		const rows: T[] = [];
		const lives = stepper(tx.objectStore(CURRENT).openCursor(range));
		const closed = stepper(tx.objectStore(VERSIONS).openCursor(range));
		let [live, version] = await Promise.all([lives.first, closed.first]);
		// one MORE than the limit, which is how `truncated` is a fact rather than a guess
		while ((live || version) && rows.length <= limit) {
			const versionRow = version && rowOfVersionKey(version.key as IDBValidKey[]);
			const row =
				live && versionRow
					? compare(live.key, versionRow) <= 0
						? live.key
						: versionRow
					: (live?.key ?? (versionRow as IDBValidKey[]));
			let answer: Record<string, unknown> | undefined;
			if (live && compare(live.key, row) === 0) {
				const record = live.value as CurrentRecord;
				if (record.lower <= at) answer = {...record.values, _lower: record.lower, _upper: null};
				live = await lives.next(live);
			}
			while (version && compare(rowOfVersionKey(version.key as IDBValidKey[]), row) === 0) {
				const record = version.value as VersionRecord;
				if (!answer && record.lower <= at && record.upper !== null && at < record.upper) {
					answer = {...record.values, _lower: record.lower, _upper: record.upper};
				}
				version = await closed.next(version);
			}
			if (answer) rows.push(decodeFieldValues(declaration, answer) as T);
		}
		await settled;
		return boundedListing(rows, limit);
	}

	/** IndexedDB's own key order, from the factory this store opens through. */
	private keyOrder(): (a: IDBValidKey, b: IDBValidKey) => number {
		const factory = this.factory ?? (globalThis as {indexedDB?: IDBFactory}).indexedDB;
		return (a, b) => factory!.cmp(a, b);
	}

	/**
	 * Roll the state back to `keepUpTo`: the SQL backend's two moves, as two
	 * index range scans.
	 *
	 * Leg A drops what the dead branch OPENED (`lower` above the fork): live rows
	 * in `current` and closed versions in `versions`. Leg B re-opens what it CLOSED
	 * (`upper` above the fork), moving each such version back into `current`, which
	 * is what makes a counter a reorged block incremented go back DOWN, and what
	 * brings back a row a reorged block deleted.
	 *
	 * The order is load-bearing: a version the dead branch closed can only become
	 * live again once the dead branch's own version is gone, or two versions of
	 * one business key would be open at once.
	 *
	 * There is deliberately no undo journal per block. The two indexes already
	 * say exactly which versions are above the fork, so a revert costs what it
	 * touches, and a journal would be a second description of the same fact that
	 * grows with every mutation ever applied.
	 */
	async revertTo(keepUpTo: number): Promise<void> {
		// `CURSORS` is deliberately not in this transaction: how far the CALLER got is
		// not entity state, and the caller moves it when it applies the canonical
		// branch. See `cursor.ts`.
		const db = await this.database();
		const tx = db.transaction([CURRENT, VERSIONS, BLOCKS, SEAM], 'readwrite');
		const current = tx.objectStore(CURRENT);
		const versions = tx.objectStore(VERSIONS);
		const blocks = tx.objectStore(BLOCKS);
		const settled = committed(tx);

		// the destructive path, so the guard matters most here: this is the one that
		// can leave a WRONG state rather than an exception.
		await this.claimOrCheck(tx, settled, 'revertTo');

		// Leg A: what the dead branch OPENED goes, live (in `current`) and closed (in
		// `versions`) alike. Both walks are issued together: one round trip, not two.
		await Promise.all([
			walk(current.index(CURRENT_LOWER_INDEX).openCursor(above(keepUpTo)), (cursor) => {
				cursor.delete();
				return 'continue';
			}),
			walk(versions.index(LOWER_INDEX).openCursor(above(keepUpTo)), (cursor) => {
				cursor.delete();
				return 'continue';
			}),
		]);

		// Leg B: what the dead branch CLOSED is live again, so it moves back from the
		// history into `current` (a live version is kept only there, `keys.ts`).
		await walk(versions.index(UPPER_INDEX).openCursor(above(keepUpTo)), (cursor) => {
			const version = cursor.value as VersionRecord;
			current.put(
				{lower: version.lower, values: version.values} satisfies CurrentRecord,
				rowOfVersionKey(cursor.primaryKey as IDBValidKey[]),
			);
			cursor.delete();
			return 'continue';
		});

		blocks.delete(above(keepUpTo));
		// THE REVERT SEQUENCE, in this same transaction: a query reads it at its start
		// and its end, and a revert it cannot see is an answer read from two branches
		// (ADR-0099, amended 2026-09-30). Every revert counts, one that removed nothing
		// included: counting only real ones would cost a read of what was removed,
		// and a needless retry is all an extra count costs.
		const seam = tx.objectStore(SEAM);
		let sequence: number;
		try {
			sequence = sequenceOf((await request(seam.get(REVERT_SEQUENCE))) as string | undefined);
		} catch (error) {
			// never a revert the sequence did not count: the whole revert is refused
			throw abort(tx, settled, error as Error);
		}
		seam.put(String(sequence + 1), REVERT_SEQUENCE);
		await settled;
	}

	/**
	 * Delete the versions the retention floor puts out of reach, oldest close
	 * first, and report what went.
	 *
	 * The tip, the floor derived from it and the deletion are ONE transaction, so
	 * the floor is never computed against a tip another writer has moved.
	 *
	 * The predicate is the seam's (`retentionFloor`) and the access path is this
	 * backend's: the `upper` index holds exactly the CLOSED versions, ordered by
	 * the block that closed them, because a live version is not in `versions` at
	 * all (it is kept in `current`). So the LIVE version of an entity --
	 * the current state, however old, which is the row a prune written as "drop
	 * what is older than the floor" destroys -- cannot be reached from here at
	 * all, and the pass is a range scan rather than the full scan the spike's
	 * prototype used (6.3 s at 62,553 versions in the finding).
	 *
	 * Oldest first matters when a budget stops the pass: what survives a partial
	 * prune is the newest of the unreachable versions, so the store converges
	 * towards the window from the far end rather than leaving arbitrary holes.
	 *
	 * It never touches the block records. They are three fields each, they are
	 * what makes re-applying a height raise, and dropping them would turn "that
	 * block is outside what I keep" into "there is no such block", which is a
	 * worse answer and, for a consumer that pinned the hash, a wrong one.
	 */
	async prune(options: PruneOptions = {}): Promise<PruneReport> {
		const budget = pruneBudget(options);

		const db = await this.database();
		// BLOCKS is in here so the TIP is read inside the transaction that then
		// deletes against it. It used to be read outside, which made the retention
		// floor a number computed from a tip another writer could have moved between
		// the read and the delete -- the read-then-write that merely LOOKS atomic.
		// Widening the transaction is what closes that, and the writer token is what
		// makes the closure hold across tabs (ADR-0075).
		// SEAM is in here for the guard AND for the `retentionEnforcement` record this
		// pass leaves, so that what was deleted and the claim that a pass ran commit
		// together rather than in two transactions a crash can separate.
		const tx = db.transaction([VERSIONS, BLOCKS, SEAM], 'readwrite');
		const versions = tx.objectStore(VERSIONS);
		const settled = committed(tx);
		// a prune that turns out to delete nothing still claims: pruning is a write
		// path, and whoever prunes is the writer (see the seam's `prune`).
		await this.claimOrCheck(tx, settled, 'prune');

		const tipCursor = await request(tx.objectStore(BLOCKS).openCursor(null, 'prev'));
		const tip = tipCursor ? (tipCursor.key as number) : undefined;
		const floor = tip === undefined ? undefined : retentionFloor(this.provided, tip, this.finalityDepth);
		if (floor === undefined) {
			await settled;
			return {tip, floor: undefined, versionsDeleted: 0, complete: true};
		}

		const record = pruneRecord(floor);
		if (record !== undefined) tx.objectStore(SEAM).put(record, 'retentionEnforcement' satisfies SeamRecordKey);

		let versionsDeleted = 0;
		await walk(versions.index(UPPER_INDEX).openCursor(IDBKeyRange.upperBound(floor)), (cursor) => {
			cursor.delete();
			versionsDeleted++;
			return versionsDeleted >= budget ? 'stop' : 'continue';
		});
		await settled;

		// Without a budget the range was drained, so the pass is complete by
		// construction. With one, whether anything is left is a question only the
		// database can answer, and one bounded probe is cheaper than making the
		// caller guess.
		const complete = versionsDeleted < budget || !(await this.hasPrunableVersions(floor));
		return {tip, floor, versionsDeleted, complete};
	}

	/**
	 * Whether the retention this store reports is enforced against its storage.
	 *
	 * Durable across a reload, which on this backend is the case that matters
	 * most: a tab that pruned yesterday comes back reporting the block it pruned
	 * to, because the record is a row in the same database as the versions rather
	 * than a flag in a closure the reload threw away.
	 *
	 * A READ, so it opens no `readwrite` transaction and never claims: asking
	 * whether a store is being pruned must not take the store away from the tab
	 * that is pruning it.
	 */
	async readRetentionEnforcement(): Promise<RetentionEnforcement> {
		return retentionEnforcementOf(
			this.provided,
			this.finalityDepth,
			await this.tip(),
			await this.readSeamRecord('retentionEnforcement'),
		);
	}

	/**
	 * The block recorded at a height, or `undefined`.
	 *
	 * Not part of the seam: addressing state by hash or by time (and refusing
	 * an address that resolves to nothing) is the read layer above the seam. This
	 * is here so a caller, or a test, can see what was recorded.
	 */
	async getBlock(number: number): Promise<BlockRecord | undefined> {
		const db = await this.database();
		const tx = db.transaction(BLOCKS, 'readonly');
		const settled = this.commitIfSerialising(tx);
		const record = (await request(tx.objectStore(BLOCKS).get(number))) as BlockRecord | undefined;
		await settled;
		return record;
	}

	/**
	 * The live row of one entity AS THIS STORE HOLDS IT: a semantic field in its
	 * canonical encoding (ADR-0098) rather than decoded, and no version columns.
	 *
	 * Not part of the seam, which answers values and never their encoding. This is
	 * here so a test can see the stored form, as `getBlock` lets one see a block.
	 */
	async storedCurrent(entity: string, id: EntityId): Promise<Record<string, unknown> | undefined> {
		const declaration = mustGet(this.entities, entity);
		const db = await this.database();
		const tx = db.transaction(CURRENT, 'readonly');
		const settled = this.commitIfSerialising(tx);
		const record = (await request(tx.objectStore(CURRENT).get(rowKey(declaration, id)))) as CurrentRecord | undefined;
		await settled;
		return record && {...record.values};
	}

	/**
	 * This store's ACCESSOR (ADR-0099), rung 1: the rows of an entity matching a
	 * predicate over its declared fields, ordered, bounded, at the tip or as of a
	 * block, and a page of parents' children, all by SCANNING a key range and
	 * filtering in memory, refused past the rows-examined bound (default 25,000,
	 * `rowsExaminedBound` to configure it per deployment) rather than answered
	 * slower. As of a block it reads the current rows plus the versions closed
	 * since, and that delta counts every entity's changes. See `accessor.ts`.
	 *
	 * The seam the query layer's resolvers read through, beside `StateStore` and
	 * never part of it (a handler still gets no predicate, ADR-0021). As-of reads
	 * keep the retention refusal of every other as-of read here.
	 */
	accessor(options: IndexedDBAccessorOptions = {}): IndexedDBAccessor {
		return indexedDBAccessor(
			{
				entities: this.entities,
				database: () => this.database(),
				commitIfSerialising: (tx) => this.commitIfSerialising(tx),
				assertRetained: (at) => assertRetained(this.capabilities, at, () => this.tip()),
			},
			options,
		);
	}

	/**
	 * The TIP: the highest recorded block, or `undefined` before the first one is
	 * applied.
	 *
	 * Public for the query layer (ADR-0099): an operation pins the tip when it
	 * begins and reads it again when it ends (`QueryContext.tip` in
	 * `@etherfold/graphql`), and a host building that context must not open the
	 * `blocks` object store behind this store's back. Not part of the seam, whose
	 * sync cursor stays opaque (ADR-0027); `accessor()` is not either.
	 *
	 * Read from the database every time rather than cached, and that is the
	 * multi-tab decision showing up in the smallest place: another tab may have
	 * moved the tip since this one last wrote, and a retention window is a
	 * distance from it, so a cached tip would refuse reads that are inside the
	 * window (or answer ones that are not). The retention check only reads it
	 * when a WINDOW is claimed, because `assertRetained` takes it as a thunk.
	 */
	async tip(): Promise<number | undefined> {
		const db = await this.database();
		const tx = db.transaction(BLOCKS, 'readonly');
		const settled = this.commitIfSerialising(tx);
		const cursor = await request(tx.objectStore(BLOCKS).openCursor(null, 'prev'));
		await settled;
		return cursor ? (cursor.key as number) : undefined;
	}

	/**
	 * The block recorded at a height, as `{number, hash, timestamp}`, or `undefined`.
	 * One of the query layer's reads (`QueryReads` in `@etherfold/state-store`): what
	 * names the hash of the block an operation pinned.
	 */
	async blockAt(number: number): Promise<BlockPointer | undefined> {
		const record = await this.getBlock(number);
		return record && {number: record.number, hash: record.hash, timestamp: record.timestamp};
	}

	/**
	 * The recorded block a HASH names, or `undefined` when this store recorded
	 * none: reorged out, a block that carried no log this store records, or one
	 * below a snapshot it started from. The hash is folded to lower case first,
	 * as it is on write (`normalizeBlockHash`, ADR-0015), and read through the
	 * `hash` index the blocks store already keeps unique.
	 */
	async blockOf(hash: string): Promise<BlockPointer | undefined> {
		const normalized = normalizeBlockHash(hash);
		const db = await this.database();
		const tx = db.transaction(BLOCKS, 'readonly');
		const settled = this.commitIfSerialising(tx);
		const record = (await request(tx.objectStore(BLOCKS).index(HASH_INDEX).get(normalized))) as BlockRecord | undefined;
		await settled;
		return record && {number: record.number, hash: record.hash, timestamp: record.timestamp};
	}

	/**
	 * How many times this store has reverted: incremented inside every
	 * `revertTo`'s transaction, and read from the database every time, because a
	 * reader tab reads a store another tab's leader reverts. `0` before the first.
	 */
	async revertSequence(): Promise<number> {
		const db = await this.database();
		const tx = db.transaction(SEAM, 'readonly');
		const settled = this.commitIfSerialising(tx);
		const value = (await request(tx.objectStore(SEAM).get(REVERT_SEQUENCE))) as string | undefined;
		await settled;
		return sequenceOf(value);
	}

	// -- internals -----------------------------------------------------------

	/** Whether any version is still unreachable at `floor`: one bounded probe. */
	private async hasPrunableVersions(floor: number): Promise<boolean> {
		const db = await this.database();
		const tx = db.transaction(VERSIONS, 'readonly');
		const settled = this.commitIfSerialising(tx);
		const cursor = await request(tx.objectStore(VERSIONS).index(UPPER_INDEX).openCursor(IDBKeyRange.upperBound(floor)));
		await settled;
		return cursor !== null;
	}

	/**
	 * The one connection, opened on first use and reused.
	 *
	 * A failed open does not poison the store: the promise is dropped so the next
	 * call tries again, which is what a tab that was denied storage and then
	 * granted it needs.
	 */
	private database(): Promise<IDBDatabase> {
		if (!this.connection) {
			const factory = this.factory ?? (globalThis as {indexedDB?: IDBFactory}).indexedDB;
			if (!factory) {
				return Promise.reject(
					new Error(
						`no IndexedDB in this environment: @etherfold/state-store-indexeddb is the BROWSER backend. On a ` +
							`server use @etherfold/state-store-sqlite, in a test either MemoryStateStore (the seam's reference ` +
							`store) or fake-indexeddb, or pass your own factory as \`indexedDB\`.`,
					),
				);
			}
			this.connection = openDatabase(this.databaseName, SCHEMA_VERSION, upgrade, factory).catch((error) => {
				this.connection = undefined;
				throw error;
			});
		}
		return this.connection;
	}
}

/**
 * Bring the database to the declared shape, whatever version it was at.
 *
 * A database written with a layout this code cannot read (below
 * `KEY_LAYOUT_SINCE`: id columns as string keys, or the live version duplicated
 * into `versions`) is DISCARDED first: every object store is deleted, so the
 * state, its history, the block records, the cursors and the writer claim all
 * go, and the database comes back EMPTY in the current layout for the state to
 * be refolded. It is never migrated row by row and never read in the old shape.
 * That is a choice for a state that is DERIVED: a discarded one is refolded,
 * from the stream cache where the app keeps one (a separate database, untouched
 * here) and from the chain otherwise (`keys.ts`, `SCHEMA_VERSION`). It is the
 * whole of the upgrade path between layouts.
 *
 * A tab still open on an OLDER version of this package holds its connection
 * through the upgrade, so the new version's open is BLOCKED until that tab
 * closes or reloads (`openDatabase` refuses naming the cause).
 *
 * Then it CONVERGES rather than stepping: every creation is `contains`-guarded,
 * so this one function handles any `oldVersion` and a new object store needs no
 * per-step branch and no version arithmetic.
 *
 * The version is this PACKAGE's and never a processor's: the object stores do
 * not depend on the declarations (`keys.ts` says why), so a processor gaining an
 * entity never needs an upgrade transaction that an open tab could block.
 */
function upgrade(db: IDBDatabase, _transaction: IDBTransaction, oldVersion: number): void {
	if (oldVersion > 0 && oldVersion < KEY_LAYOUT_SINCE) {
		for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name);
	}
	if (!db.objectStoreNames.contains(SEAM)) db.createObjectStore(SEAM);
	if (!db.objectStoreNames.contains(CURSORS)) db.createObjectStore(CURSORS);
	if (!db.objectStoreNames.contains(CURRENT)) {
		db.createObjectStore(CURRENT).createIndex(CURRENT_LOWER_INDEX, 'lower');
	}
	if (!db.objectStoreNames.contains(VERSIONS)) {
		const versions = db.createObjectStore(VERSIONS);
		versions.createIndex(LOWER_INDEX, 'lower');
		versions.createIndex(UPPER_INDEX, 'upper');
	}
	if (!db.objectStoreNames.contains(BLOCKS)) {
		const blocks = db.createObjectStore(BLOCKS, {keyPath: 'number'});
		blocks.createIndex(HASH_INDEX, 'hash', {unique: true});
	}
}

/**
 * One string per distinct IndexedDB KEY, built from the key itself (its UTF-8 id
 * bytes) rather than from the id strings, so two ids IndexedDB stores under one
 * key (strings differing only in lone surrogates encode alike) are one row here too.
 */
function keyIdentity(key: readonly IDBValidKey[]): string {
	// one char per byte: cheap, and two keys are the same string exactly when IndexedDB
	// compares them equal ('/' cannot be confused, since every part is length-prefixed)
	return key
		.map((part) => {
			const text = part instanceof Uint8Array ? String.fromCharCode(...part) : String(part);
			return `${text.length}:${text}`;
		})
		.join('/');
}

/** The seam record the revert sequence is kept under (`SeamRecordKey`, `@etherfold/state-store`). */
const REVERT_SEQUENCE = 'revertSequence' satisfies SeamRecordKey;

/** A stored revert sequence as a number: absent is `0`. */
function sequenceOf(value: string | undefined): number {
	const parsed = value === undefined ? 0 : Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) {
		throw new Error(`the revert sequence this store recorded is not a count: ${JSON.stringify(value)}`);
	}
	return parsed;
}

/**
 * A version is a COMPLETE row: the id columns, plus every declared field, with
 * the ones the mutation did not list written as NULL rather than carried
 * forward. A store that carried them forward would be keeping deltas while
 * claiming to keep versions.
 */
function completeRow(
	entity: NormalizedEntity,
	id: readonly string[],
	values: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const row: Record<string, unknown> = {};
	entity.id.forEach((column, index) => (row[column] = id[index]));
	for (const field of Object.keys(entity.fields)) {
		row[field] = values?.[field] ?? null;
	}
	return row;
}

/**
 * Abort the transaction and return the error to throw.
 *
 * The rejection of the transaction promise is swallowed deliberately: the caller
 * is about to be told what happened in better words than `AbortError`, and an
 * unobserved rejection would surface as an unhandled one.
 *
 * A caller may hand over a MESSAGE (the refusals that are caller bugs) or a
 * built ERROR (`StoreWriterChangedError`, which is a lost race and has to be
 * distinguishable by type). Aborting is what makes both of them leave the store
 * byte-identical.
 */
function abort(tx: IDBTransaction, settled: Promise<void>, reason: string | Error): Error {
	settled.catch(() => undefined);
	tx.abort();
	return typeof reason === 'string' ? new Error(reason) : reason;
}
