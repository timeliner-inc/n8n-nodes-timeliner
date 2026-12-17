import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { apiErrorFromResponse, apiUrl } from '../Timeliner/requests';
import type { HookRequest, WebhookState } from './lifecycle';
import {
	TRIGGER_EVENTS,
	checkExistsOutcome,
	clearWebhookState,
	createErrorFromResponse,
	createWebhookRequest,
	deleteOutcome,
	deleteWebhookRequest,
	getWebhookRequest,
	isPickedEvent,
	parseEnvelope,
	readWebhookState,
	stateFromCreated,
	storeWebhookState,
} from './lifecycle';
import { SIGNATURE_HEADER, verifyDelivery } from './signature';

type FullResponse = { statusCode: number; body?: unknown };

/** One lifecycle call with the credential's key. Any HTTP answer comes back; only a transport failure throws. */
async function hookRequest(ctx: IHookFunctions, request: HookRequest): Promise<FullResponse> {
	const credentials = await ctx.getCredentials('timelinerApi');
	try {
		return (await ctx.helpers.httpRequestWithAuthentication.call(ctx, 'timelinerApi', {
			method: request.method,
			url: apiUrl(credentials.baseUrl as string | undefined, request.path),
			body: request.body as IDataObject | undefined,
			json: true,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
		})) as FullResponse;
	} catch (error) {
		throw new NodeApiError(ctx.getNode(), error as JsonObject);
	}
}

/** A refused lifecycle call as a NodeApiError carrying Timeliner's own message. */
function refusedError(
	ctx: IHookFunctions,
	response: FullResponse,
	text: { message: string; description?: string } = apiErrorFromResponse(response.statusCode, response.body),
): NodeApiError {
	const errorResponse =
		typeof response.body === 'object' && response.body !== null ? (response.body as JsonObject) : { error: text.message };
	return new NodeApiError(ctx.getNode(), errorResponse, {
		message: text.message,
		description: text.description,
		httpCode: String(response.statusCode),
	});
}

export class TimelinerTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Timeliner Trigger',
		name: 'timelinerTrigger',
		// One mark for both themes: it reads on light and dark backgrounds alike.
		icon: { light: 'file:timeliner.svg', dark: 'file:timeliner.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["events"].join(", ")}}',
		description:
			'Starts the workflow when a task moves status, a version is uploaded, a comment is added or a post is published in Timeliner',
		defaults: {
			name: 'Timeliner Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'timelinerApi',
				required: true,
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				required: true,
				default: [],
				options: TRIGGER_EVENTS.map((event) => ({ name: event.name, value: event.value, description: event.description })),
				description: 'The Timeliner events that start the workflow',
			},
			{
				displayName:
					"Timeliner sends events only to a public https address. n8n Cloud's addresses already are; a self-hosted n8n needs a public https WEBHOOK_URL.",
				name: 'httpsNotice',
				type: 'notice',
				default: '',
			},
		],
	};

	webhookMethods = {
		default: {
			/**
			 * True only when the subscription this trigger made is still there,
			 * turned on, and sends the picked events to this workflow's address. A
			 * stale one (turned off, or another address or events) is deleted so a
			 * fresh one replaces it.
			 */
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const staticData = this.getWorkflowStaticData('node');
				const state = readWebhookState(staticData);
				if (!state) {
					clearWebhookState(staticData);
					return false;
				}
				const response = await hookRequest(this, getWebhookRequest(state.webhookId));
				const outcome = checkExistsOutcome(response.statusCode, response.body, {
					url: this.getNodeWebhookUrl('default'),
					events: this.getNodeParameter('events', []),
				});
				if (outcome === 'exists') return true;
				if (outcome === 'error') throw refusedError(this, response);
				if (outcome === 'stale') {
					const removed = await hookRequest(this, deleteWebhookRequest(state.webhookId));
					if (deleteOutcome(removed.statusCode) === 'error') throw refusedError(this, removed);
				}
				clearWebhookState(staticData);
				return false;
			},

			/** Subscribes this workflow's address and keeps the id and signing secret Timeliner answers with. */
			async create(this: IHookFunctions): Promise<boolean> {
				const webhookUrl = this.getNodeWebhookUrl('default');
				let request: HookRequest;
				try {
					request = createWebhookRequest(webhookUrl, this.getNodeParameter('events', []));
				} catch (error) {
					throw new NodeOperationError(this.getNode(), error as Error);
				}
				const response = await hookRequest(this, request);
				if (response.statusCode < 200 || response.statusCode >= 300) {
					throw refusedError(this, response, createErrorFromResponse(response.statusCode, response.body, webhookUrl));
				}
				let state: WebhookState;
				try {
					state = stateFromCreated(response.body);
				} catch (error) {
					throw new NodeOperationError(this.getNode(), error as Error);
				}
				storeWebhookState(this.getWorkflowStaticData('node'), state);
				return true;
			},

			/** Unsubscribes. A 404 means it is already gone; any other refusal keeps the id so a later try can finish it. */
			async delete(this: IHookFunctions): Promise<boolean> {
				const staticData = this.getWorkflowStaticData('node');
				const webhookId = typeof staticData.webhookId === 'string' ? staticData.webhookId : '';
				if (!webhookId) {
					clearWebhookState(staticData);
					return true;
				}
				const response = await hookRequest(this, deleteWebhookRequest(webhookId));
				if (deleteOutcome(response.statusCode) === 'error') throw refusedError(this, response);
				clearWebhookState(staticData);
				return true;
			},
		},
	};

	/**
	 * One delivery. Its X-Timeliner-Signature is checked against the body's
	 * exact bytes and the stored secret before anything else: a delivery that
	 * fails the check is answered 401 and never starts the workflow.
	 */
	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const req = this.getRequestObject();
		if ((req.rawBody as Buffer | undefined) === undefined && typeof req.readRawBody === 'function') {
			await req.readRawBody();
		}
		const rawBody = req.rawBody as Buffer | undefined;
		const res = this.getResponseObject();

		const state = readWebhookState(this.getWorkflowStaticData('node'));
		const check = verifyDelivery({
			secret: state?.webhookSecret,
			rawBody,
			header: req.headers[SIGNATURE_HEADER],
			nowSeconds: Math.floor(Date.now() / 1000),
		});
		if (!check.ok || rawBody === undefined) {
			this.logger.warn(`[timelinerTrigger] Refused a delivery: ${check.ok ? 'noBody' : check.reason}`);
			res.status(401).json({ error: 'Invalid Timeliner signature' });
			return { noWebhookResponse: true };
		}

		const envelope = parseEnvelope(rawBody);
		if (!envelope) {
			this.logger.warn('[timelinerTrigger] Refused a signed delivery that is not a Timeliner event');
			res.status(400).json({ error: 'Not a Timeliner event' });
			return { noWebhookResponse: true };
		}
		if (!isPickedEvent(envelope, this.getNodeParameter('events', []))) {
			res.status(200).json({ received: true });
			return { noWebhookResponse: true };
		}

		return { workflowData: [this.helpers.returnJsonArray(envelope as unknown as IDataObject)] };
	}
}
