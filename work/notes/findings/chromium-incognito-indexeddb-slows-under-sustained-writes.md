---
title: Chromium's incognito IndexedDB slows under sustained writes; on a real profile it does not
slug: chromium-incognito-indexeddb-slows-under-sustained-writes
source: 'measured by packages/browser/spikes/foldGrowth.spec.ts (added with this finding; raw output in docs/spikes/chromium-incognito-indexeddb-slows-under-sustained-writes/results/), against Chromium 151.0.7922.34 and WebKit (Safari 26.5 engine) as Playwright 1.62.1 ships them, headless on Linux (telemaque, Ryzen 9 9955HX), 2026-12-15'
---

# Chromium's incognito IndexedDB slows under sustained writes; on a real profile it does not

## The question

conquest-bootstrap-spikes spike 11 (`spike/native-app`, FINDINGS.md Q6) measured etherfold's fold slowing over a long game in Chromium and not in WebKit: the index lag of a heavy game grew from 18 to 227 ms over 100 cycles on the desktop, and halved its growth when the processor stopped writing a row per landing. It concluded "something in etherfold's IndexedDB store slows with the rows written", measured and not diagnosed.

## The finding

**The growth is Chromium's IN-MEMORY IndexedDB, the one an incognito-like context has, and no etherfold code is needed to produce it.** A Playwright `page` fixture and `browser.newContext()` are incognito-like contexts, and spike 11's desktop bench opened its page with `browser.newContext()` (its `web/scripts/bench.ts`), so its Chromium figures are that mode. Its WebKit comparison was the Linux app, a persistent WebKitGTK profile.

The same fold, the shipped `IndexedDBStateStore` driven by spike 8's board over a heavy game (14 blocks a cycle, 56 fleets sent and 56 landed, one `applyBlock` per block, back to back), ms per cycle: the median of cycles 2 to 26, of the last 25, and of the worst ten-cycle stretch.

| | cycles 2-26 | last 25 | worst ten | peak cycle |
| --- | --: | --: | --: | --: |
| Chromium, on disk (persistent profile) | 21.1 | 24.0 | 24.4 | 70.9 |
| Chromium, in memory | 31.4 | 65.7 | **279.5** | 349.2 |
| Chromium, in memory, 5 ms idle after each block | 32.9 | 34.9 | 36.3 | 145.3 |
| Chromium, in memory, 1 ms idle after each block | 27.8 | 43.8 | 247.0 | 297.5 |
| Chromium, in memory, one zero-delay macrotask after each block | 31.3 | 64.0 | 270.2 | 355.7 |
| WebKit, on disk | 34 | 41 | 42 | 45 |
| WebKit, in memory | 26 | 31 | 31 | 37 |

Over 450 cycles on disk, Chromium's median per 25 cycles drifts from 21.9 to between 25 and 27.9 and does not climb further, with isolated single-cycle spikes (the highest 209 ms, at cycle 205) that do not accumulate; the on-disk 150-cycle run has two cycles above twice its median, 61.8 and 70.9 ms.

And raw IndexedDB with no etherfold code (one transaction per block, 20 fresh random keys put blindly plus a block record, 4,000 transactions), mean ms per transaction over windows of 100: Chromium on disk 0.39 to 0.75 at worst, flat; Chromium in memory a sawtooth, from 0.41 to 3.71 (x9) at its highest tooth, falling back to about 0.45 twice; WebKit 0.43 to 0.59 in memory and 0.76 to 1.02 on disk, flat.

What the in-memory curve looks like, and what that says:

- **A sawtooth, not a line.** It climbs for about 115 cycles (to about 300 ms), drops within a cycle or two to near the starting cost, and climbs again; a 150-cycle run sees one tooth, so where the run ends decides the last-25 median and the worst stretch is the honest summary.
- **It is backlog, not data size.** Five idle milliseconds after each block keep it flat with the same rows written; one millisecond, or one zero-delay macrotask, does not. Work the engine defers is starved by a writer that never pauses, and each request gets slower while it waits.
- **It is in the browser process, not the page.** In one exploratory run of the raw case (not kept as a bench case), the renderer's main thread was 5 to 17% busy (CDP `Performance.getMetrics`) while the cost per transaction grew tenfold.
- **It follows what is written, not how it is batched**: the same 80,000 puts at 200 per transaction (one run, with no reset in it) climbed from 0.05 to 0.30 ms per put (x6.4); at 20 per transaction they climbed from 0.02 to 0.18 (x9) before a reset; WebKit stayed at 0.02 either way. That fits spike 11's no-landing run halving the growth.
- A persistent Chromium profile keeps IndexedDB in LevelDB on disk (`Default/IndexedDB/<origin>.indexeddb.leveldb/`); which backend the in-memory mode uses was not checked.

## What follows

- **A browser benchmark of IndexedDB must open a persistent context** (`launchPersistentContext` with a temporary profile directory) or it measures incognito, which is not what a user's tab has. Every earlier browser measurement in this repository ran in Playwright's default contexts, including the ones ADR-0024's Chromium figures come from (`docs/spikes/sqlite-in-the-browser/browser/storage.spec.ts`, `packages/state-store-indexeddb/browser/`); whether its "Chromium's IndexedDB write path degrades roughly 10x" is this effect is an open question for that ADR, not settled here.
- **Incognito users do get the slowdown**, on Chromium, when a fold writes continuously; the fold recovers whenever it pauses for a few milliseconds per block, which a game played by a human usually gives it.
- **The phone's milder growth is not explained by this.** Spike 11's Pixel 8a runs (the app's WebView, a persistent profile) grew 208 to 261 ms normal and 390 to 562 heavy; that was not reproduced here, and `foldGrowth.spec.ts` is the bench to run against a phone's Chrome over the DevTools protocol to find out whether the store is in it.
