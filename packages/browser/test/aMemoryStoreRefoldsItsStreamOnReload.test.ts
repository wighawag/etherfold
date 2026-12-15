import 'fake-indexeddb/auto';
import {describe, expect, it} from 'vitest';
import {MemoryStateStore, openForWriting} from '@etherfold/state-store';
import {keepStreamOnIndexedDB} from '../src/index.js';
import {appliedIn, applyingProcessor, indexerOver} from './utils/applied.js';
import {BRANCH_A, BRANCH_A_TIP, fakeChain, FINALITY, indexToTip, SOURCE, type TestABI} from '../browser/workload.js';

/**
 * A FOLD KEPT IN MEMORY, BESIDE A STREAM KEPT ON DISK, IS REBUILT FROM THE STREAM
 * ON A RELOAD, and the node is asked for nothing it already answered.
 *
 * This is what lets an app whose chain runs in the tab (an offline world) fold
 * into `MemoryStateStore` instead of IndexedDB: the per-block cost is then the
 * stream's one append per fetch, and the price moves to the reload, which re-folds
 * the stored stream (`docs/spikes/what-the-fold-costs-to-write-on-a-phone/`:
 * on a Pixel 8a, 84 against 259 ms a heavy cycle folded block by block, 15 against
 * 103 folded once per cycle, and a reload of a 150-cycle game in 2.2 to 3.0 s,
 * most of it decoding). The reload re-reads only the finality window at the tip,
 * which every cycle re-reads anyway.
 */
describe('a memory store refolds its stream on reload', () => {
	it('lands on the same rows, re-reading only the finality window from the node', async () => {
		const chain = fakeChain();
		const definition = applyingProcessor();
		const stream = keepStreamOnIndexedDB<TestABI>(`memory-refold-${Math.random().toString(36).slice(2)}`);
		const memory = () =>
			openForWriting(new MemoryStateStore(definition.entities, {retention: 'revert-only', finalityDepth: FINALITY}));
		const config = {stream: {finality: FINALITY}};

		const first = indexerOver(definition, await memory(), {keepStream: stream});
		await first.init({provider: chain.provider, source: SOURCE, config});
		await indexToTip(first as never);
		const expected = await appliedIn(first.state.$state);
		first.dispose();

		const fetched = chain.ranges.length;
		const reloaded = indexerOver(definition, await memory(), {keepStream: stream});
		await reloaded.init({provider: chain.provider, source: SOURCE, config});
		await indexToTip(reloaded as never);

		expect(await appliedIn(reloaded.state.$state)).toEqual(expected);
		expect(expected).toHaveLength(BRANCH_A.length);
		// only the window a cycle at the tip re-reads anyway: nothing below it
		for (const range of chain.ranges.slice(fetched)) {
			expect(range.from).toBeGreaterThan(BRANCH_A_TIP - FINALITY - 1);
		}
		reloaded.dispose();
	});
});
