---
title: The trigger service verifies a registration's account on its app's identity chain
slug: the-trigger-service-verifies-an-account-on-its-apps-identity-chain
blockedBy: []
covers: []
---

<!-- open-questions -->

## Open questions

Each has a proposed answer the build takes unless the human says otherwise (the cache TTLs are a security parameter: the plan asks that they be named as such).

1. **Default positive-result TTL** (the off-chain revocation latency for a contract account: how long a Safe owner that was removed, or a rotated post-quantum key, can still register). Proposed: 5 minutes, configurable per app.
2. **Default `getCode` TTL** (how late an account's switch to code, a 7702 delegation or a deployment, is noticed). Proposed: 5 minutes, configurable. Negative results: 10 seconds, configurable but capped at 60 s.
3. **Default `eth_call` gas** for `isValidSignature` and the ERC-6492 simulation. Proposed: 50,000,000 (geth's default `RPCGasCap`; ZKNOX's post-quantum verifiers fit well under it), configurable; the README says the operator's RPC must allow it.
4. **Is the identity chain an `rpcUrl` in the verifier's options, or published by the app** (the plan's first open question)? Proposed: verifier config, per app, as everything else in this service is; publishing it is a later, additive change.

<!-- /open-questions -->

## What to build

`delegatedIdentityVerifier` (`@etherfold/triggers`) learns to read ONE chain, the app domain's **identity chain**, so a contract account (a Safe, a 4337, 7702 or frame-transaction account, and every post-quantum account) can register, using `delegated-identity`'s new `verifyAccount` (etherplay-connect `plans/chain-aware-account-verification.md`, which this task implements for the trigger service; its "Decided: the chain is not in the signed message" section is the why).

Prerequisite: a `delegated-identity` release exporting `verifyAccount`, `ChainReader` and `VerificationPolicy` (session `pq/delegated-identity` announces it; else check `npm view delegated-identity versions`). If it is absent or its API differs from the plan's, stop and route to needs-attention.

- **Configuration, per app, in the verifier's options**: an optional `identityChain: {chainId, rpcUrl}` (or a caller-supplied `ChainReader` for tests and custom transports), an optional `policy` (`'ecdsa-accepted'` default, `'ecdsa-rejected'`), the call gas and the cache TTLs. The chain is the operator's, never named by the request. **Without `identityChain` the behaviour is exactly today's**: the code path is the current `verifyRequest` call, untouched, so EOAs register and contract accounts are refused.
- **A JSON-RPC `ChainReader` over plain `fetch`** (no RPC library; `@etherfold/triggers` stays platform-neutral): `eth_getCode` and `eth_call` at `latest`, `eth_call` with an explicit generous `gas`, every call bounded by a timeout. A revert is a result (`not-authorized`), a transport or RPC failure is an outage (`unavailable`), following the `ChainReader` contract delegated-identity pins. It checks `eth_chainId` against the configured `chainId` once (until it matches), and a mismatch is `unavailable` with a reason naming both chains, never a verdict about the account.
- **Caching**, in memory, per verifier: `getCode` per address (short TTL), positive `verifyAccount` results per (chain, address, `keySetRef`, ownership signature) with the TTL documented as the **revocation latency**, negative results for seconds only, outages never. The request signature (`verifyRequestSignature`) is checked on every request, before the account, so a cache hit never skips it; the cache only spares the chain read.
- **`unavailable` is not "forbidden"**: the `RegistrationVerifier` seam gains a distinct outage outcome that `createRegistrationAPI` answers with `503` (`error: 'verifier-unavailable'`), not `401`, and a refused or unavailable proof consumes no once-only slot.
- Docs: the README (the identity chain, the RPC gas requirement, each TTL named as the security parameter it is), `CONTEXT.md`'s **registration proof** entry, and the Node.js platform's README (the config example). Changesets: `@etherfold/triggers` minor (additive options, a new seam outcome); the Node.js platform patch if only docs and tests change.

## Acceptance criteria

- [ ] With no identity chain configured, every existing registration test passes unchanged, a contract account is refused with `401`, and no chain is read
- [ ] With one configured: an EOA registers (one `getCode`, then cached); a contract account whose `isValidSignature` returns the magic value registers; one that reverts or returns anything else is refused `401`; an ERC-6492-wrapped proof for an undeployed account is checked through the simulation
- [ ] Under `policy: 'ecdsa-rejected'` an account without code is refused
- [ ] An RPC outage, a timeout, or a chain-ID mismatch answers `503`, never `401`, and caches nothing
- [ ] A cached positive result still re-checks the request signature; it expires after its TTL, after which a revoked contract proof is refused; a negative result is retried after seconds
- [ ] The JSON-RPC reader sends an explicit `gas` on `eth_call` and is tested against a stubbed `fetch` (revert vs outage, chain-ID check, timeout)
- [ ] Tests cover the new behaviour (mirror the repo's existing test style; a fake `ChainReader` for the verifier tests, so no local chain is needed)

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
