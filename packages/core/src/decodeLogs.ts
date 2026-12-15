import type {Abi} from 'abitype';
import type {EIP1193CoreProvider} from 'eip-1193';
import {LogEventFetcher} from './internal/decoding/LogEventFetcher.js';
import type {IncludedEIP1193Log, IndexingSource, LogEvent, LogParseConfig} from './types.js';

/** A decoder never fetches: it is handed logs the caller already holds. */
const NEVER_FETCHES = {
	async request(args: {method: string}): Promise<never> {
		throw new Error(
			`a log decoder decodes the logs it is handed and never reaches the chain, but ${args.method} was called.`,
		);
	},
} as unknown as EIP1193CoreProvider;

/**
 * DECODE LOGS THE CALLER ALREADY HOLDS exactly as the indexer would fetch and
 * decode them: the logs of a receipt, typically, so a tab can fold its own
 * transactions before the indexer has caught up with them (`createOptimisticFold`
 * in `@etherfold/processor-entities`).
 *
 * The logs are the JSON-RPC shape (a receipt's `logs` as the node returns them, hex
 * quantities), and the answer is what `eth_getLogs` for this source would have
 * returned out of them, decoded by the same rule a fetch uses (the ABI at each
 * address, `topic0` keying, the same `decodeError` on a failure): a log from an
 * address or with an event this source does not request is DROPPED, because a
 * processor handed it would run `handleUnparsedEvent` on a log the indexer never
 * sees. Argument filters and declared block ranges are not applied.
 *
 * `parse` is the stream config's `parse` (`config.stream.parse`), when the
 * indexer was given one, so both decode alike.
 */
export function createLogDecoder<ABI extends Abi>(
	source: Pick<IndexingSource<ABI>, 'contracts'>,
	parse?: LogParseConfig,
): (logs: readonly IncludedEIP1193Log[]) => LogEvent<ABI>[] {
	const fetcher = new LogEventFetcher<ABI>(NEVER_FETCHES, source.contracts, {}, parse);
	return (logs) => fetcher.decodeRequested(logs);
}
