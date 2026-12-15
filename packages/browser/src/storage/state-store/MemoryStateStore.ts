import {rowsAccessor, type Accessor} from '@etherfold/accessor';
import {
	assertRetained,
	encodeSnapshot,
	MemoryStateStore,
	openSnapshotAware,
	type BlockPointer,
	type CursorWrite,
	type EntityDeclaration,
	type Mutation,
	type RetentionSetting,
	type SnapshotAwareStateStore,
	type StateStoreBackend,
} from '@etherfold/state-store';
import {createStore, del, get, set, type UseStore} from 'idb-keyval';
import {logs} from 'named-logs';

const namedLogger = logs('@etherfold/browser');

/**
 * The label a saved snapshot carries and is installed under. It names no fold on
 * purpose: which fold computed the rows is in the CURSOR the snapshot carries (its
 * context names the processor), and the indexer compares that on load and discards
 * the state when it is another fold's, exactly as it does for a store on disk.
 */
const SNAPSHOT_LABEL = 'etherfold-browser-memory-snapshot';
const SNAPSHOT_KEY = 'latest';

export type MemoryStateStoreOptions = {
	/**
	 * What the store keeps of superseded versions. Defaults to a window of 64
	 * blocks (`{blocks: 64}`, or the finality depth when that is larger): enough for a reader that pins its reads to a recent
	 * block (a query by `block: {hash}`) and for a reorg within it, and pruned by the
	 * host past it, so memory does not grow with the game.
	 */
	readonly retention?: RetentionSetting;
	/**
	 * The finality depth: set it to the stream's (`config.stream.finality`). It is
	 * the floor of the store's retention, and how far behind the store's tip a
	 * snapshot is cut, so no reorg the indexer can still see reaches below a saved
	 * snapshot (a revert below one is refused, `RevertBeyondSnapshotError`). Absent,
	 * it is 0: right for a chain that cannot reorg (one running in the tab), wrong
	 * for any other.
	 */
	readonly finalityDepth?: number;
	/**
	 * SAVE A SNAPSHOT of the state to IndexedDB, so a reload restores it and
	 * re-folds only what came after, instead of re-folding the whole stored stream.
	 * Off when absent: the state is then rebuilt from the stream on every load.
	 */
	readonly snapshots?: {
		/** The IndexedDB database the snapshot is kept in: name it per world and per generation, as a store on disk is. */
		readonly databaseName: string;
		/**
		 * Save when the state has moved this many BLOCKS past the last save. Defaults
		 * to 100. A save runs behind the fold (one at a time, never awaited by it), so
		 * what this sets is how much a reload re-folds against how often the page
		 * pays for writing the state out.
		 */
		readonly everyBlocks?: number;
	};
};

/** A memory store, the query layer's reads (so GraphQL answers from it), and the verb that saves its snapshot now. */
export type BrowserMemoryStateStore = StateStoreBackend & {
	/** The accessor the query layer reads through (ADR-0099): a scan of the rows in memory, with no rows-examined bound. */
	accessor(): Accessor;
	/**
	 * Save a snapshot now (when `snapshots` is configured), as of the newest block
	 * that is `finalityDepth` behind the tip, and resolve once it is written. For a
	 * save point the app knows of (a turn ended, the tab is being hidden). Resolves
	 * at once when there is nothing new to save.
	 */
	saveSnapshot(): Promise<void>;
};

/**
 * KEEP THE FOLD'S STATE IN MEMORY, optionally saved now and then to IndexedDB.
 *
 * For an app whose state does not have to outlive the tab on its own: an offline
 * world whose chain runs in the tab keeps the stream on disk
 * (`keepStreamOnIndexedDB`), so a reload re-folds the stream rather than the chain,
 * and the state can live in `MemoryStateStore`, which costs a fold a fraction of
 * what IndexedDB does (`docs/spikes/what-the-fold-costs-to-write-on-a-phone/`:
 * 15.5 ms a heavy conquest cycle on a Pixel 8a against 103). The price moves to
 * the reload, which re-folds every block the world has played.
 *
 * `snapshots` bounds that price. Every `everyBlocks`, the state as of the newest
 * recorded block at least `finalityDepth` behind the tip is cut synchronously
 * (the rows and the cursor written with that block, one consistent pair), encoded
 * as a snapshot document and written to IndexedDB behind the fold. On the next
 * load the snapshot is installed first (`openSnapshotAware`, so the store reports
 * its floor and refuses a revert below it), and the indexer re-folds the stream
 * from the snapshot's block on. A snapshot computed by another fold is discarded by
 * the indexer when it compares the cursor's context, and the state is rebuilt from
 * the stream, as for a store on disk; a save cut from a branch that a revert then
 * took back is not written.
 *
 * What a memory store gives up: it is one tab's. A reader in another tab cannot
 * open it.
 */
export async function createMemoryStateStore(
	declarations: readonly EntityDeclaration[],
	options: MemoryStateStoreOptions = {},
): Promise<BrowserMemoryStateStore> {
	const memory = new MemoryStateStore(declarations, {
		retention: options.retention ?? {blocks: Math.max(64, options.finalityDepth ?? 0)},
		finalityDepth: options.finalityDepth ?? (options.retention === undefined ? 0 : undefined),
	});
	const aware = await openSnapshotAware(memory);
	const snapshots = options.snapshots;
	const keyval: UseStore | undefined = snapshots && createStore(snapshots.databaseName, 'snapshot');
	const everyBlocks = snapshots?.everyBlocks ?? 100;
	const finality = options.finalityDepth ?? 0;

	/**
	 * Each recently applied block, with the cursor written with it: a snapshot is cut
	 * at one of these. EVERY applied block is here, a block written with no cursor
	 * too, so the cut is the highest block the store recorded at or below the cut
	 * height and no version a prune may drop can lie between the two.
	 */
	const written = new Map<number, {block: BlockPointer; cursor?: CursorWrite}>();
	let tip: number | undefined;
	/** The block the last snapshot written (or installed) was cut at. */
	let savedAt: number | undefined;
	/** Where `everyBlocks` counts from: the last save; before one, the block below the first one applied. */
	let countFrom: number | undefined;
	let firstApplied: number | undefined;
	/** Moves on every revert, so a save cut before one can tell it is no longer true. */
	let revertEpoch = 0;
	/** The save in flight (automatic or asked for): saves run one after another, never two at once. */
	let saving: Promise<void> | undefined;
	let restoring: Promise<void> | undefined;

	/**
	 * The newest recorded block a snapshot may be cut at: `finality` behind the
	 * store's TIP (its highest recorded block, which is at or below the chain's head,
	 * so the cut is never nearer the head than the finality depth).
	 */
	function cutPoint(): number | undefined {
		if (tip === undefined) return undefined;
		let best: number | undefined;
		for (const number of written.keys()) {
			if (number <= tip - finality && (best === undefined || number > best)) best = number;
		}
		return best;
	}

	/** Forget what can no longer be a cut point: everything below the current one. */
	function forgetOld(): void {
		const cut = cutPoint();
		if (cut === undefined) return;
		for (const number of written.keys()) if (number < cut) written.delete(number);
	}

	async function save(): Promise<void> {
		if (!keyval) return;
		const cut = cutPoint();
		if (cut === undefined || cut === savedAt) return;
		const {block, cursor} = written.get(cut)!;
		// a block applied without a cursor has no restart point to save with it
		if (!cursor) return;
		// THE CUT, synchronous: the rows and the cursor of one block, between two writes
		const rows: Mutation[] = memory.liveRowsAsOf(cut);
		const epoch = revertEpoch;
		const document = encodeSnapshot(
			{processor: SNAPSHOT_LABEL, savedAt: new Date().toISOString(), takenAt: block, floor: block.number, cursor},
			declarations,
			[{block, mutations: rows}],
		);
		const bytes = new Uint8Array(await new Response(document).arrayBuffer());
		// a revert since the cut may have taken that block back: do not write a branch
		// the chain abandoned, the next save will cut the canonical one
		if (epoch !== revertEpoch) return;
		await set(SNAPSHOT_KEY, {takenAt: block, document: bytes}, keyval);
		if (epoch !== revertEpoch) {
			// ...and one that landed WHILE it was written: take the write back, so a load
			// re-folds the stream rather than installing an abandoned branch
			savedAt = undefined;
			await del(SNAPSHOT_KEY, keyval);
			return;
		}
		savedAt = cut;
		countFrom = cut;
	}

	function saveSoon(): void {
		if (!keyval || saving) return;
		const cut = cutPoint();
		if (cut === undefined) return;
		if (cut - (countFrom ?? firstApplied! - 1) < everyBlocks) return;
		// behind the fold: its failure is logged (by `queueSave`), never thrown at a block
		queueSave().catch(() => undefined);
	}

	/** Delete the saved snapshot, after any save in flight; a failure is logged, never thrown. */
	function forget(): Promise<void> {
		const store = keyval;
		if (!store) return Promise.resolve();
		const run: Promise<void> = (saving ?? Promise.resolve())
			.then(() => del(SNAPSHOT_KEY, store))
			.catch((error) => namedLogger.error(`the in-memory state's saved snapshot could not be deleted`, error))
			.finally(() => {
				if (saving === run) saving = undefined;
			});
		saving = run;
		return run;
	}

	/** Run a save after any in flight; the answer rejects if THIS save failed. */
	function queueSave(): Promise<void> {
		const attempt = (saving ?? Promise.resolve()).then(save);
		const settled: Promise<void> = attempt
			.catch((error) => namedLogger.error(`the in-memory state's snapshot could not be saved`, error))
			.finally(() => {
				if (saving === settled) saving = undefined;
			});
		saving = settled;
		return attempt;
	}

	async function restore(): Promise<void> {
		if (!keyval) return;
		try {
			const saved = (await get(SNAPSHOT_KEY, keyval)) as {takenAt: BlockPointer; document: Uint8Array} | undefined;
			if (!saved) return;
			await aware.bootstrap(saved.document, {processor: SNAPSHOT_LABEL});
			tip = saved.takenAt.number;
			savedAt = saved.takenAt.number;
			countFrom = saved.takenAt.number;
		} catch (error) {
			// an unreadable snapshot (or storage that is not there) costs a re-fold from
			// the stream, never a wrong state, and is dropped so the next load does not
			// try it again
			namedLogger.warn(`the saved snapshot of the in-memory state could not be installed; re-folding instead`, error);
			await aware.revertTo(-1);
			await forget();
			tip = undefined;
			savedAt = undefined;
			countFrom = undefined;
		}
	}

	let accessor: Accessor | undefined;
	const overrides: Partial<Record<PropertyKey, unknown>> = {
		// THE QUERY LAYER'S ACCESSOR, composed here because the reference store cannot
		// depend on `@etherfold/accessor`: a scan of its rows, refusing an as-of read
		// below what the store answers (its retention, narrowed to a restored
		// snapshot's floor by `openSnapshotAware`)
		accessor(): Accessor {
			accessor ??= rowsAccessor({
				entities: memory.declarations,
				rows: (entity, at) => memory.storedRowsAsOf(entity.name, at),
				assertRetained: (at) => assertRetained(aware.capabilities, at, () => memory.tip()),
			});
			return accessor;
		},
		async migrate(): Promise<void> {
			await aware.migrate();
			// ONE restore, however many callers migrate at once: every one of them waits
			// for it, so none reads a cursor the install has not written yet
			restoring ??= restore();
			await restoring;
		},
		async applyBlock(block: BlockPointer, mutations?: readonly Mutation[], cursor?: CursorWrite): Promise<void> {
			await aware.applyBlock(block, mutations, cursor);
			if (tip === undefined || block.number > tip) tip = block.number;
			firstApplied ??= block.number;
			written.set(block.number, {block, cursor});
			forgetOld();
			saveSoon();
		},
		async revertTo(keepUpTo: number): Promise<void> {
			// BEFORE the revert, so a save cutting while it runs knows its cut is stale
			revertEpoch++;
			await aware.revertTo(keepUpTo);
			for (const number of written.keys()) if (number > keepUpTo) written.delete(number);
			tip = await memory.tip();
			if (firstApplied !== undefined && firstApplied > keepUpTo) firstApplied = undefined;
			if (countFrom !== undefined && countFrom > keepUpTo) countFrom = undefined;
			if (savedAt !== undefined && savedAt > keepUpTo) {
				// the saved snapshot is of a branch this revert took back: a load must not
				// install it (with no snapshot it re-folds the stream instead). Ordered with
				// the saves, and a storage failure is logged, never thrown at the revert.
				savedAt = undefined;
				await forget();
			}
		},
		saveSnapshot(): Promise<void> {
			return queueSave();
		},
	};
	return new Proxy(aware as SnapshotAwareStateStore, {
		get(target, property) {
			if (Object.hasOwn(overrides, property)) return overrides[property];
			const value = Reflect.get(target, property) as unknown;
			return typeof value === 'function' ? value.bind(target) : value;
		},
		has(target, property) {
			return Object.hasOwn(overrides, property) || Reflect.has(target, property);
		},
	}) as unknown as BrowserMemoryStateStore;
}
