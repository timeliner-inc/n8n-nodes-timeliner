/**
 * Request building for the Timeliner action node: every call's method, path,
 * query and body exactly as Timeliner's public API reference
 * (https://timeliner.io/docs/api) defines them, the multipart upload's part
 * layout, and the plain message of a refused call.
 *
 * Pure: imports nothing (n8n-workflow included), so it can be unit-tested on
 * its own and the node file is left with only the n8n wiring.
 */

export type HttpMethod = 'GET' | 'POST' | 'PATCH';

export type ApiRequest = {
	method: HttpMethod;
	/** The path under the base URL, starting with /api/v1/. */
	path: string;
	qs?: Record<string, string>;
	body?: Record<string, unknown>;
};

export const DEFAULT_BASE_URL = 'https://timeliner.io';

/** The most rows one list page may ask for (the `limit` parameter's maximum). */
export const PAGE_LIMIT = 100;
/** A list stops after this many pages, so a runaway cursor can never loop forever. */
export const MAX_PAGES = 20;
/** `POST /api/v1/files/uploads/{id}/part-urls` signs at most this many parts per call. */
export const PART_URLS_PER_CALL = 100;

/** The credential's base URL, or production's when it is empty, with no trailing slash. */
export function apiUrl(baseUrl: string | undefined, path: string): string {
	const base = (baseUrl ?? '').trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;
	return `${base}${path}`;
}

function idSegment(value: string, label: string): string {
	const id = value.trim();
	if (!id) throw new Error(`${label} is required`);
	return encodeURIComponent(id);
}

function required(value: string, label: string): string {
	const trimmed = value.trim();
	if (!trimmed) throw new Error(`${label} is required`);
	return trimmed;
}

// ─── Statuses ────────────────────────────────────────────────────────────────

/**
 * The built-in statuses (`statusGroup`) a task can move to (UpdateTaskInput),
 * in workflow order, with the app's names. Admin Approval only works on a
 * brand that has that stage: on any other brand Timeliner refuses the move.
 */
export const STATUS_GROUPS = [
	{ value: 'toDo', name: 'To Do' },
	{ value: 'inProgress', name: 'In Progress' },
	{ value: 'inRevision', name: 'In Revisions' },
	{ value: 'supervisorApproval', name: 'Supervisor Approval' },
	{ value: 'adminApproval', name: 'Admin Approval' },
	{ value: 'clientApproval', name: 'Client Approval' },
	{ value: 'endClientApproval', name: 'End Client Approval' },
	{ value: 'approved', name: 'Approved' },
	{ value: 'posted', name: 'Posted' },
] as const;

export type StatusGroup = (typeof STATUS_GROUPS)[number]['value'];

/**
 * The built-in statuses a new task may start in (CreateTaskInput): every one
 * but Admin Approval, which a task only reaches by a move.
 */
export const NEW_TASK_STATUS_GROUPS = STATUS_GROUPS.filter((group) => group.value !== 'adminApproval');

/** A CustomStatus row of GET /api/v1/custom-statuses (the fields used here). */
export type CustomStatusRow = {
	id: string;
	name: string;
	baseStatus: string;
	sortOrder: number;
};

export type StatusChoice = { kind: 'group'; group: StatusGroup } | { kind: 'custom'; id: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isStatusGroup(value: string): value is StatusGroup {
	return STATUS_GROUPS.some((group) => group.value === value);
}

/** The Status option's value: `group:<statusGroup>` for a built-in status, `custom:<id>` for a custom one. */
export function encodeStatus(choice: StatusChoice): string {
	return choice.kind === 'group' ? `group:${choice.group}` : `custom:${choice.id}`;
}

/**
 * Reads a Status value back. An expression may also give a bare built-in
 * status (`inProgress`) or a bare custom status id.
 */
export function decodeStatus(value: string): StatusChoice {
	const raw = value.trim();
	const [prefix, rest] = raw.includes(':') ? [raw.slice(0, raw.indexOf(':')), raw.slice(raw.indexOf(':') + 1)] : ['', raw];
	if ((prefix === 'group' || prefix === '') && isStatusGroup(rest)) return { kind: 'group', group: rest };
	if ((prefix === 'custom' || prefix === '') && UUID.test(rest)) return { kind: 'custom', id: rest.toLowerCase() };
	throw new Error(
		`Unknown status "${raw}": pick one from the list, or give a built-in status (${STATUS_GROUPS.map((g) => g.value).join(', ')}) or a custom status id`,
	);
}

/**
 * The Status list: each built-in status followed by the custom statuses that
 * sit after it (by `sortOrder`); a To Do custom status with a negative
 * `sortOrder` sits before To Do, as on the board.
 */
export function statusOptions(custom: CustomStatusRow[]): Array<{ name: string; value: string }> {
	const options: Array<{ name: string; value: string }> = [];
	const sorted = [...custom].sort((a, b) => a.sortOrder - b.sortOrder);
	const customOption = (status: CustomStatusRow, baseName: string) => ({
		name: `${status.name} (${baseName})`,
		value: encodeStatus({ kind: 'custom', id: status.id }),
	});
	for (const group of STATUS_GROUPS) {
		const own = sorted.filter((status) => status.baseStatus === group.value);
		for (const status of own) if (status.sortOrder < 0 && group.value === 'toDo') options.push(customOption(status, group.name));
		options.push({ name: group.name, value: encodeStatus({ kind: 'group', group: group.value }) });
		for (const status of own) if (!(status.sortOrder < 0 && group.value === 'toDo')) options.push(customOption(status, group.name));
	}
	return options;
}

// ─── Lists (loadOptions) ─────────────────────────────────────────────────────

/** One page of a cursor-paginated list. */
export type Page<T> = { data: T[]; nextBefore: string | null };

/** A BrandSummary row of GET /api/v1/brands (the fields used here). */
export type BrandRow = { id: string; name: string; archived?: boolean };
/** A Project row of GET /api/v1/projects (the fields used here). */
export type ProjectRow = { id: string; name: string; archived?: boolean };

function pageQuery(before: string | null): Record<string, string> {
	return before ? { limit: String(PAGE_LIMIT), before } : { limit: String(PAGE_LIMIT) };
}

/** GET /api/v1/brands — the workspace's brands and clients (never sidebar folders). */
export function listBrandsRequest(before: string | null = null): ApiRequest {
	return { method: 'GET', path: '/api/v1/brands', qs: pageQuery(before) };
}

/** GET /api/v1/projects?nodeId= — the projects directly under one brand or client. */
export function listProjectsRequest(brandId: string, before: string | null = null): ApiRequest {
	return { method: 'GET', path: '/api/v1/projects', qs: { nodeId: required(brandId, 'Brand'), ...pageQuery(before) } };
}

/** GET /api/v1/custom-statuses — not paginated (a workspace holds at most 25). */
export function listCustomStatusesRequest(): ApiRequest {
	return { method: 'GET', path: '/api/v1/custom-statuses' };
}

/** A brand or project list as n8n options: archived rows left out, by name. */
export function nameOptions(rows: Array<{ id: string; name: string; archived?: boolean }>): Array<{ name: string; value: string }> {
	return rows
		.filter((row) => !row.archived)
		.map((row) => ({ name: row.name, value: row.id }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

// ─── Tasks and comments ──────────────────────────────────────────────────────

/** POST /api/v1/tasks — a new task in the project's root (CreateTaskInput). */
export function createTaskRequest(input: { projectId: string; title: string; statusGroup?: string }): ApiRequest {
	const body: Record<string, unknown> = {
		projectId: required(input.projectId, 'Project'),
		title: required(input.title, 'Title'),
	};
	const status = (input.statusGroup ?? '').trim();
	if (status) {
		if (!isStatusGroup(status)) throw new Error(`Unknown status "${status}" for a new task`);
		if (!NEW_TASK_STATUS_GROUPS.some((group) => group.value === status)) {
			throw new Error(`A new task cannot start in "${status}": create it in another status, then use Move Status`);
		}
		body.statusGroup = status;
	}
	return { method: 'POST', path: '/api/v1/tasks', body };
}

/**
 * PATCH /api/v1/tasks/{id} (UpdateTaskInput): a custom status is sent as
 * `customStatusId` (its base follows); a built-in one as `statusGroup` with
 * `customStatusId: null`, so a task sitting in a custom status of that same
 * base lands on the plain built-in status the person picked.
 */
export function moveStatusRequest(taskId: string, status: string): ApiRequest {
	const choice = decodeStatus(status);
	return {
		method: 'PATCH',
		path: `/api/v1/tasks/${idSegment(taskId, 'Task ID')}`,
		body: choice.kind === 'group' ? { statusGroup: choice.group, customStatusId: null } : { customStatusId: choice.id },
	};
}

export type CommentVisibility = 'public' | 'team';

/** POST /api/v1/tasks/{id}/comments (CreateCommentInput). */
export function addCommentRequest(taskId: string, input: { text: string; visibility?: string }): ApiRequest {
	const text = input.text.trim();
	if (!text) throw new Error('Comment text is required');
	const body: Record<string, unknown> = { text };
	const visibility = (input.visibility ?? '').trim();
	if (visibility) {
		if (visibility !== 'public' && visibility !== 'team') throw new Error(`Unknown visibility "${visibility}": use public or team`);
		body.visibility = visibility;
	}
	return { method: 'POST', path: `/api/v1/tasks/${idSegment(taskId, 'Task ID')}/comments`, body };
}

/**
 * The record inside a `{ data: {…} }` answer (CommentResponse), so Comment → Add
 * gives the next node the comment itself at `$json.id`, the same flat shape as
 * every other operation's output. Anything else comes back unchanged.
 */
export function unwrapDataEnvelope(answer: Record<string, unknown>): Record<string, unknown> {
	const keys = Object.keys(answer);
	const inner = answer.data;
	if (keys.length === 1 && keys[0] === 'data' && inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
		return inner as Record<string, unknown>;
	}
	return answer;
}

// ─── Versions ────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/files/upload-from-url (UploadFileFromUrlRequest): Timeliner
 * pulls the public URL and attaches it as the task's new version.
 */
export function uploadFromUrlRequest(input: { taskId: string; url: string; fileName?: string }): ApiRequest {
	const body: Record<string, unknown> = { url: required(input.url, 'File URL'), taskId: required(input.taskId, 'Task ID') };
	const fileName = (input.fileName ?? '').trim();
	if (fileName) body.fileName = fileName;
	return { method: 'POST', path: '/api/v1/files/upload-from-url', body };
}

/** POST /api/v1/files/uploads (StartUploadRequest) — `parts` omitted, so the server picks the cut. */
export function startUploadRequest(input: { taskId: string; fileName: string; size: number; mimeType?: string }): ApiRequest {
	if (!Number.isSafeInteger(input.size) || input.size < 1) throw new Error('The file is empty');
	const body: Record<string, unknown> = {
		fileName: required(input.fileName, 'File name'),
		size: input.size,
		taskId: required(input.taskId, 'Task ID'),
	};
	const mimeType = (input.mimeType ?? '').trim();
	if (mimeType) body.mimeType = mimeType;
	return { method: 'POST', path: '/api/v1/files/uploads', body };
}

/** An UploadPartUrl of the start answer or of part-urls. */
export type UploadPartUrl = { partNumber: number; url: string };

/** The StartedUpload fields the upload uses. */
export type StartedUpload = {
	id: string;
	parts: UploadPartUrl[];
	partsTotal: number;
	partBytes: number;
};

/** One part to PUT: bytes [start, end) of the file. */
export type UploadPart = { partNumber: number; start: number; end: number };

/**
 * Cuts the file the way the start answer says: `partsTotal` parts back to
 * back, every one but the last exactly `partBytes` long, the last the rest.
 * Throws when that layout cannot hold exactly `size` bytes.
 */
export function planUploadParts(size: number, answer: Pick<StartedUpload, 'partsTotal' | 'partBytes'>): UploadPart[] {
	const { partsTotal, partBytes } = answer;
	if (!Number.isSafeInteger(partsTotal) || partsTotal < 1 || !Number.isSafeInteger(partBytes) || partBytes < 1) {
		throw new Error('Timeliner answered an upload with no part layout');
	}
	if ((partsTotal - 1) * partBytes >= size || partsTotal * partBytes < size) {
		throw new Error(`Timeliner's part layout (${partsTotal} × ${partBytes} bytes) does not fit a ${size}-byte file`);
	}
	const parts: UploadPart[] = [];
	for (let partNumber = 1; partNumber <= partsTotal; partNumber += 1) {
		const start = (partNumber - 1) * partBytes;
		parts.push({ partNumber, start, end: Math.min(start + partBytes, size) });
	}
	return parts;
}

/** The parts the start answer carried no URL for (normally none: it signs every part). */
export function missingPartNumbers(parts: UploadPart[], urls: UploadPartUrl[]): number[] {
	const known = new Set(urls.map((url) => url.partNumber));
	return parts.map((part) => part.partNumber).filter((partNumber) => !known.has(partNumber));
}

/** POST /api/v1/files/uploads/{id}/part-urls (RefreshPartUrlsRequest), at most 100 parts per call. */
export function partUrlsRequests(uploadId: string, partNumbers: number[]): ApiRequest[] {
	const path = `/api/v1/files/uploads/${idSegment(uploadId, 'Upload ID')}/part-urls`;
	const requests: ApiRequest[] = [];
	for (let i = 0; i < partNumbers.length; i += PART_URLS_PER_CALL) {
		requests.push({ method: 'POST', path, body: { partNumbers: partNumbers.slice(i, i + PART_URLS_PER_CALL) } });
	}
	return requests;
}

/** POST /api/v1/files/uploads/{id}/complete (CompleteUploadRequest): attach as the task's new version. */
export function completeUploadRequest(
	uploadId: string,
	input: { taskId: string; parts: Array<{ partNumber: number; etag: string }> },
): ApiRequest {
	return {
		method: 'POST',
		path: `/api/v1/files/uploads/${idSegment(uploadId, 'Upload ID')}/complete`,
		body: {
			// Each ETag exactly as the PUT returned it, quotes included.
			parts: [...input.parts].sort((a, b) => a.partNumber - b.partNumber).map(({ partNumber, etag }) => ({ partNumber, etag })),
			taskId: required(input.taskId, 'Task ID'),
		},
	};
}

/** POST /api/v1/files/uploads/{id}/abort — frees the parts of an upload that failed. */
export function abortUploadRequest(uploadId: string): ApiRequest {
	return { method: 'POST', path: `/api/v1/files/uploads/${idSegment(uploadId, 'Upload ID')}/abort` };
}

/** The ETag response header of a part's PUT, whatever its case, or null. */
export function etagFromHeaders(headers: Record<string, unknown> | undefined): string | null {
	if (!headers) return null;
	for (const [name, value] of Object.entries(headers)) {
		if (name.toLowerCase() !== 'etag') continue;
		const etag = Array.isArray(value) ? value[0] : value;
		return typeof etag === 'string' && etag.length > 0 ? etag : null;
	}
	return null;
}

// ─── Errors ──────────────────────────────────────────────────────────────────

/**
 * A refused call's message: the API's own `error` (ErrorEnvelope), and its
 * machine-readable `reason` or `code` as the description when it sends one.
 */
export function apiErrorFromResponse(statusCode: number, body: unknown): { message: string; description?: string } {
	const envelope = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null;
	const error = envelope && typeof envelope.error === 'string' && envelope.error.trim() ? envelope.error.trim() : null;
	const marker = envelope ? [envelope.reason, envelope.code].find((v): v is string => typeof v === 'string' && v.length > 0) : undefined;
	const message = error ?? `Timeliner answered ${statusCode} with no error message`;
	return marker ? { message, description: `Timeliner ${statusCode} — ${marker}` } : { message };
}
