import 'fake-indexeddb/auto';
import {describe, expect, it} from 'vitest';
import {EntityEventProcessor, type EntityStateView} from '@etherfold/processor-entities';
import {openForWriting} from '@etherfold/state-store';
import {
	connectToIndexerHost,
	createBrowserStateStore,
	createIndexerState,
	serveIndexerHost,
	type HostProgress,
	type IndexerPort,
} from '../src/index.js';
import {wire} from './utils/port.js';
import {BRANCH_A_TIP, FINALITY, fakeChain, processor, SOURCE, type TestABI} from '../browser/workload.js';

/**
 * A FAILURE DURING THE FIRST LOAD IS ASKED AGAIN, and an app is told of it
 * meanwhile, on both drivers.
 *
 * The load is the one step whose answer the engine keeps ("load only once"), and
 * it kept a REJECTION as well: every retry was handed the first failure back and
 * the node was never asked again. So one timeout or one rate limit on the first
 * `eth_chainId` left a worker host in `loading` until the page was reloaded, with
 * nothing on the port to tell it from a slow one. What each case here counts is
 * the REQUESTS, because a retry that asks nothing looks like a retry from
 * everywhere else.
 */

let counter = 0;
const freshName = () => `load-again-${counter++}-${Math.random().toString(36).slice(2, 8)}`;

const timeout = () => Object.assign(new Error('the request timed out'), {name: 'TimeoutError'});
const rateLimit = () => Object.assign(new Error('Too Many Requests'), {code: -32005, status: 429});

/** The fixture chain, one method of which rejects while `failing()` says so (asked with the attempt's number, from 1). */
function chainFailing(method: string, failing: (attempt: number) => boolean, error: () => Error, afterMs = 0) {
	const chain = fakeChain();
	const asked: Record<string, number> = {};
	return {
		asked,
		provider: {
			async request(args: {method: string; params?: unknown}): Promise<unknown> {
				const attempt = (asked[args.method] = (asked[args.method] ?? 0) + 1);
				if (args.method === method && failing(attempt)) {
					if (afterMs) await new Promise((resolve) => setTimeout(resolve, afterMs));
					throw error();
				}
				return chain.provider.request(args as never);
			},
		} as never,
	};
}

type Chain = ReturnType<typeof chainFailing>;
type Hosted = {port: IndexerPort; pushes: HostProgress[]; close(): void};

const generationOf = (databaseName: string) => ({
	createState: async () => openForWriting(await createBrowserStateStore(processor.entities, {databaseName})),
	createProcessor: (store: EntityStateView) => new EntityEventProcessor<TestABI>(store as never, processor),
});

/** The two DRIVERS, each reached through the port, which is where an app reads progress whatever the shape. */
const drivers: Record<string, (chain: Chain, source?: typeof SOURCE) => Promise<Hosted>> = {
	'the worker host': async (chain, source = SOURCE) => {
		const ends = wire();
		const host = serveIndexerHost<TestABI, EntityStateView>(
			{
				...(generationOf(freshName()) as never as object),
				provider: chain.provider,
				source,
				config: {stream: {finality: FINALITY}},
				tipIntervalInSeconds: 0.05,
			} as never,
			ends.host,
		);
		const port = connectToIndexerHost(ends.tab);
		const pushes: HostProgress[] = [];
		port.onProgress((progress) => void pushes.push(progress));
		return {
			port,
			pushes,
			close() {
				host.dispose();
				port.close();
				ends.close();
			},
		};
	},
	'the in-page host': async (chain, source = SOURCE) => {
		const indexer = createIndexerState<TestABI, EntityStateView>(generationOf(freshName()) as never);
		await indexer.init({provider: chain.provider, source, config: {stream: {finality: FINALITY}}});
		const port = connectToIndexerHost(indexer.mainThreadHost(), {watch: false});
		const pushes: HostProgress[] = [];
		port.onProgress((progress) => void pushes.push(progress));
		await indexer.startAutoIndexing(0.05);
		return {
			port,
			pushes,
			close() {
				port.close();
				indexer.dispose();
			},
		};
	},
};

async function until(satisfied: () => boolean | Promise<boolean>): Promise<void> {
	for (;;) {
		if (await satisfied()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

const atTip = async (hosted: Hosted) => until(async () => (await hosted.port.progress()).phase === 'at-tip');

describe.each(Object.entries(drivers))('a failure during the first load, on %s', (_name, hostOver) => {
	it.each([
		['one failed eth_chainId', (attempt: number) => attempt === 1, () => new Error('no answer'), 0, 1],
		['a timeout', (attempt: number) => attempt === 1, timeout, 30, 1],
		['a rate limit (429)', (attempt: number) => attempt === 1, rateLimit, 0, 1],
		['a failure that lasts, then ends', (attempt: number) => attempt <= 3, rateLimit, 0, 3],
	])(
		'%s: the node is asked again and the index reaches the tip',
		async (_case, failing, error, afterMs, failures) => {
			const chain = chainFailing('eth_chainId', failing, error, afterMs);
			const hosted = await hostOver(chain);
			try {
				await atTip(hosted);
				const progress = await hosted.port.progress();
				expect(progress.lastToBlock).toBe(BRANCH_A_TIP);
				expect(chain.asked['eth_chainId']).toBeGreaterThan(failures);

				// told while it lasted, as a retry and never as the stop `failure` is, and dropped once it was over
				const told = hosted.pushes.filter((push) => push.retrying);
				expect(told.length).toBeGreaterThan(0);
				expect(told[0]!.retrying!.message).toBe(error().message);
				expect(hosted.pushes.every((push) => push.failure === undefined)).toBe(true);
				expect(progress.retrying).toBeUndefined();
			} finally {
				hosted.close();
			}
		},
		15_000,
	);

	it('tells of a failure met AFTER the load too, and drops it once the node answers', async () => {
		const chain = chainFailing('eth_getLogs', (attempt) => attempt <= 25, rateLimit);
		const hosted = await hostOver(chain);
		try {
			await until(async () => (await hosted.port.progress()).retrying !== undefined);
			expect((await hosted.port.progress()).phase).toBe('catching-up');
			await atTip(hosted);
			expect((await hosted.port.progress()).retrying).toBeUndefined();
		} finally {
			hosted.close();
		}
	}, 30_000);
});

describe('a failure during the first load that waiting cannot fix', () => {
	/** publicnode's Sepolia, 2026-12-30, on `eth_getBlockByNumber("0x0")`. */
	const archive = () =>
		Object.assign(
			new Error('Archive requests require a personal token. Get one at: https://crypto.allnodes.com/publicnode'),
			{code: -32602},
		);

	it('stops the worker host and says why, asking for block 0 once', async () => {
		const chain = chainFailing('eth_getBlockByNumber', () => true, archive);
		const hosted = await drivers['the worker host']!(chain, {...SOURCE, genesisHash: `0x${'11'.repeat(32)}`} as never);
		try {
			await until(async () => (await hosted.port.progress()).phase === 'refused');
			const progress = await hosted.port.progress();
			expect(progress.failure?.name).toBe('GenesisBlockNotServedError');
			expect(progress.retrying).toBeUndefined();
			expect(chain.asked['eth_getBlockByNumber']).toBe(1);
		} finally {
			hosted.close();
		}
	});

	it('is thrown by `startAutoIndexing` in the page, as before', async () => {
		const chain = chainFailing('eth_getBlockByNumber', () => true, archive);
		const indexer = createIndexerState<TestABI, EntityStateView>(generationOf(freshName()) as never);
		await indexer.init({
			provider: chain.provider,
			source: {...SOURCE, genesisHash: `0x${'11'.repeat(32)}`} as never,
			config: {stream: {finality: FINALITY}},
		});
		try {
			await expect(indexer.startAutoIndexing(0.05)).rejects.toMatchObject({name: 'GenesisBlockNotServedError'});
			expect(indexer.syncing.$state.autoIndexing).toBe(false);
			expect(indexer.syncing.$state.error?.id).toBe('FAILED_TO_LOAD');
		} finally {
			indexer.dispose();
		}
	});
});

describe('the in-page hook, while its first load fails', () => {
	it('starts, publishes the failure, and clears it once loaded', async () => {
		const chain = chainFailing('eth_chainId', (attempt) => attempt <= 2, rateLimit);
		const indexer = createIndexerState<TestABI, EntityStateView>(generationOf(freshName()) as never);
		await indexer.init({provider: chain.provider, source: SOURCE, config: {stream: {finality: FINALITY}}});
		try {
			expect(await indexer.startAutoIndexing(0.05)).toBe(true);
			expect(indexer.syncing.$state.error?.id).toBe('FAILED_TO_LOAD');
			await until(() => indexer.syncing.$state.lastSync?.lastToBlock === BRANCH_A_TIP);
			expect(indexer.syncing.$state.error).toBeUndefined();
		} finally {
			indexer.dispose();
		}
	});

	it('asks nothing more once it is stopped', async () => {
		const chain = chainFailing('eth_chainId', () => true, rateLimit);
		const indexer = createIndexerState<TestABI, EntityStateView>(generationOf(freshName()) as never);
		await indexer.init({provider: chain.provider, source: SOURCE, config: {stream: {finality: FINALITY}}});
		const port = connectToIndexerHost(indexer.mainThreadHost(), {watch: false});
		try {
			await indexer.startAutoIndexing(0.05);
			await until(() => chain.asked['eth_chainId']! >= 2);
			const stopped = await port.stopIndexing();
			expect(stopped.retrying).toBeUndefined();
			const asked = chain.asked['eth_chainId'];
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(chain.asked['eth_chainId']).toBe(asked);
		} finally {
			port.close();
			indexer.dispose();
		}
	});

	/** A hook whose first `eth_chainId` is held until the test lets it fail. */
	async function heldAtTheFirstRequest() {
		let fail!: () => void;
		const held = new Promise<void>((resolve) => (fail = resolve));
		const chain = fakeChain();
		let asked = 0;
		const indexer = createIndexerState<TestABI, EntityStateView>(generationOf(freshName()) as never);
		await indexer.init({
			provider: {
				async request(args: {method: string}): Promise<unknown> {
					if (args.method === 'eth_chainId' && ++asked === 1) {
						await held;
						throw rateLimit();
					}
					return chain.provider.request(args as never);
				},
			} as never,
			source: SOURCE,
			config: {stream: {finality: FINALITY}},
		});
		const starting = indexer.startAutoIndexing(0.02);
		await until(() => asked === 1);
		return {indexer, starting, fail, asked: () => asked};
	}

	it.each(['stopped', 'demoted', 'disposed'])(
		'is not started again by a load that fails once it was %s',
		async (how) => {
			const {indexer, starting, fail, asked} = await heldAtTheFirstRequest();
			const outcome = starting.catch(() => 'threw');
			if (how === 'stopped') indexer.stopAutoIndexing();
			if (how === 'demoted') indexer.demoteToReader('lease-lost');
			if (how === 'disposed') indexer.dispose();
			fail();
			// a disposed hook has nothing to load, which is thrown as it always was
			expect(await outcome).toBe(how === 'disposed' ? 'threw' : false);
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(asked()).toBe(1);
			expect(indexer.syncing.$state.autoIndexing).toBe(false);
			indexer.dispose();
		},
	);

	it('names a load refused for good on a later attempt as the load, not as a store that refused a write', async () => {
		const chain = chainFailing(
			'eth_getBlockByNumber',
			() => true,
			() => new Error('unused'),
		);
		let first = true;
		const provider = {
			async request(args: {method: string}): Promise<unknown> {
				if (args.method === 'eth_getBlockByNumber') {
					if (first) {
						first = false;
						throw rateLimit();
					}
					throw new Error('Archive requests require a personal token.');
				}
				return (chain.provider as {request(args: unknown): Promise<unknown>}).request(args);
			},
		} as never;
		const indexer = createIndexerState<TestABI, EntityStateView>(generationOf(freshName()) as never);
		await indexer.init({
			provider,
			source: {...SOURCE, genesisHash: `0x${'11'.repeat(32)}`} as never,
			config: {stream: {finality: FINALITY}},
		});
		try {
			await indexer.startAutoIndexing(0.02);
			await until(() => indexer.syncing.$state.autoIndexing === false);
			expect(indexer.syncing.$state.error?.id).toBe('FAILED_TO_LOAD');
			expect(indexer.syncing.$state.error?.message).toContain('Archive requests');
		} finally {
			indexer.dispose();
		}
	});

	it('ends an `indexToLatest` that meets a refusal, or a dispose, while it retries', async () => {
		const refusal = Object.assign(new Error('never'), {name: 'RefusedError', retryable: false});
		for (const end of ['refused', 'disposed']) {
			let asked = 0;
			const chain = fakeChain();
			const indexer = createIndexerState<TestABI, EntityStateView>(generationOf(freshName()) as never);
			await indexer.init({
				provider: {
					async request(args: {method: string}): Promise<unknown> {
						if (args.method === 'eth_chainId') {
							asked++;
							throw asked > 1 && end === 'refused' ? refusal : rateLimit();
						}
						return chain.provider.request(args as never);
					},
				} as never,
				source: SOURCE,
				config: {stream: {finality: FINALITY}},
			});
			const port = connectToIndexerHost(indexer.mainThreadHost(), {watch: false});
			const run = indexer.indexToLatest().catch((error: Error) => error.name);
			await until(() => asked === 1);
			await until(async () => (await port.progress()).retrying !== undefined);
			if (end === 'disposed') indexer.dispose();
			expect(await run).toBe(end === 'refused' ? 'RefusedError' : undefined);
			expect(asked).toBe(end === 'refused' ? 2 : 1);
			if (end === 'refused') expect((await port.progress()).retrying).toBeUndefined();
			port.close();
			indexer.dispose();
		}
	});
});
