import {
	DEFAULT_MAX_REQUEST_AGE_MS,
	REQUEST_SIGNATURE_HEADER,
	createVerificationCache,
	fromDomainToOrigin,
	jsonRpcChainReader,
	requestMessage,
	verifyRequest,
	type ChainReader,
	type IdentityChainConfig,
	type PublicKeySet,
	type VerificationCache,
	type VerificationPolicy,
} from 'delegated-identity';
import {sha256} from 'delegated-identity/ed25519';
import type {RegistrationVerifier} from './registration.js';

// ---------------------------------------------------------------------------
// THE REGISTRATION PROOF: delegated-identity's, the one push-notification-server
// checks at `/register` (S1-3: ONE implementation of the ownership proof,
// shared by the push server, this service and missiv).
// ---------------------------------------------------------------------------
// A user's wallet signs ONCE, authorizing a KEY SET for an app's origin (an
// Ed25519 signing key and an X25519 encryption key, `keySet` in the body; the
// OWNERSHIP PROOF, `ownershipSignature`); the app then signs each request with
// the signing key (the `SIGNATURE` header, `<timestamp>:<key>:<signature>`, an
// Ed25519 signature over an envelope naming this service's origin, the method
// and path, the timestamp and the raw body's SHA-256). The header's key must be
// the key set's, and the proof must recover the body's `address`: that address
// is the registrant, the body only claims it. Nothing here recovers a request
// signature (Ed25519 has no recovery); the one secp256k1 recovery left is the
// wallet's EIP-191 proof, inside delegated-identity.
//
// THE IDENTITY CHAIN (etherplay-connect's plan "chain-aware account
// verification"): an account whose authority is CODE (a Safe, a 4337, 7702 or
// frame-transaction account, every post-quantum account) can only prove itself
// with ERC-1271 on a chain. Which chain is the OPERATOR's choice, one per app
// (`identityChain`), never named by the request: a chain the client picked is
// exactly what lets someone who controls the same address on another chain in.
// Without one, nothing reads a chain and only an EOA's proof is accepted.
// ---------------------------------------------------------------------------

export type DelegatedIdentityVerifierOptions = {
	/**
	 * This service's own public origin, the one a client signs its requests for
	 * (`https://triggers.example`), as push-notification-server's `PUBLIC_ORIGIN`.
	 * Configured rather than read from the request, which a proxy in front may
	 * rewrite. The routes are checked at the full path the service sees
	 * (`/subscriptions`, or `/{app}/subscriptions` where a platform mounts the
	 * API under the app's name), which is the path a client signs, so the API must be
	 * reached at this origin's ROOT with no path rewritten: an origin with a path
	 * (`https://example.com/triggers`) is refused here rather than refusing every
	 * request later with nothing saying why.
	 */
	serverOrigin: string;
	/**
	 * The ONE app whose users may register, by domain as push-notification-server
	 * takes it: a bare host (`game.example` is `https://game.example`,
	 * `localhost:5173` is `http://`) or an origin. A proof for any other app is
	 * refused, so a page elsewhere cannot register on this service's users'
	 * behalf. The domain is per app because each app has its own verifier and
	 * its own push action, which pushes under that app's domain: a verifier
	 * serving a second domain would let that domain's users register with an app
	 * whose pushes go out under the first (etherfold ADR-0101). Its origin is
	 * also the one the registration API answers CORS for (`appOrigin`).
	 */
	domain: string;
	/**
	 * Further origins THIS app's own pages are served from, which the registration
	 * API answers CORS for beside the domain's: a packaged app's page on its fixed
	 * loopback port (`['http://127.0.0.1:43117']`), each named exactly. The proof
	 * does not change: whatever page sends it, it must be for `domain`, and one
	 * signed for a listed origin is refused.
	 */
	pageOrigins?: readonly string[];
	/** The clock a request's timestamp is checked against; `Date.now` when absent. */
	clock?: () => number;
	/** How far a timestamp may be from the clock, either way; delegated-identity's 60 s when absent. */
	maxAgeMs?: number;
	/**
	 * The app domain's IDENTITY CHAIN: the one chain on which an account with
	 * code (a Safe, a smart or post-quantum account) proves it authorized the key
	 * set, with ERC-1271. Either `{chainId, url}` (an RPC endpoint on it, as
	 * `parseIdentityChains` returns for a domain; `chainId` is checked once with
	 * `eth_chainId`, and on a mismatch every check, an EOA's included, is
	 * `unavailable` and logged) or a `ChainReader` of your own.
	 *
	 * With one, EVERY registration reads it (an EOA's too: whether the address has
	 * code, cached), so an EOA's registration also depends on its RPC, and an
	 * address with code (a 7702 delegation included) is decided by its code alone.
	 * Absent, the verifier reads no chain, exactly as before it took one: an EOA's
	 * proof (`ecrecover`) is accepted and an account with code is refused. Changing
	 * it is a migration for the app's contract accounts and 7702-delegated EOAs
	 * (their code or owners on the new chain may differ).
	 */
	identityChain?: IdentityChainConfig | ChainReader;
	/**
	 * `'ecdsa-accepted'` (default) or `'ecdsa-rejected'`: under the latter an
	 * account without code is refused, since only its code can prove it once the
	 * protocol deactivates ECDSA (the post-quantum transition). Needs an `identityChain`.
	 */
	policy?: VerificationPolicy;
	/**
	 * The gas limit of the ERC-1271 `eth_call`: delegated-identity's 30,000,000
	 * when absent. A post-quantum signature check is expensive, and RPC providers
	 * cap `eth_call` gas, so the identity chain's RPC must allow this much.
	 */
	gas?: bigint;
	/**
	 * Where chain reads and contract verdicts are reused (`createVerificationCache`,
	 * one per process may serve every app): one of the verifier's own, with
	 * delegated-identity's defaults, when absent. Its lifetimes are SECURITY
	 * PARAMETERS: a positive result (10 min) is the OFF-CHAIN REVOCATION LATENCY
	 * for a contract account, how long an owner a Safe removed, or a key an account
	 * rotated, can still register; `getCode` (5 min) is how late an account's move
	 * to code is noticed, its old key accepted until then; a refusal is kept 5 s;
	 * `unavailable` is never kept. The request signature is checked on every
	 * request whatever the cache holds.
	 */
	cache?: VerificationCache;
	/**
	 * The bound, in ms, on each call to the identity chain's RPC (`{chainId, url}`
	 * only: a `ChainReader` of your own bounds its own calls); 10000 when absent.
	 * One contract check can make up to three exchanges in a row.
	 */
	chainTimeoutMs?: number;
	/** Told of every failure to read the identity chain (`{chainId, url}` only); logged with `console.error` when absent. */
	onChainError?: (error: Error) => void;
	/** The fetch the identity chain's RPC is called with (`{chainId, url}` only); the global one when absent. */
	fetch?: typeof fetch;
};

/**
 * A `RegistrationVerifier` over delegated-identity, for one app. A registration's body is
 * `{address, domain, keySet, ownershipSignature, ...}` (`keySet` the public
 * `{signing: {publicKey}, encryption: {publicKey}}`) and its `SIGNATURE` header
 * the signing key's signature over the request, exactly what a client sends to
 * push-notification-server's `/register`, so one body serves both.
 *
 * Its `appOrigin` is that app's origin (`fromDomainToOrigin(domain)`), so the
 * registration API answers CORS for the app's pages there, for those at the
 * `pageOrigins` given, and for no other origin's.
 *
 * Each signed request is accepted ONCE (`once`, which the registration API
 * remembers until the signature expires anyway): a request replayed within the
 * time window would otherwise re-register a subscription its owner has since
 * cancelled. It is named by the SHA-256 of the envelope the signing key signed
 * (the server, route, timestamp and body's hash; the body names the key set, so
 * the envelope binds the key too), not by the header: a second spelling of the
 * same header names the same request.
 */
export function delegatedIdentityVerifier(options: DelegatedIdentityVerifierOptions): RegistrationVerifier {
	const serverOrigin = rootOrigin(options.serverOrigin);
	const served = originOf(options.domain);
	if (!served) throw new Error(`delegatedIdentityVerifier: the domain "${options.domain}" names no origin`);
	if (options.policy !== undefined && options.policy !== 'ecdsa-accepted' && options.policy !== 'ecdsa-rejected') {
		throw new Error(
			`delegatedIdentityVerifier: the policy "${String(options.policy)}" is neither 'ecdsa-accepted' nor 'ecdsa-rejected'`,
		);
	}
	if (options.gas !== undefined && (typeof options.gas !== 'bigint' || options.gas <= 0n)) {
		throw new Error(`delegatedIdentityVerifier: the gas "${String(options.gas)}" is not a positive bigint`);
	}
	if (
		options.chainTimeoutMs !== undefined &&
		(!Number.isSafeInteger(options.chainTimeoutMs) || options.chainTimeoutMs <= 0)
	) {
		throw new Error(
			`delegatedIdentityVerifier: the chainTimeoutMs "${String(options.chainTimeoutMs)}" is not a positive integer`,
		);
	}
	const chain = options.identityChain && chainReader(options.identityChain, served, options);
	if (options.policy === 'ecdsa-rejected' && !chain) {
		throw new Error(
			"delegatedIdentityVerifier: the policy 'ecdsa-rejected' needs an `identityChain`: without one no account could prove itself",
		);
	}
	// with no identity chain, the options are exactly the ones before it existed: nothing reads a chain
	const chainOptions = chain
		? {
				chain,
				cache: options.cache ?? createVerificationCache(),
				...(options.policy ? {policy: options.policy} : {}),
				...(options.gas === undefined ? {} : {gas: options.gas}),
			}
		: {};

	return {
		appOrigin: served,
		...(options.pageOrigins === undefined ? {} : {pageOrigins: options.pageOrigins}),
		async verify({method, path, rawBody, body, headers}) {
			const signature = headers.get(REQUEST_SIGNATURE_HEADER);
			if (!signature) return {ok: false, reason: `no ${REQUEST_SIGNATURE_HEADER} header`};
			const {address, domain, keySet, ownershipSignature} = body;
			if (
				typeof address !== 'string' ||
				typeof domain !== 'string' ||
				typeof keySet !== 'object' ||
				keySet === null ||
				Array.isArray(keySet) ||
				typeof ownershipSignature !== 'string' ||
				!/^0x[0-9a-fA-F]+$/.test(ownershipSignature)
			) {
				return {ok: false, reason: 'the body needs `address`, `domain`, `keySet` and `ownershipSignature`'};
			}
			const appOrigin = originOf(domain);
			if (appOrigin !== served) return {ok: false, reason: `${appOrigin ?? domain} is not the app this service serves`};

			const verdict = await verifyRequest(
				{
					serverOrigin,
					method,
					path,
					body: rawBody,
					signature,
					appOrigin: served,
					address,
					// its keys' format is verifyRequest's to check (`malformed`)
					keySet: keySet as PublicKeySet,
					ownershipSignature: ownershipSignature as `0x${string}`,
				},
				{
					...(options.clock ? {now: options.clock} : {}),
					...(options.maxAgeMs === undefined ? {} : {maxAgeMs: options.maxAgeMs}),
					...chainOptions,
				},
			);
			if (!verdict.ok) {
				// the chain could not be read: the proof may be good, so it is not refused (503, not 401)
				if (verdict.reason === 'unavailable') {
					return {ok: false, reason: 'the identity chain could not be read', unavailable: true};
				}
				return {ok: false, reason: verdict.reason};
			}
			// Fresh AGAIN after the chain was read: the time window was checked before it, and
			// a slow read (up to a few `chainTimeoutMs`) must not carry a replay sent at the
			// window's edge past the moment the original's once-only row is forgotten.
			const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_REQUEST_AGE_MS;
			if (Math.abs((options.clock?.() ?? Date.now()) - verdict.timestamp) > maxAgeMs) {
				return {ok: false, reason: 'expired'};
			}
			const signed = await requestMessage({serverOrigin, method, path, body: rawBody, timestamp: verdict.timestamp});
			return {
				ok: true,
				address: verdict.address.toLowerCase(),
				once: {
					key: hex(await sha256(new TextEncoder().encode(signed))),
					// remembered for twice the window, so the moments between the check above and
					// the once-only write cannot let a replay in either
					until: verdict.timestamp + 2 * maxAgeMs,
				},
			};
		},
	};
}

/**
 * The reader of an app's identity chain: the one given, or a JSON-RPC one over
 * `{chainId, url}` whose every call is bounded and whose every failure is told.
 */
function chainReader(
	identityChain: IdentityChainConfig | ChainReader,
	served: string,
	options: DelegatedIdentityVerifierOptions,
): ChainReader {
	if ('getCode' in identityChain && typeof identityChain.getCode === 'function') return identityChain;
	const {chainId, url} = identityChain as IdentityChainConfig;
	if (!Number.isSafeInteger(chainId) || chainId <= 0) {
		throw new Error(`delegatedIdentityVerifier: the identity chain's chainId "${String(chainId)}" is not a chain id`);
	}
	if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
		throw new Error(`delegatedIdentityVerifier: the identity chain's url is not an http(s) URL`);
	}
	// each JSON-RPC exchange is bounded by the reader itself (delegated-identity's 10 s when absent)
	return jsonRpcChainReader({
		url,
		chainId,
		...(options.chainTimeoutMs === undefined ? {} : {timeoutMs: options.chainTimeoutMs}),
		...(options.fetch ? {fetch: options.fetch} : {}),
		onError:
			options.onChainError ??
			((error) => console.error(`trigger service: the identity chain (${chainId}) of ${served} failed`, error)),
	});
}

function hex(bytes: Uint8Array): string {
	return `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * A domain's origin in its one canonical spelling (lower-case, no trailing
 * slash), as the wallet signed it: `undefined` when it names none.
 */
function originOf(domain: string): string | undefined {
	try {
		const origin = new URL(fromDomainToOrigin(domain.trim().toLowerCase())).origin;
		return origin === 'null' ? undefined : origin;
	} catch {
		return undefined;
	}
}

/** `serverOrigin` as an origin, refused when it is not one or names a path the client would not sign. */
function rootOrigin(serverOrigin: string): string {
	let url: URL;
	try {
		url = new URL(serverOrigin);
	} catch {
		throw new Error(`delegatedIdentityVerifier: the serverOrigin "${serverOrigin}" is not a URL`);
	}
	if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
		throw new Error(
			`delegatedIdentityVerifier: the serverOrigin "${serverOrigin}" has a path; the API must be reached at the origin root, without its path rewritten`,
		);
	}
	return url.origin;
}
