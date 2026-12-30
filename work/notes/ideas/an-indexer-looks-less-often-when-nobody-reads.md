---
title: 'An indexer looks at the chain less often when nobody reads it, and a read brings the next look forward'
slug: an-indexer-looks-less-often-when-nobody-reads
---

2026-12-30. The maintainer's words, which are the whole request: "woner if we could customize etherfold to be configured per project to read less often, and maybe even have the browser to request an update, so if none is needing it is slower ?" Not built. The design below was proposed by the session that read the code for it, and checked against the code at `701fed52` for this note; what the check changed is said where it applies.

## Why

An RPC plan is a monthly budget shared by every app on the box: 66.7M compute units (CU) a month, on Alchemy. An indexer at the tip spends its share whether or not anybody opens the app.

## What exists

- **`POLL_INTERVAL_MS`**, per process and so per app, since `etherfold run` holds one named indexer: how long the loop rests after a cycle that reached the tip or found nothing (`delayForReport`, `packages/fetcher-host/src/backoff.ts`; 4,000 ms by default). This is the first half of the request, already there.
- **A `wake` in the browser host only** (`packages/browser/src/IndexerState.ts`, `IndexerPort.wake`): it cuts the rest at the tip short, is remembered when it arrives mid-cycle (many wakes, one more cycle), and does not shorten the pause after an error. A hosted `run` has nothing like it. Its rules are the ones to copy.

## The proposal

Two times: an **idle interval** (about 10 minutes) used when nobody reads, and a **minimum interval** between two looks (about 15 s). A `GET` or `POST /graphql` is the signal, so no page needs a new call: it brings the next look forward, never sooner than the minimum after the last one.

- **Where it goes: the CLI's loop** (`driveCycles`, `packages/cli/src/index.ts`), the one place holding both the loop and the server, through ONE optional callback of `@etherfold/server`, called by the `/graphql` route. `@etherfold/fetcher-host` needs no change to be interrupted, contrary to the first proposal: `runFetcherLoop` takes its `sleep` as an option and `driveCycles` already passes its own (`betweenCycles`). That function is not told what the cycle came to, but `onReport`, called just before it, is. The rebuild chunk and the prune pass run inside it BEFORE the wait, so a read that lands during them, or during a cycle, has to be remembered.
- **Only the rest at the tip is cut short**: after `idle`, or `progress` with `caughtUp`. Never after `retry` or `contended`, or readers would hammer a node that is down or a quota that is spent.
- **Only `/graphql` counts.** Not `/status` (monitoring would keep it awake), nor the feed (the trigger service reads it every few seconds).
- **An optional daily budget** of looks brought forward: once spent, only the idle interval is left until the next day. Without one, a stranger or a forgotten tab can hold the indexer at the minimum interval, and at no more than that.
- **An app with triggers must not idle slowly**: its pushes wait for the indexer, and nobody is reading when they matter. The indexer does not know that it has triggers, so this is the operator's configuration.
- **Off by default.** A deployment that sets nothing behaves as today.

`POLL_INTERVAL_MS` could BE the minimum interval, which leaves one new setting, the idle interval. Worth settling first.

## The numbers

A look costs three requests, new block or not: `eth_blockNumber`, `eth_getLogs` and `eth_chainId` (`LogFetcher.fetchAndPush`). An indexer at the tip always has a range to fetch, because it asks again for the last blocks, down to the finality depth, to see a reorg (`getFromBlock`, `packages/core/src/internal/engine/utils.ts`, 17 blocks by default). A refused or wide range, and a source with argument filters, cost more `eth_getLogs`. Alchemy prices them 10, 60 and 0 CU ([its table](https://www.alchemy.com/docs/reference/compute-unit-costs), read 2026-12-30), so a look is 70 CU. Over a 30-day month, at the tip, the time a look itself takes ignored (so the counts are slightly high):

| interval | looks a day | requests a day | CU a month | share of 66.7M |
| --- | --- | --- | --- | --- |
| 4 s, the default | 21,600 | 64,800 | 45.4M | 68% |
| 15 s, the minimum proposed | 5,760 | 17,280 | 12.1M | 18% |
| 60 s, as etherplay's apps are set | 1,440 | 4,320 | 3.0M | 4.5% |
| 10 min, idle | 144 | 432 | 0.3M | 0.5% |

Three things follow. **One app left at the default takes two thirds of the plan**, so setting `POLL_INTERVAL_MS` is worth more than anything below. **Against an app already at 60 s, the gain is 2.7M CU a month per idle app, but an app that IS read costs four times more at a 15 s minimum than now**: with 60 s as the minimum it can only save. And **the trigger service is the larger spender of an app at 60 s that has one**: its gate asks the node every round, 5 s by default (`intervalMs`), 17,280 requests a day, which is 5.2M CU a month with a `depth` (`eth_blockNumber`) and 10.4M without (`eth_getBlockByNumber`, 20 CU). A slower indexer does not touch that.

## What to know before building it

- **The first reader sees old data.** The read that wakes the indexer is answered at once, from a state up to the idle interval old; a later read has the fresh one. A page that asks again every few seconds (bleeps' melodies, every 10 s) shows it soon after. A page that asks once shows a state up to 10 minutes old and is not told.
- **A page that listens instead of asking** (`GET /{indexer}/state-moved`) reads once and then waits for a move that an idle indexer is slow to make. An open listener probably has to count as a reader.
- **A predicate of the trigger service reads `/graphql` too** (`stateReader`), so it would count. It fires only on a matching log.
- **It works only where the loop and the server are one process** (`run`, `node`). A `serve` over the same database, or a split fetcher, has no such signal, and would need one of its own.
- **The first look after an idle rest covers more blocks** (about 67 at 12 s a block, the 17 asked for again included), still one `eth_getLogs`. A chain with sub-second blocks and a small range cap makes it several.
