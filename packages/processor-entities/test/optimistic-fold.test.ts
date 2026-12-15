import type {LogEvent} from '@etherfold/core';
import {MemoryStateStore, openForWriting, type WritableStateStore} from '@etherfold/state-store';
import {describe, expect, it} from 'vitest';
import {applyEventStream, createOptimisticFold, type EntityProcessor} from '../src/index.js';
import {processor, transfer, type TestABI} from './utils/fixtures.js';

/**
 * A TAB FOLDS ITS OWN TRANSACTIONS BEFORE THE INDEXER HAS THEM, and the indexed
 * state, once caught up, is what the overlay predicted.
 *
 * conquest-bootstrap-spikes spike 11 (Q6) did this by hand in page code: the tab
 * folded its receipts with the processor's rules, showed that board at once, and
 * checked the indexer's board equal to it at every checkpoint. Here the fixture
 * processor's `counter` is the part that makes the claim sharp: it is an
 * INCREMENT, so an overlay that applied a block the indexed state already holds
 * (or applied one twice) answers a different number, where an idempotent `set`
 * would hide it.
 */

let logIndex = 0;
/** A transfer with a log index of its own, as a real receipt's logs have. */
const t = (block: number, to: string, id: bigint): LogEvent<TestABI> =>
	transfer(block, `0x${block.toString(16)}`, {from: '0x0', to, id}, {logIndex: logIndex++} as never);

/** The indexer's half: the same processor, folding into a store. */
async function indexed(events: LogEvent<TestABI>[]): Promise<WritableStateStore> {
	const store = await openForWriting(new MemoryStateStore(processor.entities));
	await applyEventStream(store, processor, events, undefined);
	return store;
}

const counter = async (reads: {getCurrent: WritableStateStore['getCurrent']}) =>
	(await reads.getCurrent<{value: number}>('counter', {name: 'transfers'}))?.value;

describe('an optimistic fold of the tab’s own receipts', () => {
	it('answers the fold at once, and the caught-up index equals it', async () => {
		const history = [t(1, '0xalice', 1n), t(2, '0xbob', 2n)];
		const store = await indexed(history);
		const overlay = createOptimisticFold(processor, store, {indexedThrough: 2});

		const mine = [t(3, '0xcarol', 1n), t(3, '0xdan', 3n)];
		const touched = await overlay.fold(mine);

		// at once, read-your-writes over the indexed state, and what moved is named
		expect(await counter(overlay)).toBe(4);
		expect(await overlay.getCurrent('token', {id: '1'})).toEqual({id: '1', owner: '0xcarol', transferCount: 2});
		expect(touched.map((row) => `${row.entity}:${Object.values(row.id).join('/')}`).sort()).toEqual([
			'counter:transfers',
			'token:1',
			'token:3',
		]);
		// the listing merges the overlay into the indexed one: a row only the overlay has
		expect((await overlay.listCurrent('token', {id: '3'}, 10)).rows).toEqual([
			{id: '3', owner: '0xdan', transferCount: 1},
		]);
		expect(overlay.through).toBe(3);
		// nothing was written
		expect(await counter(store)).toBe(2);

		// the indexer catches up with the same block
		await applyEventStream(store, processor, mine, undefined);
		const reconciled = await overlay.reconcile(3);
		expect(reconciled).toEqual({indexedThrough: 3, settled: true, mismatches: []});
		expect(overlay.through).toBeUndefined();
		expect(overlay.touched()).toEqual([]);
		expect(await counter(overlay)).toBe(4);
	});

	it('rebuilds from what is left on a partial catch-up, never counting a block twice', async () => {
		const store = await indexed([t(1, '0xalice', 1n)]);
		const overlay = createOptimisticFold(processor, store, {indexedThrough: 1});
		const block2 = [t(2, '0xbob', 2n)];
		const block3 = [t(3, '0xcarol', 3n)];
		await overlay.fold(block2);
		await overlay.fold(block3);
		expect(await counter(overlay)).toBe(3);

		await applyEventStream(store, processor, block2, undefined);
		const partial = await overlay.reconcile(2);
		expect(partial.settled).toBe(false);
		// block 2 now comes from the index and block 3 from the overlay: 3, not 4
		expect(await counter(overlay)).toBe(3);
		expect(overlay.through).toBe(3);

		await applyEventStream(store, processor, block3, undefined);
		expect((await overlay.reconcile(3)).mismatches).toEqual([]);
	});

	it('corrects a fold that read one block further than it had been told, at the next reconcile', async () => {
		const block2 = [t(2, '0xbob', 2n)];
		const block3 = [t(3, '0xcarol', 3n)];
		const store = await indexed([t(1, '0xalice', 1n), ...block2]);
		// told the index is at 1 while it is at 2: the overlay counts block 2 twice
		const overlay = createOptimisticFold(processor, store, {indexedThrough: 1});
		await overlay.fold([...block2, ...block3]);
		expect(await counter(overlay)).toBe(4);
		// the notification for block 2 arrives, and the rebuild over the index is exact
		await overlay.reconcile(2);
		expect(await counter(overlay)).toBe(3);
	});

	it('skips what the index already has, and a receipt folded twice', async () => {
		const block2 = [t(2, '0xbob', 2n)];
		const store = await indexed([t(1, '0xalice', 1n), ...block2]);
		const overlay = createOptimisticFold(processor, store, {indexedThrough: 2});
		expect(await overlay.fold(block2)).toEqual([]);
		const block3 = [t(3, '0xcarol', 3n)];
		await overlay.fold(block3);
		await overlay.fold(block3);
		expect(await counter(overlay)).toBe(3);
	});

	it('reports a row the index answers differently, and then answers the index', async () => {
		const store = await indexed([t(1, '0xalice', 1n)]);
		const overlay = createOptimisticFold(processor, store, {indexedThrough: 1});
		await overlay.fold([t(2, '0xbob', 1n)]);
		// what block 2 really held: somebody else's transfer of the same token
		await applyEventStream(store, processor, [t(2, '0xmallory', 1n)], undefined);

		const reconciled = await overlay.reconcile(2);
		expect(reconciled.settled).toBe(true);
		expect(reconciled.mismatches).toEqual([
			{
				entity: 'token',
				id: {id: '1'},
				optimistic: {id: '1', owner: '0xbob', transferCount: 2},
				indexed: {id: '1', owner: '0xmallory', transferCount: 2},
			},
		]);
		expect(await overlay.getCurrent('token', {id: '1'})).toMatchObject({owner: '0xmallory'});
	});

	it('runs handlers in chain order whatever order the receipts arrive in', async () => {
		const store = await indexed([t(1, '0xalice', 1n)]);
		const overlay = createOptimisticFold(processor, store, {indexedThrough: 1});
		await overlay.fold([t(3, '0xcarol', 1n)]);
		await overlay.fold([t(2, '0xbob', 1n)]);
		// block 3 is the later transfer, so it decides the owner
		expect(await overlay.getCurrent('token', {id: '1'})).toMatchObject({owner: '0xcarol', transferCount: 3});
		expect(overlay.through).toBe(3);
	});

	it('leaves the overlay as it was when a handler throws', async () => {
		let refuse = false;
		const refusing: EntityProcessor<TestABI> = {
			...processor,
			async onTransfer(state, event, config) {
				await processor.onTransfer!(state, event, config);
				if (refuse) throw new Error('refused');
			},
		};
		const store = await indexed([t(1, '0xalice', 1n)]);
		const overlay = createOptimisticFold(refusing, store, {indexedThrough: 1});
		await overlay.fold([t(2, '0xbob', 2n)]);
		refuse = true;
		const block3 = [t(3, '0xcarol', 3n)];
		await expect(overlay.fold(block3)).rejects.toThrow('refused');
		expect(await counter(overlay)).toBe(2);
		expect(await overlay.getCurrent('token', {id: '3'})).toBeUndefined();
		expect(overlay.through).toBe(2);
		// and the refused receipt is not remembered as folded
		refuse = false;
		await overlay.fold(block3);
		expect(await counter(overlay)).toBe(3);
	});
	it('leaves the overlay as it was when a late receipt’s rebuild throws, and drops it when a reconcile’s does', async () => {
		let refuseAt: number | undefined;
		const refusing: EntityProcessor<TestABI> = {
			...processor,
			async onTransfer(state, event, config) {
				if (event.blockNumber === refuseAt) throw new Error('refused');
				await processor.onTransfer!(state, event, config);
			},
		};
		const store = await indexed([t(1, '0xalice', 1n)]);
		const overlay = createOptimisticFold(refusing, store, {indexedThrough: 1});
		await overlay.fold([t(3, '0xcarol', 3n)]);
		// an older receipt forces a rebuild in chain order, and the rebuild throws
		refuseAt = 2;
		await expect(overlay.fold([t(2, '0xbob', 2n)])).rejects.toThrow('refused');
		expect(await counter(overlay)).toBe(2);
		expect(overlay.through).toBe(3);
		// a partial reconcile rebuilds block 3 over the index, and now block 3 refuses
		refuseAt = 3;
		await applyEventStream(store, processor, [t(2, '0xbob', 2n)], undefined);
		await expect(overlay.reconcile(2)).rejects.toThrow('refused');
		expect(overlay.through).toBeUndefined();
		expect(await counter(overlay)).toBe(await counter(store));
	});
});
