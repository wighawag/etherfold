import 'fake-indexeddb/auto';
import {describe, expect, it} from 'vitest';
import {EntityEventProcessor, EntityStateView, type EntityProcessor} from '@etherfold/processor-entities';
import {openForWriting, type WritableStateStore} from '@etherfold/state-store';
import {createIndexerState, createMemoryStateStore, keepStreamOnIndexedDB} from '../src/index.js';
import {appliedIn, applyingProcessor} from './utils/applied.js';
import {
	BRANCH_A,
	BRANCH_A_TIP,
	editedProcessorVariant,
	fakeChain,
	FINALITY,
	indexToTip,
	processorVariant,
	readState,
	SOURCE,
	type TestABI,
} from '../browser/workload.js';

/**
 * A MEMORY STORE SAVES A SNAPSHOT, AND A RELOAD RESTORES IT and re-folds only the
 * blocks after it (`createMemoryStateStore`'s `snapshots`).
 *
 * The fixture's logs are in blocks 100, 102 and 104, and the finality depth is 3,
 * so a snapshot is cut at block 100: the newest recorded block at least three
 * behind the store's tip (104). A reload then installs block 100 from the snapshot
 * and folds only 102 and 104 again, from the stored stream.
 */

let counter = 0;
const fresh = () => `memory-snapshot-${counter++}-${Math.random().toString(36).slice(2, 8)}`;

/** The hook over a memory store with snapshots, recording which blocks it folds. */
async function aTab(definition: EntityProcessor<TestABI>, names: {snapshots: string; stream: string}, everyBlocks = 1) {
	const memory = await createMemoryStateStore(definition.entities, {
		finalityDepth: FINALITY,
		snapshots: {databaseName: names.snapshots, everyBlocks},
	});
	const claimed = await openForWriting(memory);
	const folded: number[] = [];
	const recording = Object.assign(Object.create(claimed) as WritableStateStore, {
		applyBlock: (...args: Parameters<WritableStateStore['applyBlock']>) => {
			folded.push(args[0].number);
			return claimed.applyBlock(...args);
		},
	});
	const indexer = createIndexerState<TestABI, EntityStateView>(
		{createState: () => recording, createProcessor: (state) => new EntityEventProcessor<TestABI>(state, definition)},
		{keepStream: keepStreamOnIndexedDB<TestABI>(names.stream)},
	);
	const chain = fakeChain();
	await indexer.init({provider: chain.provider, source: SOURCE, config: {stream: {finality: FINALITY}}});
	return {memory, indexer, folded, chain};
}

describe('a memory store restores its snapshot', () => {
	it('re-folds only the blocks after the snapshot, and lands on the same rows', async () => {
		const names = {snapshots: fresh(), stream: fresh()};
		const definition = applyingProcessor();
		const first = await aTab(definition, names);
		await indexToTip(first.indexer as never);
		await first.memory.saveSnapshot();
		const expected = await appliedIn(first.indexer.state.$state);
		first.indexer.dispose();

		const reloaded = await aTab(definition, names);
		// installed before the fold starts: the floor is the snapshot's block
		expect((reloaded.memory as unknown as {snapshotOrigin?: number}).snapshotOrigin).toBe(100);
		await indexToTip(reloaded.indexer as never);
		expect(reloaded.folded).toEqual([102, 104]);
		expect(await appliedIn(reloaded.indexer.state.$state)).toEqual(expected);
		expect(expected).toHaveLength(BRANCH_A.length);
		expect((await reloaded.indexer.indexMore())?.lastToBlock).toBe(BRANCH_A_TIP);
		reloaded.indexer.dispose();
	});

	it('is discarded when another fold reloads, which re-folds the whole stream', async () => {
		const names = {snapshots: fresh(), stream: fresh()};
		const first = await aTab(processorVariant({countBy: 1}), names);
		await indexToTip(first.indexer as never);
		await first.memory.saveSnapshot();
		first.indexer.dispose();

		// an edited processor: the snapshot's cursor names the old fold
		const edited = editedProcessorVariant({countBy: 10});
		const reloaded = await aTab(edited, names);
		await indexToTip(reloaded.indexer as never);
		const scratch = await aTab(edited, {snapshots: fresh(), stream: fresh()});
		await indexToTip(scratch.indexer as never);
		expect(await readState(reloaded.indexer.state.$state)).toEqual(await readState(scratch.indexer.state.$state));
		reloaded.indexer.dispose();
		scratch.indexer.dispose();
	});

	it('saves on its own every `everyBlocks`, behind the fold', async () => {
		const names = {snapshots: fresh(), stream: fresh()};
		const first = await aTab(applyingProcessor(), names);
		await indexToTip(first.indexer as never);
		first.indexer.dispose();
		// no explicit save: the one the fold started is written in the background
		for (let attempt = 0; attempt < 50; attempt++) {
			const probe = await createMemoryStateStore(applyingProcessor().entities, {
				finalityDepth: FINALITY,
				snapshots: {databaseName: names.snapshots},
			});
			await probe.migrate();
			if ((probe as unknown as {snapshotOrigin?: number}).snapshotOrigin !== undefined) {
				expect((probe as unknown as {snapshotOrigin?: number}).snapshotOrigin).toBe(100);
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error('no snapshot was ever saved');
	});

	it('restores nothing without `snapshots`', async () => {
		const memory = await createMemoryStateStore(applyingProcessor().entities, {finalityDepth: FINALITY});
		await memory.saveSnapshot();
		await memory.migrate();
		expect((memory as unknown as {snapshotOrigin?: number}).snapshotOrigin).toBeUndefined();
	});

	it('re-folds the stream when the saved snapshot cannot be read, rather than failing or trusting it', async () => {
		const names = {snapshots: fresh(), stream: fresh()};
		const definition = applyingProcessor();
		const first = await aTab(definition, names);
		await indexToTip(first.indexer as never);
		await first.memory.saveSnapshot();
		const expected = await appliedIn(first.indexer.state.$state);
		first.indexer.dispose();
		// the bytes on disk are damaged
		const {createStore, set} = await import('idb-keyval');
		await set(
			'latest',
			{takenAt: {number: 100, hash: '0x64', timestamp: 0}, document: new Uint8Array([1, 2, 3])},
			createStore(names.snapshots, 'snapshot'),
		);

		const reloaded = await aTab(definition, names);
		expect((reloaded.memory as unknown as {snapshotOrigin?: number}).snapshotOrigin).toBeUndefined();
		await indexToTip(reloaded.indexer as never);
		expect(reloaded.folded).toEqual([100, 102, 104]);
		expect(await appliedIn(reloaded.indexer.state.$state)).toEqual(expected);
		reloaded.indexer.dispose();
	});

	it('runs saves one after another, the newest landing last', async () => {
		const names = {snapshots: fresh(), stream: fresh()};
		const first = await aTab(applyingProcessor(), names);
		await indexToTip(first.indexer as never);
		await Promise.all([first.memory.saveSnapshot(), first.memory.saveSnapshot(), first.memory.saveSnapshot()]);
		first.indexer.dispose();
		const probe = await createMemoryStateStore(applyingProcessor().entities, {
			finalityDepth: FINALITY,
			snapshots: {databaseName: names.snapshots},
		});
		await probe.migrate();
		expect((probe as unknown as {snapshotOrigin?: number}).snapshotOrigin).toBe(100);
	});
	it('drops a saved snapshot a revert reaches below, so a load re-folds the stream instead', async () => {
		const names = {snapshots: fresh(), stream: fresh()};
		const definition = applyingProcessor();
		const memory = await createMemoryStateStore(definition.entities, {
			snapshots: {databaseName: names.snapshots, everyBlocks: 1_000},
		});
		await memory.migrate();
		const claimed = await openForWriting(memory);
		const cursor = (block: number) => ({key: 'sync', value: `at ${block}`});
		for (const block of [100, 101, 102]) {
			await claimed.applyBlock({number: block, hash: `0x${block.toString(16)}`, timestamp: block}, [], cursor(block));
		}
		await memory.saveSnapshot();
		const probe = () =>
			createMemoryStateStore(definition.entities, {snapshots: {databaseName: names.snapshots}}).then(async (one) => {
				await one.migrate();
				return (one as unknown as {snapshotOrigin?: number}).snapshotOrigin;
			});
		expect(await probe()).toBe(102);
		// a reorg takes block 102 back: the snapshot cut there is of a dead branch
		await claimed.revertTo(101);
		expect(await probe()).toBeUndefined();
	});

	it('drops the snapshot of another fold once the indexer discarded it', async () => {
		const names = {snapshots: fresh(), stream: fresh()};
		const first = await aTab(processorVariant({countBy: 1}), names);
		await indexToTip(first.indexer as never);
		await first.memory.saveSnapshot();
		first.indexer.dispose();
		const {createStore, get} = await import('idb-keyval');
		const saved = () => get('latest', createStore(names.snapshots, 'snapshot'));
		expect(await saved()).toBeDefined();
		// loaded by an edited fold, which discards it when it loads (and saves no
		// snapshot of its own in this run, its interval being long)
		const reloaded = await aTab(editedProcessorVariant({countBy: 10}), names, 1_000);
		await indexToTip(reloaded.indexer as never);
		expect(await saved()).toBeUndefined();
		reloaded.indexer.dispose();
	});
});
