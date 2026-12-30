# The fetcher does not learn the range limit two public nodes state, so it asks for too much again after every success

Seen 2026-12-29, folding a contract of Sepolia over about 5 million mostly empty blocks with `etherfold run`: on the first node below, 399 of 598 `eth_getLogs` were refused. The refusals were asked for again with curl on 2026-12-30, for 100,000 blocks, and are quoted as answered:

- `rpc.sepolia.ethpandaops.io`: `{"code":-32012,"message":"getLogs request exceeded max allowed range","data":{"code":"ErrGetLogsExceededMaxAllowedRange","message":"getLogs request exceeded max allowed range","details":{"maxAllowedRange":30000,"requestRange":100000}}}`
- `sepolia.gateway.tenderly.co` (and `gateway.tenderly.co/public/sepolia`): `{"code":-32602,"message":"invalid params","data":"Block range too large: maximum 1400 blocks without an access key. Try [0x71baac, 0x71c024], or use an access key for larger ranges."}`

What the code does with them (`packages/core/src/internal/engine/RangeLogFetcher.ts` at `701fed52`; both bodies were given to its two readers, which answered `undefined`, and against a stand-in provider with the 30,000 limit and no logs, ten ranges took 28 calls of which 18 were refused):

- **Neither limit is read.** `statedBlockCapFromError` looks for a sentence, and the first node's number is in `data.details.maxAllowedRange`; none of its patterns matches the second's "maximum 1400 blocks".
- **The second one's suggested range is not read either.** `-32602` is a generic code, so its text must pass `looksLikeRangeHint`, which looks for `block range` in lower case, and this text says "Block range".
- **So no ceiling is learned.** The refused span is halved until one is served, and nothing records that the wider one was refused (`lowerBlockCeilingTo` is called for a stated limit and two `-32603` texts only). After a success that returned no log, `numBlocksToFetch` goes back to `maxBlocksPerFetch`, 100,000, and the next range is refused in the same way.

It is slow, not wrong: every range is served in the end. `MAX_BLOCKS_PER_FETCH` set to the node's limit avoids it. The patterns are narrow on purpose (a false limit only ever lowers the ceiling, for the life of the process), so a fix is these two shapes added from their captures, or a refusal that is about a range, but states no number, lowering the ceiling to what was refused.

Other shapes seen in the same probe, none of them read either: `11155111.rpc.thirdweb.com`, `-32005 "Log response size exceeded. Maximum allowed number of requested blocks is 1000"`; `ethereum-sepolia.gateway.tatum.io`, `-16412 "Requested range is over limit of 100"`; `eth-sepolia-testnet.api.pocket.network`, `-32602 "query block range exceeds server limit, narrow your filter: 5000"`; `sepolia.drpc.org`, code `35` `"ranges over 100 blocks are not supported on free plan"`.
