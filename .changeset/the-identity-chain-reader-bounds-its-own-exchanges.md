---
'@etherfold/triggers': patch
'@etherfold/platform-nodejs-triggers': patch
---

`delegatedIdentityVerifier` moves to delegated-identity ^0.3.2, whose JSON-RPC chain reader bounds each exchange itself: `chainTimeoutMs` is now passed to it as its `timeoutMs` (delegated-identity's 10 s when absent) instead of wrapping `fetch` with an abort signal. A contract check makes up to three exchanges in a row, which the README now says.
