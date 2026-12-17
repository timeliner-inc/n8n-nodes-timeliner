/**
 * The Timeliner Trigger's webhook lifecycle, as plain data: the events it
 * offers, the subscribe / look-up / unsubscribe calls (POST, GET and DELETE
 * /api/v1/webhooks), what each answer means, the id and signing secret kept in
 * the node's static data, and which deliveries start the workflow.
 *
 * Pure: imports only the action node's pure request helpers, so it can be
 * unit-tested on its own and the node file is left with only the n8n wiring.
 */
import { apiErrorFromResponse } from '../Timeliner/requests';

/** The events the trigger offers, by name. All four are subscribable events of Timeliner's catalog. */
export const TRIGGER_EVENTS = [
	{
		value: 'comment.created',
		name: 'Comment Created',
		description: 'A teammate, a client or an AI adds a review comment to a task',
	},
	{
		value: 'post.published',
		name: 'Post Published',
		description: 'A scheduled post goes live on at least one of its platforms',
	},
	{
		value: 'task.status_changed',
		name: 'Task Status Changed',
		description: 'A task moves to another status',
	},
	{
		value: 'version.uploaded',
		name: 'Version Uploaded',
		description: 'A new version of a task is uploaded for review',
	},
] as const;

export type TriggerEvent = (typeof TRIGGER_EVENTS)[number]['value'];

function isTriggerEvent(value: unknown): value is TriggerEvent {
	return TRIGGER_EVENTS.some((event) => event.value === value);
}

/** One call of the lifecycle, under the credential's base URL. */
export type HookRequest = {
	method: 'GET' | 'POST' | 'DELETE';
	/** The path under the base URL, starting with /api/v1/. */
	path: string;
	body?: Record<string, unknown>;
};

/** What the node keeps in its static data between activation and deactivation. */
export type WebhookState = { webhookId: string; webhookSecret: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_PREFIX = 'whsec_';

/** The picked events, deduplicated in catalog order. Throws on none or on one Timeliner does not offer here. */
export function normalizeEvents(events: unknown): TriggerEvent[] {
	const list = Array.isArray(events) ? events : [];
	for (const event of list) {
		if (!isTriggerEvent(event)) throw new Error(`Unknown event "${String(event)}"`);
	}
	const picked = TRIGGER_EVENTS.map((event) => event.value).filter((value) => list.includes(value));
	if (picked.length === 0) throw new Error('Pick at least one event to listen for');
	return picked;
}

/**
 * Timeliner sends events only to a public https address. Null when the
 * workflow's webhook address can be subscribed; otherwise the message that
 * says what to change.
 */
export function webhookUrlProblem(url: string | undefined): string | null {
	const address = (url ?? '').trim();
	let protocol = '';
	try {
		protocol = new URL(address).protocol;
	} catch {
		protocol = '';
	}
	if (protocol === 'https:') return null;
	return httpsMessage(address);
}

function httpsMessage(address: string): string {
	const shown = address ? `This workflow's webhook address is ${address}. ` : '';
	return (
		`Timeliner sends events only to a public https address. ${shown}` +
		"Run n8n behind a public https URL (n8n's WEBHOOK_URL setting) and activate the workflow again."
	);
}

/** POST /api/v1/webhooks (CreateWebhookInput): subscribe the workflow's webhook address to the picked events. */
export function createWebhookRequest(url: string | undefined, events: unknown): HookRequest {
	const problem = webhookUrlProblem(url);
	if (problem) throw new Error(problem);
	return { method: 'POST', path: '/api/v1/webhooks', body: { url: (url as string).trim(), events: normalizeEvents(events) } };
}

function idPath(webhookId: string): string {
	const id = webhookId.trim();
	if (!id) throw new Error('No Timeliner webhook is stored for this trigger');
	return `/api/v1/webhooks/${encodeURIComponent(id)}`;
}

/** GET /api/v1/webhooks/{id}: is the subscription this trigger made still there? */
export function getWebhookRequest(webhookId: string): HookRequest {
	return { method: 'GET', path: idPath(webhookId) };
}

/** DELETE /api/v1/webhooks/{id}: unsubscribe. */
export function deleteWebhookRequest(webhookId: string): HookRequest {
	return { method: 'DELETE', path: idPath(webhookId) };
}

// ─── Static data ─────────────────────────────────────────────────────────────

/** The stored subscription, or null when this trigger holds none (or only half of one). */
export function readWebhookState(staticData: Record<string, unknown>): WebhookState | null {
	const { webhookId, webhookSecret } = staticData;
	if (typeof webhookId !== 'string' || !webhookId || typeof webhookSecret !== 'string' || !webhookSecret) return null;
	return { webhookId, webhookSecret };
}

/** Keeps the subscription's id and signing secret in the node's static data. */
export function storeWebhookState(staticData: Record<string, unknown>, state: WebhookState): void {
	staticData.webhookId = state.webhookId;
	staticData.webhookSecret = state.webhookSecret;
}

/** Forgets the subscription. */
export function clearWebhookState(staticData: Record<string, unknown>): void {
	delete staticData.webhookId;
	delete staticData.webhookSecret;
}

// ─── Answers ─────────────────────────────────────────────────────────────────

/**
 * What GET /api/v1/webhooks/{id} says about the stored subscription:
 * - `exists` — it is there, turned on, and sends exactly the picked events to
 *   this workflow's address: nothing to do.
 * - `gone` — 404: someone deleted it; a new one is made.
 * - `stale` — it is there but would not deliver what this trigger needs:
 *   Timeliner turned it off after failed deliveries (or someone paused it), or
 *   its address or events differ. It is deleted and a new one is made, so it
 *   never holds one of the workspace's webhook slots for nothing.
 * - `error` — any other answer (a refused key, a server error): the activation
 *   stops with Timeliner's message.
 */
export function checkExistsOutcome(
	statusCode: number,
	body: unknown,
	expected: { url: string | undefined; events: unknown },
): 'exists' | 'gone' | 'stale' | 'error' {
	if (statusCode === 404) return 'gone';
	if (statusCode < 200 || statusCode >= 300) return 'error';
	const hook = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
	if (hook.active !== true) return 'stale';
	if (typeof hook.url !== 'string' || hook.url !== (expected.url ?? '').trim()) return 'stale';
	let wanted: TriggerEvent[];
	try {
		wanted = normalizeEvents(expected.events);
	} catch {
		return 'stale';
	}
	const sent = Array.isArray(hook.events) ? hook.events : [];
	const same = sent.length === wanted.length && wanted.every((event) => sent.includes(event));
	return same ? 'exists' : 'stale';
}

/** DELETE answered 204, or 404 (already gone): either way this trigger no longer holds it. */
export function deleteOutcome(statusCode: number): 'deleted' | 'error' {
	return statusCode === 404 || (statusCode >= 200 && statusCode < 300) ? 'deleted' : 'error';
}

/**
 * The subscription a 201 from POST /api/v1/webhooks made (CreatedWebhook): its
 * id, and the signing secret Timeliner shows only in this one answer.
 */
export function stateFromCreated(body: unknown): WebhookState {
	const created = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
	const webhookId = typeof created.id === 'string' ? created.id : '';
	const webhookSecret = typeof created.secret === 'string' ? created.secret : '';
	if (!UUID.test(webhookId) || !webhookSecret.startsWith(SECRET_PREFIX) || webhookSecret.length <= SECRET_PREFIX.length) {
		throw new Error('Timeliner made the webhook but answered without its id or signing secret');
	}
	return { webhookId, webhookSecret };
}

/**
 * A refused subscribe as a plain message: the workspace's webhook limit on a
 * 409, the https rule on a 400 about the address, else Timeliner's own words.
 */
export function createErrorFromResponse(
	statusCode: number,
	body: unknown,
	url: string | undefined,
): { message: string; description?: string } {
	const own = apiErrorFromResponse(statusCode, body);
	if (statusCode === 409) {
		return {
			message: own.message,
			description:
				"Each active Timeliner Trigger holds one of the workspace's webhooks, and the plan sets how many it may have. " +
				'Delete one you no longer use in Timeliner under Settings → Integrations → API & webhooks, or deactivate ' +
				'another workflow that starts with a Timeliner Trigger, then activate this one again.',
		};
	}
	if (statusCode === 400 && /`url`/.test(own.message)) {
		return { message: httpsMessage((url ?? '').trim()), description: `Timeliner answered: ${own.message}` };
	}
	return own;
}

// ─── Deliveries ──────────────────────────────────────────────────────────────

/** The envelope every Timeliner delivery carries (WebhookEnvelope). */
export type TimelinerEnvelope = {
	id: string;
	type: string;
	apiVersion: string;
	createdAt: string;
	workspaceId: string;
	data: Record<string, unknown>;
	/** True only on a "Send test event" delivery: its data is a sample. */
	test?: boolean;
};

/** The delivery's JSON, read from the exact bytes that were verified. Null when it is not a Timeliner event. */
export function parseEnvelope(rawBody: Uint8Array | string): TimelinerEnvelope | null {
	const text = typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8');
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
	const envelope = parsed as Record<string, unknown>;
	if (typeof envelope.id !== 'string' || typeof envelope.type !== 'string') return null;
	if (typeof envelope.data !== 'object' || envelope.data === null || Array.isArray(envelope.data)) return null;
	return envelope as unknown as TimelinerEnvelope;
}

/** Only the events picked on the node start the workflow; any other delivery is acknowledged and dropped. */
export function isPickedEvent(envelope: TimelinerEnvelope, events: unknown): boolean {
	const picked = Array.isArray(events) ? events : [];
	return isTriggerEvent(envelope.type) && picked.includes(envelope.type);
}
