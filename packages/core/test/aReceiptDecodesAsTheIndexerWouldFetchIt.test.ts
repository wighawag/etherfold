import {describe, expect, it} from 'vitest';
import {encodeAbiParameters, encodeEventTopics} from 'viem';
import {createLogDecoder, type IncludedEIP1193Log} from '../src/index.js';

/**
 * A TAB DECODES ITS OWN RECEIPT AS THE INDEXER WOULD FETCH IT (`createLogDecoder`).
 *
 * The receipt of a transaction carries every log it emitted, from every contract,
 * and the indexer's `eth_getLogs` asks only for the source's addresses and event
 * topics. An optimistic fold handed the rest would run `handleUnparsedEvent` on
 * logs the indexer never sees, and its board would differ from the indexed one.
 */

const GAME = '0x00000000000000000000000000000000000000aa' as const;
const TOKEN = '0x00000000000000000000000000000000000000bb' as const;

const abi = [
	{
		type: 'event',
		name: 'FleetSent',
		inputs: [
			{indexed: true, name: 'key', type: 'bytes32'},
			{indexed: false, name: 'ships', type: 'uint256'},
		],
	},
] as const;
const otherAbi = [
	{
		type: 'event',
		name: 'Transfer',
		inputs: [
			{indexed: true, name: 'from', type: 'address'},
			{indexed: true, name: 'to', type: 'address'},
			{indexed: false, name: 'value', type: 'uint256'},
		],
	},
	{
		type: 'event',
		name: 'Unrequested',
		inputs: [{indexed: false, name: 'value', type: 'uint256'}],
	},
] as const;

const KEY = `0x${'11'.repeat(32)}` as const;

function log(address: `0x${string}`, topics: readonly unknown[], data: `0x${string}`, logIndex: number) {
	return {
		address,
		topics: [...topics],
		data,
		blockNumber: '0x7',
		blockHash: `0x${'ab'.repeat(32)}`,
		transactionHash: `0x${'cd'.repeat(32)}`,
		transactionIndex: '0x0',
		logIndex: `0x${logIndex.toString(16)}`,
		removed: false,
	} as unknown as IncludedEIP1193Log;
}

const fleetSent = log(
	GAME,
	encodeEventTopics({abi, eventName: 'FleetSent', args: {key: KEY}}),
	encodeAbiParameters([{type: 'uint256'}], [21n]),
	0,
);
const tokenTransfer = log(
	TOKEN,
	encodeEventTopics({abi: otherAbi, eventName: 'Transfer', args: {from: GAME, to: TOKEN}}),
	encodeAbiParameters([{type: 'uint256'}], [5n]),
	1,
);
/** At the game's address, with an event the game's ABI does not declare: not in the fetch filter. */
const unrequested = log(
	GAME,
	encodeEventTopics({abi: otherAbi, eventName: 'Unrequested'}),
	encodeAbiParameters([{type: 'uint256'}], [9n]),
	2,
);

describe('a receipt decodes as the indexer would fetch it', () => {
	it('keeps and decodes the source’s own logs, numberified as a fetch numberifies them', () => {
		const decode = createLogDecoder({contracts: [{abi, address: GAME}]});
		const [event, ...rest] = decode([fleetSent]);
		expect(rest).toEqual([]);
		expect(event).toMatchObject({
			eventName: 'FleetSent',
			args: {key: KEY, ships: 21n},
			blockNumber: 7,
			logIndex: 0,
			transactionIndex: 0,
			removed: false,
		});
		// in the indexer's spelling of an address, whatever the receipt's
		expect(event.address.toLowerCase()).toBe(GAME);
	});

	it('drops what the fetch would not have asked for: another contract, an unrequested event', () => {
		const decode = createLogDecoder({contracts: [{abi, address: GAME}]});
		const events = decode([tokenTransfer, fleetSent, unrequested]);
		expect(events.map((one) => ('eventName' in one ? one.eventName : one.decodeError))).toEqual(['FleetSent']);
	});
});
