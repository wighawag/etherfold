---
title: The trigger service verifies a registration's account on its app's identity chain
slug: the-trigger-service-verifies-an-account-on-its-apps-identity-chain
blockedBy: []
covers: []
---

## What to build

`delegatedIdentityVerifier` (`@etherfold/triggers`) learns to read ONE chain, the app domain's **identity chain**, so a contract account (a Safe, a 4337, 7702 or frame-transaction account, and every post-quantum account) can register, using `delegated-identity`'s new `verifyAccount` (etherplay-connect `plans/chain-aware-account-verification.md`, which this task implements for the trigger service; its "Decided: the chain is not in the signed message" section is the why).

Prerequisite: a `delegated-identity` release exporting `verifyAccount`, `ChainReader`, `VerificationPolicy`, and the shared helpers `jsonRpcChainReader`, `createVerificationCache` (the ownership half) and `parseIdentityChains` (session `pq/delegated-identity` announces it; else check `npm view delegated-identity versions`). If it is absent or its API differs from what is assumed here, stop and route to needs-attention. This service implements NO JSON-RPC reader, cache or chain-list parser of its own: it wires its config to those helpers, so missiv, push-notification-server and this service behave the same (conventions decided by `pq/orchestrator`, 2026-12-03).

- **Configuration, per app, in the verifier's options** (the operator's config file is JavaScript, so the per-app verifier IS the "one identity chain per domain" of the shared convention, and an operator who keeps the shared `IDENTITY_CHAINS` env format, `<domain>=<chainId>@<rpcUrl>`, reads it with `parseIdentityChains` in that file): an optional `identityChain: {chainId, rpcUrl}` (or a caller-supplied `ChainReader` for tests and custom transports), with the `chainId` MANDATORY, checked once via `eth_chainId` by the shared reader; a mismatch makes every contract-account check for that app `unavailable` and is logged loudly. An optional `policy` (`'ecdsa-accepted'` default, `'ecdsa-rejected'`), the `eth_call` gas and the cache TTLs complete it. The chain is the operator's, never named by the request. **Without `identityChain` the behaviour is exactly today's**: the code path is the current `verifyRequest` call, untouched, so EOAs register and contract accounts are refused.
- **Shared defaults** (each configurable, each documented as the security parameter it is): `eth_call` gas 30,000,000, passed on every call (the operator's RPC must allow it; post-quantum verifiers are expensive); `getCode` cached 5 minutes; a positive result cached 10 minutes, documented as the **off-chain revocation latency** for contract accounts (how long a removed Safe owner or a rotated key can still register); a negative result 5 seconds; `unavailable` never cached. Every outbound call is also bounded by the app's call timeout.
- **The request signature is checked on every request** (`verifyRequestSignature`), before the account, so a cache hit never skips it; the cache only spares the chain read.
- **`unavailable` is not "forbidden"**: the `RegistrationVerifier` seam gains a distinct outage outcome that `createRegistrationAPI` answers with `503` (`error: 'verifier-unavailable'`), not `401`, and a refused or unavailable proof consumes no once-only slot.
- Docs: the README (the identity chain, the RPC gas requirement, each TTL named as the security parameter it is), `CONTEXT.md`'s **registration proof** entry, and the Node.js platform's README (the config example). Changesets: `@etherfold/triggers` minor (additive options, a new seam outcome); the Node.js platform patch if only docs and tests change.

## Acceptance criteria

- [x] With no identity chain configured, every existing registration test passes unchanged, a contract account is refused with `401`, and no chain is read
- [x] With one configured: an EOA registers (one `getCode`, then cached); a contract account whose `isValidSignature` returns the magic value registers; one that reverts or returns anything else is refused `401`; an ERC-6492-wrapped proof for an undeployed account is checked through the simulation
- [x] Under `policy: 'ecdsa-rejected'` an account without code is refused
- [x] An RPC outage, a timeout, or a chain-ID mismatch answers `503`, never `401`, and caches nothing
- [x] A cached positive result still re-checks the request signature; it expires after its TTL, after which a revoked contract proof is refused; a negative result is retried after seconds
- [x] The configured gas reaches every `eth_call` and the TTLs reach the shared cache (tested with a stubbed `fetch` behind the shared `jsonRpcChainReader`)
- [x] Tests cover the new behaviour (mirror the repo's existing test style; a fake `ChainReader` for the verifier tests, so no local chain is needed)

## Blocked by

- None in this repo; the `delegated-identity` release above.

## Prompt

The verifier is `packages/triggers/src/identity.ts`; its seam is `RegistrationVerifier` in `registration.ts`; the operator builds it per app in the Node.js platform's config (`platforms/nodejs-triggers`, `AppConfig.verifier`), so the identity chain is per app by construction (etherfold ADR-0101). The plan to read is etherplay-connect `plans/chain-aware-account-verification.md` (Design, Caching); context in its `plans/post-quantum-readiness.md` and `plans/erc1271-and-safe-sign-in.md`. The same change lands in push-notification-server and missiv; keep the config words the same where they meet (`identityChain`, `policy`).

FIRST, check this task against current reality (it is a launch snapshot and may have drifted): does it still match the code and the released delegated-identity API? If the prerequisite landed differently than assumed, route the task to needs-attention with the discrepancy instead of building on a stale premise.

RECORD non-obvious in-scope decisions you make while building in a `## Decisions` block of your final report (an ADR if it meets the ADR gate in `work/protocol/ADR-FORMAT.md`).

Command cost: bound exploratory shell commands (`timeout 30`, cap output with `head`), never run an unbounded regex over minified, bundled or generated files, and never `grep -r` through `node_modules`, `dist` or `.git`.

Done means: the acceptance criteria hold and `dorfl.json`'s `verify` passes.

---

### Claiming this task

```sh
dorfl claim <slug> --arbiter <remote>
git fetch <remote> && git switch -c work/<slug> <remote>/main
# on completion, in the work branch's PR/merge:
git mv work/tasks/ready/<slug>.md work/tasks/done/<slug>.md
```

## Decisions

- **`verifyRequest` with options, not a hand-composed `verifyRequestSignature` plus cached `verifyAccount`.** delegated-identity 0.3's `verifyRequest` checks the request signature on every call and its `cache` holds only the ownership half, which is exactly the composition this task described, done once in the library. With no identity chain, the options passed are exactly the ones before (`now`, `maxAgeMs`), so nothing reads a chain.
- **The identity chain is an option of each app's verifier, not an `IDENTITY_CHAINS` env.** This service is configured by a JavaScript file in which each app builds its own verifier, so a per-verifier chain IS "one identity chain per domain". An operator who keeps the shared env format reads it with `parseIdentityChains` (re-exported, with `createVerificationCache` and the types, so a config needs no delegated-identity import). The policy is per verifier for the same reason, not global.
- **One cache per verifier by default.** An operator may pass one cache to every app's verifier (delegated-identity keys entries by chain, so that is safe). The lifetimes are delegated-identity's defaults (5 min code, 10 min positive, 5 s negative, outages never), the shared convention.
- **`chainTimeoutMs` (10 s) is the verifier's own.** The verifier is built by the operator outside the service, so the app's `callTimeoutMs` does not reach it; the default matches it. It applies only to `{chainId, url}`; a caller-supplied `ChainReader` bounds its own calls.
- **The seam's outage outcome is `RefusedProof.unavailable: true`, answered `503 verifier-unavailable`.** A flag on the refusal keeps every existing verifier valid. The once-only slot is not spent by an outage (it is taken only after an acceptance), so the client may resend the same signed request; a test holds that.
- **`policy: 'ecdsa-rejected'` without an identity chain is refused when the verifier is built**, since no account could then prove itself; a malformed `{chainId, url}` is refused there too.
- **Changesets:** `@etherfold/triggers` minor (new options, a new seam outcome, re-exports); `@etherfold/platform-nodejs-triggers` patch (README and its delegated-identity dev dependency).
- **A request is checked fresh again after the chain read, and its once-only row is remembered for twice the window.** Found in review: the time window is checked before the chain is read, so a replay sent at the window's edge could be carried past it by a slow read, by which time the original's once-only row was forgotten (`until` was the window's end), and the replay was accepted. Re-checking freshness after the read closes that, and the doubled `until` covers the moments between that check and the once-only write. The alternative was to check freshness only once with a margin, which would have shortened the window clients get.
- **The policy, the gas and the chain timeout are validated when the verifier is built**, so a typo fails the start rather than answering every request with a 503 or a 500.
- **With an identity chain, an EOA's registration reads it too** (whether its address has code, cached 5 minutes), so it depends on that RPC and is `unavailable` on a chain-ID mismatch, and a 7702-delegated EOA is decided by its code alone. This is delegated-identity's order of checks (the plan's), stated in the docs rather than changed.
