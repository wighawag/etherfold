import {createClient} from '@libsql/client';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {RemoteSQL} from 'remote-sql';
import {RemoteLibSQL} from 'remote-sql-libsql';
import {afterAll, afterEach, beforeAll, describe, expect, it} from 'vitest';
import {run, type RunningIndexer} from '../src/index.js';
import {abi, ALICE, BOB, CONTRACT, fakeChain, START_BLOCK, transfer, type RawLog} from './utils/chain.js';

/**
 * A DEPLOYMENT WHOSE NODE ADDRESS HIDES SEVERAL NODES, ONE OF THEM BEHIND.
 *
 * The heads go back with no reorg anywhere, and a range may be answered by a node
 * that leaves out the blocks it has not seen. Asserted on what the database holds:
 * each log stored standing once, each folded once, across restarts, since a fold
 * brought up to date from the STORED stream takes another path than one that is
 * handed what the fetcher just appended.
 */

const INDEXER = 'nfts';
const FINALITY = 12;

/** One self-contained bundle, as `run` takes it: it counts the transfers it folds. */
const BUNDLE = `
export const contractsDataPerChain = {'1': [{abi: ${JSON.stringify(abi)}, address: '${CONTRACT}', startBlock: ${START_BLOCK}}]};
export function createProcessor() {
	return {
		entities: [{name: 'counter', id: ['name'], fields: {value: 'integer'}}],
		async onTransfer(state) {
			const counter = await state.get('counter', {name: 'transfers'});
			state.set('counter', {name: 'transfers'}, {value: (counter?.value ?? 0) + 1});
		},
	};
}
`;

let dir: string;
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'etherfold-lagging-'));
});
afterAll(() => rm(dir, {recursive: true, force: true}));

let running: RunningIndexer | undefined;
afterEach(async () => {
	await running?.stop().catch(() => undefined);
	running = undefined;
});

const logOf = (() => {
	const made = new Map<number, RawLog>();
	return (number: number): RawLog => {
		const log = made.get(number) ?? transfer(number, `0xa${number}`, ALICE, BOB, BigInt(number));
		made.set(number, log);
		return log;
	};
})();

/** What the node says its head is, and the last block whose logs it has (or the logs themselves). */
type Answer = {head: number; logsTo?: number; logs?: RawLog[]};

/** Run over `db` until the node has answered every one of `answers`, then stop. */
async function runThrough(db: RemoteSQL, answers: Answer[], version = 'the first'): Promise<void> {
	// another version is another bundle, and so a successor folded from the stored stream
	await writeFile(join(dir, 'processor.js'), `// ${version}\n${BUNDLE}`, 'utf-8');
	const chain = fakeChain();
	let at = -1;
	const provider = {
		async request(args: {method: string; params?: unknown}) {
			if (args.method === 'eth_blockNumber') {
				at++;
				const {head, logsTo, logs: given} = answers[Math.min(at, answers.length - 1)];
				chain.serve(given ?? upTo(logsTo ?? head).map(logOf), head);
			}
			return chain.provider.request(args);
		},
	};
	running = await run(
		{
			processor: join(dir, 'processor.js'),
			nodeUrl: 'http://localhost:0',
			store: 'sqlite',
			db: ':memory:',
			port: '0',
			indexer: INDEXER,
		},
		{
			provider: provider as any,
			createDB: () => db,
			sleep: async () => {
				await new Promise((resolve) => setTimeout(resolve, 1));
			},
			handleSignals: false,
			log: () => {},
			env: {STREAM_FINALITY: String(FINALITY)},
		},
	);
	const deadline = Date.now() + 10_000;
	while (at < answers.length + 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
	await running.stop();
	running = undefined;
	expect(at, 'the deployment kept asking the node').toBeGreaterThanOrEqual(answers.length);
}

async function standing(db: RemoteSQL): Promise<number[]> {
	const rows = await db
		.prepare(`SELECT blockNumber FROM _emissions WHERE indexer = ?1 AND alive = 1 ORDER BY seq`)
		.bind(INDEXER)
		.all<{blockNumber: number}>();
	return rows.results.map((row) => Number(row.blockNumber)).sort((a, b) => a - b);
}

/** How many transfers each generation counted, highest first. */
async function counts(db: RemoteSQL): Promise<number[]> {
	const tables = await db
		.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%counter%'`)
		.all<{name: string}>();
	const found: number[] = [];
	for (const {name} of tables.results) {
		// the version that stands: the row no later block superseded
		const rows = await db.prepare(`SELECT max(value) AS value FROM "${name}"`).all<{value: number}>();
		found.push(Number(rows.results[0]?.value ?? 0));
	}
	return found.sort((a, b) => b - a);
}

/** How many transfers the fold counted: the one generation's, or the furthest of several. */
const counted = async (db: RemoteSQL): Promise<number> => (await counts(db))[0] ?? 0;

const upTo = (head: number) => Array.from({length: head - START_BLOCK + 1}, (_, i) => START_BLOCK + i);
const T = START_BLOCK + 40;

describe('a deployment whose chain is replaced by a shorter one', () => {
	it('takes back what stood on the old branch, though the range it read says nothing of it', async () => {
		// Nothing of ours in T, and something in T + 1. The new branch ends at T and has a
		// log there: the fold has to take T + 1 back before it can hold the new T.
		const db: RemoteSQL = new RemoteLibSQL(createClient({url: ':memory:'}));
		const before = upTo(T - 1).map(logOf);
		const replaced = [...before, transfer(T, '0xb1', ALICE, BOB, 1n)];
		await runThrough(db, [
			{head: T, logs: before},
			{head: T + 1, logs: [...before, logOf(T + 1)]},
			{head: T, logs: replaced},
			{head: T + 2, logs: [...replaced, transfer(T + 2, '0xb2', ALICE, BOB, 2n)]},
		]);
		expect(await standing(db)).toEqual([...upTo(T), T + 2]);
		expect(await counted(db)).toBe(upTo(T).length + 1);
	});
});

describe('a deployment reading through a node that lags', () => {
	const cases: [string, Answer[][]][] = [
		['the head goes back by one', [[{head: T}, {head: T + 1}, {head: T}, {head: T + 1}, {head: T + 3}]]],
		[
			'and the deployment is restarted while it is back',
			[[{head: T}, {head: T + 1}, {head: T}], [{head: T}, {head: T + 1}], [{head: T + 4}]],
		],
		[
			'a block is left out of one answer and is back in the next, then it is restarted',
			[
				[{head: T}, {head: T + 2}, {head: T + 2, logsTo: T}, {head: T + 2}],
				[{head: T + 2}, {head: T + 2, logsTo: T + 1}],
				[{head: T + 1}, {head: T + 5}],
			],
		],
	];
	for (const [what, runs] of cases) {
		it(what, async () => {
			const db: RemoteSQL = new RemoteLibSQL(createClient({url: ':memory:'}));
			for (const answers of runs) await runThrough(db, answers);
			const last = runs.at(-1)!.at(-1)!.head;
			expect(await standing(db)).toEqual(upTo(last));
			expect(await counted(db)).toBe(upTo(last).length);
		});
	}
});
