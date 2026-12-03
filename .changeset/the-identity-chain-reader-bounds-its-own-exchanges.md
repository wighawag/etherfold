---
'@etherfold/triggers': patch
'@etherfold/platform-nodejs-triggers': patch
---

`delegatedIdentityVerifier` moves to delegated-identity ^0.3.3, whose JSON-RPC chain reader bounds each exchange itself: `chainTimeoutMs` is now passed to it as its `timeoutMs` (delegated-identity's 10 s when absent) instead of wrapping `fetch` with an abort signal. A contract check makes up to three exchanges in a row, which the README now says. Its errors, logged by `onChainError`'s default, never name an RPC URL past its origin, so a key in the URL stays out of the logs.
