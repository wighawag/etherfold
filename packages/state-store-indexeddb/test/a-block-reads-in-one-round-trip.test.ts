import 'fake-indexeddb/auto';
import {afterEach, describe, expect, it} from 'vitest';
import {openForWriting, StoreWriterChangedError, type EntityDeclaration, type Mutation} from '@etherfold/state-store';
import {IndexedDBStateStore} from '../src/index.js';
import {freshDatabaseName} from './utils/database.js';

/**
 * A BLOCK READS IN ONE ROUND TRIP, however many keys it touches.
 *
 * `applyBlock` reads the writer token, three block checks and the live row of
 * every key it writes before it writes anything. It used to await them one after
 * another, so a block of N mutations was N + 4 trips from the page to the storage
 * process and back before its first write, which on a phone is most of what a
 * fold costs (conquest-bootstrap-spikes spike 11 Q6;
 * `packages/browser/spikes/foldWriteCost.spec.ts`: 22 trips a block on spike 8's
 * board, 146 ms a cycle at 6x CPU throttling, against 2 trips and 63 ms). The
 * answers are asserted here only where the batching could change them: a key
 * touched twice in one block, and a refusal that must leave the store untouched.
 */

const ROW: EntityDeclaration = {name: 'row', id: ['id'], fields: {value: 'integer'}};
const upsert = (id: string, value: number): Mutation => ({type: 'upsert', entity: 'row', id: {id}, values: {value}});
const remove = (id: string): Mutation => ({type: 'delete', entity: 'row', id: {id}});

/**
 * Round trips: a request issued after another request of its transaction was
 * answered waited for that answer. Requests issued before any answer are one trip.
 */
function countRoundTrips() {
	const answered = new WeakMap<IDBTransaction, boolean>();
	const restore: (() => void)[] = [];
	const counted = {trips: 0, writes: 0};
	for (const proto of [IDBObjectStore.prototype, IDBIndex.prototype] as unknown as Record<string, unknown>[]) {
		for (const method of ['get', 'getKey', 'put', 'delete', 'openCursor']) {
			const original = proto[method] as (...args: unknown[]) => IDBRequest;
			proto[method] = function (this: unknown, ...args: unknown[]) {
				const request = original.apply(this, args);
				const tx = request.transaction;
				if (tx && tx.mode === 'readwrite') {
					if (method === 'put' || method === 'delete') counted.writes++;
					if (answered.get(tx) !== false) {
						counted.trips++;
						answered.set(tx, false);
					}
					request.addEventListener('success', () => answered.set(tx, true));
				}
				return request;
			};
			restore.push(() => (proto[method] = original));
		}
	}
	return {counted, stop: () => restore.forEach((undo) => undo())};
}

let stop: (() => void) | undefined;
afterEach(() => {
	stop?.();
	stop = undefined;
});

async function writable() {
	return openForWriting(new IndexedDBStateStore([ROW], {databaseName: freshDatabaseName()}));
}

describe('a block reads in one round trip', () => {
	it('makes two trips, its reads and its writes, whatever the number of keys', async () => {
		const store = await writable();
		await store.applyBlock({number: 1, hash: '0x1', timestamp: 1}, [upsert('a', 1)]);
		for (const size of [1, 10, 100]) {
			const counting = countRoundTrips();
			stop = counting.stop;
			const mutations = Array.from({length: size}, (_, index) => upsert(`k${size}-${index}`, index));
			await store.applyBlock({number: 1 + size, hash: `0x${(1 + size).toString(16)}`, timestamp: 1 + size}, [
				upsert('a', size),
				...mutations,
			]);
			counting.stop();
			stop = undefined;
			expect(counting.counted.trips).toBe(2);
		}
	});

	it('closes what an earlier mutation of the same block wrote, as reading it back would have', async () => {
		const store = await writable();
		await store.applyBlock({number: 1, hash: '0x1', timestamp: 1}, [upsert('a', 1), upsert('b', 1)]);
		// touched twice in one block: the LAST wins, and the version live before the
		// block is closed at it; a row upserted then deleted in one block is absent
		await store.applyBlock({number: 2, hash: '0x2', timestamp: 2}, [
			upsert('a', 2),
			upsert('a', 3),
			upsert('c', 1),
			remove('c'),
			remove('b'),
			upsert('b', 9),
		]);
		expect(await store.getCurrent('row', {id: 'a'})).toMatchObject({value: 3});
		expect(await store.getCurrent('row', {id: 'c'})).toBeUndefined();
		expect(await store.getCurrent('row', {id: 'b'})).toMatchObject({value: 9});
		expect(await store.getAsOf('row', {id: 'a'}, 1)).toMatchObject({value: 1});
		expect(await store.getAsOf('row', {id: 'b'}, 1)).toMatchObject({value: 1});
		// and a revert puts block 1 back exactly
		await store.revertTo(1);
		expect(await store.getCurrent('row', {id: 'a'})).toMatchObject({value: 1});
		expect(await store.getCurrent('row', {id: 'b'})).toMatchObject({value: 1});
		expect(await store.getCurrent('row', {id: 'c'})).toBeUndefined();
	});

	it('still refuses a block it holds with the store untouched', async () => {
		const store = await writable();
		await store.applyBlock({number: 1, hash: '0x1', timestamp: 1}, [upsert('a', 1)]);
		await expect(store.applyBlock({number: 1, hash: '0x1', timestamp: 1}, [upsert('a', 2)])).rejects.toThrow();
		await expect(store.applyBlock({number: 0, hash: '0x0', timestamp: 0}, [upsert('a', 2)])).rejects.toThrow();
		expect(await store.getCurrent('row', {id: 'a'})).toMatchObject({value: 1});
	});
});

describe('an update is two writes', () => {
	it('writes the closed version and the new live row, and nothing else per key', async () => {
		const store = await writable();
		await store.applyBlock({number: 1, hash: '0x1', timestamp: 1}, [upsert('a', 1), upsert('b', 1)]);
		const counting = countRoundTrips();
		stop = counting.stop;
		// an update (2), a new row (1), a delete (2), and the block record (1)
		await store.applyBlock({number: 2, hash: '0x2', timestamp: 2}, [upsert('a', 2), upsert('c', 1), remove('b')]);
		counting.stop();
		stop = undefined;
		expect(counting.counted.writes).toBe(6);
		expect(await store.getAsOf('row', {id: 'a'}, 1)).toMatchObject({value: 1});
		expect(await store.getAsOf('row', {id: 'a'}, 2)).toMatchObject({value: 2});
		expect(await store.getAsOf('row', {id: 'b'}, 1)).toMatchObject({value: 1});
		expect(await store.getAsOf('row', {id: 'b'}, 2)).toBeUndefined();
		expect((await store.listAsOf('row', {id: 'b'}, 1, 10)).rows).toMatchObject([{id: 'b', value: 1}]);
		expect((await store.listAsOf('row', {id: 'c'}, 1, 10)).rows).toEqual([]);
	});
});

describe('several blocks, one transaction', () => {
	const blocks = (from: number, count: number, key = 'a') =>
		Array.from({length: count}, (_, n) => ({
			block: {number: from + n, hash: `0x${(from + n).toString(16)}`, timestamp: from + n},
			mutations: [upsert(key, from + n), upsert(`${key}${from + n}`, n)],
		}));

	it('answers as applying them one at a time does, in two round trips, the cursor riding the last', async () => {
		const together = await writable();
		const oneByOne = await writable();
		const range = blocks(10, 20);
		const counting = countRoundTrips();
		stop = counting.stop;
		await together.applyBlocksAtomically!(range, {key: 'sync', value: 'at 29'});
		counting.stop();
		stop = undefined;
		expect(counting.counted.trips).toBe(2);
		for (const {block, mutations} of range) await oneByOne.applyBlock(block, mutations);
		for (const at of [10, 15, 29]) {
			expect(await together.getAsOf('row', {id: 'a'}, at)).toEqual(await oneByOne.getAsOf('row', {id: 'a'}, at));
			expect(await together.listAsOf('row', {id: 'a1'}, at, 50)).toEqual(
				await oneByOne.listAsOf('row', {id: 'a1'}, at, 50),
			);
		}
		expect(await together.readCursor('sync')).toBe('at 29');
		await together.revertTo(14);
		await oneByOne.revertTo(14);
		expect(await together.getCurrent('row', {id: 'a'})).toEqual(await oneByOne.getCurrent('row', {id: 'a'}));
		expect(await together.getCurrent('row', {id: 'a20'})).toBeUndefined();
	});

	it('refuses all of them, the store untouched, when one is refused', async () => {
		const store = await writable();
		await store.applyBlock({number: 15, hash: '0xf', timestamp: 15}, [upsert('x', 1)]);
		// blocks 14, 15 and 16: 16 is above the tip, 14 is not (and 15 is recorded), so
		// nothing of the call is written
		await expect(store.applyBlocksAtomically!(blocks(14, 3), {key: 'sync', value: 'no'})).rejects.toThrow(
			/not above the recorded tip 15/,
		);
		expect(await store.getCurrent('row', {id: 'a'})).toBeUndefined();
		expect(await store.readCursor('sync')).toBeUndefined();
		// a hash already recorded, in the middle of the call
		const range = blocks(16, 3);
		range[1].block.hash = '0xf';
		await expect(store.applyBlocksAtomically!(range)).rejects.toThrow(/already recorded/);
		expect(await store.getCurrent('row', {id: 'a'})).toBeUndefined();
		// two blocks of one call claiming one hash
		const twice = blocks(16, 2);
		twice[1].block.hash = twice[0].block.hash;
		await expect(store.applyBlocksAtomically!(twice)).rejects.toThrow(/claimed by two blocks of one call/);
		// out of order, refused before any I/O
		await expect(store.applyBlocksAtomically!([...blocks(17, 1), ...blocks(16, 1)])).rejects.toThrow(/ASCEND/);
		expect(await store.getCurrent('row', {id: 'a16'})).toBeUndefined();
	});
	it('is refused WHOLE to a writer that lost the store', async () => {
		const databaseName = freshDatabaseName();
		const first = await openForWriting(new IndexedDBStateStore([ROW], {databaseName}));
		await first.applyBlock({number: 1, hash: '0x1', timestamp: 1}, [upsert('a', 1)]);
		// a second writer claims, and writes
		const second = await openForWriting(new IndexedDBStateStore([ROW], {databaseName}));
		await second.applyBlock({number: 2, hash: '0x2', timestamp: 2}, [upsert('a', 2)]);
		await expect(first.applyBlocksAtomically!(blocks(3, 3))).rejects.toBeInstanceOf(StoreWriterChangedError);
		expect(await second.getCurrent('row', {id: 'a'})).toMatchObject({value: 2});
		expect(await second.getCurrent('row', {id: 'a3'})).toBeUndefined();
	});
});
