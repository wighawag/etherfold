import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, expect, firefox, test, webkit, type Page} from '@playwright/test';
import {mountHarness} from '../browser/harness.js';

/**
 * WHY THE FOLD SLOWED IN CHROMIUM, and that it does not on a real profile.
 *
 * The evidence behind
 * `work/notes/findings/chromium-incognito-indexeddb-slows-under-sustained-writes.md`.
 * Each case runs `foldGrowth.cut.ts` once and writes `<case>-<engine>.json` to
 * `docs/spikes/chromium-incognito-indexeddb-slows-under-sustained-writes/results/`.
 *
 * The one variable that decides the answer is WHERE the browser keeps IndexedDB.
 * A Playwright `page` fixture (and `browser.newContext()`) is an incognito-like
 * context, whose IndexedDB lives in memory; spike 11's desktop bench and every
 * earlier browser measurement in this repository ran there. A user's tab keeps it
 * on disk, which is a persistent context here.
 *
 * Deliberately not in the acceptance gate (it takes minutes and three browser
 * binaries). Run:
 * `pnpm --filter @etherfold/browser exec playwright test --config spikes/playwright.config.ts foldGrowth --project chromium --project webkit`
 * (`CYCLES=450` for a longer game).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CUT = join(HERE, 'foldGrowth.cut.ts');
const RESULTS = join(HERE, '../../../docs/spikes/chromium-incognito-indexeddb-slows-under-sustained-writes/results');
const CYCLES = Number(process.env.CYCLES ?? '150');

type Case = {name: string; onDisk: boolean; params: Record<string, unknown>; flat?: boolean};

const CASES: Case[] = [
	{name: 'fold-on-disk', onDisk: true, params: {mode: 'fold', cycles: CYCLES}, flat: true},
	{name: 'fold-in-memory', onDisk: false, params: {mode: 'fold', cycles: CYCLES}},
	// how long a pause the deferred work needs: 5 ms per block is enough, 1 ms and a
	// zero-delay macrotask are not
	{name: 'fold-in-memory-idle-5ms', onDisk: false, params: {mode: 'fold', cycles: CYCLES, sleep: 5}},
	{name: 'fold-in-memory-idle-1ms', onDisk: false, params: {mode: 'fold', cycles: CYCLES, sleep: 1}},
	{name: 'fold-in-memory-idle-macrotask', onDisk: false, params: {mode: 'fold', cycles: CYCLES, sleep: -1}},
	{name: 'raw-on-disk', onDisk: true, params: {mode: 'raw', blocks: 4000}, flat: true},
	{name: 'raw-in-memory', onDisk: false, params: {mode: 'raw', blocks: 4000}},
	// the same 80,000 puts batched ten times wider: it is what is written that grows, not how
	{name: 'raw-in-memory-200-per-transaction', onDisk: false, params: {mode: 'raw', blocks: 400, perBlock: 200}},
];
/** A non-default game length is named in every file of that run, so it overwrites none of the default run's. */
const SUFFIX = CYCLES === 150 ? '' : `-${CYCLES}-cycles`;

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

for (const one of CASES) {
	test(one.name, async ({page: incognito, browserName}, testInfo) => {
		test.setTimeout(30 * 60 * 1000);
		let page: Page = incognito;
		let close = async () => {};
		if (one.onDisk) {
			const profile = mkdtempSync(join(tmpdir(), 'fold-growth-'));
			const context = await {chromium, firefox, webkit}[browserName].launchPersistentContext(profile, {headless: true});
			page = context.pages()[0] ?? (await context.newPage());
			close = async () => {
				await context.close();
				rmSync(profile, {recursive: true, force: true});
			};
		}
		const harness = await mountHarness(page, {cut: CUT, coi: false});
		try {
			const run = await harness.run({phase: 'once', params: one.params});
			expect(run.errors).toEqual([]);
			const series = run.results.perCycle as number[];
			// the first and last SIXTH (25 of 150 cycles), the first sample left out: it
			// pays for opening the database
			const sixth = Math.max(1, Math.floor(series.length / 6));
			const first = median(series.slice(1, sixth + 1));
			const last = median(series.slice(-sixth));
			// the in-memory curve is a SAWTOOTH (it climbs, falls back, climbs again),
			// so the worst stretch says more than the last one
			let worst = 0;
			for (let i = 0; i + 10 <= series.length; i += 10) worst = Math.max(worst, median(series.slice(i, i + 10)));
			// too few samples to summarise (the 200-per-transaction raw case has four): the
			// series is the whole answer, and a median of one would only look like one
			const summarised = series.length >= 10;
			const round = (value: number) => (summarised ? +value.toFixed(2) : null);
			const summary = {
				case: one.name,
				engine: browserName,
				userAgent: run.env.userAgent,
				indexedDB: one.onDisk ? 'on disk (persistent profile)' : 'in memory (incognito-like context)',
				params: one.params,
				unit: one.params.mode === 'raw' ? 'mean ms per transaction, per window of 100' : 'ms per cycle (14 blocks)',
				window: summarised ? `median of samples 2-${sixth + 1}, and of the last ${sixth}` : null,
				medianFirst: round(first),
				medianLast: round(last),
				growth: round(last / first),
				worstMedianOfTen: round(worst),
				peak: +Math.max(...series).toFixed(2),
				ranAt: new Date().toISOString(),
				series: series.map((ms) => +ms.toFixed(2)),
			};
			mkdirSync(RESULTS, {recursive: true});
			writeFileSync(
				join(RESULTS, `${one.name}${SUFFIX}-${testInfo.project.name}.json`),
				`${JSON.stringify(summary, null, 2)}\n`,
			);
			// eslint-disable-next-line no-console
			console.log(
				`FOLD ${one.name} ${browserName}: ${summary.medianFirst} -> ${summary.medianLast} (x${summary.growth}), worst ten ${summary.worstMedianOfTen}, peak ${summary.peak}`,
			);
			// the claim: on a real profile the fold does not grow over the game
			if (one.flat) {
				expect(summarised).toBe(true);
				expect(last / first).toBeLessThan(1.5);
				expect(worst / first).toBeLessThan(2);
			}
		} finally {
			await harness.dispose();
			await close();
		}
	});
}
