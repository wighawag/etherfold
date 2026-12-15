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
import {chromium, type Page} from '@playwright/test';
import {buildBundle, mountHarness, startServer} from 'playwright-browser-harness';

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS = join(HERE, '../../../docs/spikes/what-the-fold-costs-to-write-on-a-phone/results');
const label = process.argv[2] ?? 'shipped';
const cycles = Number(process.argv[3] ?? '60');
/**
 * The fourth argument: `batch` folds each cycle's 14 blocks in one transaction, as
 * a fold catching up applies a range; `offline-<store>` runs `offlineWorld.cut.ts`
 * instead (the real decode and processor, the stream append, and a reload), with
 * `<store>` one of `indexeddb`, `memory`, `patch`, `snapshots`, and `-per-cycle` after it to
 * fetch and fold once per cycle (a host woken when the cycle ends).
 */
const mode = process.argv[4] ?? '';
const batchPerCycle = mode === 'batch';
const offline = mode.startsWith('offline-') ? mode.slice('offline-'.length).replace(/-per-cycle$/, '') : undefined;
const foldPerCycle = mode.endsWith('-per-cycle');
const DEVTOOLS_PORT = 9334;

const adb = (...args: string[]) => execFileSync('adb', args, {encoding: 'utf8', timeout: 60_000}).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const outdir = mkdtempSync(join(tmpdir(), 'fold-write-cost-android-'));
let server: Awaited<ReturnType<typeof startServer>> | undefined;
try {
	await buildBundle({cut: join(HERE, offline ? 'offlineWorld.cut.ts' : 'foldGrowth.cut.ts'), outdir});
	server = await startServer({root: outdir, coi: false});
	const url = server.url;
	adb('reverse', `tcp:${server.port}`, `tcp:${server.port}`);
	adb('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url, 'com.android.chrome');
	await sleep(4000);
	adb('forward', `tcp:${DEVTOOLS_PORT}`, 'localabstract:chrome_devtools_remote');
	const browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEVTOOLS_PORT}`);
	let page: Page | undefined;
	try {
		for (let attempt = 0; attempt < 30 && !page; attempt++) {
			page = browser
				.contexts()
				.flatMap((context) => context.pages())
				.find((candidate) => candidate.url().startsWith(url));
			if (!page) await sleep(1000);
		}
		if (!page) throw new Error(`Chrome on the phone never showed ${url}`);
		const harness = await mountHarness(page, {prebuilt: {outdir, serverUrl: url}});
		const run = await harness.run({
			phase: 'once',
			params: offline
				? {store: offline, cycles, perCycle: foldPerCycle}
				: {mode: 'fold', cycles, countRequests: true, batchPerCycle},
		});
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
			// a memory store has no transaction: the field says nothing there
			blocksPerTransaction: offline && offline !== 'indexeddb' ? null : batchPerCycle || foldPerCycle ? 14 : 1,
			workload: 'spike 8 board, heavy: 14 blocks a cycle, 56 fleets sent and 56 landed',
			medianMsPerCycle: +median(perCycle).toFixed(1),
			firstTen: +median(perCycle.slice(0, 10)).toFixed(1),
			lastTen: +median(perCycle.slice(-10)).toFixed(1),
			...(offline
				? {
						store: offline,
						foldedPerCycle: foldPerCycle,
						saveMs: run.results.saveMs,
						reloadMs: run.results.reloadMs,
						reload: run.results.reload,
					}
				: {
						medianRequestsPerCycle: median((run.results.requestsPerCycle as number[]).slice(1)),
						medianRoundTripsPerCycle: median((run.results.roundTripsPerCycle as number[]).slice(1)),
					}),
			ranAt: new Date().toISOString(),
			perCycle: perCycle.map((ms) => +ms.toFixed(2)),
		};
		mkdirSync(RESULTS, {recursive: true});
		writeFileSync(join(RESULTS, `${label}-android.json`), `${JSON.stringify(summary, null, 2)}\n`);
		console.log(
			`WRITE ${label} ${summary.device}: ${summary.medianMsPerCycle} ms/cycle (first ten ${summary.firstTen}, last ten ${summary.lastTen}) ${JSON.stringify(offline ? {saveMs: run.results.saveMs, reloadMs: run.results.reloadMs, reload: run.results.reload} : {requests: median((run.results.requestsPerCycle as number[]).slice(1)), roundTrips: median((run.results.roundTripsPerCycle as number[]).slice(1))})}`,
		);
	} finally {
		// the tab is closed on every way out, so a failed run leaves nothing on the phone
		await page?.close().catch(() => undefined);
		await browser.close();
	}
} finally {
	// each removal on its own: one that was never set must not keep the other
	for (const removal of [
		['forward', '--remove', `tcp:${DEVTOOLS_PORT}`],
		...(server ? [['reverse', '--remove', `tcp:${server.port}`]] : []),
	]) {
		try {
			adb(...removal);
		} catch {
			// never set, or the phone went away: nothing to remove
		}
	}
	await server?.close();
	rmSync(outdir, {recursive: true, force: true});
}
