import {beforeEach, describe, expect, it} from 'vitest';
import {clearLastError} from '../src/api/status.js';
import {storedEmissionReplaySource} from '../src/index.js';
import {
	ALICE,
	BOB,
	SOURCE,
	STREAM_DIGEST,
	batchOf,
	deploy,
	post,
	transfer,
	type Deployment,
	type TestABI,
} from './utils/feedHarness.js';

/**
 * A CHAIN THAT GOT SHORTER TAKES THE STREAM'S CLAIM DOWN WITH IT, and leaves the
 * retractions of what stood higher at their own blocks, ABOVE that claim. A fold
 * brought up to date from the rows has to read them, or it keeps the blocks that
 * are gone and says it is complete (docs/adr/0102).
 */
describe('a fold that reads the stored stream after the chain got shorter', () => {
	let deployment: Deployment;
	beforeEach(async () => {
		clearLastError();
		deployment = await deploy({alpha: SOURCE});
		await post(
			deployment,
			'alpha',
			batchOf(
				deployment,
				'alpha',
				100,
				107,
				107,
				[105, 106, 107].map((number) => transfer(number, `0xa${number}`, ALICE, BigInt(number))),
			),
		);
	});

	it('is handed the retraction of every block above the new tip, whatever the claim says', async () => {
		// the chain is now 105' and nothing after it
		await post(deployment, 'alpha', batchOf(deployment, 'alpha', 104, 105, 105, [transfer(105, '0xb105', BOB, 1n)]));

		const chunk = await storedEmissionReplaySource<TestABI>(deployment.db, 'alpha').readChunk({
			stream: STREAM_DIGEST,
			fromBlock: 104,
			foldedThrough: 107,
			maxEmissions: 1000,
		});
		if (chunk.status !== 'chunk') throw new Error(`no chunk: ${chunk.status}`);
		expect([chunk.lastToBlock, chunk.latestBlock, chunk.truncated]).toEqual([105, 105, false]);
		expect(chunk.eventStream.map((event) => `${event.removed ? '-' : '+'}${event.blockHash}`)).toEqual([
			'+0xa105',
			'+0xa106',
			'+0xa107',
			'-0xa105',
			'-0xa106',
			'-0xa107',
			'+0xb105',
		]);
	});
});
