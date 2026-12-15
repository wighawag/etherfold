import {boundedListing, compareUtf8, type NormalizedEntity} from '@etherfold/state-store';
import {planChildren, planFind, type PlannedOrder, type PlannedWhere} from './plan.js';
import {answeredRow} from './rows.js';
import type {Accessor, ChildrenQuery, FindQuery, Page} from './types.js';

/**
 * ## Answering a planned query by scanning rows in memory
 *
 * The seam's rules for a backend with no query planner, written ONCE: a planned
 * predicate (`planFind` / `planChildren`, so every operand is already in the form
 * the column STORES and every comparison with null already folded to "matches
 * nothing") tested against stored rows, then the rows ordered and cut. Text
 * compares as UTF-8 bytes (code point order, SQLite's BINARY collation), bytes
 * bytewise with a prefix first (so a `u256` orders numerically), numbers as
 * numbers; nulls first ascending and last descending; ties by the declared id
 * ascending, each column as UTF-8 bytes (`compareUtf8`, also the listing's id
 * order, ADR-0021).
 *
 * The IndexedDB accessor scans its key ranges and answers through these, and
 * `rowsAccessor` below is the whole accessor for a store that can simply hand
 * over its rows (an in-memory one).
 */

type Row = Record<string, unknown>;

/** Whether a STORED row matches a planned predicate (`undefined` matches every row). */
export function matchesPlanned(where: PlannedWhere | undefined, values: Row): boolean {
	if (where === undefined) return true;
	switch (where.kind) {
		case 'and':
			return where.of.every((one) => matchesPlanned(one, values));
		case 'or':
			return where.of.some((one) => matchesPlanned(one, values));
		case 'isNull':
			return (values[where.column] ?? null) === null ? where.isNull : !where.isNull;
		case 'in': {
			const value = values[where.column] ?? null;
			return value !== null && where.operands.some((operand) => compareStored(value, operand) === 0);
		}
		case 'compare': {
			const value = values[where.column] ?? null;
			if (value === null) return false;
			const compared = compareStored(value, where.operand);
			switch (where.op) {
				case 'eq':
					return compared === 0;
				case 'ne':
					return compared !== 0;
				case 'lt':
					return compared < 0;
				case 'lte':
					return compared <= 0;
				case 'gt':
					return compared > 0;
				case 'gte':
					return compared >= 0;
			}
		}
	}
}

/**
 * STORED rows as a page: sorted by the planned order then the declared id, cut to
 * the limit (one more read, so `truncated` is a fact), answered as the accessor
 * answers a row (`answeredRow`). Sorts `rows` in place.
 */
export function pageOfRows<T>(
	entity: NormalizedEntity,
	rows: Row[],
	orderBy: PlannedOrder | undefined,
	limit: number,
): Page<T> {
	rows.sort(rowOrder(entity, orderBy));
	return boundedListing(
		rows.slice(0, limit + 1).map((row) => answeredRow(entity, row) as T),
		limit,
	);
}

function rowOrder(entity: NormalizedEntity, orderBy: PlannedOrder | undefined): (a: Row, b: Row) => number {
	return (a, b) => {
		if (orderBy) {
			const ordered = compareOrdered(a[orderBy.column] ?? null, b[orderBy.column] ?? null, orderBy.direction);
			if (ordered !== 0) return ordered;
		}
		for (const column of entity.id) {
			const tie = compareStored(a[column], b[column]);
			if (tie !== 0) return tie;
		}
		return 0;
	};
}

function compareOrdered(a: unknown, b: unknown, direction: 'asc' | 'desc'): number {
	const ascending = a === null ? (b === null ? 0 : -1) : b === null ? 1 : compareStored(a, b);
	return direction === 'asc' ? ascending : -ascending;
}

function compareStored(a: unknown, b: unknown): number {
	if (typeof a === 'string' && typeof b === 'string') return compareUtf8(a, b);
	if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
	const left = bytesOf(a);
	const right = bytesOf(b);
	if (left && right) return compareBytes(left, right);
	throw new Error(`the accessor cannot compare a stored ${kindOf(a)} with a ${kindOf(b)}`);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
	const length = Math.min(a.length, b.length);
	for (let index = 0; index < length; index++) {
		if (a[index] !== b[index]) return a[index]! - b[index]!;
	}
	return a.length - b.length;
}

function bytesOf(value: unknown): Uint8Array | undefined {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	return undefined;
}

function kindOf(value: unknown): string {
	return value === null ? 'null' : value instanceof Uint8Array ? 'blob' : typeof value;
}

/** What `rowsAccessor` reads through. */
export type RowsAccessorContext = {
	readonly entities: ReadonlyMap<string, NormalizedEntity>;
	/**
	 * The STORED rows of `entity` live at the tip (`at` undefined) or as of block
	 * `at`: complete rows, each id column and field in the form the store keeps it
	 * (a `u256` as its canonical bytes, ADR-0098), version columns optional.
	 */
	rows(entity: NormalizedEntity, at: number | undefined): Iterable<Row>;
	/** Refuse an as-of read the store's retention does not cover (`assertRetained` at the seam). */
	assertRetained(at: number): Promise<void>;
};

/**
 * THE ACCESSOR OF A STORE THAT CAN HAND OVER ITS ROWS: every query answered by a
 * scan of the entity's rows in memory. It declares no rows-examined bound (SQLite
 * declares none either): the rows are already in memory, so a larger set costs a
 * longer scan and is never refused.
 */
export function rowsAccessor(context: RowsAccessorContext): Accessor {
	return {
		async find<T>(query: FindQuery): Promise<Page<T>> {
			const planned = planFind(context.entities, query);
			if (planned.at !== undefined) await context.assertRetained(planned.at);
			const matched: Row[] = [];
			for (const row of context.rows(planned.entity, planned.at)) {
				if (matchesPlanned(planned.where, row)) matched.push(row);
			}
			return pageOfRows<T>(planned.entity, matched, planned.orderBy, planned.limit);
		},

		async children<T>(query: ChildrenQuery): Promise<Page<T>[]> {
			const planned = planChildren(context.entities, query);
			if (planned.at !== undefined) await context.assertRetained(planned.at);
			if (planned.parents.length === 0) return [];
			const wanted = new Map<string, Row[]>(planned.distinctParents.map((key) => [JSON.stringify(key), []]));
			for (const row of context.rows(planned.entity, planned.at)) {
				const group = wanted.get(JSON.stringify(planned.parent.id.map((column) => row[column])));
				if (group && matchesPlanned(planned.where, row)) group.push(row);
			}
			return planned.parents.map((key) =>
				pageOfRows<T>(planned.entity, [...(wanted.get(JSON.stringify(key)) ?? [])], planned.orderBy, planned.limit),
			);
		},
	};
}
