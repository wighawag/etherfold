import 'fake-indexeddb/auto';
import {afterEach, describe, expect, it} from 'vitest';
import {openForWriting, type EntityDeclaration, type Mutation} from '@etherfold/state-store';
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
	const counted = {trips: 0};
	for (const proto of [IDBObjectStore.prototype, IDBIndex.prototype] as unknown as Record<string, unknown>[]) {
		for (const method of ['get', 'getKey', 'put', 'delete', 'openCursor']) {
			const original = proto[method] as (...args: unknown[]) => IDBRequest;
			proto[method] = function (this: unknown, ...args: unknown[]) {
				const request = original.apply(this, args);
				const tx = request.transaction;
				if (tx && tx.mode === 'readwrite') {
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
