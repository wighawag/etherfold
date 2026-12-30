# A worker host retries a refused genesis check for ever, and tells the app nothing

Seen 2026-12-30 by the session keeping jolly-roger's templates: a game on Sepolia through publicnode never loads its index, and shows no error. Confirmed the same day with curl: `ethereum-sepolia-rpc.publicnode.com` answers `eth_getBlockByNumber("0x0", false)` with HTTP 403 and `{"code":-32602,"message":"Archive requests require a personal token. Get one at: https://crypto.allnodes.com/publicnode"}` (`"0x1"` too, while `eth_getLogs` over recent blocks is served, and `"earliest"` answers a block that is not the genesis).

What the code does with it, at `701fed52`, read and not run:

- **The refusal is taken for a passing failure.** `checkGenesisHash` (`packages/core/src/indexer.ts`) turns any error thrown by the request into `GenesisCheckUnavailableError`, which is `retryable: true`: a timeout or a rate limit, it supposes. This node will answer the same for ever. A node that answers `null` for block 0 gets `GenesisBlockNotServedError`, which is `retryable: false`, and this one says the same thing in another way. `archiveRefusalFromError` (`RangeLogFetcher.ts`) already recognises this very sentence on `eth_getLogs`, and stops there.
- **In a worker the retry is silent.** `withRetries` (`packages/browser/src/host/serve.ts`) logs the error, rests a second and tries again, for ever. The port has no field for a failure being retried, so the app sees a host that is loading. On the main thread the first load does say it (`syncing.error`, `FAILED_TO_LOAD`), and `startAutoIndexing` throws.

An app can avoid it today: `skipGenesisCheck`, or no `genesisHash` in its source, which leaves the `eth_chainId` check alone. Two separate things could change here: the archive refusal of block 0 reported as `GenesisBlockNotServedError` (its message already names the two remedies), and a host that has been retrying for a while saying so on the port, whatever the cause.
