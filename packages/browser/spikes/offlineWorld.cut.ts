import type {CodeUnderTest, RunContext, RunResult} from 'playwright-browser-harness/contract';
import {captureEnv} from 'playwright-browser-harness/contract';
import {createLogDecoder, type IncludedEIP1193Log, type LogEvent} from '@etherfold/core';
import {applyEventStream, SYNC_CURSOR_KEY, type EntityProcessor} from '@etherfold/processor-entities';
import {
	MemoryStateStore,
	openForWriting,
	type StateStoreBackend,
	type WritableStateStore,
} from '@etherfold/state-store';
import {IndexedDBStateStore} from '@etherfold/state-store-indexeddb';
import {createMemoryStateStore, type BrowserMemoryStateStore} from '../src/index.js';
import {PatchStateStore} from '@etherfold/state-store-patch';

/**
 * AN OFFLINE WORLD'S FOLD, ON INDEXEDDB OR IN MEMORY, AND WHAT A RELOAD COSTS.
 *
 * For a chain that runs in the tab (jolly-roger's `with/embedded-chain`), the
 * fold's state need not be durable: the raw logs the indexer fetched are already
 * kept in the STREAM cache (`keepStreamOnIndexedDB`, one append per fetch), and a
 * reload re-folds that stream rather than the chain. So the state can live in
 * memory (`MemoryStateStore`; `@etherfold/state-store-patch` is measured beside it
 * as `patch`), and the price moves from every block
 * to every reload. This measures both sides on the real path: spike 8's game as
 * real ABI-encoded logs, decoded as the indexer decodes them (`createLogDecoder`),
 * folded by spike 8's processor through `applyEventStream`, one block per call as
 * a woken host folds at the tip, with the stream append each fetch makes (one
 * `readwrite` transaction: read the stream's cursor, put the segment and the
 * cursor, as `keepStreamOnIndexedDB` does).
 *
 * After the game, the RELOAD: a fresh store, every stored segment read back,
 * decoded and re-folded in one `applyEventStream` (on IndexedDB, the reopened
 * store is already there and only its first read is timed).
 */

const ABI = [
	{
		type: 'event',
		name: 'FleetSent',
		inputs: [
			{indexed: true, name: 'key', type: 'bytes32'},
			{indexed: false, name: 'empire', type: 'address'},
			{indexed: false, name: 'from', type: 'uint256'},
			{indexed: false, name: 'ships', type: 'uint256'},
			{indexed: false, name: 'launch', type: 'uint256'},
		],
	},
	{
		type: 'event',
		name: 'FleetLanded',
		inputs: [
			{indexed: true, name: 'key', type: 'bytes32'},
			{indexed: false, name: 'empire', type: 'address'},
			{indexed: false, name: 'to', type: 'uint256'},
			{indexed: false, name: 'ships', type: 'uint256'},
			{indexed: false, name: 'reinforcement', type: 'bool'},
		],
	},
	{
		type: 'event',
		name: 'Settled',
		inputs: [
			{indexed: true, name: 'loc', type: 'uint256'},
			{indexed: false, name: 'owner', type: 'address'},
			{indexed: false, name: 'ships', type: 'uint256'},
			{indexed: false, name: 'cycle', type: 'uint256'},
		],
	},
	{
		type: 'event',
		name: 'CycleAdvanced',
		inputs: [
			{indexed: false, name: 'cycleNumber', type: 'uint256'},
			{indexed: false, name: 'commiting', type: 'bool'},
		],
	},
] as const;
type GameABI = typeof ABI;
/** Each event's selector, `keccak256` of its signature (viem's `toEventSelector`). */
const TOPIC0 = {
	FleetSent: '0x55766b807b6ced220f213a601b2ea662fc95353ec9b0f541f22c1d53f1b19690',
	FleetLanded: '0x3eade6b3d775c144e13f4f7e50bfc72e13ebd7f53c9ad0c2116b4036028003f6',
	Settled: '0x7f5920f48fa11434ef5ffb7b29c2915859ad72e6f9987cfafb6e204e22ca3a41',
	CycleAdvanced: '0x27ada6b04d8917e69199978f27a151d917ebf2522e66d0552e377786a54ec4f8',
} as const;
const GAME = '0x00000000000000000000000000000000000000aa' as const;

/** spike 8's board and its processor (conquest-bootstrap-spikes spike 8, `src/processor.ts`). */
const ENTITIES = [
	{name: 'system', id: ['w', 'loc'], fields: {owner: 'text', ships: 'integer', settledCycle: 'integer'}},
	{name: 'fleet', id: ['w', 'key'], fields: {empire: 'text', from: 'text', ships: 'integer', launch: 'integer'}},
	{name: 'landing', id: ['loc', 'key'], fields: {empire: 'text', ships: 'integer', reinforcement: 'integer'}},
	{name: 'cycle', id: ['id'], fields: {cycleNumber: 'integer', commiting: 'integer'}},
] as const;
/* eslint-disable @typescript-eslint/no-explicit-any */
const processor = {
	entities: ENTITIES,
	onFleetSent(state: any, event: any) {
		const a = event.args;
		state.set(
			'fleet',
			{w: 'w', key: a.key},
			{empire: a.empire, from: a.from.toString(), ships: Number(a.ships), launch: Number(a.launch)},
		);
	},
	onFleetLanded(state: any, event: any) {
		const a = event.args;
		state.delete('fleet', {w: 'w', key: a.key});
		state.set(
			'landing',
			{loc: a.to.toString(), key: a.key},
			{empire: a.empire, ships: Number(a.ships), reinforcement: a.reinforcement ? 1 : 0},
		);
	},
	onSettled(state: any, event: any) {
		const a = event.args;
		state.set(
			'system',
			{w: 'w', loc: a.loc.toString()},
			{owner: a.owner, ships: Number(a.ships), settledCycle: Number(a.cycle)},
		);
	},
	onCycleAdvanced(state: any, event: any) {
		state.set(
			'cycle',
			{id: 'singleton'},
			{cycleNumber: Number(event.args.cycleNumber), commiting: event.args.commiting ? 1 : 0},
		);
	},
} as unknown as EntityProcessor<GameABI>;
/* eslint-enable @typescript-eslint/no-explicit-any */

type Params = {
	/** `snapshots`: `createMemoryStateStore` from `@etherfold/browser`, saving a snapshot every `everyBlocks`. */
	store?: 'indexeddb' | 'memory' | 'patch' | 'snapshots';
	everyBlocks?: number;
	cycles?: number;
	/** Fetch and fold once per CYCLE (a host woken when the cycle ends), not once per block. */
	perCycle?: boolean;
};

function prng(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const hex = (rand: () => number, bytes: number) =>
	`0x${Array.from({length: bytes}, () =>
		Math.floor(rand() * 256)
			.toString(16)
			.padStart(2, '0'),
	).join('')}` as `0x${string}`;

/** The game, as the logs of each block: spike 8's heavy play (14 blocks, 56 fleets sent and landed a cycle). */
function* game(cycles: number): Generator<{cycle: number; blocks: IncludedEIP1193Log[][]}> {
	const rand = prng(42);
	const empires = [hex(rand, 20), hex(rand, 20), hex(rand, 20), hex(rand, 20)];
	const systems: bigint[] = [];
	let inFlight: {key: `0x${string}`; empire: `0x${string}`; ships: bigint}[] = [];
	let blockNumber = 0;
	let logIndex = 0;
	// every input is a static 32-byte word (bytes32, address, uint256, bool), so a
	// log encodes by hand: topic0, the indexed words, the rest as data
	const word = (value: unknown) =>
		(typeof value === 'string'
			? value.slice(2).padStart(64, '0')
			: (typeof value === 'boolean' ? (value ? 1n : 0n) : (value as bigint)).toString(16).padStart(64, '0')
		).toLowerCase();
	const log = (eventName: keyof typeof TOPIC0, args: Record<string, unknown>) => {
		const event = ABI.find((item) => item.name === eventName)!;
		return {
			topics: [
				TOPIC0[eventName],
				...event.inputs.filter((input) => input.indexed).map((input) => `0x${word(args[input.name])}`),
			] as `0x${string}`[],
			data: `0x${event.inputs
				.filter((input) => !input.indexed)
				.map((input) => word(args[input.name]))
				.join('')}` as `0x${string}`,
		};
	};
	for (let cycle = 1; cycle <= cycles; cycle++) {
		const encoded: {topics: `0x${string}`[]; data: `0x${string}`}[] = [];
		for (let i = 0; i < 15; i++) {
			const loc = BigInt(Math.floor(rand() * 2 ** 40));
			systems.push(loc);
			encoded.push(log('Settled', {loc, owner: empires[Math.floor(rand() * 4)], ships: 10n, cycle: BigInt(cycle)}));
		}
		for (const fleet of inFlight) {
			const to = systems[Math.floor(rand() * systems.length)];
			encoded.push(log('FleetLanded', {...fleet, to, reinforcement: false}));
			encoded.push(log('Settled', {loc: to, owner: fleet.empire, ships: fleet.ships, cycle: BigInt(cycle)}));
		}
		const sent: typeof inFlight = [];
		for (let i = 0; i < 56; i++) {
			const fleet = {
				key: hex(rand, 32),
				empire: empires[Math.floor(rand() * 4)],
				ships: BigInt(1 + Math.floor(rand() * 50)),
			};
			sent.push(fleet);
			const from = systems[Math.floor(rand() * systems.length)];
			encoded.push(log('FleetSent', {...fleet, from, launch: BigInt(cycle)}));
		}
		inFlight = sent;
		const perBlock = Math.ceil(encoded.length / 13);
		const blocks: IncludedEIP1193Log[][] = [];
		for (let b = 0; b < 14; b++) {
			blockNumber++;
			const slice =
				b === 13
					? [log('CycleAdvanced', {cycleNumber: BigInt(cycle), commiting: true})]
					: encoded.slice(b * perBlock, (b + 1) * perBlock);
			const blockHash = `0x${blockNumber.toString(16).padStart(64, '0')}`;
			blocks.push(
				slice.map(
					(one) =>
						({
							address: GAME,
							topics: one.topics,
							data: one.data,
							blockNumber: `0x${blockNumber.toString(16)}`,
							blockHash,
							transactionHash: `0x${(logIndex + 1).toString(16).padStart(64, '0')}`,
							transactionIndex: '0x0',
							logIndex: `0x${(logIndex++).toString(16)}`,
							blockTimestamp: `0x${(1_700_000_000 + blockNumber).toString(16)}`,
							removed: false,
						}) as unknown as IncludedEIP1193Log,
				),
			);
		}
		yield {cycle, blocks};
	}
}

const lastSyncAt = (block: number) => ({
	context: {source: [{startBlock: 0, hash: 'h'}], config: 'cfg', processor: 'proc'},
	latestBlock: block,
	lastFromBlock: block,
	lastToBlock: block,
	unconfirmedBlocks: [],
});

/** The stream cache's append, as `keepStreamOnIndexedDB` makes it: one transaction, read the cursor, put two records. */
async function appendSegment(
	db: IDBDatabase,
	ordinal: number,
	logs: IncludedEIP1193Log[],
	block: number,
): Promise<void> {
	const tx = db.transaction('stream', 'readwrite');
	const done = new Promise<void>((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
	});
	const store = tx.objectStore('stream');
	await new Promise((resolve) => (store.get(['cursor']).onsuccess = resolve));
	store.put({events: logs, block}, ['segment', ordinal]);
	store.put({ordinal}, ['cursor']);
	await done;
}

function open(name: string): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(name, 1);
		request.onupgradeneeded = () => request.result.createObjectStore('stream');
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

const cut: CodeUnderTest = {
	name: 'offline-world',
	async run(ctx: RunContext): Promise<RunResult> {
		const params = ctx.params as Params;
		const cycles = params.cycles ?? 150;
		const memory = params.store === 'memory' || params.store === 'patch' || params.store === 'snapshots';
		const errors: string[] = [];
		const perCycle: number[] = [];
		const results: Record<string, unknown> = {};
		const tag = `offline-world-${Date.now()}`;
		const decode = createLogDecoder<GameABI>({contracts: [{abi: ABI, address: GAME}]});
		const build = async (): Promise<StateStoreBackend> =>
			params.store === 'snapshots'
				? createMemoryStateStore(ENTITIES, {
						snapshots: {databaseName: `${tag}-snapshot`, everyBlocks: params.everyBlocks ?? 140},
					})
				: params.store === 'patch'
					? new PatchStateStore(ENTITIES, {retention: 'revert-only', finalityDepth: 64})
					: params.store === 'memory'
						? new MemoryStateStore(ENTITIES, {retention: 'revert-only', finalityDepth: 64})
						: new IndexedDBStateStore(ENTITIES, {databaseName: `${tag}-state`});
		const streamDb = await open(`${tag}-stream`);
		const opened: StateStoreBackend[] = [];
		try {
			const backend = await build();
			opened.push(backend);
			const store: WritableStateStore = await openForWriting(backend);
			let ordinal = 0;
			let block = 0;
			for (const {blocks} of game(cycles)) {
				const started = performance.now();
				for (const logs of params.perCycle ? [blocks.flat()] : blocks) {
					block += params.perCycle ? blocks.length : 1;
					await appendSegment(streamDb, ordinal++, logs, block);
					await applyEventStream(store, processor, decode(logs) as LogEvent<GameABI>[], undefined, {
						key: SYNC_CURSOR_KEY,
						lastSync: lastSyncAt(block) as never,
					});
				}
				perCycle.push(performance.now() - started);
			}
			const expected = await store.getCurrent('cycle', {id: 'singleton'});
			// a game whose logs did not decode would fold nothing and reload to nothing
			if (!expected) throw new Error('the game folded no cycle: its logs did not decode');

			// A SAVE POINT, timed: the whole state written out as a snapshot
			if (params.store === 'snapshots') {
				const saving = performance.now();
				await (backend as BrowserMemoryStateStore).saveSnapshot();
				results.saveMs = +(performance.now() - saving).toFixed(1);
			}

			// THE RELOAD
			const reloadStarted = performance.now();
			const again = memory ? await build() : new IndexedDBStateStore(ENTITIES, {databaseName: `${tag}-state`});
			opened.push(again);
			const reopened = await openForWriting(again);
			// with snapshots, what the snapshot already holds is not re-folded
			const origin = (again as {snapshotOrigin?: number}).snapshotOrigin ?? -1;
			const restoredMs = performance.now() - reloadStarted;
			let refolded: unknown;
			if (memory) {
				const stored = await new Promise<{events: IncludedEIP1193Log[]; block: number}[]>((resolve, reject) => {
					const request = streamDb
						.transaction('stream', 'readonly')
						.objectStore('stream')
						.getAll(IDBKeyRange.bound(['segment'], ['segment', []]));
					request.onsuccess = () => resolve(request.result);
					request.onerror = () => reject(request.error);
				});
				const segments = stored.filter((segment) => segment.block > origin);
				const read = performance.now();
				const events = decode(segments.flatMap((segment) => segment.events)) as LogEvent<GameABI>[];
				const decoded = performance.now();
				if (events.length > 0) {
					await applyEventStream(reopened, processor, events, undefined, {
						key: SYNC_CURSOR_KEY,
						lastSync: lastSyncAt(block) as never,
					});
				}
				results.reload = {
					...(params.store === 'snapshots' ? {restoreMs: +restoredMs.toFixed(1), snapshotAt: origin} : {}),
					readMs: +(read - reloadStarted - restoredMs).toFixed(1),
					decodeMs: +(decoded - read).toFixed(1),
					foldMs: +(performance.now() - decoded).toFixed(1),
					logs: events.length,
					blocks: block,
				};
			}
			refolded = await reopened.getCurrent('cycle', {id: 'singleton'});
			results.reloadMs = +(performance.now() - reloadStarted).toFixed(1);
			if (
				JSON.stringify(refolded, (k, v) => (k.startsWith('_') ? undefined : v)) !==
				JSON.stringify(expected, (k, v) => (k.startsWith('_') ? undefined : v))
			) {
				errors.push(`the reload answered ${JSON.stringify(refolded)} where the game left ${JSON.stringify(expected)}`);
			}
		} catch (error) {
			errors.push(String((error as Error)?.stack ?? error));
		} finally {
			for (const one of opened) await (one as {close?: () => Promise<void>}).close?.();
			streamDb.close();
			for (const name of [`${tag}-state`, `${tag}-stream`]) indexedDB.deleteDatabase(name);
		}
		return {results: {perCycle, ...results}, timings: [], errors, env: captureEnv()};
	},
};

export default cut;
