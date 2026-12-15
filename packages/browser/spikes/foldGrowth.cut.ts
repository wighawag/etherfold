import type {CodeUnderTest, RunContext, RunResult} from 'playwright-browser-harness/contract';
import {captureEnv} from 'playwright-browser-harness/contract';
import {createMutationContext, openForWriting, type BlockUpdate, type Mutation} from '@etherfold/state-store';
import {IndexedDBStateStore} from '@etherfold/state-store-indexeddb';

/**
 * THE FOLD OVER A LONG GAME, on the shipped `IndexedDBStateStore`, cycle by cycle.
 *
 * Spike 11 of conquest-bootstrap-spikes (`spike/native-app`, FINDINGS.md Q6)
 * measured etherfold's fold slowing over a game in Chromium and not in WebKit:
 * the index lag of a heavy game grew from 18 to 227 ms over 100 cycles. This is
 * that fold without the chain, the worker or the provider, so whatever grows here
 * is the storage and nothing else: spike 8's board (`src/processor.ts` there,
 * conquest's processor), driven by a deterministic game shaped like spike 8's
 * HEAVY play (14 blocks a cycle, 56 fleets sent and 56 landed, each landing a
 * delete plus a landing row plus a settled system).
 *
 * Two modes:
 *
 * - `fold` (default): the store, one `applyBlock` per block, as
 *   `EntityEventProcessor` applies a stream. `perCycle` is the wall time of a
 *   cycle's blocks.
 * - `raw`: the same SHAPE of work on raw IndexedDB with no etherfold code at all
 *   (one transaction per block, `perBlock` fresh random keys put blindly, then a
 *   block record). `perCycle` is then the mean ms per transaction over each
 *   window of 100. It is what says whether a growth is etherfold's or the
 *   engine's.
 *
 * `sleep` leaves that many ms idle after every block (negative: one zero-delay
 * macrotask), which is how an engine's DEFERRED work shows itself: a cost that
 * vanishes when the writer pauses is backlog, not data size.
 */

/** spike 8's board, as conquest folds it. */
const ENTITIES = [
	{name: 'system', id: ['w', 'loc'], fields: {owner: 'text', ships: 'integer', settledCycle: 'integer'}},
	{name: 'fleet', id: ['w', 'key'], fields: {empire: 'text', from: 'text', ships: 'integer', launch: 'integer'}},
	{name: 'landing', id: ['loc', 'key'], fields: {empire: 'text', ships: 'integer', reinforcement: 'integer'}},
	{name: 'cycle', id: ['id'], fields: {cycleNumber: 'integer', commiting: 'integer'}},
] as const;

type Params = {
	mode?: 'fold' | 'raw';
	cycles?: number;
	blocksPerCycle?: number;
	fleetsPerCycle?: number;
	newSystemsPerCycle?: number;
	keepLandings?: boolean;
	sleep?: number;
	/** Count the IndexedDB requests of each cycle, and the round trips on its critical path. */
	countRequests?: boolean;
	/** Apply each cycle's blocks in ONE `applyBlocksAtomically`, as a fold catching up does. */
	batchPerCycle?: boolean;
	/** raw only */
	blocks?: number;
	perBlock?: number;
};

/** A deterministic PRNG, so every engine folds the same game. */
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

function hex(rand: () => number, bytes: number): string {
	let out = '0x';
	for (let i = 0; i < bytes; i++)
		out += Math.floor(rand() * 256)
			.toString(16)
			.padStart(2, '0');
	return out;
}

/** Idle for `ms`, or for one zero-delay macrotask when negative. Returns the ms actually idle. */
async function idle(ms: number): Promise<number> {
	const before = performance.now();
	if (ms < 0) {
		await new Promise<void>((resolve) => {
			const channel = new MessageChannel();
			channel.port1.onmessage = () => resolve();
			channel.port2.postMessage(0);
		});
	} else {
		await new Promise((resolve) => setTimeout(resolve, ms));
	}
	return performance.now() - before;
}

function deleteDatabase(name: string): Promise<void> {
	return new Promise((resolve) => {
		const request = indexedDB.deleteDatabase(name);
		request.onsuccess = request.onerror = request.onblocked = () => resolve();
	});
}

type State = ReturnType<typeof createMutationContext>['state'];

const requestsPerCycle: number[] = [];
const roundTripsPerCycle: number[] = [];

async function fold(params: Params): Promise<number[]> {
	if (params.countRequests) countRequests();
	const cycles = params.cycles ?? 150;
	const blocksPerCycle = params.blocksPerCycle ?? 14;
	const fleetsPerCycle = params.fleetsPerCycle ?? 56;
	const newSystemsPerCycle = params.newSystemsPerCycle ?? 15;
	const keepLandings = params.keepLandings ?? true;
	const perCycle: number[] = [];
	const rand = prng(42);
	const empires = [hex(rand, 20), hex(rand, 20), hex(rand, 20), hex(rand, 20)];
	const systems: string[] = [];
	let inFlight: {key: string; empire: string; ships: number}[] = [];
	const databaseName = `fold-growth-${Date.now()}`;
	const store = new IndexedDBStateStore(ENTITIES, {databaseName});
	try {
		const writable = await openForWriting(store);
		let blockNumber = 0;
		for (let cycle = 1; cycle <= cycles; cycle++) {
			// the cycle's events, spread over its blocks: new systems settle, the
			// previous cycle's fleets land (a delete, a landing row, the target
			// settled) and new fleets are sent; the last block advances the cycle.
			const events: ((state: State) => Promise<void>)[] = [];
			for (let i = 0; i < newSystemsPerCycle; i++) {
				const loc = String(Math.floor(rand() * 2 ** 40));
				systems.push(loc);
				const owner = empires[Math.floor(rand() * 4)];
				events.push(async (s) => s.set('system', {w: 'w', loc}, {owner, ships: 10, settledCycle: cycle}));
			}
			for (const fleet of inFlight) {
				const to = systems[Math.floor(rand() * systems.length)];
				events.push(async (s) => {
					s.delete('fleet', {w: 'w', key: fleet.key});
					if (keepLandings)
						s.set('landing', {loc: to, key: fleet.key}, {empire: fleet.empire, ships: fleet.ships, reinforcement: 0});
					s.set('system', {w: 'w', loc: to}, {owner: fleet.empire, ships: fleet.ships, settledCycle: cycle});
				});
			}
			const sent: typeof inFlight = [];
			for (let i = 0; i < fleetsPerCycle; i++) {
				const fleet = {key: hex(rand, 32), empire: empires[Math.floor(rand() * 4)], ships: 1 + Math.floor(rand() * 50)};
				const from = systems[Math.floor(rand() * systems.length)];
				sent.push(fleet);
				events.push(async (s) =>
					s.set('fleet', {w: 'w', key: fleet.key}, {empire: fleet.empire, from, ships: fleet.ships, launch: cycle}),
				);
			}
			inFlight = sent;

			const perBlock = Math.ceil(events.length / (blocksPerCycle - 1));
			counts.requests = 0;
			counts.roundTrips = 0;
			const started = performance.now();
			let idled = 0;
			const batch: BlockUpdate[] = [];
			for (let b = 0; b < blocksPerCycle; b++) {
				blockNumber++;
				const {state, mutations} = createMutationContext(writable);
				const last = b === blocksPerCycle - 1;
				for (const event of last ? [] : events.slice(b * perBlock, (b + 1) * perBlock)) await event(state);
				if (last) state.set('cycle', {id: 'singleton'}, {cycleNumber: cycle, commiting: 1});
				const list: Mutation[] = mutations();
				const block = {
					number: blockNumber,
					hash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
					timestamp: blockNumber,
				};
				const cursor = {key: 'sync', value: JSON.stringify({lastToBlock: blockNumber})};
				if (params.batchPerCycle) {
					// the events above only write, so no block reads another's rows
					// before it is stored, and a cycle can be applied at once as a fold
					// catching up applies a range (`applyEventStream`, rule 8)
					batch.push({block, mutations: list});
					if (last) await writable.applyBlocksAtomically!(batch.splice(0), cursor);
				} else {
					await writable.applyBlock(block, list, cursor);
				}
				if (params.sleep) idled += await idle(params.sleep);
			}
			perCycle.push(performance.now() - started - idled);
			requestsPerCycle.push(counts.requests);
			roundTripsPerCycle.push(counts.roundTrips);
			counts.requests = 0;
			counts.roundTrips = 0;
		}
	} finally {
		await store.close();
		await deleteDatabase(databaseName);
	}
	return perCycle;
}

async function raw(params: Params): Promise<number[]> {
	const blocks = params.blocks ?? 2000;
	const perBlock = params.perBlock ?? 20;
	const name = `raw-${Date.now()}`;
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const open = indexedDB.open(name, 1);
		open.onupgradeneeded = () => {
			open.result.createObjectStore('data');
			open.result.createObjectStore('blocks', {keyPath: 'number'}).createIndex('hash', 'hash', {unique: true});
		};
		open.onsuccess = () => resolve(open.result);
		open.onerror = () => reject(open.error);
	});
	const rand = prng(7);
	const perWindow: number[] = [];
	let windowStart = performance.now();
	let idled = 0;
	try {
		for (let n = 1; n <= blocks; n++) {
			const tx = db.transaction(['data', 'blocks'], 'readwrite');
			const done = new Promise<void>((resolve, reject) => {
				tx.oncomplete = () => resolve();
				tx.onerror = () => reject(tx.error);
			});
			const data = tx.objectStore('data');
			for (let i = 0; i < perBlock; i++) data.put({v: n, pad: 'x'.repeat(100)}, ['e', hex(rand, 8)]);
			tx.objectStore('blocks').put({number: n, hash: `h${n}`});
			await done;
			if (params.sleep) idled += await idle(params.sleep);
			if (n % 100 === 0) {
				const now = performance.now();
				perWindow.push((now - windowStart - idled) / 100);
				windowStart = now;
				idled = 0;
			}
		}
	} finally {
		db.close();
		await deleteDatabase(name);
	}
	return perWindow;
}

/**
 * IndexedDB requests, and ROUND TRIPS: a request issued while handling another
 * request's success, in the same transaction, waited for that answer, so it is one
 * more trip from the page to the storage process and back on the critical path.
 * Requests issued together (before any answer) are one trip. On a phone each trip
 * is an IPC hop to a slower storage process, so it is the count that matters.
 */
const counts = {requests: 0, roundTrips: 0};
function countRequests(): void {
	const answered = new WeakMap<IDBTransaction, boolean>();
	const wrap = (proto: object, method: string) => {
		const original = (proto as Record<string, unknown>)[method] as (...args: unknown[]) => IDBRequest;
		(proto as Record<string, unknown>)[method] = function (this: unknown, ...args: unknown[]) {
			const request = original.apply(this, args);
			const tx = request.transaction;
			counts.requests++;
			if (tx) {
				if (answered.get(tx) !== false) {
					counts.roundTrips++;
					answered.set(tx, false);
				}
				request.addEventListener('success', () => answered.set(tx, true));
			}
			return request;
		};
	};
	for (const method of [
		'get',
		'getKey',
		'put',
		'add',
		'delete',
		'openCursor',
		'openKeyCursor',
		'getAll',
		'getAllKeys',
		'count',
	]) {
		wrap(IDBObjectStore.prototype, method);
		wrap(IDBIndex.prototype, method);
	}
}

const cut: CodeUnderTest = {
	name: 'fold-growth',
	async run(ctx: RunContext): Promise<RunResult> {
		const params = ctx.params as Params;
		const errors: string[] = [];
		let perCycle: number[] = [];
		try {
			perCycle = params.mode === 'raw' ? await raw(params) : await fold(params);
		} catch (error) {
			errors.push(String((error as Error)?.stack ?? error));
		}
		return {
			results: {perCycle, ...(params.countRequests ? {requestsPerCycle, roundTripsPerCycle} : {})},
			timings: [],
			errors,
			env: captureEnv(),
		};
	},
};

export default cut;
