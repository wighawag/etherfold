import {resolve} from 'node:path';
import {createClient} from '@libsql/client';
import {canonicalFeed, createTriggerService, rpcGate, type TickReport, type TriggerService} from '@etherfold/triggers';
import {Hono} from 'hono';
import type {RemoteSQL} from 'remote-sql';
import {RemoteLibSQL} from 'remote-sql-libsql';
import {DEFAULT_DATABASE, validateConfig, type AppConfig, type NodeConfig} from './config.js';

// ---------------------------------------------------------------------------
// THE PROCESS a config describes (etherfold ADR-0101): one core trigger service
// per app, over the database the app names (apps naming one URL share one
// connection), the apps' registration APIs mounted on one Hono app under
// `/{app}/`, and one loop per app run concurrently, so one app's slow or failing
// round never delays another's. The core knows nothing of several apps: this is
// composition only.
// ---------------------------------------------------------------------------

/** The database at a libSQL URL. */
export function openDatabase(url: string): {db: RemoteSQL; close(): void} {
	const client = createClient({url});
	return {db: new RemoteLibSQL(client), close: () => client.close()};
}

/**
 * The identity of a database URL: a `file:` URL by its absolute path (so
 * `file:triggers.db` and `file:./triggers.db` are one database, one connection),
 * any other URL as written.
 */
export function databaseKey(url: string): string {
	if (!url.startsWith('file:') || url.startsWith('file://')) return url;
	const query = url.indexOf('?');
	const path = query < 0 ? url.slice('file:'.length) : url.slice('file:'.length, query);
	return `file:${resolve(path)}${query < 0 ? '' : url.slice(query)}`;
}

/** One app of the process: its core service, and the database it reads and writes. */
export type NodeApp = {name: string; service: TriggerService; db: RemoteSQL; database: string};

/** One app's round, as `tick` reports it: the core's report, or why the round failed. */
export type AppTickReport = {app: string} & (TickReport | {error: string; code?: string});

export type NodeService = {
	/** Every app, by name, in the config's order. */
	apps: Record<string, NodeApp>;
	/**
	 * One HTTP app serving every app with a verifier at `/{app}/...` (the path its
	 * verifier checks, prefix included); `undefined` when no app has one.
	 */
	api: Hono | undefined;
	/**
	 * One round of every app (of the named apps only, when given), concurrently, each
	 * reported under its name (a failed round too).
	 */
	tick(only?: string[]): Promise<AppTickReport[]>;
	/**
	 * Give up the lease of every app (of the named apps only, when given) this
	 * process holds, so the next ticker need not wait for it to lapse: what a
	 * one-shot `tick` does at the end of its round (etherfold ADR-0101).
	 */
	release(only?: string[]): Promise<void>;
	/** Every app's own loop, concurrently, until the signal aborts. */
	run(options: {
		signal?: AbortSignal;
		intervalMs?: number;
		onError?: (app: string, error: unknown) => void;
	}): Promise<void>;
	close(): void;
};

/** The core service for one app of the config, over the database it was given. */
function appService(name: string, app: AppConfig, db: RemoteSQL): TriggerService {
	return createTriggerService({
		db,
		app: name,
		chainId: app.chainId,
		feed: canonicalFeed({
			url: app.etherfold.url,
			indexer: app.etherfold.indexer,
			...(app.etherfold.fetch ? {fetch: app.etherfold.fetch} : {}),
		}),
		gate:
			typeof app.gate === 'function'
				? app.gate
				: rpcGate({url: app.gate.rpcUrl, ...(app.gate.depth === undefined ? {} : {depth: app.gate.depth})}),
		definitions: app.triggers,
		actions: app.actions,
		...(app.verifier ? {verifier: app.verifier} : {}),
		...(app.lane ? {lane: app.lane} : {}),
		...(app.maxSubscriptionsPerRecipient === undefined
			? {}
			: {maxSubscriptionsPerRecipient: app.maxSubscriptionsPerRecipient}),
		...(app.callTimeoutMs === undefined ? {} : {callTimeoutMs: app.callTimeoutMs}),
		...(app.leaseMs === undefined ? {} : {leaseMs: app.leaseMs}),
		...(app.maxPagesPerRound === undefined ? {} : {maxPagesPerRound: app.maxPagesPerRound}),
		...(app.maxDeliveriesPerRound === undefined ? {} : {maxDeliveriesPerRound: app.maxDeliveriesPerRound}),
	});
}

/** A database URL as a message may show it: without its query string, which may carry a token. */
function shownDatabase(url: string): string {
	const query = url.indexOf('?');
	return query < 0 ? url : url.slice(0, query);
}

/**
 * Refuse a database holding an app the config neither declares for it nor lists as `retired`
 * (etherfold ADR-0101): a config pointed at the wrong database, or another service sharing it,
 * would otherwise cross data. An app is known to a database by its consumer's row, the one row
 * every app that ever ran a round there has. Only reads: a retired app's rows stay (ADR-0012).
 */
async function refuseUndeclaredApps(
	database: string,
	db: RemoteSQL,
	declared: string[],
	retired: readonly string[],
): Promise<void> {
	const {results} = await db.prepare('SELECT app FROM consumers ORDER BY app').all<{app: string}>();
	const unknown = results.map((row) => row.app).filter((app) => !declared.includes(app) && !retired.includes(app));
	if (unknown.length === 0) return;
	const named = unknown.map((app) => `"${app}"`).join(', ');
	throw new Error(
		`the database ${shownDatabase(database)} holds rows of ${unknown.length === 1 ? 'the app' : 'the apps'} ${named}, which this config does not declare for it (it declares ${declared.map((app) => `"${app}"`).join(', ')} there): ` +
			`if the config points at the wrong database, or another service shares it, fix that; ` +
			`if ${unknown.length === 1 ? 'that app was' : 'those apps were'} removed or moved to a database of ${unknown.length === 1 ? 'its' : 'their'} own, list ${unknown.length === 1 ? 'it' : 'them'} in the config's \`retired\` (its rows are left where they are)`,
	);
}

/** The process a config describes, its databases opened and set up. */
export async function createNodeService(config: NodeConfig): Promise<NodeService> {
	validateConfig(config);
	const opened = new Map<string, {db: RemoteSQL; close(): void}>();
	const close = () => {
		for (const database of opened.values()) database.close();
		opened.clear();
	};
	const apps: Record<string, NodeApp> = {};
	try {
		for (const [name, app] of Object.entries(config.apps)) {
			const url = app.database ?? config.database ?? DEFAULT_DATABASE;
			const key = databaseKey(url);
			let handle = opened.get(key);
			if (!handle) {
				handle = openDatabase(url);
				opened.set(key, handle);
			}
			apps[name] = {name, service: appService(name, app, handle.db), db: handle.db, database: url};
		}
		// setup creates the tables and writes no row, so the guard reads a fresh database as empty
		for (const app of Object.values(apps)) await app.service.setup();
		for (const [database, handle] of opened) {
			const declared = Object.values(apps)
				.filter((app) => databaseKey(app.database) === database)
				.map((app) => app.name);
			await refuseUndeclaredApps(database, handle.db, declared, config.retired ?? []);
		}
	} catch (error) {
		close();
		throw error;
	}

	let api: Hono | undefined;
	for (const app of Object.values(apps)) {
		if (!app.service.api) continue;
		// mounted, never rewritten: the sub-app sees the full path (`/{app}/subscriptions`), which
		// is the path the client signed, so the verifier checks the prefix too; its CORS answers
		// its own app's origins on its own routes only
		api ??= new Hono();
		api.route(`/${app.name}`, app.service.api);
	}

	return {
		apps,
		api,
		async tick(only) {
			const ticked = Object.values(apps).filter((app) => !only || only.includes(app.name));
			const rounds = await Promise.allSettled(ticked.map((app) => app.service.tick()));
			return ticked.map((app, index): AppTickReport => {
				const round = rounds[index]!;
				if (round.status === 'fulfilled') return {app: app.name, ...round.value};
				const error = round.reason as {message?: unknown; code?: unknown} | undefined;
				return {
					app: app.name,
					error: error instanceof Error ? error.message : String(round.reason),
					...(typeof error?.code === 'string' ? {code: error.code} : {}),
				};
			});
		},
		async release(only) {
			const held = Object.values(apps).filter((app) => !only || only.includes(app.name));
			const released = await Promise.allSettled(held.map((app) => app.service.lease.release()));
			const failed = released.find((result) => result.status === 'rejected');
			if (failed) throw failed.reason;
		},
		async run({signal, intervalMs = 5000, onError = (app, error) => console.error(`${app}: a round failed`, error)}) {
			await Promise.all(
				Object.values(apps).map((app) =>
					app.service.run({
						...(signal ? {signal} : {}),
						intervalMs,
						onError: (error) => onError(app.name, error),
					}),
				),
			);
		},
		close,
	};
}
