/**
 * The check every Timeliner delivery must pass before the Timeliner Trigger
 * starts a workflow: the `X-Timeliner-Signature: t=<unixSeconds>,v1=<hex>`
 * header, where hex = HMAC-SHA256(secret, `${t}.${rawBody}`), the scheme
 * Timeliner signs every webhook delivery with.
 *
 * Pure: imports only node:crypto (n8n allows it in community nodes), so it can
 * be unit-tested on its own.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** The header Timeliner signs every delivery with. */
export const SIGNATURE_HEADER = 'x-timeliner-signature';

/** A delivery older (or newer) than this is refused, so a captured one cannot be replayed later. */
export const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

export type SignatureRefusal = 'missing' | 'malformed' | 'stale' | 'mismatch' | 'noSecret' | 'noBody';

export type SignatureCheck = { ok: true; timestamp: number } | { ok: false; reason: SignatureRefusal };

const TIMESTAMP = /^\d{1,12}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

/**
 * Reads `t` and every `v1` out of the header. Null when the header is not one
 * well-formed value: no `t`, a `t` that is not whole seconds, or no `v1` that is
 * 64 hex characters.
 */
export function parseSignatureHeader(header: string): { timestamp: number; signatures: string[] } | null {
	let timestamp: number | null = null;
	const signatures: string[] = [];
	for (const part of header.split(',')) {
		const eq = part.indexOf('=');
		if (eq <= 0) continue;
		const key = part.slice(0, eq).trim();
		const value = part.slice(eq + 1).trim();
		if (key === 't') {
			if (timestamp !== null || !TIMESTAMP.test(value)) return null;
			timestamp = Number(value);
		} else if (key === 'v1' && HEX_SHA256.test(value)) {
			signatures.push(value.toLowerCase());
		}
	}
	if (timestamp === null || signatures.length === 0) return null;
	return { timestamp, signatures };
}

/** hex HMAC-SHA256 of `${t}.` followed by the body's exact bytes. */
export function computeSignature(secret: string, rawBody: Uint8Array | string, timestamp: number): string {
	return createHmac('sha256', secret)
		.update(`${timestamp}.`)
		.update(typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody)
		.digest('hex');
}

/**
 * Checks one delivery. `rawBody` is the request body exactly as it arrived
 * (never a re-serialised parse of it); `header` is the signature header as
 * Node hands it over (a string, an array when it was sent twice, or missing).
 * Every refusal names why, for the node's log; none starts the workflow.
 */
export function verifyDelivery(input: {
	secret: string | undefined;
	rawBody: Uint8Array | string | undefined;
	header: string | string[] | undefined;
	nowSeconds: number;
	toleranceSeconds?: number;
}): SignatureCheck {
	const secret = (input.secret ?? '').trim();
	if (!secret) return { ok: false, reason: 'noSecret' };
	if (input.rawBody === undefined) return { ok: false, reason: 'noBody' };
	if (input.header === undefined || (Array.isArray(input.header) && input.header.length === 0)) {
		return { ok: false, reason: 'missing' };
	}
	if (Array.isArray(input.header) && input.header.length > 1) return { ok: false, reason: 'malformed' };
	const header = (Array.isArray(input.header) ? input.header[0] : input.header).trim();
	if (!header) return { ok: false, reason: 'missing' };

	const parsed = parseSignatureHeader(header);
	if (!parsed) return { ok: false, reason: 'malformed' };

	const tolerance = input.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS;
	if (Math.abs(input.nowSeconds - parsed.timestamp) > tolerance) return { ok: false, reason: 'stale' };

	const expected = Buffer.from(computeSignature(secret, input.rawBody, parsed.timestamp), 'hex');
	for (const signature of parsed.signatures) {
		const given = Buffer.from(signature, 'hex');
		if (given.length === expected.length && timingSafeEqual(given, expected)) {
			return { ok: true, timestamp: parsed.timestamp };
		}
	}
	return { ok: false, reason: 'mismatch' };
}
