import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import type { ApiRequest, BrandRow, CustomStatusRow, Page, ProjectRow, StartedUpload, UploadPartUrl } from './requests';
import {
	MAX_PAGES,
	NEW_TASK_STATUS_GROUPS,
	abortUploadRequest,
	addCommentRequest,
	apiErrorFromResponse,
	apiUrl,
	completeUploadRequest,
	createTaskRequest,
	etagFromHeaders,
	listBrandsRequest,
	listCustomStatusesRequest,
	listProjectsRequest,
	missingPartNumbers,
	moveStatusRequest,
	nameOptions,
	partUrlsRequests,
	planUploadParts,
	startUploadRequest,
	statusOptions,
	unwrapDataEnvelope,
	uploadFromUrlRequest,
} from './requests';

type TimelinerContext = IExecuteFunctions | ILoadOptionsFunctions;

type FullResponse = { statusCode: number; headers?: Record<string, unknown>; body?: unknown };

/**
 * One call to the Timeliner API with the credential's key. A refused call
 * becomes a NodeApiError carrying the API's own message.
 */
async function timelinerRequest(ctx: TimelinerContext, request: ApiRequest, itemIndex?: number): Promise<IDataObject> {
	const credentials = await ctx.getCredentials('timelinerApi');
	let response: FullResponse;
	try {
		response = (await ctx.helpers.httpRequestWithAuthentication.call(ctx, 'timelinerApi', {
			method: request.method,
			url: apiUrl(credentials.baseUrl as string | undefined, request.path),
			qs: request.qs,
			body: request.body as IDataObject | undefined,
			json: true,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
		})) as FullResponse;
	} catch (error) {
		throw new NodeApiError(ctx.getNode(), error as JsonObject, { itemIndex });
	}
	const { statusCode, body } = response;
	if (statusCode >= 400) {
		const { message, description } = apiErrorFromResponse(statusCode, body);
		const errorResponse = typeof body === 'object' && body !== null ? (body as JsonObject) : { error: message };
		throw new NodeApiError(ctx.getNode(), errorResponse, { message, description, httpCode: String(statusCode), itemIndex });
	}
	return typeof body === 'object' && body !== null ? (body as IDataObject) : {};
}

/** Every row of a cursor-paginated list, at most MAX_PAGES pages. */
async function listAll<T>(ctx: TimelinerContext, build: (before: string | null) => ApiRequest): Promise<T[]> {
	const rows: T[] = [];
	let before: string | null = null;
	for (let page = 0; page < MAX_PAGES; page += 1) {
		const answer = (await timelinerRequest(ctx, build(before))) as unknown as Page<T>;
		rows.push(...(answer.data ?? []));
		if (!answer.nextBefore) break;
		before = answer.nextBefore;
	}
	return rows;
}

/**
 * Version → Upload File: the item's binary through the multipart upload —
 * start, sign any part the start answer left unsigned, PUT each part straight
 * to storage (one at a time), then complete as the task's new version. A
 * failure after the start aborts the upload so its parts are freed.
 */
async function uploadBinary(ctx: IExecuteFunctions, itemIndex: number): Promise<IDataObject> {
	const taskId = ctx.getNodeParameter('taskId', itemIndex) as string;
	const propertyName = ctx.getNodeParameter('binaryPropertyName', itemIndex) as string;
	const binary = ctx.helpers.assertBinaryData(itemIndex, propertyName);
	const bytes = await ctx.helpers.getBinaryDataBuffer(itemIndex, propertyName);
	const fileName = (ctx.getNodeParameter('fileName', itemIndex, '') as string).trim() || binary.fileName || '';

	const started = (await timelinerRequest(
		ctx,
		startUploadRequest({ taskId, fileName, size: bytes.length, mimeType: binary.mimeType }),
		itemIndex,
	)) as unknown as StartedUpload;

	try {
		const parts = planUploadParts(bytes.length, started);
		const urls = new Map<number, string>((started.parts ?? []).map((part) => [part.partNumber, part.url]));
		for (const request of partUrlsRequests(started.id, missingPartNumbers(parts, started.parts ?? []))) {
			const refreshed = await timelinerRequest(ctx, request, itemIndex);
			for (const part of (refreshed.parts as UploadPartUrl[] | undefined) ?? []) urls.set(part.partNumber, part.url);
		}

		const sent: Array<{ partNumber: number; etag: string }> = [];
		for (const part of parts) {
			const url = urls.get(part.partNumber);
			if (!url) {
				throw new NodeOperationError(ctx.getNode(), `Timeliner sent no upload address for part ${part.partNumber}`, { itemIndex });
			}
			// The presigned URL carries its own signature: never the API key.
			const response = (await ctx.helpers.httpRequest({
				method: 'PUT',
				url,
				body: bytes.subarray(part.start, part.end),
				json: false,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			})) as FullResponse;
			if (response.statusCode < 200 || response.statusCode >= 300) {
				throw new NodeOperationError(
					ctx.getNode(),
					`Storage refused part ${part.partNumber} of ${parts.length} (HTTP ${response.statusCode})`,
					{ itemIndex },
				);
			}
			const etag = etagFromHeaders(response.headers);
			if (!etag) {
				throw new NodeOperationError(ctx.getNode(), `Storage answered part ${part.partNumber} with no ETag`, { itemIndex });
			}
			sent.push({ partNumber: part.partNumber, etag });
		}

		return await timelinerRequest(ctx, completeUploadRequest(started.id, { taskId, parts: sent }), itemIndex);
	} catch (error) {
		try {
			await timelinerRequest(ctx, abortUploadRequest(started.id), itemIndex);
		} catch (abortError) {
			ctx.logger.warn(`[timeliner] Aborting upload ${started.id} failed: ${(abortError as Error).message}`);
		}
		if (error instanceof NodeApiError) {
			throw new NodeApiError(ctx.getNode(), error as unknown as JsonObject, { itemIndex });
		}
		throw new NodeOperationError(ctx.getNode(), error as Error, { itemIndex });
	}
}

async function runOperation(ctx: IExecuteFunctions, resource: string, operation: string, itemIndex: number): Promise<IDataObject> {
	const param = (name: string) => ctx.getNodeParameter(name, itemIndex, '') as string;

	if (resource === 'task' && operation === 'create') {
		return timelinerRequest(
			ctx,
			createTaskRequest({ projectId: param('projectId'), title: param('title'), statusGroup: param('statusGroup') }),
			itemIndex,
		);
	}
	if (resource === 'task' && operation === 'moveStatus') {
		return timelinerRequest(ctx, moveStatusRequest(param('taskId'), param('status')), itemIndex);
	}
	if (resource === 'version' && operation === 'uploadFromUrl') {
		return timelinerRequest(
			ctx,
			uploadFromUrlRequest({ taskId: param('taskId'), url: param('url'), fileName: param('fileName') }),
			itemIndex,
		);
	}
	if (resource === 'version' && operation === 'uploadFile') {
		return uploadBinary(ctx, itemIndex);
	}
	if (resource === 'comment' && operation === 'add') {
		const answer = await timelinerRequest(
			ctx,
			addCommentRequest(param('taskId'), { text: param('text'), visibility: param('visibility') }),
			itemIndex,
		);
		return unwrapDataEnvelope(answer) as IDataObject;
	}
	throw new NodeOperationError(ctx.getNode(), `Unknown operation "${operation}" on "${resource}"`, { itemIndex });
}

export class Timeliner implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Timeliner',
		name: 'timeliner',
		// One mark for both themes: it reads on light and dark backgrounds alike.
		icon: { light: 'file:timeliner.svg', dark: 'file:timeliner.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Create tasks, upload versions for review, add comments and move statuses in Timeliner',
		defaults: {
			name: 'Timeliner',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'timelinerApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Comment', value: 'comment' },
					{ name: 'Task', value: 'task' },
					{ name: 'Version', value: 'version' },
				],
				default: 'task',
			},

			// ─── Operations ──────────────────────────────────────────────────────
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['task'] } },
				options: [
					{ name: 'Create', value: 'create', action: 'Create a task', description: 'Create a task in a project' },
					{
						name: 'Move Status',
						value: 'moveStatus',
						action: 'Move a task to a status',
						description: "Move a task to a built-in or custom status",
					},
				],
				default: 'create',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['version'] } },
				options: [
					{
						name: 'Upload File',
						value: 'uploadFile',
						action: 'Upload a file as a new version',
						description: "Upload the item's binary file as the task's new version for review",
					},
					{
						name: 'Upload From URL',
						value: 'uploadFromUrl',
						action: 'Upload a version from a URL',
						description: "Have Timeliner fetch a public file URL as the task's new version for review",
					},
				],
				default: 'uploadFile',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['comment'] } },
				options: [{ name: 'Add', value: 'add', action: 'Add a comment', description: 'Add a comment to a task' }],
				default: 'add',
			},

			// ─── Task → Create ───────────────────────────────────────────────────
			{
				displayName: 'Brand Name or ID',
				name: 'brandId',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getBrands' },
				displayOptions: { show: { resource: ['task'], operation: ['create'] } },
				default: '',
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
				hint: 'The brand or client whose projects the Project list shows',
			},
			{
				displayName: 'Project Name or ID',
				name: 'projectId',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getProjects', loadOptionsDependsOn: ['brandId'] },
				displayOptions: { show: { resource: ['task'], operation: ['create'] } },
				required: true,
				default: '',
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
				hint: 'The project the task goes in',
			},
			{
				displayName: 'Title',
				name: 'title',
				type: 'string',
				displayOptions: { show: { resource: ['task'], operation: ['create'] } },
				required: true,
				default: '',
				description: 'The task name, up to 200 characters',
			},
			{
				displayName: 'Status',
				name: 'statusGroup',
				type: 'options',
				displayOptions: { show: { resource: ['task'], operation: ['create'] } },
				options: NEW_TASK_STATUS_GROUPS.map((group) => ({ name: group.name, value: group.value })),
				default: 'toDo',
				description: 'The built-in status the new task starts in',
			},

			// ─── Task ID (move status, versions, comments) ──────────────────────
			{
				displayName: 'Task ID',
				name: 'taskId',
				type: 'string',
				displayOptions: { show: { operation: ['moveStatus', 'uploadFile', 'uploadFromUrl', 'add'] } },
				required: true,
				default: '',
				description: "The task's ID (36 characters), for example from a Timeliner Trigger or a Create task step",
			},

			// ─── Task → Move Status ──────────────────────────────────────────────
			{
				displayName: 'Status Name or ID',
				name: 'status',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getStatuses' },
				displayOptions: { show: { resource: ['task'], operation: ['moveStatus'] } },
				required: true,
				default: '',
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
				hint: "A built-in status, or one of the workspace's custom statuses",
			},

			// ─── Version → Upload From URL ───────────────────────────────────────
			{
				displayName: 'File URL',
				name: 'url',
				type: 'string',
				displayOptions: { show: { resource: ['version'], operation: ['uploadFromUrl'] } },
				required: true,
				default: '',
				placeholder: 'https://example.com/cut_v3.mp4',
				description: 'A public http(s) link to the file, reachable without signing in (up to 100 MB)',
			},

			// ─── Version → Upload File ───────────────────────────────────────────
			{
				displayName: 'Input Binary Field',
				name: 'binaryPropertyName',
				type: 'string',
				displayOptions: { show: { resource: ['version'], operation: ['uploadFile'] } },
				required: true,
				default: 'data',
				hint: 'The name of the input binary field containing the file to upload',
			},
			{
				displayName: 'File Name',
				name: 'fileName',
				type: 'string',
				displayOptions: { show: { resource: ['version'] } },
				default: '',
				placeholder: 'cut_v3.mp4',
				description: "The version's file name, with its extension. Leave empty to keep the file's own name.",
			},

			// ─── Comment → Add ───────────────────────────────────────────────────
			{
				displayName: 'Text',
				name: 'text',
				type: 'string',
				typeOptions: { rows: 4 },
				displayOptions: { show: { resource: ['comment'], operation: ['add'] } },
				required: true,
				default: '',
				description: 'The comment, up to 10,000 characters',
			},
			{
				displayName: 'Visibility',
				name: 'visibility',
				type: 'options',
				displayOptions: { show: { resource: ['comment'], operation: ['add'] } },
				options: [
					{ name: 'Default for the Key', value: '', description: "The API key's usual visibility" },
					{ name: 'Public', value: 'public', description: 'Clients see the comment' },
					{ name: 'Team Only', value: 'team', description: 'Only the team sees the comment' },
				],
				default: '',
				description: 'Who sees the comment',
			},
		],
	};

	methods = {
		loadOptions: {
			async getBrands(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				return nameOptions(await listAll<BrandRow>(this, (before) => listBrandsRequest(before)));
			},

			async getProjects(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const brandId = String(this.getCurrentNodeParameter('brandId') ?? '').trim();
				if (!brandId) return [];
				return nameOptions(await listAll<ProjectRow>(this, (before) => listProjectsRequest(brandId, before)));
			},

			async getStatuses(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const answer = await timelinerRequest(this, listCustomStatusesRequest());
				return statusOptions((answer.data as CustomStatusRow[] | undefined) ?? []);
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			try {
				const resource = this.getNodeParameter('resource', itemIndex) as string;
				const operation = this.getNodeParameter('operation', itemIndex) as string;
				const result = await runOperation(this, resource, operation, itemIndex);
				returnData.push({ json: result, pairedItem: { item: itemIndex } });
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({ json: { error: (error as Error).message }, pairedItem: { item: itemIndex } });
					continue;
				}
				if (error instanceof NodeApiError) {
					error.context.itemIndex = itemIndex;
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject, { itemIndex });
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex });
			}
		}

		return [returnData];
	}
}
