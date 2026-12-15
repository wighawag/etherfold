import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, expect, test} from '@playwright/test';
import {mountHarness} from '../browser/harness.js';

/**
 * WHAT ONE CYCLE OF THE FOLD COSTS TO WRITE, on a real (persistent) Chromium
 * profile, with the page's CPU throttled as a STAND-IN FOR A PHONE.
 *
 * conquest-bootstrap-spikes spike 11 (Q6) measured etherfold's fold at 200 to 560
 * ms per cycle on a Pixel 8a, where the same game folds in about 21 ms per cycle on
 * this desktop. DevTools throttling slows the page's own thread and nothing else:
 * the browser process that serves IndexedDB keeps the desktop's speed, so this
 * UNDERSTATES what a request costs on a phone, where both ends are slow. That is
 * why each run also reports the requests and the ROUND TRIPS a cycle makes
 * (`foldGrowth.cut.ts`, `countRequests`): those are the same on any device, and a
 * round trip is what a phone charges most for.
 *
 * Writes `<label>-<rate>x.json` to
 * `docs/spikes/what-the-fold-costs-to-write-on-a-phone/results/`, so a run of the
 * shipped store and a run of a change can be compared (`LABEL=...`).
 *
 * Run: `pnpm --filter @etherfold/browser exec playwright test --config spikes/playwright.config.ts foldWriteCost --project chromium`
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CUT = join(HERE, 'foldGrowth.cut.ts');
const RESULTS = join(HERE, '../../../docs/spikes/what-the-fold-costs-to-write-on-a-phone/results');
const CYCLES = Number(process.env.CYCLES ?? '60');
const LABEL = process.env.LABEL ?? 'shipped';
const RATES = (process.env.RATES ?? '1,4,6').split(',').map(Number);
/** `BATCH=1`: each cycle's 14 blocks in one transaction, as a fold catching up applies a range. */
const BATCH = process.env.BATCH === '1';

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

for (const rate of RATES) {
	test(`the fold's write cost at ${rate}x CPU throttling`, async ({browserName}, testInfo) => {
		test.skip(browserName !== 'chromium', 'CPU throttling is a Chromium DevTools feature');
		test.setTimeout(20 * 60 * 1000);
		const profile = mkdtempSync(join(tmpdir(), 'fold-write-cost-'));
		const context = await chromium.launchPersistentContext(profile, {headless: true});
		try {
			const page = context.pages()[0] ?? (await context.newPage());
			const harness = await mountHarness(page, {cut: CUT, coi: false});
			try {
				const cdp = await context.newCDPSession(page);
				await cdp.send('Emulation.setCPUThrottlingRate', {rate});
				const run = await harness.run({
					phase: 'once',
					params: {mode: 'fold', cycles: CYCLES, countRequests: true, batchPerCycle: BATCH},
				});
				expect(run.errors).toEqual([]);
				const perCycle = (run.results.perCycle as number[]).slice(1);
				const requests = (run.results.requestsPerCycle as number[]).slice(1);
				const roundTrips = (run.results.roundTripsPerCycle as number[]).slice(1);
				const summary = {
					label: LABEL,
					engine: browserName,
					cpuThrottling: rate,
					blocksPerTransaction: BATCH ? 14 : 1,
					indexedDB: 'on disk (persistent profile)',
					cycles: CYCLES,
					workload: 'spike 8 board, heavy: 14 blocks a cycle, 56 fleets sent and 56 landed',
					medianMsPerCycle: +median(perCycle).toFixed(1),
					medianRequestsPerCycle: median(requests),
					medianRoundTripsPerCycle: median(roundTrips),
					ranAt: new Date().toISOString(),
					perCycle: perCycle.map((ms) => +ms.toFixed(2)),
				};
				mkdirSync(RESULTS, {recursive: true});
				writeFileSync(join(RESULTS, `${LABEL}-${rate}x.json`), `${JSON.stringify(summary, null, 2)}\n`);
				// eslint-disable-next-line no-console
				console.log(
					`WRITE ${LABEL} ${rate}x: ${summary.medianMsPerCycle} ms/cycle, ${summary.medianRequestsPerCycle} requests, ${summary.medianRoundTripsPerCycle} round trips`,
				);
			} finally {
				await harness.dispose();
			}
		} finally {
			await context.close();
			rmSync(profile, {recursive: true, force: true});
		}
		void testInfo;
	});
}
