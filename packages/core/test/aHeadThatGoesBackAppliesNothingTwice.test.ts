import type {Abi} from 'abitype';
import {describe, expect, it} from 'vitest';
import {GenerationRebuild} from '../src/generation/rebuild.js';
import {
	batchStreamForDelivery,
	cursorSyncedThrough,
	generateStreamFromReplay,
	generateStreamToAppend,
	getFromBlock,
	resolveStreamConfig,
	windowOfStoredStream,
	wireContextOf,
} from '../src/internal/engine/utils.js';
import {StreamWriter} from '../src/stream/writer.js';
import type {LastSync, LogEvent} from '../src/types.js';
import {checkTxInclusion} from '../src/utils/txInclusion.js';
import {ADDRESS, makeLog} from './utils/streamCacheWorld.js';

/**
 * ONE ADDRESS, SEVERAL NODES: THE HEAD GOES BACK AND NOTHING IS APPLIED TWICE.
 *
 * A public RPC address is a balancer in front of several nodes, and two
 * consecutive answers may come from two of them, one a block or more behind. So
 * `eth_blockNumber` goes 243, 244, 243, 244 with no reorg anywhere. The cursor
 * took the lower tip, the next read started a block lower than the one before
 * it, and that block had already left the unconfirmed window, so it read as NEW:
 * delivered twice, refused by the store ("block 231 is already recorded"), and
 * the host stops for good.
 */

const FINALITY = 12;
const CONTEXT = {source: [{startBlock: 0, hash: 'h'}], config: 'cfg', processor: 'proc'};

type Cursor = LastSync<Abi>;
type Event = LogEvent<Abi>;
type Block = {number: number; hash: string; logs: boolean};

const fresh = (): Cursor => ({
	context: CONTEXT,
	latestBlock: 0,
	lastFromBlock: 0,
	lastToBlock: 0,
	unconfirmedBlocks: [],
});

/** What a store enforces: a block goes above the tip, or a retraction took the tip back first. */
function strictStore() {
	let applied: {number: number; hash: string}[] = [];
	return {
		get blocks() {
			return applied.map((block) => `${block.number}:${block.hash}`);
		},
		apply(stream: Event[]) {
			const removed = stream.filter((event) => event.removed);
			if (removed.length > 0) {
				const fork = Math.min(...removed.map((event) => event.blockNumber));
				applied = applied.filter((block) => block.number < fork);
			}
			for (const event of stream) {
				if (event.removed) continue;
				const tip = applied[applied.length - 1]?.number ?? -1;
				if (event.blockNumber <= tip) {
					throw new Error(`block ${event.blockNumber} is offered to a store whose tip is ${tip}`);
				}
				applied.push({number: event.blockNumber, hash: event.blockHash});
			}
		},
	};
}

const logsOf = (chain: readonly Block[], from: number, to: number): Event[] =>
	chain
		.filter((block) => block.logs && block.number >= from && block.number <= to)
		.map((block) => makeLog(block.number, block.hash) as unknown as Event);

const straightChain = (length: number, hasLogs: (number: number) => boolean = () => true): Block[] =>
	Array.from({length}, (_, number) => ({number, hash: `0xa${number}`, logs: hasLogs(number)}));

/** One fetch cycle as the engine and the log fetcher run it, the "no new block" guard included. */
function cycle(
	cursor: Cursor,
	chain: readonly Block[],
	head: number,
	options: {startBlock?: number; to?: number; logsSeenTo?: number} = {},
): {cursor: Cursor; stream: Event[]; from: number} {
	const startBlock = options.startBlock ?? 0;
	const from = getFromBlock(cursor, startBlock, FINALITY);
	const to = Math.min(options.to ?? head, head);
	if (from > to) return {cursor, stream: [], from};
	const {eventStream, newLastSync} = generateStreamToAppend(
		cursor,
		startBlock,
		logsOf(chain, from, Math.min(to, options.logsSeenTo ?? to)),
		{
			newLatestBlock: head,
			newLastFromBlock: from,
			newLastToBlock: to,
			finality: FINALITY,
		},
	);
	return {cursor: newLastSync, stream: eventStream, from};
}

describe('a head that goes back by one, with no reorg', () => {
	it('applies every block once over the heads 243, 244, 243, 244', () => {
		const chain = straightChain(260);
		const store = strictStore();
		let cursor = fresh();
		for (const head of [243, 244, 243, 244]) {
			const step = cycle(cursor, chain, head);
			store.apply(step.stream);
			cursor = step.cursor;
		}
		expect(store.blocks).toEqual(chain.slice(0, 245).map((block) => `${block.number}:${block.hash}`));
	});

	it('stays LEVEL through it: the state still holds block 244, and the cursor says so', () => {
		// what a page shows, and what a loop that runs until `lastToBlock` is
		// `latestBlock` ends on: neither may see a node being behind as work to do
		const chain = straightChain(260);
		let cursor = fresh();
		for (const head of [243, 244]) cursor = cycle(cursor, chain, head).cursor;
		const behind = cycle(cursor, chain, 243);
		expect(behind.stream).toEqual([]);
		expect([behind.cursor.lastToBlock, behind.cursor.latestBlock]).toEqual([244, 244]);
		// so a transaction of block 244 is not reported as missing from the state that holds it
		const txHash = logsOf(chain, 244, 244)[0].transactionHash;
		expect(checkTxInclusion(behind.cursor, [{txHash, minedAtBlock: 244}], FINALITY)[txHash].status).toBe('included');
	});

	it('goes on from a cursor ALREADY SAVED with the lower tip by the version before this one', () => {
		const chain = straightChain(260);
		const store = strictStore();
		store.apply(logsOf(chain, 0, 244));
		// heads 243, 244, 243 as that version left them: 231 is out of the window, and the
		// tip it recorded would read it again
		const saved: Cursor = {
			context: CONTEXT,
			latestBlock: 243,
			lastFromBlock: 232,
			lastToBlock: 243,
			unconfirmedBlocks: Array.from({length: 13}, (_, i) => ({
				number: 232 + i,
				hash: `0xa${232 + i}`,
				events: logsOf(chain, 232 + i, 232 + i),
			})),
		};
		expect(cycle(saved, chain, 244).stream).toEqual([]);
		const step = cycle(saved, chain, 246);
		store.apply(step.stream);
		expect(step.stream.map((event) => event.blockNumber)).toEqual([245, 246]);
	});
});

describe('a node behind, in the middle of a catch-up', () => {
	it('leaves a cursor that reads as level, so a loop to the tip ends', () => {
		const chain = straightChain(1010, (number) => number % 50 === 0);
		let cursor = cycle(fresh(), chain, 1000, {to: 995}).cursor;
		expect([cursor.lastToBlock, cursor.latestBlock]).toEqual([995, 1000]);
		cursor = cycle(cursor, chain, 990).cursor;
		expect([cursor.lastToBlock, cursor.latestBlock]).toEqual([995, 995]);
		expect(cycle(cursor, chain, 1000).stream.map((event) => event.blockNumber)).toEqual([1000]);
	});
});

describe('the chain really is another one, and shorter', () => {
	it('takes back what was replaced, and reads nothing below what left the window', () => {
		const chain = straightChain(245);
		const store = strictStore();
		let cursor = fresh();
		for (const head of [243, 244]) {
			const step = cycle(cursor, chain, head);
			store.apply(step.stream);
			cursor = step.cursor;
		}
		const replaced = [...chain.slice(0, 240), {number: 240, hash: '0xb240', logs: true}];
		for (const head of [240, 240]) {
			const step = cycle(cursor, replaced, head);
			store.apply(step.stream);
			cursor = step.cursor;
		}
		expect(store.blocks).toEqual(replaced.map((block) => `${block.number}:${block.hash}`));
		// the tip is the chain's own again: this is a chain that is shorter, not a node that is behind
		expect([cursor.lastToBlock, cursor.latestBlock]).toEqual([240, 240]);
	});

	it('takes back a block ABOVE the range when one it never saw arrives beneath it', () => {
		// 242 carried nothing of ours and 244 did. The replacement branch has logs in 242
		// and its tip is 242, so the range says nothing about 244 by itself: but 244 stood
		// on the 242 that is gone, and a store cannot put 242 under it.
		const chain = straightChain(245, (number) => number !== 242);
		const store = strictStore();
		let cursor = fresh();
		for (const head of [243, 244]) {
			const step = cycle(cursor, chain, head);
			store.apply(step.stream);
			cursor = step.cursor;
		}
		const replaced = [...straightChain(242), {number: 242, hash: '0xb242', logs: true}];
		// 243 is above the new tip too, so nothing in the range contradicts it either
		const step = cycle(cursor, replaced, 242);
		store.apply(step.stream);
		expect(store.blocks).toEqual(replaced.map((block) => `${block.number}:${block.hash}`));
	});
});

describe('a second fold over the stored stream', () => {
	it('keeps block 142 when 141 was left out of one answer and came back in the next', () => {
		// what the stream holds after that: 141 applied, taken back, applied again. A fold
		// that already holds 141 and 142 meets it again on its way back over the window.
		const chain = straightChain(160);
		const [log141, log142, log143] = [141, 142, 143].map((number) => logsOf(chain, number, number)[0]);
		const held = (event: Event) => ({number: event.blockNumber, hash: event.blockHash, events: [event]});
		const follower: Cursor = {
			context: CONTEXT,
			latestBlock: 142,
			lastFromBlock: 130,
			lastToBlock: 142,
			unconfirmedBlocks: [held(log141), held(log142)],
		};
		const {eventStream, newLastSync} = generateStreamFromReplay(
			follower,
			0,
			[log141, {...log141, removed: true}, log141, log142, log143],
			{newLatestBlock: 143, newLastFromBlock: 130, newLastToBlock: 143, finality: FINALITY},
		);
		expect(eventStream.map((event) => `${event.removed ? '-' : '+'}${event.blockNumber}`)).toEqual(['+143']);
		expect(newLastSync.unconfirmedBlocks.map((block) => block.number)).toEqual([141, 142, 143]);
	});

	it('takes back a held block when another one arrives at its height, its own retraction unread', () => {
		const chain = straightChain(160);
		const [log140, log141] = [140, 141].map((number) => logsOf(chain, number, number)[0]);
		const held = (event: Event) => ({number: event.blockNumber, hash: event.blockHash, events: [event]});
		const follower: Cursor = {
			context: CONTEXT,
			latestBlock: 141,
			lastFromBlock: 129,
			lastToBlock: 141,
			unconfirmedBlocks: [held(log140), held(log141)],
		};
		const replacement = makeLog(141, '0xb141') as unknown as Event;
		const {eventStream} = generateStreamFromReplay(follower, 0, [replacement], {
			newLatestBlock: 141,
			newLastFromBlock: 129,
			newLastToBlock: 141,
			finality: FINALITY,
		});
		expect(eventStream.map((event) => `${event.removed ? '-' : '+'}${event.blockHash}`)).toEqual([
			'-0xa141',
			'+0xb141',
		]);
	});
});

describe('a cursor narrowed to a lower block never skips what it gave up', () => {
	it('resumes right above the cut, even where the last read had started higher', () => {
		const chain = straightChain(260);
		let cursor = fresh();
		for (const head of [243, 244]) cursor = cycle(cursor, chain, head).cursor;
		cursor = cycle(cursor, chain, 240).cursor;
		const narrowed = cursorSyncedThrough(cursor, 228);
		expect(getFromBlock(narrowed, 0, FINALITY)).toBe(229);
	});
});

/** A small seeded generator, so a failing walk can be run again. */
function random(seed: number) {
	let state = seed;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		chance: (p: number) => next() < p,
		int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
	};
}

/**
 * THE WALK: a chain that grows, reorgs (to a shorter one too) within finality,
 * read through nodes that are behind, by a fold that is stopped, reloaded from
 * its saved cursor, capped as a paused one is, and handed ranges cut short.
 *
 * The oracle is the strict store above, and then the chain itself: once a node at
 * the real head has answered, what the store holds is the chain's own blocks,
 * each once, in order.
 */
function walk(seed: number, {logsInEvery}: {logsInEvery: number}) {
	const {chance, int} = random(seed);
	const startBlock = int(0, 20);
	let salt = 0;
	const mine = (number: number): Block => ({
		number,
		hash: `0x${(++salt).toString(16)}f${number}`,
		logs: chance(logsInEvery),
	});
	let chain: Block[] = [];
	for (let i = 0; i <= startBlock + 5; i++) chain.push(mine(i));

	const store = strictStore();
	/** What a stream keeper holds, and a second fold that reads only that, now and then. */
	const rows: Event[] = [];
	const followerStore = strictStore();
	let follower = fresh();
	let cursor = fresh();
	/** The highest head any node answered: nothing at or below it by `FINALITY` is ever replaced. */
	let highest = 0;
	let pausedAt: number | undefined;

	const truth = (to: number) =>
		chain.filter((b) => b.logs && b.number >= startBlock && b.number <= to).map((b) => `${b.number}:${b.hash}`);

	const follow = (mayStop: boolean) => {
		const from = getFromBlock(follower, startBlock, FINALITY);
		if (cursor.latestBlock === 0) return;
		const {eventStream, newLastSync} = generateStreamFromReplay(
			follower,
			startBlock,
			rows.filter((event) => event.blockNumber >= from),
			{
				newLatestBlock: cursor.latestBlock,
				newLastFromBlock: from,
				newLastToBlock: cursor.lastToBlock,
				finality: FINALITY,
			},
		);
		// as it is delivered: cut so that no call both applies a block and takes it back,
		// each with the cursor that is true of it, so it may stop between any two
		for (const batch of batchStreamForDelivery(eventStream, newLastSync, int(1, 5))) {
			followerStore.apply(batch.events);
			follower = batch.lastSync;
			if (mayStop && chance(0.2)) return;
		}
		follower = newLastSync;
	};

	for (let step = 0; step < 120; step++) {
		const grow = chance(0.05) ? int(10, 40) : int(0, 2);
		for (let i = 0; i < grow; i++) chain.push(mine(chain.length));
		if (chance(0.15)) {
			// the whole unconfirmed window may be replaced, and by fewer blocks
			const settled = Math.max(highest - FINALITY, startBlock);
			const fork = int(Math.min(settled, chain.length - 1) + 1, chain.length);
			const replacements = int(0, chain.length - fork + 1);
			chain = chain.slice(0, fork);
			for (let i = 0; i < replacements; i++) chain.push(mine(chain.length));
		}
		const tip = chain.length - 1;
		const head = chance(0.4) ? Math.max(0, tip - int(1, chance(0.2) ? FINALITY + 4 : 3)) : tip;
		if (pausedAt === undefined && cursor.latestBlock > 0 && chance(0.05)) pausedAt = cursor.lastToBlock;
		else if (pausedAt !== undefined && chance(0.3)) pausedAt = undefined;

		const from = getFromBlock(cursor, startBlock, FINALITY);
		const to = Math.min(pausedAt ?? head, chance(0.1) ? from + int(0, 15) : head, head);
		const before = cursor;
		// the logs may come from another node than the head did, one that leaves out what it
		// has not seen instead of refusing the range
		const logsSeenTo = chance(0.15) ? tip - int(1, 3) : undefined;
		const done = cycle(cursor, chain, head, {startBlock, to, logsSeenTo});
		if (done.cursor !== before) highest = Math.max(highest, head);
		store.apply(done.stream);
		rows.push(...done.stream);
		cursor = done.cursor;
		// the cursor never claims a block the fold was not through, nor a tip beneath it
		expect(cursor.latestBlock).toBeGreaterThanOrEqual(cursor.lastToBlock);

		// a tab closed here and opened again: the cursor is what was written
		if (chance(0.1)) cursor = JSON.parse(JSON.stringify(cursor)) as Cursor;
		// the split writer keeps no window: it walks one out of the rows it stored
		if (chance(0.2)) {
			const tail = rows.filter((event) => event.blockNumber >= cursor.lastToBlock - FINALITY);
			cursor = {...cursor, unconfirmedBlocks: windowOfStoredStream(tail, cursor.lastToBlock, FINALITY)};
		}
		if (chance(0.3)) follow(true);
	}

	// a node at the real head answers, twice, with one block more than the walk ever saw
	while (chain.length <= highest + 1) chain.push(mine(chain.length));
	for (let i = 0; i < 2; i++) {
		const done = cycle(cursor, chain, chain.length - 1, {startBlock});
		store.apply(done.stream);
		rows.push(...done.stream);
		cursor = done.cursor;
	}
	follow(false);
	expect(store.blocks).toEqual(truth(chain.length - 1));
	expect(followerStore.blocks).toEqual(truth(chain.length - 1));
	expect([cursor.lastToBlock, cursor.latestBlock]).toEqual([chain.length - 1, chain.length - 1]);
}

/**
 * THE SPLIT SHAPE over one stream held in memory: the writer that appends what it
 * fetched, and a fold handed each delta or reading the rows back in chunks. The
 * port below answers as `storedEmissionReplaySource` does over SQL.
 */
function splitDeployment(startBlock: number) {
	const source = {chainId: '1', contracts: [{abi: [] as unknown as Abi, address: ADDRESS, startBlock}]} as never;
	const rows: Event[] = [];
	let claim: {latestBlock: number; lastFromBlock: number; lastToBlock: number} | undefined;
	const store = strictStore();
	let saved: {lastSync: Cursor; state: undefined} | undefined;
	const rebuild = new GenerationRebuild<Abi, unknown>(
		{
			load: async () => saved,
			process: async (stream: Event[], lastSync: Cursor) => {
				store.apply(stream);
				saved = {lastSync: JSON.parse(JSON.stringify(lastSync)), state: undefined};
			},
		} as never,
		source,
		{
			stream: 'the-stream',
			streamConfig: resolveStreamConfig({finality: FINALITY}),
			processorIdentity: 'sha256:fold',
			replay: {
				async readChunk({fromBlock, foldedThrough, maxEmissions}) {
					if (!claim) return {status: 'absent'};
					const probe = rows.map((event) => event.blockNumber).filter((number) => number >= fromBlock);
					probe.sort((a, b) => a - b);
					const cut = probe.length > maxEmissions ? probe[maxEmissions] - 1 : claim.lastToBlock;
					const lastToBlock = Math.min(claim.lastToBlock, Math.max(cut, foldedThrough + 1, fromBlock));
					const truncated = lastToBlock < claim.lastToBlock;
					return {
						status: 'chunk',
						eventStream: rows.filter(
							(event) => event.blockNumber >= fromBlock && (!truncated || event.blockNumber <= lastToBlock),
						),
						lastFromBlock: fromBlock,
						lastToBlock,
						latestBlock: claim.latestBlock,
						truncated,
						highWater: rows.length,
					};
				},
			},
		},
	);
	let taken = true;
	const writer = new StreamWriter<Abi>(source, {
		stream: {finality: FINALITY},
		cursor: {readStreamCursor: async () => claim && ({...claim, tail: rows} as never)},
		appendEmissions: async ({emissions, coverage}) => {
			rows.push(...(emissions as unknown as Event[]));
			claim = coverage;
		},
		deliver: async (delta) => {
			if (taken) await rebuild.follow(delta);
		},
	});
	return {
		store,
		rebuild,
		get cursor() {
			return saved?.lastSync;
		},
		/** One fetch cycle; `reachesTheFold: false` is a process killed between the append and the fold. */
		async fetch(chain: readonly Block[], head: number, options: {to?: number; reachesTheFold?: boolean} = {}) {
			const fromBlock = await writer.expectedFromBlock();
			const toBlock = Math.min(options.to ?? head, head);
			if (fromBlock > toBlock) return;
			taken = options.reachesTheFold ?? true;
			await writer.receive({
				context: wireContextOf(source, resolveStreamConfig({finality: FINALITY})),
				fromBlock,
				toBlock,
				latestBlock: head,
				logs: logsOf(chain, fromBlock, toBlock),
			} as never);
		},
	};
}

const marksOf = (chain: readonly Block[], from: number) =>
	chain.filter((block) => block.logs && block.number >= from).map((block) => `${block.number}:${block.hash}`);

describe('a fold over a stream another process writes', () => {
	it('does not take a delta that begins where it resumes but not where it stands', async () => {
		const chain = straightChain(251);
		const split = splitDeployment(200);
		await split.fetch(chain, 243, {reachesTheFold: false});
		await split.fetch(chain, 244, {reachesTheFold: false});
		// cut by its budget inside the finality window: both now resume at 232
		await split.rebuild.more({maxEmissions: 32});
		expect([split.cursor?.lastToBlock, split.cursor?.latestBlock]).toEqual([231, 244]);
		await split.fetch(chain, 250);
		await split.rebuild.more();
		expect(split.store.blocks).toEqual(marksOf(chain, 200));
	});

	it('takes back what a shorter chain lost, and what was replaced at the head, when it reads the rows', async () => {
		const chain = straightChain(245);
		const split = splitDeployment(200);
		await split.fetch(chain, 244);
		const shorter = [...chain.slice(0, 240), {number: 240, hash: '0xb240', logs: true}];
		await split.fetch(shorter, 240, {reachesTheFold: false});
		await split.rebuild.more();
		expect(split.store.blocks).toEqual(marksOf(shorter, 200));
		// the same height again, so the stream's claim does not move
		const replaced = [...chain.slice(0, 240), {number: 240, hash: '0xc240', logs: true}];
		await split.fetch(replaced, 240, {reachesTheFold: false});
		await split.rebuild.more();
		expect(split.store.blocks).toEqual(marksOf(replaced, 200));
	});

	it('ends where the chain does over random heads, budgets and lost deltas', async () => {
		for (let seed = 1; seed <= 300; seed++) {
			const {chance, int} = random(seed);
			let salt = 0;
			const mine = (number: number): Block => ({
				number,
				hash: `0x${(++salt).toString(16)}f${number}`,
				logs: chance(0.7),
			});
			let chain = Array.from({length: 20}, (_, number) => mine(number));
			const split = splitDeployment(5);
			let highest = 0;
			try {
				for (let step = 0; step < 60; step++) {
					for (let i = chance(0.1) ? int(10, 30) : int(0, 2); i > 0; i--) chain.push(mine(chain.length));
					if (chance(0.2)) {
						const fork = int(Math.min(Math.max(highest - FINALITY, 5), chain.length - 1) + 1, chain.length);
						const blocks = int(0, chain.length - fork + 1);
						chain = chain.slice(0, fork);
						for (let i = 0; i < blocks; i++) chain.push(mine(chain.length));
					}
					const tip = chain.length - 1;
					const head = chance(0.4) ? tip - int(1, 3) : tip;
					const to = chance(0.1) ? head - int(0, 8) : head;
					highest = Math.max(highest, head);
					await split.fetch(chain, head, {to, reachesTheFold: chance(0.6)});
					if (chance(0.4)) await split.rebuild.more({maxEmissions: int(1, 30)});
				}
				while (chain.length <= highest + 1) chain.push(mine(chain.length));
				await split.fetch(chain, chain.length - 1);
				await split.fetch(chain, chain.length - 1);
				for (let i = 0; i < 400 && !(await split.rebuild.more()).complete; i++);
				expect(split.store.blocks).toEqual(marksOf(chain, 5));
			} catch (error) {
				throw new Error(`seed ${seed}: ${(error as Error).message}`, {cause: error});
			}
		}
	});
});

describe('a random walk of heads applies each block exactly once', () => {
	for (const logsInEvery of [1, 0.5, 0.15]) {
		it(`with our logs in ${logsInEvery * 100}% of the blocks`, () => {
			for (let seed = 1; seed <= 400; seed++) {
				try {
					walk(seed, {logsInEvery});
				} catch (error) {
					throw new Error(`seed ${seed}: ${(error as Error).message}`, {cause: error});
				}
			}
		});
	}
});
