import type {AbiEvent} from 'abitype';
import {describe, expect, it} from 'vitest';
import {decodeEventLog, encodeAbiParameters, encodeEventTopics, toEventSelector} from 'viem';
import {compileStaticDecoder} from '../src/internal/decoding/staticDecoder.js';

/**
 * THE STATIC FAST PATH ANSWERS EXACTLY WHAT VIEM ANSWERS (`staticDecoder.ts`).
 *
 * The oracle is viem's `decodeEventLog` itself, run on the same log: same values,
 * same JavaScript types (a `number` up to 48 bits, a `bigint` above, a checksummed
 * address, lower-case bytes) and the same KEY ORDER, compared as a canonical
 * string so the order is part of the answer. Wherever the fast path could answer
 * differently it must DECLINE, so the log goes to viem: those cases are pinned
 * one by one at the end.
 */

const TYPES = [
	'address',
	'bool',
	'uint8',
	'uint32',
	'uint48',
	'uint56',
	'uint256',
	'int8',
	'int48',
	'int64',
	'int256',
	'bytes1',
	'bytes4',
	'bytes20',
	'bytes32',
] as const;

function prng(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const rand = prng(7);
const randomBits = (bits: number) => {
	let value = 0n;
	for (let i = 0; i < bits; i += 16) value = (value << 16n) | BigInt(Math.floor(rand() * 65536));
	return value & ((1n << BigInt(bits)) - 1n);
};
const hexBytes = (bytes: number) =>
	`0x${randomBits(bytes * 8)
		.toString(16)
		.padStart(bytes * 2, '0')}` as `0x${string}`;

/** A valid value of a type, with its extremes over-represented. */
function valueOf(type: string): unknown {
	const edge = rand();
	if (type === 'address') return hexBytes(20);
	if (type === 'bool') return rand() < 0.5;
	if (type.startsWith('bytes')) return hexBytes(Number(type.slice(5)));
	const signed = type.startsWith('int');
	const bits = Number(type.replace(/^u?int/, ''));
	const max = signed ? (1n << BigInt(bits - 1)) - 1n : (1n << BigInt(bits)) - 1n;
	const min = signed ? -(1n << BigInt(bits - 1)) : 0n;
	const big =
		edge < 0.15
			? max
			: edge < 0.3
				? min
				: edge < 0.4
					? 0n
					: signed && rand() < 0.5
						? -randomBits(bits - 1)
						: randomBits(signed ? bits - 1 : bits);
	return bits <= 48 ? Number(big) : big;
}

const canonical = (value: unknown) => JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? `${v}n` : v));

function randomEvent(index: number): AbiEvent {
	const count = 1 + Math.floor(rand() * 6);
	let indexedLeft = 3;
	return {
		type: 'event',
		name: `E${index}`,
		anonymous: false,
		inputs: Array.from({length: count}, (_, i) => {
			const indexed = indexedLeft > 0 && rand() < 0.4;
			if (indexed) indexedLeft--;
			return {name: `a${i}`, type: TYPES[Math.floor(rand() * TYPES.length)], indexed};
		}),
	};
}

function logOf(event: AbiEvent, values: unknown[]) {
	const args = Object.fromEntries(event.inputs.map((input, i) => [input.name!, values[i]]));
	const plain = event.inputs.filter((input) => !input.indexed);
	const topics = encodeEventTopics({
		abi: [event],
		eventName: event.name,
		args: Object.fromEntries(
			event.inputs.filter((input) => input.indexed).map((input) => [input.name!, args[input.name!]]),
		),
	} as never) as `0x${string}`[];
	const data = encodeAbiParameters(plain, plain.map((input) => args[input.name!]) as never);
	return {topics, data};
}

describe('a static event decodes as viem decodes it', () => {
	it('answers viem’s answer, values, types and key order, over 2,000 random events and logs', () => {
		for (let e = 0; e < 200; e++) {
			const event = randomEvent(e);
			const decode = compileStaticDecoder(event)!;
			expect(decode).toBeDefined();
			for (let l = 0; l < 10; l++) {
				const {topics, data} = logOf(
					event,
					event.inputs.map((input) => valueOf(input.type)),
				);
				const viem = decodeEventLog({abi: [event], topics: topics as never, data});
				expect(canonical(decode(topics, data))).toBe(canonical(viem));
			}
		}
	});

	it('answers an event with no inputs, and one with only indexed inputs, as viem does', () => {
		const none: AbiEvent = {type: 'event', name: 'Ping', inputs: []};
		const topics = [toEventSelector(none)];
		expect(canonical(compileStaticDecoder(none)!(topics, '0x'))).toBe(
			canonical(decodeEventLog({abi: [none], topics: topics as never, data: '0x'})),
		);
		const indexedOnly: AbiEvent = {type: 'event', name: 'Tag', inputs: [{name: 'who', type: 'address', indexed: true}]};
		const log = logOf(indexedOnly, ['0x00000000000000000000000000000000000000aa']);
		// viem reads no data for it, whatever is there
		expect(canonical(compileStaticDecoder(indexedOnly)!(log.topics, '0x1234'))).toBe(
			canonical(decodeEventLog({abi: [indexedOnly], topics: log.topics as never, data: '0x1234'})),
		);
	});

	it('does not compile for an input it does not handle, so every such log is viem’s', () => {
		for (const inputs of [
			[{name: 'a', type: 'string'}],
			[{name: 'a', type: 'bytes'}],
			[{name: 'a', type: 'uint256[]'}],
			[{name: 'a', type: 'tuple', components: [{name: 'x', type: 'uint8'}]}],
			[{name: '', type: 'uint8'}],
		]) {
			expect(compileStaticDecoder({type: 'event', name: 'X', inputs} as AbiEvent)).toBeUndefined();
		}
		expect(compileStaticDecoder({type: 'event', name: 'X', anonymous: true, inputs: []})).toBeUndefined();
	});

	it('declines whatever it could answer differently from viem', () => {
		const event: AbiEvent = {
			type: 'event',
			name: 'Moved',
			inputs: [
				{name: 'key', type: 'bytes32', indexed: true},
				{name: 'flag', type: 'bool'},
				{name: 'small', type: 'uint8'},
			],
		};
		const decode = compileStaticDecoder(event)!;
		const {topics, data} = logOf(event, [hexBytes(32), true, 7]);
		const word = (n: bigint) => n.toString(16).padStart(64, '0');
		// a topic missing or extra, data short or long
		expect(decode(topics.slice(0, 1), data)).toBeUndefined();
		expect(decode([...topics, topics[1]], data)).toBeUndefined();
		expect(decode(topics, data.slice(0, -2))).toBeUndefined();
		expect(decode(topics, `${data}00`)).toBeUndefined();
		// a bool that is not 0 or 1, and a uint8 too big to be a safe number
		expect(decode(topics, `0x${word(2n)}${word(7n)}`)).toBeUndefined();
		expect(decode(topics, `0x${word(1n)}${word(1n << 200n)}`)).toBeUndefined();
		// not hex
		expect(decode(topics, `0x${'zz'.repeat(64)}`)).toBeUndefined();
	});
	it('answers viem’s answer on hex in upper case, an unsized uint and int, and a repeated name', () => {
		const event: AbiEvent = {
			type: 'event',
			name: 'Odd',
			inputs: [
				{name: 'who', type: 'address', indexed: true},
				{name: 'n', type: 'uint'},
				{name: 'z', type: 'int'},
				{name: 'n', type: 'bytes4'},
			],
		};
		const decode = compileStaticDecoder(event)!;
		const plain = event.inputs.filter((input) => !input.indexed);
		const topics = [
			toEventSelector(event),
			`0x${'00'.repeat(12)}ABCDEF0123456789ABCDEF0123456789ABCDEF01`,
		] as `0x${string}`[];
		const data = encodeAbiParameters(plain, [12345678901234567890n, -5n, '0xDEADBEEF'] as never)
			.toUpperCase()
			.replace('0X', '0x') as `0x${string}`;
		const viem = decodeEventLog({abi: [event], topics: topics as never, data});
		expect(canonical(decode(topics, data))).toBe(canonical(viem));
	});

	it('declines a topic or data that is not hex, which viem refuses, whatever the type', () => {
		const event: AbiEvent = {
			type: 'event',
			name: 'Tagged',
			inputs: [
				{name: 'who', type: 'address', indexed: true},
				{name: 'tag', type: 'bytes32'},
			],
		};
		const decode = compileStaticDecoder(event)!;
		const {topics, data} = logOf(event, ['0x00000000000000000000000000000000000000aa', hexBytes(32)]);
		expect(decode(topics, data)).toBeDefined();
		expect(decode([topics[0], `0x${'zz'.repeat(32)}`], data)).toBeUndefined();
		expect(decode(topics, `0x${'zz'.repeat(32)}`)).toBeUndefined();
		// and a log with no data field at all, which viem refuses in its own words
		expect(decode(topics, undefined as never)).toBeUndefined();
	});
});
