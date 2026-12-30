import type {Abi} from 'abitype';
import {describe, expect, it} from 'vitest';
import {IndexerGeneration, type LoadingState} from '../src/indexer.js';
import {createAction} from '../src/internal/utils/promises.js';
import type {EventProcessor, IndexingSource} from '../src/types.js';
import {identityOf} from './utils/processorIdentity.js';
import {
	BRANCH_A,
	BRANCH_A_TIP,
	fakeChain,
	fakeProcessor,
	idOf,
	indexToTip,
	makeIndexer,
	memoryStream,
} from './utils/streamCacheWorld.js';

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

// ---------------------------------------------------------------------------
// OVER A STORED STREAM, where a load replays: the case a load made BY an
// advance used to refuse ("indexing... should not replay"), so a generation
// that had lost its load could not get one back from its driver.
// ---------------------------------------------------------------------------
describe('a load over a stored stream', () => {
	/** A stream already written to the tip, a node that fails `eth_chainId` on demand, and a fresh fold over both. */
	async function aStoredStream() {
		const chain = fakeChain([...BRANCH_A], BRANCH_A_TIP);
		const stream = memoryStream();
		const first = makeIndexer(chain, fakeProcessor().processor, stream.keeper);
		await first.load();
		await indexToTip(first);
		const written = stream.events.map(idOf);
		expect(written).toEqual(BRANCH_A.map(idOf));

		let failing = false;
		const provider = {
			async request(args: {method: string}): Promise<unknown> {
				if (failing && args.method === 'eth_chainId') throw new Error('rate limited');
				return chain.provider.request(args);
			},
		} as never;
		let gate: {reached: () => void; open: Promise<void>} | undefined;
		const keeper = {
			...stream.keeper,
			fetchFrom: async (...args: Parameters<typeof stream.keeper.fetchFrom>) => {
				const read = await stream.keeper.fetchFrom(...args);
				// the FIRST read alone waits
				const held = gate;
				gate = undefined;
				held?.reached();
				await held?.open;
				return read;
			},
		};
		const subject = fakeProcessor();
		const indexer = makeIndexer({...chain, provider} as never, subject.processor, keeper);
		return {
			indexer,
			subject,
			stream,
			written,
			fail: (now: boolean) => void (failing = now),
			/** Hold the next read of the stream: `reached` once it is there, `now()` lets it go on. */
			hold() {
				let reached!: () => void;
				let now!: () => void;
				const arrived = new Promise<void>((resolve) => (reached = resolve));
				gate = {reached, open: new Promise<void>((resolve) => (now = resolve))};
				return {reached: arrived, now: () => now()};
			},
		};
	}

	it('is made by the next advance, folding and storing each event once', async () => {
		const {indexer, subject, stream, written, fail} = await aStoredStream();
		fail(true);
		await expect(indexer.load()).rejects.toThrow('rate limited');
		await expect(indexer.indexMore()).rejects.toThrow('rate limited');
		fail(false);
		await indexToTip(indexer);

		expect(subject.batches.flat().map(idOf)).toEqual(written);
		expect(stream.events.map(idOf)).toEqual(written);
		expect(stream.clears).toBe(0);
	});

	it('is had back after an `updateProcessor` whose load failed', async () => {
		const {indexer, subject, stream, written, fail} = await aStoredStream();
		await indexer.load();
		await indexToTip(indexer);
		const next = fakeProcessor();
		fail(true);
		await expect(indexer.updateProcessor(next.processor, {processorIdentity: identityOf('another')})).rejects.toThrow(
			'rate limited',
		);
		fail(false);
		await indexToTip(indexer);

		expect(next.state).toEqual(written);
		expect(stream.events.map(idOf)).toEqual(written);
		expect(subject.batches.flat()).toHaveLength(written.length);
	});

	it('that a reconfigure replaced while it was reading folds nothing beside its replacement', async () => {
		const {indexer, subject, stream, written, hold} = await aStoredStream();
		// the first load is held where it reads the stream, and replaced there
		const release = hold();
		const replaced = indexer.load().catch((error: Error) => error.message);
		await release.reached;
		const next = fakeProcessor();
		const updated = indexer.updateProcessor(next.processor, {processorIdentity: identityOf('another')});
		release.now();
		expect(await replaced).toBe('CancellablePromiseCancelled');
		await updated;
		await indexToTip(indexer);

		expect(next.state).toEqual(written);
		expect(next.batches.flat().map(idOf)).toEqual(written);
		expect(subject.batches).toEqual([]);
		expect(stream.events.map(idOf)).toEqual(written);
		// and the generation is not wedged behind a replay that never ends
		await indexer.updateProcessor(fakeProcessor().processor, {processorIdentity: identityOf('a third')});
		expect((await indexer.indexMore()).lastToBlock).toBe(BRANCH_A_TIP);
	});
});
