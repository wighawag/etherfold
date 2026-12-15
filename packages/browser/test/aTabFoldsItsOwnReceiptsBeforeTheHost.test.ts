import 'fake-indexeddb/auto';
import {describe, expect, it} from 'vitest';
import {createLogDecoder, openMemoryGenerationRegistry, type IncludedEIP1193Log} from '@etherfold/core';
import {createOptimisticFold, EntityEventProcessor, EntityStateView} from '@etherfold/processor-entities';
import {openForWriting} from '@etherfold/state-store';
import {connectToIndexerHost, createBrowserStateStore, serveIndexerHost, type IndexerPort} from '../src/index.js';
import {wire} from './utils/port.js';
import {
	BRANCH_A_EXTENDED,
	BRANCH_A_EXTENDED_TIP,
	BRANCH_A_TIP,
	CAROL,
	EXPECTED_A,
	FINALITY,
	fakeChain,
	processor,
	SOURCE,
	type TestABI,
} from '../browser/workload.js';

/**
 * A TAB FOLDS ITS OWN RECEIPT BEFORE ITS HOST HAS THE BLOCK, and the host's
 * board, once caught up, equals the tab's.
 *
 * The whole path a tab holding only a port has: the receipt's logs decoded as the
 * indexer would fetch them (`createLogDecoder`), the SAME processor run over them
 * on top of the port's reads (`createOptimisticFold`), the host woken on the new
 * head, and the overlay reconciled with the block the state-moved notification
 * names. conquest-bootstrap-spikes spike 11 (Q6) did this by hand and found the
 * two boards equal at every checkpoint; `mismatches` is that check, made by the
 * library rather than by each app.
 */

let counter = 0;
const freshName = () => `optimistic-tab-${counter++}-${Math.random().toString(36).slice(2, 8)}`;

async function untilFolded(port: IndexerPort, block: number): Promise<void> {
	for (let attempt = 0; attempt < 300; attempt++) {
		const progress = await port.progress();
		if (progress.lastToBlock === block && progress.latestBlock === block) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`the fold never reached ${block}: ${JSON.stringify(await port.progress())}`);
}

describe('a tab folds its own receipt before its host has the block', () => {
	it('shows the fold at once, and the host’s board equals it once caught up', async () => {
		const ends = wire();
		const chain = fakeChain();
		const databaseName = freshName();
		const host = await serveIndexerHost<TestABI, EntityStateView>(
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
				// a minute: only the wake below makes the host fold the new block in time
				tipIntervalInSeconds: 60,
			},
			ends.host,
		);
		const port = connectToIndexerHost(ends.tab, {watch: false});
		const moved: number[] = [];
		const detach = port.onStateMoved((value) => {
			if (value.kind === 'applied') moved.push(value.block);
		});
		try {
			await untilFolded(port, BRANCH_A_TIP);
			const overlay = createOptimisticFold(processor, port.reads, {indexedThrough: BRANCH_A_TIP});

			// the tab sent the transaction of block 106 and holds its receipt
			chain.serve(BRANCH_A_EXTENDED, BRANCH_A_EXTENDED_TIP);
			const receiptLogs = BRANCH_A_EXTENDED.filter((log) => log.blockNumber === '0x6a');
			const decode = createLogDecoder<TestABI>(SOURCE);
			await overlay.fold(decode(receiptLogs as unknown as IncludedEIP1193Log[]));

			// the board moves at once, while the host still answers the old one
			expect(await overlay.getCurrent('token', {id: '2'})).toEqual({id: '2', owner: CAROL});
			expect(await overlay.getCurrent('counter', {name: 'transfers'})).toEqual({
				name: 'transfers',
				value: EXPECTED_A.transfers + 1,
			});
			expect(await port.reads.getCurrent('counter', {name: 'transfers'})).toEqual({
				name: 'transfers',
				value: EXPECTED_A.transfers,
			});

			// the host is woken on the new head and folds it; the notification names the block
			await port.wake();
			await untilFolded(port, BRANCH_A_EXTENDED_TIP);
			expect(moved).toContain(106);
			const reconciled = await overlay.reconcile(Math.max(...moved));
			expect(reconciled).toEqual({indexedThrough: 106, settled: true, mismatches: []});
			expect(await overlay.getCurrent('counter', {name: 'transfers'})).toEqual({
				name: 'transfers',
				value: EXPECTED_A.transfers + 1,
			});
		} finally {
			detach();
			host.dispose();
			port.close();
			ends.close();
		}
	});
});
