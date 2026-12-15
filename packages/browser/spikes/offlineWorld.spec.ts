import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, expect, test} from '@playwright/test';
import {mountHarness} from '../browser/harness.js';

/**
 * AN OFFLINE WORLD'S FOLD ON INDEXEDDB AGAINST IN MEMORY, and what a reload costs
 * in memory (`offlineWorld.cut.ts`). Persistent Chromium profile, CPU throttled as
 * a STAND-IN FOR A PHONE (`foldWriteCost.spec.ts` says why it understates one).
 * Writes `offline-<store>-<cycles>-<rate>x.json` to
 * `docs/spikes/what-the-fold-costs-to-write-on-a-phone/results/`.
 *
 * Run: `pnpm --filter @etherfold/browser exec playwright test --config spikes/playwright.config.ts offlineWorld --project chromium`
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS = join(HERE, '../../../docs/spikes/what-the-fold-costs-to-write-on-a-phone/results');
const CYCLES = Number(process.env.CYCLES ?? '150');
const RATES = (process.env.RATES ?? '1,6').split(',').map(Number);

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const STORES = (process.env.STORES ?? 'indexeddb,memory,patch,snapshots').split(',') as (
	| 'indexeddb'
	| 'memory'
	| 'patch'
	| 'snapshots'
)[];

for (const store of STORES) {
	for (const rate of RATES) {
		test(`an offline world on ${store} at ${rate}x`, async ({browserName}) => {
			test.skip(browserName !== 'chromium', 'CPU throttling is a Chromium DevTools feature');
			test.setTimeout(20 * 60 * 1000);
			const profile = mkdtempSync(join(tmpdir(), 'offline-world-'));
			const context = await chromium.launchPersistentContext(profile, {headless: true});
			try {
				const page = context.pages()[0] ?? (await context.newPage());
				const harness = await mountHarness(page, {cut: join(HERE, 'offlineWorld.cut.ts'), coi: false});
				try {
					await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', {rate});
					const run = await harness.run({phase: 'once', params: {store, cycles: CYCLES}});
					expect(run.errors).toEqual([]);
					const perCycle = (run.results.perCycle as number[]).slice(1);
					const summary = {
						store,
						cpuThrottling: rate,
						cycles: CYCLES,
						indexedDB: 'on disk (persistent profile)',
						what: 'per cycle: decode, fold through applyEventStream one block at a time, and the stream append per block',
						medianMsPerCycle: +median(perCycle).toFixed(1),
						lastTen: +median(perCycle.slice(-10)).toFixed(1),
						saveMs: run.results.saveMs,
						reloadMs: run.results.reloadMs,
						reload: run.results.reload,
						ranAt: new Date().toISOString(),
						perCycle: perCycle.map((ms) => +ms.toFixed(2)),
					};
					mkdirSync(RESULTS, {recursive: true});
					writeFileSync(
						join(RESULTS, `offline-${store}-${CYCLES}-${rate}x.json`),
						`${JSON.stringify(summary, null, 2)}\n`,
					);
					// eslint-disable-next-line no-console
					console.log(
						`OFFLINE ${store} ${rate}x: ${summary.medianMsPerCycle} ms/cycle (last ten ${summary.lastTen}), reload ${summary.reloadMs} ms ${JSON.stringify(summary.reload ?? {})} save ${summary.saveMs ?? '-'}`,
					);
				} finally {
					await harness.dispose();
				}
			} finally {
				await context.close();
				rmSync(profile, {recursive: true, force: true});
			}
		});
	}
}
