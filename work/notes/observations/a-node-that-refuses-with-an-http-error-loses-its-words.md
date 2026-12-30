# A node that refuses with an HTTP error loses its words before the engine can read them

Seen 2026-12-30, in jolly-roger (`main`, 8b2515ef) with the first-load repair of pull request 306 packed in, a dedicated worker in Chromium and in WebKit, block 0 answered as publicnode's Sepolia answers it: HTTP 403 with `{"error":{"code":-32602,"message":"Archive requests require a personal token. ..."}}`. The engine was handed `Failed To Fetch (status = 403) at <url> (method: eth_getBlockByNumber)`, so it could not tell the refusal from a passing failure and went on asking every second. With the same body and HTTP 200 it stopped at once and quoted the node.

The words are dropped by the provider, not by etherfold: `@eip-1193/jsonrpc-provider` throws on any status but 200 without reading the body, and so does `remote-procedure-call`. etherfold's own hosted fetcher is built on the first (`createJSONRPCProvider`, `packages/fetcher-host/src/provider.ts`), so it is concerned as well.

It is wider than block 0. Everything the engine reads off a refusal is lost the same way: a suggested range, a stated limit, "archive". Of the nodes asked that day for too wide an `eth_getLogs`, `sepolia.drpc.org` and `eth-sepolia-testnet.api.pocket.network` answered with HTTP 400. The range is then halved without learning anything.

The fix belongs in those two providers: read the body of a failed response, and throw the JSON-RPC error when there is one, with the status beside it. Their message also carries the node's URL, which may hold a key and which `HostProgress.retrying` passes on to the app: an app should not put that message on screen as it is.
