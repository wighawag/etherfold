# One failed request during the first load stops a worker-hosted index until its host is started anew, and the app is not told

Seen 2026-12-30 by the session keeping jolly-roger's templates, on a dedicated worker host in Chromium (`@etherfold/browser` 0.15): a game on Sepolia through publicnode never loads its index. `HostProgress` goes `waiting`, then `loading`, with no block and no `failure`, and then nothing more. The tab served ONE `eth_getBlockByNumber("0x0")` in 30 seconds and no request after it.

Reproduced the same day at `701fed52`, with `serveIndexerHost` over a message channel in node, its provider a stand-in, 5.5 s each:

- **Block 0 always refused**: one `eth_chainId`, one `eth_getBlockByNumber`, no request after. The last progress is `indexing: true, phase: "loading"`, with no block and no `failure`.
- **`eth_chainId` fails ONCE and would answer from then on**: one request, no request after, and the same last progress. So it is not about publicnode: any passing failure (a timeout, a rate limit) in the first moments does it.
- **`eth_getLogs` fails once** instead: retried, and the index reaches the tip. The fault is in the load, not in the fetching after it.

Why, read in the code: `withRetries` (`packages/browser/src/host/serve.ts`) does call `opened.load()` again every second, but `IndexerGeneration.load` answers `this._load.once()` (`packages/core/src/indexer.ts`), and `once` (`packages/core/src/internal/utils/promises.ts`) hands back a promise that is `completed`, which a REJECTED one is too. Every retry gets the first refusal again and asks the node nothing. The main thread calls the same `load`, so starting again there should meet the same refusal; its first failure is at least published (`syncing.error`, `FAILED_TO_LOAD`). That half was not run.

It is any generation's load, so also one added by a reconfigure; what recovers is a new host (a reload, a new worker, `dispose()` then `init()` in the page). `updateIndexer` has a variant of its own, found by a reviewer in the code: it enables processing again only where everything succeeded, so one failed request on the way leaves the generation refusing every advance with `Blocked`.

Two more things in the same place:

- **The port cannot say that a failure is being retried.** `withRetries` only logs, so the app sees a host that is loading. The same silence was seen after the load: past a node's kept history, `eth_getLogs` refused with "pruned history unavailable" about three times a second for ever, `phase` `catching-up`, no `failure` (reported by the same session, not reproduced here).
- **publicnode's refusal of block 0 is taken for a passing failure.** `ethereum-sepolia-rpc.publicnode.com` answers `eth_getBlockByNumber("0x0", false)` with HTTP 403 and `{"code":-32602,"message":"Archive requests require a personal token. Get one at: https://crypto.allnodes.com/publicnode"}`. `checkGenesisHash` makes any error thrown there a `GenesisCheckUnavailableError`, `retryable: true`. `archiveRefusalFromError` (`RangeLogFetcher.ts`) recognises this very sentence on `eth_getLogs`; here it could give `GenesisBlockNotServedError`, which is not retried and names the remedies.

With the first fault fixed alone, publicnode would be asked for block 0 every second for ever. An app avoids that one today with `skipGenesisCheck`, or no `genesisHash` in its source, which leaves the `eth_chainId` check alone; it avoids the first by handing the host a provider that retries by itself.
