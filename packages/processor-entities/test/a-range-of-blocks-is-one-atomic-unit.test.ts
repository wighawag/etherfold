import 'fake-indexeddb/auto';
import type {FoldReport, LogEvent} from '@etherfold/core';
import {
	MemoryStateStore,
	openForWriting,
	type BlockUpdate,
	type CursorWrite,
	type WritableStateStore,
} from '@etherfold/state-store';
import {IndexedDBStateStore} from '@etherfold/state-store-indexeddb';
import {describe, expect, it} from 'vitest';
import {applyEventStream, SYNC_CURSOR_KEY, type EntityProcessor} from '../src/index.js';
import {lastSync, processor, transfer, type TestABI} from './utils/fixtures.js';

/**
 * A RANGE OF BLOCKS IS ONE ATOMIC UNIT where the store can commit one
 * (`applyBlocksAtomically`, rule 8 of `applyEventStream`).
 *
 * The fixture processor's `counter` is an INCREMENT read back on every event, so
 * a block whose handlers did not see the blocks before it in the same batch (or
 * saw one twice) answers a different number. Everything is compared against the
 * same stream folded one block at a time into a store that cannot batch.
 */

let index = 0;
const t = (block: number, to: string, id: bigint): LogEvent<TestABI> =>
	transfer(block, `0x${block.toString(16)}`, {from: '0x0', to, id}, {logIndex: index++} as never);

/** A memory store that batches by applying one block after another, recording each call. */
function batchingMemoryStore(store: WritableStateStore) {
	const calls: {blocks: number[]; cursor?: CursorWrite}[] = [];
	const batching = Object.assign(Object.create(store) as WritableStateStore, {
		async applyBlocksAtomically(updates: readonly BlockUpdate[], cursor?: CursorWrite) {
			calls.push({blocks: updates.map((update) => update.block.number), cursor});
			for (const [position, update] of updates.entries()) {
				await store.applyBlock(update.block, update.mutations, position === updates.length - 1 ? cursor : undefined);
			}
		},
	});
	return {store: batching, calls};
}

const stream = (blocks: number) =>
	Array.from({length: blocks}, (_, n) => [t(100 + n, `0x${n}`, BigInt(n % 7)), t(100 + n, `0x${n}b`, 99n)]).flat();

async function folded(store: WritableStateStore, events: LogEvent<TestABI>[], definition = processor) {
	const reports: FoldReport[] = [];
	const to = events[events.length - 1].blockNumber;
	await applyEventStream(
		store,
		definition,
		events,
		undefined,
		{key: SYNC_CURSOR_KEY, lastSync: lastSync({lastToBlock: to + 5, latestBlock: to + 5})},
		(report) => reports.push(report),
	);
	return reports;
}

async function rows(store: WritableStateStore) {
	return {
		counter: await store.getCurrent('counter', {name: 'transfers'}),
		tokens: (await store.listCurrent('token', {id: '0'}, 1)).rows,
		'99': await store.getCurrent('token', {id: '99'}),
		'99 as of 104': await store.getAsOf('token', {id: '99'}, 104),
		cursor: await store.readCursor(SYNC_CURSOR_KEY),
	};
}

describe('a range of blocks is one atomic unit', () => {
	it('folds to the same rows, history, cursor and reports as one block at a time', async () => {
		const events = stream(12);
		const oneByOne = await openForWriting(new MemoryStateStore(processor.entities));
		const expectedReports = await folded(oneByOne, events);

		const {store, calls} = batchingMemoryStore(await openForWriting(new MemoryStateStore(processor.entities)));
		const reports = await folded(store, events);

		expect(calls.map((call) => call.blocks.length)).toEqual([12]);
		expect(reports).toEqual(expectedReports);
		expect(await rows(store)).toEqual(await rows(oneByOne));
	});

	it('does the same on IndexedDB, which commits the range in one transaction', async () => {
		const events = stream(12);
		const oneByOne = await openForWriting(new MemoryStateStore(processor.entities));
		await folded(oneByOne, events);
		const indexeddb = await openForWriting(
			new IndexedDBStateStore(processor.entities, {databaseName: `atomic-range-${Math.random()}`}),
		);
		// through the batched verb, not one `applyBlock` per block
		const batches: number[] = [];
		const store = Object.assign(Object.create(indexeddb) as WritableStateStore, {
			applyBlock: () => Promise.reject(new Error('a range must not be applied one block at a time here')),
			applyBlocksAtomically: (updates: readonly BlockUpdate[], cursor?: CursorWrite) => {
				batches.push(updates.length);
				return indexeddb.applyBlocksAtomically!(updates, cursor);
			},
		});
		await folded(store, events);
		expect(batches).toEqual([12]);
		const strip = (value: Record<string, unknown>) =>
			JSON.parse(JSON.stringify(value, (key, v) => (key === '_lower' || key === '_upper' ? undefined : v)));
		expect(strip(await rows(indexeddb))).toEqual(strip(await rows(oneByOne)));
	});

	it('splits a long range, each batch carrying the cursor through its last block', async () => {
		const {store, calls} = batchingMemoryStore(await openForWriting(new MemoryStateStore(processor.entities)));
		await folded(store, stream(300));
		expect(calls.map((call) => call.blocks.length)).toEqual([256, 44]);
		expect(JSON.parse(calls[0].cursor!.value).lastToBlock).toBe(355);
		expect(JSON.parse(calls[1].cursor!.value).lastToBlock).toBe(404);
	});

	it('leaves a batch whose handler throws unapplied and unreported', async () => {
		const refusing: EntityProcessor<TestABI> = {
			...processor,
			async onTransfer(state, event, config) {
				if (event.blockNumber === 105) throw new Error('refused');
				await processor.onTransfer!(state, event, config);
			},
		};
		const {store} = batchingMemoryStore(await openForWriting(new MemoryStateStore(processor.entities)));
		const reports: FoldReport[] = [];
		await expect(
			applyEventStream(store, refusing, stream(8), undefined, undefined, (report) => reports.push(report)),
		).rejects.toThrow('refused');
		expect(reports).toEqual([]);
		expect(await store.getCurrent('counter', {name: 'transfers'})).toBeUndefined();
	});

	it('applies a single block the way it always did, through `applyBlock`', async () => {
		const {store, calls} = batchingMemoryStore(await openForWriting(new MemoryStateStore(processor.entities)));
		await folded(store, stream(1));
		expect(calls).toEqual([]);
		expect(await store.getCurrent('counter', {name: 'transfers'})).toMatchObject({value: 2});
	});
	it('closes a batch once it holds 5,000 mutations', async () => {
		// 30 transfers of distinct tokens a block: 30 token rows and the counter, 31
		// mutations a block, so the batch closes after the block that passes 5,000
		const busy = Array.from({length: 400}, (_, n) =>
			Array.from({length: 30}, (_, k) => t(100 + n, `0x${k}`, BigInt(n * 30 + k))),
		).flat();
		const {store, calls} = batchingMemoryStore(await openForWriting(new MemoryStateStore(processor.entities)));
		await folded(store, busy);
		expect(calls.map((call) => call.blocks.length)).toEqual([162, 162, 76]);
	});
});
