import type {Abi} from 'abitype';
import {describe, expect, it} from 'vitest';
import {IndexerGeneration, type LoadingState} from '../src/indexer.js';
import {createAction} from '../src/internal/utils/promises.js';
import type {EventProcessor, IndexingSource} from '../src/types.js';
import {identityOf} from './utils/processorIdentity.js';

// ---------------------------------------------------------------------------
// "LOAD ONLY ONCE" IS ABOUT A LOAD THAT LOADED
// ---------------------------------------------------------------------------
// `IndexerGeneration.load` keeps its answer, so calling it again costs nothing.
// It used to keep a REJECTION too, so a caller that retried a passing failure (a
// timeout, a rate limit) was handed the first one for ever and the node was
// never asked again.
// ---------------------------------------------------------------------------

const abi = [
	{type: 'event', name: 'Pinged', anonymous: false, inputs: [{indexed: false, name: 'n', type: 'uint256'}]},
] as const satisfies Abi;
type TestABI = typeof abi;

const SOURCE: IndexingSource<TestABI> = {
	chainId: '1',
	contracts: [{abi, address: '0x0000000000000000000000000000000000000099', startBlock: 100}],
};

/** A generation whose processor and node each fail the first `n` times, counting what they are asked. */
function aGeneration(failures: {chainId?: number; processorLoad?: number; onLoaded?: number}) {
	const asked = {chainId: 0, processorLoad: 0, onLoaded: 0};
	const provider = {
		async request({method}: {method: string}): Promise<unknown> {
			if (method === 'eth_chainId') {
				if (++asked.chainId <= (failures.chainId ?? 0)) throw new Error('rate limited');
				return '0x1';
			}
			if (method === 'eth_blockNumber') return '0xc8';
			return [];
		},
	};
	const processor = {
		getCodeFingerprint: () => undefined,
		load: async () => {
			if (++asked.processorLoad <= (failures.processorLoad ?? 0)) throw new Error('the storage did not answer');
			return undefined;
		},
		process: async () => undefined,
		reset: async () => {},
		clear: async () => {},
	} as unknown as EventProcessor<TestABI, undefined>;
	/** Its load can fail at the LAST step, where the cursor is already set. */
	class LateFailure extends IndexerGeneration<TestABI> {
		protected override async _onLoad(state: LoadingState) {
			await super._onLoad(state);
			if (state === 'Loaded' && ++asked.onLoaded <= (failures.onLoaded ?? 0)) throw new Error('late');
		}
	}
	const generation = new LateFailure(
		provider as never,
		processor as never,
		SOURCE,
		{stream: {finality: 12}},
		{processorIdentity: identityOf('proc')},
	);
	return {generation, asked};
}

describe('a load that failed', () => {
	it.each(['chainId', 'processorLoad'] as const)('is run again when asked again (%s)', async (step) => {
		const {generation, asked} = aGeneration({[step]: 2});
		await expect(generation.load()).rejects.toThrow();
		await expect(generation.load()).rejects.toThrow();
		const lastSync = await generation.load();
		expect(asked[step]).toBe(3);
		// and one that loaded is kept, as it always was
		expect(await generation.load()).toBe(lastSync);
		expect(asked[step]).toBe(3);
	});

	it('is shared while it is in flight, so two callers cost one', async () => {
		const {generation, asked} = aGeneration({chainId: 1});
		const both = await Promise.allSettled([generation.load(), generation.load()]);
		expect(both.map((one) => one.status)).toEqual(['rejected', 'rejected']);
		expect(asked.chainId).toBe(1);
	});

	it('leaves no cursor behind, so an advance loads instead of going on from half a load', async () => {
		const {generation, asked} = aGeneration({onLoaded: 1});
		await expect(generation.load()).rejects.toThrow('late');
		const lastSync = await generation.indexMore();
		expect(asked.processorLoad).toBe(2);
		expect(asked.onLoaded).toBe(2);
		// it advanced from there: the first range, from the start block
		expect(lastSync).toMatchObject({lastFromBlock: 100, latestBlock: 200});
	});
});

describe('createAction().once', () => {
	it('keeps an answer and not a rejection', async () => {
		let runs = 0;
		const action = createAction<number>(async () => {
			if (++runs === 1) throw new Error('first');
			return runs;
		});
		await expect(action.once()).rejects.toThrow('first');
		expect(await action.once()).toBe(2);
		expect(await action.once()).toBe(2);
		expect(runs).toBe(2);
	});
});
