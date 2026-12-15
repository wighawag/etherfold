import type {Abi, LogEvent} from '@etherfold/core';
import {
	createMutationContext,
	entityKey,
	idValues,
	mustGet,
	normalizeEntities,
	type EntityId,
	type EntityIdPrefix,
	type Listing,
	type MutationContextBase,
	type NormalizedEntity,
	type StagedBlock,
} from '@etherfold/state-store';
import {runHandlers} from './apply.js';
import type {EntityProcessor} from './types.js';

/**
 * What an optimistic overlay reads UNDER itself: the indexed state at its tip, by
 * id and by prefix. A `StateStore` is one; so are a port's reads
 * (`IndexerPort.reads` in `@etherfold/browser`), which is what a tab holds.
 */
export type OptimisticReads = {
	getCurrent(entity: string, id: EntityId): Promise<Record<string, unknown> | undefined>;
	listCurrent(entity: string, prefix: EntityIdPrefix, limit: number): Promise<Listing<Record<string, unknown>>>;
};

/** One row the overlay holds: its value as the overlay answers it, `undefined` for a row it deleted. */
export type OptimisticRow = {
	readonly entity: string;
	readonly id: Record<string, string>;
	readonly row: Record<string, unknown> | undefined;
};

/** A row the overlay held that the indexed state, once caught up, answered differently. */
export type OptimisticMismatch = {
	readonly entity: string;
	readonly id: Record<string, string>;
	readonly optimistic: Record<string, unknown> | undefined;
	readonly indexed: Record<string, unknown> | undefined;
};

/** What `reconcile` found. */
export type OptimisticReconciliation = {
	/** The indexed position it was reconciled against. */
	readonly indexedThrough: number;
	/**
	 * Every block the overlay folded is at or below `indexedThrough`, so the overlay
	 * is now EMPTY and every read falls through to the indexed state.
	 */
	readonly settled: boolean;
	/**
	 * When settled: each row the overlay held that the indexed state answers
	 * differently. Empty is the overlay having predicted the fold exactly. Not
	 * empty means something else moved those rows too (a transaction the tab did
	 * not send, a reorg) or the events folded were not the ones indexed; the indexed
	 * answer is what reads return either way.
	 */
	readonly mismatches: readonly OptimisticMismatch[];
};

/** A tab's own transactions, folded before the indexer has them. See `createOptimisticFold`. */
export type OptimisticFold<ABI extends Abi> = {
	/**
	 * Run the processor's handlers over these events ON TOP of everything folded
	 * optimistically so far, and answer the rows they touched.
	 *
	 * Events at or below the indexed position this overlay was last reconciled to
	 * are skipped (the indexed state has them), and so is an event already folded
	 * (same block, transaction and log index), so folding a receipt twice is harmless.
	 * Handlers run in chain order whatever order receipts arrive in. A handler that
	 * throws rejects the call and leaves the overlay as it was before it.
	 */
	fold(events: readonly LogEvent<ABI>[]): Promise<OptimisticRow[]>;
	/** The row as the overlay answers it, falling through to the indexed state. */
	getCurrent<T = Record<string, unknown>>(entity: string, id: EntityId): Promise<T | undefined>;
	/** The bounded listing (ADR-0021), with the overlay merged into the indexed one. */
	listCurrent<T = Record<string, unknown>>(entity: string, prefix: EntityIdPrefix, limit: number): Promise<Listing<T>>;
	/** Every row the overlay holds, which is what a view re-renders when it folds. */
	touched(): OptimisticRow[];
	/** The highest block folded optimistically and not yet indexed, or `undefined`. */
	readonly through: number | undefined;
	/**
	 * The indexer has applied every block up to `indexedThrough` (what a
	 * `applied` state-moved notification names): drop what it now holds.
	 *
	 * When that is everything, the overlay is checked row by row against the
	 * indexed state (`mismatches`) and emptied. When it is not, the overlay is
	 * REBUILT from the events still above `indexedThrough`, over the indexed state
	 * as it stands now, which is also what corrects a fold that read the indexed
	 * state one block further than this overlay had been told. Reads answer the old
	 * overlay until the rebuilt one is whole; a rebuild whose handlers throw drops
	 * the overlay (reads fall through to the indexed state) and rejects.
	 */
	reconcile(indexedThrough: number): Promise<OptimisticReconciliation>;
	/** Forget everything folded optimistically. */
	clear(): void;
};

/**
 * FOLD A TAB'S OWN TRANSACTIONS BEFORE THE INDEXER HAS THEM, as an overlay the
 * indexed state replaces when it catches up.
 *
 * The tab that sent a transaction holds its receipt, and the receipt holds every
 * log the indexer will fold for it. Running the SAME processor over those logs
 * gives the board the indexed state will have, at once: conquest-bootstrap-spikes
 * spike 11 (Q6) measured click to board equal to click to chain this way (60 then
 * 116 ms on a Pixel 8a, against 339 then 431 waiting for the fold), with the
 * indexed board, once caught up, equal to the optimistic one at every checkpoint.
 *
 * It writes nothing: the overlay is one staging area (`createMutationContext`)
 * held across the tab's blocks, over `reads`, so a handler reads its own earlier
 * writes and the indexed state beneath them exactly as it does in the fold. Feed
 * it with `fold` (the events of a receipt: `createLogDecoder` in `@etherfold/core`
 * decodes a receipt's logs as the indexer would), read through it, and call
 * `reconcile` with the block each `applied` state-moved notification names.
 *
 * The processor must be the one the indexer runs, or the overlay predicts a
 * different fold; `reconcile`'s mismatches are how that, or anything else moving
 * the same rows, shows up.
 */
export function createOptimisticFold<ABI extends Abi, ProcessorConfig = undefined>(
	processor: EntityProcessor<ABI, ProcessorConfig>,
	reads: OptimisticReads,
	options: {config?: ProcessorConfig; indexedThrough?: number} = {},
): OptimisticFold<ABI> {
	const declarations = normalizeEntities(processor.entities);
	const base: MutationContextBase = {
		declarations,
		getCurrent: ((entity: string, id: EntityId) => reads.getCurrent(entity, id)) as MutationContextBase['getCurrent'],
		listCurrent: ((entity: string, prefix: EntityIdPrefix, limit: number) =>
			reads.listCurrent(entity, prefix, limit)) as MutationContextBase['listCurrent'],
	};
	const config = options.config as ProcessorConfig;
	let indexed = options.indexedThrough ?? -1;
	let events: LogEvent<ABI>[] = [];
	let folded = new Set<string>();
	let staged: StagedBlock = createMutationContext(base);
	// fold and reconcile both await reads, so they are run one after the other: a
	// reconcile rebuilding the staging area under a fold still running would lose it
	let queue: Promise<unknown> = Promise.resolve();
	const serially = <T>(work: () => Promise<T>): Promise<T> => {
		const run = queue.then(work, work);
		queue = run.catch(() => undefined);
		return run;
	};

	/** The rows the overlay holds (only those under `keys`, when given), as `get` would answer them. */
	const rowsOf = (keys?: ReadonlySet<string>): OptimisticRow[] => {
		const rows: OptimisticRow[] = [];
		for (const mutation of staged.mutations()) {
			const declaration = mustGet(declarations, mutation.entity);
			if (keys && !keys.has(entityKey(declaration, mutation.id))) continue;
			rows.push({
				entity: mutation.entity,
				id: idRecord(declaration, mutation.id),
				row: mutation.type === 'upsert' ? completeRow(declaration, mutation.id, mutation.values) : undefined,
			});
		}
		return rows;
	};

	/** A staging area holding `list`'s effects over the reads, built aside so a failure changes nothing. */
	const rebuilt = async (list: readonly LogEvent<ABI>[]): Promise<StagedBlock> => {
		const next = createMutationContext(base);
		await runHandlers(next.state, processor, list, config);
		return next;
	};

	/** The rows the overlay holds, keyed, to tell what a fold changed. */
	const snapshot = (): Map<string, OptimisticRow> =>
		new Map(rowsOf().map((row) => [entityKey(mustGet(declarations, row.entity), row.id), row]));

	const forget = () => {
		events = [];
		folded = new Set();
		staged = createMutationContext(base);
	};

	return {
		fold: (incoming) =>
			serially(async () => {
				const fresh = incoming.filter((event) => event.blockNumber > indexed && !folded.has(eventKey(event)));
				if (fresh.length === 0) return [];
				const before = snapshot();
				const all = [...events, ...fresh].sort(inChainOrder);
				if (events.length === 0 || inChainOrder(fresh.sort(inChainOrder)[0], events[events.length - 1]) > 0) {
					// the common case, the next receipt: run in a staging area of its own over
					// the overlay and merged only once every handler returned, so a receipt a
					// handler refuses leaves no trace
					const current = staged;
					const child = createMutationContext({
						declarations,
						getCurrent: current.state.get,
						listCurrent: current.state.list,
					} as MutationContextBase);
					await runHandlers(child.state, processor, fresh, config);
					for (const mutation of child.mutations()) {
						if (mutation.type === 'upsert') current.state.set(mutation.entity, mutation.id, mutation.values);
						else current.state.delete(mutation.entity, mutation.id);
					}
				} else {
					// a receipt older than one already folded: handlers run in chain order, so
					// the whole overlay is rebuilt with it in its place
					staged = await rebuilt(all);
				}
				events = all;
				for (const event of fresh) folded.add(eventKey(event));
				const after = snapshot();
				return [...after]
					.filter(([key, row]) => {
						const previous = before.get(key);
						return !previous || !sameRow(mustGet(declarations, row.entity), previous.row, row.row);
					})
					.map(([, row]) => row);
			}),
		getCurrent: (entity, id) => staged.state.get(entity, id),
		listCurrent: (entity, prefix, limit) => staged.state.list(entity, prefix, limit),
		touched: () => rowsOf(),
		get through() {
			// `events` is kept in chain order, so its last is the highest block
			return events.length === 0 ? undefined : events[events.length - 1].blockNumber;
		},
		reconcile: (indexedThrough) =>
			serially(async () => {
				indexed = Math.max(indexed, indexedThrough);
				const remaining = events.filter((event) => event.blockNumber > indexed);
				if (remaining.length > 0) {
					try {
						// built aside, so reads keep answering the old overlay until the new one is whole
						staged = await rebuilt(remaining);
					} catch (error) {
						// a handler that ran before now refuses over the moved indexed state: the
						// overlay is dropped rather than left counting blocks the index holds
						forget();
						throw error;
					}
					events = remaining;
					folded = new Set(remaining.map(eventKey));
					return {indexedThrough: indexed, settled: false, mismatches: []};
				}
				const mismatches: OptimisticMismatch[] = [];
				for (const {entity, id, row} of rowsOf()) {
					const declaration = mustGet(declarations, entity);
					const actual = await reads.getCurrent(entity, id);
					if (!sameRow(declaration, row, actual)) {
						mismatches.push({
							entity,
							id,
							optimistic: row,
							indexed: actual && projected(declaration, actual),
						});
					}
				}
				forget();
				return {indexedThrough: indexed, settled: true, mismatches};
			}),
		clear: forget,
	};
}

/** Chain order: by block, then by position in the block. */
function inChainOrder(a: {blockNumber: number; logIndex: number}, b: {blockNumber: number; logIndex: number}): number {
	return a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;
}

/** A log's identity on one branch: a re-folded receipt is the same log. */
function eventKey(event: {blockHash: string; transactionHash: string; logIndex: number}): string {
	return `${event.blockHash.toLowerCase()}:${event.transactionHash.toLowerCase()}:${event.logIndex}`;
}

function idRecord(declaration: NormalizedEntity, id: EntityId): Record<string, string> {
	const values = idValues(declaration, id);
	return Object.fromEntries(declaration.id.map((column, index) => [column, values[index]]));
}

/** The row a staged upsert stands for, as `get` builds it: id columns plus every declared field. */
function completeRow(
	declaration: NormalizedEntity,
	id: EntityId,
	values: Record<string, unknown>,
): Record<string, unknown> {
	const row: Record<string, unknown> = idRecord(declaration, id);
	for (const field of Object.keys(declaration.fields)) row[field] = values?.[field] ?? null;
	return row;
}

/** The declared columns of a row and nothing else (no version columns). */
function projected(declaration: NormalizedEntity, row: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const column of [...declaration.id, ...Object.keys(declaration.fields)]) out[column] = row[column] ?? null;
	return out;
}

/** Equal on the DECLARED columns: a store's version columns are not part of a row's value. */
function sameRow(
	declaration: NormalizedEntity,
	a: Record<string, unknown> | undefined,
	b: Record<string, unknown> | undefined,
): boolean {
	if (!a || !b) return !a && !b;
	for (const column of [...declaration.id, ...Object.keys(declaration.fields)]) {
		if (!sameValue(a[column] ?? null, b[column] ?? null)) return false;
	}
	return true;
}

function sameValue(a: unknown, b: unknown): boolean {
	if (a instanceof Uint8Array && b instanceof Uint8Array) {
		return a.length === b.length && a.every((byte, index) => byte === b[index]);
	}
	return Object.is(a, b) || (typeof a === 'bigint' && typeof b === 'bigint' && a === b);
}
