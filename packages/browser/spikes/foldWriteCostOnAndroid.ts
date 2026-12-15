/**
 * THE FOLD'S WRITE COST ON A REAL PHONE: `foldGrowth.cut.ts`'s fold, in Chrome on
 * an Android phone connected over adb, with the phone's own IndexedDB (a normal
 * Chrome profile, so on disk).
 *
 * The page is bundled and served from this machine, reached by the phone through
 * `adb reverse` on a localhost port (so a secure context), opened in Chrome with an
 * intent and driven over Chrome's DevTools socket (`adb forward`), as
 * conquest-bootstrap-spikes spike 11 drove its own pages (`web/scripts/android-chrome.ts`).
 * It folds whatever `@etherfold/state-store-indexeddb` is BUILT in this checkout, so
 * comparing two stores is two runs with two builds and two labels.
 *
 * Needs `adb devices` to list the phone. Writes
 * `docs/spikes/what-the-fold-costs-to-write-on-a-phone/results/<label>-android.json`,
 * then closes the tab, removes the forwards and stops the server.
 *
 * Run: `pnpm --filter @etherfold/browser exec tsx spikes/foldWriteCostOnAndroid.ts <label> [cycles]`
 */
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from '@playwright/test';
import {buildBundle, mountHarness, startServer} from 'playwright-browser-harness';

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS = join(HERE, '../../../docs/spikes/what-the-fold-costs-to-write-on-a-phone/results');
const label = process.argv[2] ?? 'shipped';
const cycles = Number(process.argv[3] ?? '60');
const DEVTOOLS_PORT = 9334;

const adb = (...args: string[]) => execFileSync('adb', args, {encoding: 'utf8', timeout: 60_000}).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const outdir = mkdtempSync(join(tmpdir(), 'fold-write-cost-android-'));
await buildBundle({cut: join(HERE, 'foldGrowth.cut.ts'), outdir});
const server = await startServer({root: outdir, coi: false});
try {
	adb('reverse', `tcp:${server.port}`, `tcp:${server.port}`);
	adb('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', server.url, 'com.android.chrome');
	await sleep(4000);
	adb('forward', `tcp:${DEVTOOLS_PORT}`, 'localabstract:chrome_devtools_remote');
	const browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEVTOOLS_PORT}`);
	try {
		let page;
		for (let attempt = 0; attempt < 30 && !page; attempt++) {
			page = browser
				.contexts()
				.flatMap((context) => context.pages())
				.find((candidate) => candidate.url().startsWith(server.url));
			if (!page) await sleep(1000);
		}
		if (!page) throw new Error(`Chrome on the phone never showed ${server.url}`);
		const harness = await mountHarness(page, {prebuilt: {outdir, serverUrl: server.url}});
		const run = await harness.run({phase: 'once', params: {mode: 'fold', cycles, countRequests: true}});
		if (run.errors.length) throw new Error(run.errors.join('\n'));
		const perCycle = (run.results.perCycle as number[]).slice(1);
		const summary = {
			label,
			device: adb('shell', 'getprop', 'ro.product.model'),
			android: adb('shell', 'getprop', 'ro.build.version.release'),
			chrome: browser.version(),
			userAgent: run.env.userAgent,
			indexedDB: 'on disk (Chrome profile on the phone)',
			cycles,
			workload: 'spike 8 board, heavy: 14 blocks a cycle, 56 fleets sent and 56 landed',
			medianMsPerCycle: +median(perCycle).toFixed(1),
			firstTen: +median(perCycle.slice(0, 10)).toFixed(1),
			lastTen: +median(perCycle.slice(-10)).toFixed(1),
			medianRequestsPerCycle: median((run.results.requestsPerCycle as number[]).slice(1)),
			medianRoundTripsPerCycle: median((run.results.roundTripsPerCycle as number[]).slice(1)),
			ranAt: new Date().toISOString(),
			perCycle: perCycle.map((ms) => +ms.toFixed(2)),
		};
		mkdirSync(RESULTS, {recursive: true});
		writeFileSync(join(RESULTS, `${label}-android.json`), `${JSON.stringify(summary, null, 2)}\n`);
		console.log(
			`WRITE ${label} ${summary.device}: ${summary.medianMsPerCycle} ms/cycle (first ten ${summary.firstTen}, last ten ${summary.lastTen}), ${summary.medianRequestsPerCycle} requests, ${summary.medianRoundTripsPerCycle} round trips`,
		);
		await page.close();
	} finally {
		await browser.close();
	}
} finally {
	try {
		adb('forward', '--remove', `tcp:${DEVTOOLS_PORT}`);
		adb('reverse', '--remove', `tcp:${server.port}`);
	} catch {
		// the phone went away: nothing left to remove
	}
	await server.close();
	rmSync(outdir, {recursive: true, force: true});
}
