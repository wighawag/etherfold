import 'fake-indexeddb/auto';
import {describe, expect, it} from 'vitest';
import {EntityEventProcessor, EntityStateView} from '@etherfold/processor-entities';
import {openMemoryGenerationRegistry} from '@etherfold/core';
import {openForWriting} from '@etherfold/state-store';
import {
	connectToIndexerHost,
	createBrowserStateStore,
	createIndexerState,
	serveIndexerHost,
	type HostAccess,
	type IndexerHost,
	type IndexerPort,
} from '../src/index.js';
import {wire} from './utils/port.js';
import {
	BRANCH_A_EXTENDED,
	BRANCH_A_EXTENDED_TIP,
	BRANCH_A_TIP,
	FINALITY,
	fakeChain,
	processor,
	SOURCE,
	type TestABI,
} from '../browser/workload.js';

/**
 * A TAB WAKES ITS HOST ON A NEW HEAD instead of waiting out the tip rest.
 *
 * For a chain the app controls, the tab knows of a block the moment it gets the
 * receipt, and a host resting `tipIntervalInSeconds` at the tip makes every board
 * that waits on the fold wait that long (conquest-bootstrap-spikes, spike 8 and
 * spike 11 Q6: 3.9 s of lag on the default rest, 9 to 16 ms woken). Here the rest is
 * a MINUTE, so a host that folds the new block within the case's few seconds was
 * woken and did not poll.
 *
 * Both drivers are covered, the worker host's (`serve.ts`) and the main thread's
 * (`createIndexerState`), because they are two schedulers behind one case
 * (`host/cases.ts`).
 */

let counter = 0;
const freshName = () => `woken-host-${counter++}-${Math.random().toString(36).slice(2, 8)}`;

const A_MINUTE = 60;

/** The fake chain, with the next `eth_getLogs` held open on request. */
function holdableChain() {
	const chain = fakeChain();
	const underlying = chain.provider.request.bind(chain.provider);
	let holding: {announce: () => void; held: Promise<void>} | undefined;
	let failing = false;
	return {
		...chain,
		/** Every `eth_getLogs` fails, retryably, until `heal`; the host then waits out its retry pause. */
		breakFetching() {
			failing = true;
		},
		heal() {
			failing = false;
		},
		holdNextFetch(): {reached: Promise<void>; release: () => void} {
			let announce!: () => void;
			let release!: () => void;
			const reached = new Promise<void>((resolve) => (announce = resolve));
			const held = new Promise<void>((resolve) => (release = resolve));
			holding = {announce, held};
			return {reached, release};
		},
		provider: {
			async request(args: {method: string; params?: unknown}): Promise<unknown> {
				if (args.method === 'eth_getLogs' && failing) {
					chain.calls.push(args.method);
					throw new Error('a transient node failure');
				}
				if (args.method === 'eth_getLogs' && holding) {
					const waiting = holding;
					holding = undefined;
					waiting.announce();
					await waiting.held;
				}
				return underlying(args as never);
			},
		} as never,
	};
}

type Chain = ReturnType<typeof holdableChain>;

async function workerHost(access: HostAccess, databaseName: string, chain: Chain): Promise<IndexerHost> {
	return serveIndexerHost<TestABI, EntityStateView>(
		{
			registry: await openMemoryGenerationRegistry({maxGenerations: 2, maxStreams: 2}),
			createState: async (context) =>
				openForWriting(
					await createBrowserStateStore(processor.entities, {databaseName: `${databaseName}-${context.stream}`}),
				),
			createProcessor: (store) => new EntityEventProcessor<TestABI>(store, processor),
			provider: chain.provider,
			source: SOURCE,
			config: {stream: {finality: FINALITY}},
			tipIntervalInSeconds: A_MINUTE,
		},
		access,
	);
}

/** Ask until the fold reaches `block`, failing with what the host reported if it never does. */
async function untilFolded(port: IndexerPort, block: number, attempts = 300): Promise<void> {
	let progress = await port.progress();
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (progress.failure) throw new Error(`the host stopped: ${progress.failure.message}`);
		if (progress.latestBlock === block && progress.lastToBlock === block) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
		progress = await port.progress();
	}
	throw new Error(`the fold never reached ${block}: ${JSON.stringify(progress)}`);
}

/**
 * Wait until the woken cycle has FAILED: its fetches (the fetcher retries inside a
 * cycle before giving up) have started and then stopped for a while.
 */
async function untilTheCycleFailed(chain: Chain, before: number): Promise<number> {
	const fetches = () => chain.callsByMethod().eth_getLogs ?? 0;
	for (let attempt = 0; attempt < 200 && fetches() === before; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	let seen = fetches();
	for (let quiet = 0; quiet < 15; ) {
		await new Promise((resolve) => setTimeout(resolve, 10));
		if (fetches() === seen) quiet++;
		else ((seen = fetches()), (quiet = 0));
	}
	expect(seen).toBeGreaterThan(before);
	return seen;
}

/** Let any timer-driven cycle run, so "nothing happened" is a claim about a real window. */
const aMoment = () => new Promise((resolve) => setTimeout(resolve, 200));

describe('a tab wakes its host on a new head', () => {
	it('folds the new block at once on the worker host, resting a minute at the tip', async () => {
		const ends = wire();
		const chain = holdableChain();
		const host = await workerHost(ends.host, freshName(), chain);
		const port = connectToIndexerHost(ends.tab, {watch: false});
		try {
			await untilFolded(port, BRANCH_A_TIP);
			chain.serve(BRANCH_A_EXTENDED, BRANCH_A_EXTENDED_TIP);
			// resting: without a wake the new block waits for the minute to pass
			await aMoment();
			expect((await port.progress()).lastToBlock).toBe(BRANCH_A_TIP);

			await port.wake();
			await untilFolded(port, BRANCH_A_EXTENDED_TIP);
		} finally {
			host.dispose();
			port.close();
			ends.close();
		}
	});

	it('does not lose a wake that arrives while a cycle is in flight', async () => {
		const ends = wire();
		const chain = holdableChain();
		const host = await workerHost(ends.host, freshName(), chain);
		const port = connectToIndexerHost(ends.tab, {watch: false});
		try {
			await untilFolded(port, BRANCH_A_TIP);
			// a cycle is started by a wake and held INSIDE its fetch, after it asked for
			// the tip; the block it does not know about is mined, and announced, then
			const hold = chain.holdNextFetch();
			await port.wake();
			await hold.reached;
			chain.serve(BRANCH_A_EXTENDED, BRANCH_A_EXTENDED_TIP);
			await port.wake();
			hold.release();
			// the held cycle lands at the old tip and would rest a minute; the remembered
			// wake skips that rest once
			await untilFolded(port, BRANCH_A_EXTENDED_TIP);
		} finally {
			host.dispose();
			port.close();
			ends.close();
		}
	});

	it('is a hint and not a start: a stopped host stays stopped', async () => {
		const ends = wire();
		const chain = holdableChain();
		const host = await workerHost(ends.host, freshName(), chain);
		const port = connectToIndexerHost(ends.tab, {watch: false});
		try {
			await untilFolded(port, BRANCH_A_TIP);
			await port.stopIndexing();
			const asked = chain.ranges.length;
			chain.serve(BRANCH_A_EXTENDED, BRANCH_A_EXTENDED_TIP);
			await port.wake();
			await aMoment();
			expect(chain.ranges.length).toBe(asked);
			expect((await port.progress()).indexing).toBe(false);

			// started again, nothing about the earlier wake lingers to matter: it folds
			await port.startIndexing();
			await untilFolded(port, BRANCH_A_EXTENDED_TIP);
		} finally {
			host.dispose();
			port.close();
			ends.close();
		}
	});

	it('folds the new block at once on the main thread, resting a minute at the tip', async () => {
		const databaseName = freshName();
		const chain = holdableChain();
		const indexer = createIndexerState<TestABI, EntityStateView>({
			createState: async () => openForWriting(await createBrowserStateStore(processor.entities, {databaseName})),
			createProcessor: (store) => new EntityEventProcessor<TestABI>(store, processor),
		});
		await indexer.init({provider: chain.provider, source: SOURCE, config: {stream: {finality: FINALITY}}});
		const port = connectToIndexerHost(indexer.mainThreadHost(), {watch: false});
		try {
			await indexer.startAutoIndexing(A_MINUTE);
			await untilFolded(port, BRANCH_A_TIP);
			chain.serve(BRANCH_A_EXTENDED, BRANCH_A_EXTENDED_TIP);
			await aMoment();
			expect((await port.progress()).lastToBlock).toBe(BRANCH_A_TIP);

			// over the port, as a tab holding only a port would
			await port.wake();
			await untilFolded(port, BRANCH_A_EXTENDED_TIP);
		} finally {
			port.close();
			indexer.dispose();
		}
	});

	it('does not lose a wake mid-cycle on the main thread, and runs no second cycle beside the held one', async () => {
		const databaseName = freshName();
		const chain = holdableChain();
		const indexer = createIndexerState<TestABI, EntityStateView>({
			createState: async () => openForWriting(await createBrowserStateStore(processor.entities, {databaseName})),
			createProcessor: (store) => new EntityEventProcessor<TestABI>(store, processor),
		});
		await indexer.init({provider: chain.provider, source: SOURCE, config: {stream: {finality: FINALITY}}});
		const port = connectToIndexerHost(indexer.mainThreadHost(), {watch: false});
		try {
			await indexer.startAutoIndexing(A_MINUTE);
			await untilFolded(port, BRANCH_A_TIP);
			const hold = chain.holdNextFetch();
			// the hook's own verb, the same function the port case reaches
			indexer.wake();
			await hold.reached;
			const fetchesWhileHeld = chain.ranges.length;
			chain.serve(BRANCH_A_EXTENDED, BRANCH_A_EXTENDED_TIP);
			indexer.wake();
			indexer.wake();
			// a second cycle beside the held one would have fetched by now
			await aMoment();
			expect(chain.ranges.length).toBe(fetchesWhileHeld);
			hold.release();
			await untilFolded(port, BRANCH_A_EXTENDED_TIP);
		} finally {
			port.close();
			indexer.dispose();
		}
	});

	it('does not cut the retry pause short on the worker host', async () => {
		const ends = wire();
		const chain = holdableChain();
		const host = await workerHost(ends.host, freshName(), chain);
		const port = connectToIndexerHost(ends.tab, {watch: false});
		try {
			await untilFolded(port, BRANCH_A_TIP);
			chain.serve(BRANCH_A_EXTENDED, BRANCH_A_EXTENDED_TIP);
			chain.breakFetching();
			const before = chain.callsByMethod().eth_getLogs ?? 0;
			await port.wake();
			// the woken cycle fails and the host pauses a second before retrying
			const failed = await untilTheCycleFailed(chain, before);
			await port.wake();
			await port.wake();
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(chain.callsByMethod().eth_getLogs ?? 0).toBe(failed);
			// the retry comes on its own, and folds
			chain.heal();
			await untilFolded(port, BRANCH_A_EXTENDED_TIP);
		} finally {
			host.dispose();
			port.close();
			ends.close();
		}
	});

	it('does not cut the retry pause short on the main thread', async () => {
		const databaseName = freshName();
		const chain = holdableChain();
		const indexer = createIndexerState<TestABI, EntityStateView>({
			createState: async () => openForWriting(await createBrowserStateStore(processor.entities, {databaseName})),
			createProcessor: (store) => new EntityEventProcessor<TestABI>(store, processor),
		});
		await indexer.init({provider: chain.provider, source: SOURCE, config: {stream: {finality: FINALITY}}});
		const port = connectToIndexerHost(indexer.mainThreadHost(), {watch: false});
		try {
			// a pause of a minute after a failure: a wake that ended it would fetch at once
			await indexer.startAutoIndexing(A_MINUTE);
			await untilFolded(port, BRANCH_A_TIP);
			chain.serve(BRANCH_A_EXTENDED, BRANCH_A_EXTENDED_TIP);
			chain.breakFetching();
			const before = chain.callsByMethod().eth_getLogs ?? 0;
			indexer.wake();
			const failed = await untilTheCycleFailed(chain, before);
			await aMoment();
			indexer.wake();
			await port.wake();
			await aMoment();
			expect(chain.callsByMethod().eth_getLogs ?? 0).toBe(failed);
		} finally {
			port.close();
			indexer.dispose();
		}
	});
});
