import type {AbiEvent} from 'abitype';
import {checksumAddress} from 'viem';

/**
 * A DECODER COMPILED FOR ONE EVENT whose every input is a STATIC word: `address`,
 * `bool`, `uintN`, `intN` or `bytesN`. Such a log is a `topic0`, one topic per
 * indexed input and one 32-byte word of data per other input, so it decodes by
 * slicing hex, with no ABI walk and no hashing.
 *
 * It answers EXACTLY what viem's `decodeEventLog` answers for the same log (the
 * same values, the same types, the same key order: indexed inputs first, in
 * order, then the rest), and declines (`undefined`) whenever it could answer
 * anything else, so the caller hands that log to viem and gets viem's answer or
 * viem's error: a topic count or a data length other than the exact one, a `bool`
 * word that is not 0 or 1, a small integer that is not a safe JavaScript number,
 * a topic or data that is not hex.
 * `test/aStaticEventDecodesAsViemDoes.test.ts` holds the two to one answer.
 *
 * Why it exists: decoding is most of a replay (re-folding a stored stream after a
 * reload: 2.0 to 2.5 s of 2.2 to 3.0 on a Pixel 8a for a 150-cycle conquest game,
 * `docs/spikes/what-the-fold-costs-to-write-on-a-phone/`), and viem re-derives the
 * event's selector (a keccak) for every log it is handed, even a preselected one.
 *
 * `undefined` from `compileStaticDecoder` itself means the event has an input this
 * does not handle (a dynamic type, an array, a tuple, an unnamed input, an
 * anonymous event), and every one of its logs goes to viem.
 */
export type StaticDecoder = (
	topics: readonly string[],
	data: string,
) => {eventName: string; args: Record<string, unknown> | undefined} | undefined;

type Word = (word: string) => unknown | typeof DECLINE;
const DECLINE = Symbol('decline');

const UINT = /^uint(\d*)$/;
const INT = /^int(\d*)$/;
const BYTES = /^bytes(\d+)$/;
const TWO_256 = 1n << 256n;
const HEX = /^0x[0-9a-fA-F]*$/;
const HEX_WORD = /^0x[0-9a-fA-F]{64}$/;
const MAX_INT_256 = (1n << 255n) - 1n;

/** How one static word reads, as viem's `decodeAbiParameters` reads it. */
function wordReader(type: string): Word | undefined {
	if (type === 'address') return (word) => checksumAddress(`0x${word.slice(24)}`);
	if (type === 'bool') {
		return (word) => {
			// viem refuses anything but 0 or 1 (`InvalidBytesBooleanError`)
			const value = BigInt(`0x${word}`);
			return value === 0n ? false : value === 1n ? true : DECLINE;
		};
	}
	const bytes = BYTES.exec(type);
	if (bytes) {
		const size = Number(bytes[1]);
		if (size < 1 || size > 32) return undefined;
		return (word) => `0x${word.slice(0, size * 2).toLowerCase()}`;
	}
	const unsigned = UINT.exec(type);
	const signed = INT.exec(type);
	const match = unsigned ?? signed;
	if (match) {
		const size = match[1] === '' ? 256 : Number(match[1]);
		if (size < 8 || size > 256 || size % 8 !== 0) return undefined;
		return (word) => {
			let value = BigInt(`0x${word}`);
			// signed over the WHOLE word, as viem reads it (the word is 32 bytes wide)
			if (signed && value > MAX_INT_256) value -= TWO_256;
			if (size > 48) return value;
			// viem answers a `number` up to 48 bits, and refuses one that is not safe
			const number = Number(value);
			return Number.isSafeInteger(number) ? number : DECLINE;
		};
	}
	return undefined;
}

export function compileStaticDecoder(event: AbiEvent): StaticDecoder | undefined {
	if (event.anonymous) return undefined;
	const inputs = event.inputs ?? [];
	const indexed: {name: string; read: Word}[] = [];
	const plain: {name: string; read: Word}[] = [];
	for (const input of inputs) {
		if (!input.name) return undefined;
		const read = wordReader(input.type);
		if (!read) return undefined;
		(input.indexed ? indexed : plain).push({name: input.name, read});
	}
	const topicCount = 1 + indexed.length;
	const dataLength = 2 + plain.length * 64;
	const eventName = event.name;
	return (topics, data) => {
		try {
			if (topics.length !== topicCount) return undefined;
			// viem refuses a non-hex topic or data where it reads it, and some readers
			// here (an address, `bytesN`) would slice one without noticing
			for (let i = 1; i < topics.length; i++) if (!HEX_WORD.test(topics[i])) return undefined;
			// viem reads no data for an event with no data inputs, and anything but the
			// exact shape otherwise is viem's to answer (or to refuse)
			if (plain.length > 0 && (data.length !== dataLength || !HEX.test(data))) return undefined;
			if (inputs.length === 0) return {eventName, args: undefined};
			const args: Record<string, unknown> = {};
			for (let i = 0; i < indexed.length; i++) {
				const value = indexed[i].read(topics[i + 1].slice(2));
				if (value === DECLINE) return undefined;
				args[indexed[i].name] = value;
			}
			for (let i = 0; i < plain.length; i++) {
				const value = plain[i].read(data.slice(2 + i * 64, 66 + i * 64));
				if (value === DECLINE) return undefined;
				args[plain[i].name] = value;
			}
			return {eventName, args};
		} catch {
			// anything unexpected (a missing data field, say): viem's to answer, in its words
			return undefined;
		}
	};
}
