---
title: 'A chain request that never answers is given up after a while, and asked again'
slug: a-chain-request-that-never-answers-is-given-up
---

2026-12-30. Noticed while repairing the first load that was never asked again (`work/notes/observations/a-failed-first-load-is-never-asked-again-and-the-app-is-not-told.md`), and left out of that repair on purpose.

## The gap

Every retry in etherfold answers a request that FAILED. A request that neither answers nor fails is waited for without end: the loops are sequential (`runFetcherLoop`, the worker host's `driveTenure`, the page's `_auto_index_cycle`), so one such request holds the index where it is. There is no error, so nothing is logged and no host can say it is retrying. Read in the code at `701fed52`, not seen happening:

- nothing in `@etherfold/core`, `@etherfold/fetcher-host` or the browser hosts sets a time limit on a chain request;
- the provider a hosted `run` builds (`createJSONRPCProvider`, `@eip-1193/jsonrpc-provider`) calls `fetch` with no signal, so its limit is whatever the runtime has;
- in a browser the provider is the app's, or a wallet's, which may well leave a request unanswered.

The trigger service has the rule already: every call it makes outside is bounded, 10 s by default, whether or not the callee honours the signal (`withTimeout`, `packages/triggers/src/timeout.ts`, ADR-0101).

## Proposal

**One wrapper around the provider, in core, where `declaredMethodsOnly` already wraps it** (four places: `LogFetcher`, `IndexerGeneration.reinit` and `updateIndexer`, and the stream capture, `stream/capture.ts`, which each have to pass the limit, since a provider already wrapped is handed back as it is). A request that has not answered after `requestTimeoutMs` rejects with a `ChainRequestTimeoutError` (`retryable: true`, naming the method and the time). Most of what comes after exists: the loops wait and ask again, and a browser host says so once it has `HostProgress.retrying` (pull request 306). For `eth_getLogs` that is late, see below.

- **On by default, and long**: 60 s, say. It is there to end a wait that has no end, not to judge a slow node. A provider's own shorter limit still comes first.
- **The late answer is dropped.** These requests only read, so asking twice is safe. EIP-1193 has no way to cancel one, so the first goes on in the background, and requests pile up slowly on a node that hangs on everything.
- **`eth_getLogs` needs care**, on two counts. `RangeLogFetcher` retries by itself, three times, at once and without a word, so a browser host would hear of a node that hangs only after four limits (4 minutes at 60 s), and a hosted `run`, whose `LogFetcher` tries the whole again, after sixteen. So decide whether a timeout uses up those inner retries. And it halves the range on any error it cannot read, which suits a range that is too slow; but the ceiling is not lowered, so after a success the next range is wide again and can cost a whole limit again, for ever. Lowering the ceiling on a timeout has the opposite fault: one passing hang would leave the index on small ranges for the life of the process. Test the request AFTER the recovery, not only the recovery.
- **A wallet that is asking its user something** can hold every request for minutes. The time limit then only produces retries, which the wallet queues. This is the reason for 60 s rather than 10.

A test needs a provider that never answers, and the clock.
