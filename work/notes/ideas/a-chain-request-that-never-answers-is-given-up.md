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

**One wrapper around the provider, in core, where `declaredMethodsOnly` already wraps it.** A request that has not answered after `requestTimeoutMs` rejects with a `ChainRequestTimeoutError` (`retryable: true`, naming the method and the time). Everything after that exists: the loops wait and ask again, and a browser host says so once it has `HostProgress.retrying` (pull request 306).

- **On by default, and long**: 60 s, say. It is there to end a wait that has no end, not to judge a slow node. A provider's own shorter limit still comes first.
- **The late answer is dropped.** These requests only read, so asking twice is safe. EIP-1193 has no way to cancel one, so the first goes on in the background, and a node that hangs on everything is asked once per time limit plus the wait.
- **`eth_getLogs` needs care.** A wide range can take long and still be answered, and `RangeLogFetcher` takes most errors as a reason to halve the range. Halving after a timeout is probably right, since a smaller range is quicker, but it must not lower the learned ceiling. Decide it with a test.
- **A wallet that is asking its user something** can hold every request for minutes. The time limit then only produces retries, which the wallet queues. This is the reason for 60 s rather than 10.

A test needs a provider that never answers, and the clock.
