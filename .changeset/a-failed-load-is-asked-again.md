---
'@etherfold/core': patch
'@etherfold/browser': minor
---

A failure during an index's first load is asked again. `load()` keeps its answer, and it kept a rejection as well, so every retry was handed the first failure back and the node was asked nothing more: one timeout or one rate limit on the first `eth_chainId` left a worker host in `loading` until the page was reloaded.

- `@etherfold/core`: a load that failed is run again when asked again, and leaves no cursor behind; a load made by an advance can replay a stored stream (it was refused with "indexing... should not replay"); an `updateIndexer` that fails on the way leaves the generation able to advance (it refused every advance with "Blocked"). A node that refuses block 0 as history it does not serve (publicnode's "Archive requests require a personal token") is reported as `GenesisBlockNotServedError`, which is not retried and quotes the node, rather than as `GenesisCheckUnavailableError`.
- `@etherfold/browser`: `HostProgress.retrying` says what a host is waiting to ask again, on every hosting shape, and is gone once an attempt works; `failure` still means the host stopped. `startAutoIndexing()` in the page starts its loop when the first load meets a failure waiting may fix, with `syncing.error` (`FAILED_TO_LOAD`) until the load succeeds, instead of throwing it; what waiting cannot fix is thrown, as before. A hook stopped, demoted or disposed during its first load stays so, and an `indexToLatest()` that is retrying ends on a refusal or a dispose instead of never answering.
