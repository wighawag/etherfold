import {encodeAbiParameters} from 'viem';
import {generatePrivateKey, privateKeyToAccount} from 'viem/accounts';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
	createRegistrationAPI,
	createTriggerRegistry,
	createVerificationCache,
	defineTriggers,
	delegatedIdentityVerifier,
	type ChainReader,
	type DelegatedIdentityVerifierOptions,
	type TriggerRegistry,
	type VerificationCache,
} from '../src/index.js';
import {memoryDB} from './utils/db.js';
import {BOARD, boardAbi} from './utils/etherfold.js';
import {appIdentity, signedPost, type AppIdentity} from './utils/identity.js';

// ---------------------------------------------------------------------------
// THE IDENTITY CHAIN (etherplay-connect's plan "chain-aware account
// verification"): with one configured, an account with CODE (a Safe, a smart or
// post-quantum account) proves itself through its code (ERC-1271), an account
// without code through `ecrecover`; a chain that cannot be read is an outage
// (503), never a refusal (401). The chain is a fake `ChainReader` here (code or
// not per address, and the account signature check's answer, `0x01` or `0x00`),
// and a stubbed JSON-RPC endpoint where the wiring to it is what is tested.
// ---------------------------------------------------------------------------

const SERVER_ORIGIN = 'https://triggers.test';
const DOMAIN = 'game.test';
/** A contract account (a Safe, say) whose owner is the wallet of the identity it is used with. */
const SAFE = '0x5afe00000000000000000000000000000000cafe';

const definitions = defineTriggers({
	events: {posted: {address: BOARD, abi: boardAbi[0]}},
	subscriptions: {'new-post': {event: 'posted', notFrom: 'author', action: 'push', render: () => ({})}},
});

/** A fake identity chain: `code` names the addresses with code, `accepts` is the account check's answer. */
function fakeChain(state: {code: Set<string>; accepts: boolean; down?: boolean; callDown?: boolean; readMs?: number}) {
	const reads = {getCode: 0, call: 0};
	const reader: ChainReader = {
		chainId: 31337,
		async getCode(address) {
			reads.getCode++;
			// a slow read, on the injected clock
			if (state.readMs) now += state.readMs;
			if (state.down) throw new Error('the RPC is down');
			return state.code.has(address.toLowerCase()) ? '0x60' : '0x';
		},
		async call() {
			reads.call++;
			if (state.down || state.callDown) throw new Error('the RPC is down');
			return state.accepts ? '0x01' : '0x00';
		},
	};
	return {reader, reads};
}

let registry: TriggerRegistry;
let alice: AppIdentity;
let now: number;
let cache: VerificationCache;

beforeEach(async () => {
	now = Date.now();
	registry = createTriggerRegistry({db: memoryDB(), app: 'app', definitions, clock: () => now});
	await registry.setup();
	alice = await appIdentity(DOMAIN);
	cache = createVerificationCache({now: () => now});
});

function api(options: Partial<DelegatedIdentityVerifierOptions> = {}) {
	const app = createRegistrationAPI({
		registry,
		verifier: delegatedIdentityVerifier({serverOrigin: SERVER_ORIGIN, domain: DOMAIN, clock: () => now, ...options}),
	});
	return async (init: RequestInit | Promise<RequestInit>) => {
		const response = await app.request(`${SERVER_ORIGIN}/subscriptions`, await init);
		return {status: response.status, body: (await response.json()) as Record<string, unknown>};
	};
}

const subscribe = (identity: AppIdentity, options?: Parameters<typeof signedPost>[2]) =>
	signedPost(
		identity,
		{serverOrigin: SERVER_ORIGIN, path: '/subscriptions', fields: {kind: 'new-post'}},
		{timestamp: now, ...options},
	);

describe('delegatedIdentityVerifier without an identity chain', () => {
	it('refuses a contract account, as before it took one', async () => {
		const send = api();
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({
			status: 401,
			body: {error: 'invalid-proof', message: 'not-authorized'},
		});
		expect(await send(subscribe(alice))).toMatchObject({status: 200});
	});

	it('refuses a policy, gas or chain timeout that is not one when built', () => {
		const base = {serverOrigin: SERVER_ORIGIN, domain: DOMAIN};
		expect(() => delegatedIdentityVerifier({...base, policy: 'ecdsa' as never})).toThrow(/policy/);
		expect(() => delegatedIdentityVerifier({...base, gas: 0n})).toThrow(/gas/);
		expect(() => delegatedIdentityVerifier({...base, chainTimeoutMs: -1})).toThrow(/chainTimeoutMs/);
	});

	it("refuses 'ecdsa-rejected' with no chain to prove anything on", () => {
		expect(() =>
			delegatedIdentityVerifier({serverOrigin: SERVER_ORIGIN, domain: DOMAIN, policy: 'ecdsa-rejected'}),
		).toThrow(/identityChain/);
	});
});

describe('delegatedIdentityVerifier with an identity chain', () => {
	it("registers an EOA by its ecrecover, reading its code once per the cache's lifetime", async () => {
		const chain = fakeChain({code: new Set(), accepts: false});
		const send = api({identityChain: chain.reader, cache});
		expect(await send(subscribe(alice))).toMatchObject({
			status: 200,
			body: {subscription: {recipient: alice.address}},
		});
		now += 1000;
		expect(await send(subscribe(alice))).toMatchObject({status: 200});
		expect(chain.reads).toEqual({getCode: 1, call: 0});
	});

	it('registers a contract account its code accepts, and refuses one its code does not', async () => {
		const chain = fakeChain({code: new Set([SAFE]), accepts: true});
		const send = api({identityChain: chain.reader, cache});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({
			status: 200,
			body: {subscription: {recipient: SAFE}},
		});

		const bob = await appIdentity(DOMAIN);
		const refusing = fakeChain({code: new Set([SAFE]), accepts: false});
		expect(await api({identityChain: refusing.reader})(subscribe(bob, {address: SAFE}))).toMatchObject({
			status: 401,
			body: {error: 'invalid-proof', message: 'not-authorized'},
		});
	});

	it('does not fall back to the old key once the account has code: its code alone decides', async () => {
		// alice's own address now has code (a 7702 delegation) that refuses her ECDSA proof
		const chain = fakeChain({code: new Set([alice.address]), accepts: false});
		expect(await api({identityChain: chain.reader})(subscribe(alice))).toMatchObject({status: 401});
	});

	it('checks an ERC-6492 proof of an account not deployed yet through its code, whatever getCode says', async () => {
		const chain = fakeChain({code: new Set(), accepts: true});
		const factory = privateKeyToAccount(generatePrivateKey()).address;
		const wrapped = `${encodeAbiParameters(
			[{type: 'address'}, {type: 'bytes'}, {type: 'bytes'}],
			[factory, '0x1234', alice.ownershipSignature],
		)}${'6492'.repeat(16)}` as `0x${string}`;
		const counterfactual = {...alice, ownershipSignature: wrapped};
		expect(await api({identityChain: chain.reader})(subscribe(counterfactual, {address: SAFE}))).toMatchObject({
			status: 200,
			body: {subscription: {recipient: SAFE}},
		});
		expect(chain.reads.call).toBe(1);
	});

	it("refuses an account without code under 'ecdsa-rejected', and still takes one whose code accepts", async () => {
		const chain = fakeChain({code: new Set([SAFE]), accepts: true});
		const send = api({identityChain: chain.reader, policy: 'ecdsa-rejected'});
		expect(await send(subscribe(alice))).toMatchObject({status: 401, body: {message: 'not-authorized'}});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 200});
	});

	it('answers an outage of the chain 503, caches nothing, and leaves the signed request usable', async () => {
		const state = {code: new Set([SAFE]), accepts: true, down: true};
		const chain = fakeChain(state);
		const send = api({identityChain: chain.reader, cache});
		const request = await subscribe(alice, {address: SAFE});
		expect(await send(request)).toMatchObject({
			status: 503,
			body: {success: false, error: 'verifier-unavailable'},
		});
		// the same signed request, once the chain is back: not "replayed", since it was never accepted
		state.down = false;
		expect(await send(request)).toMatchObject({status: 200, body: {subscription: {recipient: SAFE}}});
	});

	it("keeps a contract account's acceptance for the positive lifetime (the revocation latency), then asks again", async () => {
		const state = {code: new Set([SAFE]), accepts: true};
		const chain = fakeChain(state);
		const send = api({
			identityChain: chain.reader,
			cache: createVerificationCache({now: () => now, positiveTtlMs: 60_000}),
		});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 200});
		// the Safe removes the owner who signed: still accepted within the lifetime...
		state.accepts = false;
		now += 30_000;
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 200});
		expect(chain.reads.call).toBe(1);
		// ...and refused once it is over
		now += 31_000;
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 401});
	});

	it('keeps a refusal for seconds only, so a newly approved account is not locked out', async () => {
		const state = {code: new Set([SAFE]), accepts: false};
		const send = api({identityChain: fakeChain(state).reader, cache});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 401});
		state.accepts = true;
		now += 6_000;
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 200});
	});

	it('checks the request signature on every request, a cached acceptance included', async () => {
		const chain = fakeChain({code: new Set([SAFE]), accepts: true});
		const send = api({identityChain: chain.reader, cache});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 200});
		const mallory = await appIdentity(DOMAIN);
		now += 1000;
		expect(await send(subscribe(alice, {address: SAFE, signer: mallory}))).toMatchObject({
			status: 401,
			body: {message: 'not-authorized'},
		});
	});
});

describe('delegatedIdentityVerifier with an identity chain, at the edges', () => {
	it('refuses a replay sent at the edge of the window that a slow chain read carries past it', async () => {
		// nothing cached, and every read takes 2 s on the service's clock
		const chain = fakeChain({code: new Set([SAFE]), accepts: true, readMs: 2_000});
		const send = api({
			identityChain: chain.reader,
			cache: createVerificationCache({now: () => now, codeTtlMs: 0, positiveTtlMs: 0, negativeTtlMs: 0}),
		});
		const request = await subscribe(alice, {address: SAFE});
		expect(await send(request)).toMatchObject({status: 200});
		// the captured request, replayed a second before its window closes: fresh when it
		// arrives, stale once the chain has answered, and in any case still remembered
		now += 57_000;
		expect(await send(request)).toMatchObject({status: 401});
	});

	it('answers an outage of the account check itself 503, after its code was cached', async () => {
		const state = {code: new Set([SAFE]), accepts: true, callDown: false};
		const send = api({identityChain: fakeChain(state).reader, cache});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 200});
		const bob = await appIdentity(DOMAIN);
		state.callDown = true;
		expect(await send(subscribe(bob, {address: SAFE}))).toMatchObject({
			status: 503,
			body: {error: 'verifier-unavailable'},
		});
	});

	it('reuses a refusal within its few seconds', async () => {
		const state = {code: new Set([SAFE]), accepts: false};
		const chain = fakeChain(state);
		const send = api({identityChain: chain.reader, cache});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 401});
		state.accepts = true;
		now += 2_000;
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 401});
		expect(chain.reads.call).toBe(1);
	});
});

describe('delegatedIdentityVerifier over a JSON-RPC identity chain ({chainId, url})', () => {
	/** A stubbed endpoint on `chainId` where SAFE has code and its check answers `answer`. */
	function rpc(chainId: number, answer: '0x01' | '0x00' = '0x01') {
		const calls: {method: string; params: unknown[]}[] = [];
		const fetchStub = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			const {id, method, params} = JSON.parse(String(init?.body)) as {id: number; method: string; params: unknown[]};
			calls.push({method, params});
			const result =
				method === 'eth_chainId'
					? `0x${chainId.toString(16)}`
					: method === 'eth_getCode'
						? String(params[0]).toLowerCase() === SAFE
							? '0x60'
							: '0x'
						: method === 'eth_blockNumber'
							? '0x10'
							: answer;
			return new Response(JSON.stringify({jsonrpc: '2.0', id, result}), {
				headers: {'content-type': 'application/json'},
			});
		});
		return {fetchStub, calls};
	}

	it('passes the configured gas on the eth_call and registers the contract account', async () => {
		const {fetchStub, calls} = rpc(10);
		const send = api({
			identityChain: {chainId: 10, url: 'https://rpc.test/key'},
			gas: 50_000_000n,
			fetch: fetchStub as typeof fetch,
		});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 200});
		const call = calls.find(({method}) => method === 'eth_call');
		expect(call?.params[0]).toMatchObject({gas: `0x${(50_000_000).toString(16)}`});
		// the check is about the CLAIMED account, and carries its signature
		const data = String((call?.params[0] as {data: string}).data).toLowerCase();
		expect(data).toContain(SAFE.slice(2));
		expect(data).toContain(alice.ownershipSignature.slice(2).toLowerCase());
	});

	it('sends the 30,000,000 default gas when none is configured', async () => {
		const {fetchStub, calls} = rpc(10);
		const send = api({identityChain: {chainId: 10, url: 'https://rpc.test'}, fetch: fetchStub as typeof fetch});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 200});
		expect(calls.find(({method}) => method === 'eth_call')?.params[0]).toMatchObject({
			gas: `0x${(30_000_000).toString(16)}`,
		});
	});

	it('answers 503 and tells onChainError when the endpoint is on another chain', async () => {
		const {fetchStub} = rpc(1);
		const errors: Error[] = [];
		const send = api({
			identityChain: {chainId: 10, url: 'https://rpc.test'},
			fetch: fetchStub as typeof fetch,
			onChainError: (error) => errors.push(error),
		});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({
			status: 503,
			body: {error: 'verifier-unavailable'},
		});
		expect(errors.length).toBeGreaterThan(0);
		// an EOA's registration reads the chain too (whether it has code), so it is unavailable as well
		expect(await send(subscribe(await appIdentity(DOMAIN)))).toMatchObject({status: 503});
	});

	it('bounds each call to the chain: an endpoint that never answers is a 503', async () => {
		const hanging = vi.fn(
			(_url: string | URL | Request, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
				}),
		);
		const send = api({
			identityChain: {chainId: 10, url: 'https://rpc.test'},
			fetch: hanging as typeof fetch,
			chainTimeoutMs: 20,
			onChainError: () => {},
		});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 503});
	});

	it('bounds each call on its own: answers slower than nothing but faster than the bound pass, again and again', async () => {
		const {fetchStub} = rpc(10);
		const slow = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			if (init?.signal?.aborted) throw init.signal.reason;
			return fetchStub(url, init);
		});
		const send = api({
			identityChain: {chainId: 10, url: 'https://rpc.test'},
			fetch: slow as typeof fetch,
			chainTimeoutMs: 40,
			cache: createVerificationCache({codeTtlMs: 0, positiveTtlMs: 0, negativeTtlMs: 0}),
		});
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 200});
		await new Promise((resolve) => setTimeout(resolve, 60));
		now = Date.now();
		expect(await send(subscribe(alice, {address: SAFE}))).toMatchObject({status: 200});
	});

	it('refuses an identity chain that is not one at construction', () => {
		expect(() =>
			delegatedIdentityVerifier({
				serverOrigin: SERVER_ORIGIN,
				domain: DOMAIN,
				identityChain: {chainId: 0, url: 'https://rpc.test'},
			}),
		).toThrow(/chainId/);
		expect(() =>
			delegatedIdentityVerifier({
				serverOrigin: SERVER_ORIGIN,
				domain: DOMAIN,
				identityChain: {chainId: 10, url: 'wss://rpc.test'},
			}),
		).toThrow(/url/);
	});
});
