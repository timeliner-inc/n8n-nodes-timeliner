import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	Icon,
	INodeProperties,
} from 'n8n-workflow';

/**
 * A Timeliner workspace API key (`tlsk_…`), sent as a Bearer token. An admin
 * makes one in Timeliner under Settings → Integrations → API & webhooks.
 */
export class TimelinerApi implements ICredentialType {
	name = 'timelinerApi';

	displayName = 'Timeliner API';

	// One mark for both themes: it reads on light and dark backgrounds alike.
	icon: Icon = { light: 'file:../nodes/Timeliner/timeliner.svg', dark: 'file:../nodes/Timeliner/timeliner.svg' };

	documentationUrl = 'https://timeliner.io/docs/api';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'A workspace API key (starts with tlsk_). An admin makes one in Timeliner under Settings → Integrations → API & webhooks.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://timeliner.io',
			description: 'The Timeliner address the key belongs to. Leave it as https://timeliner.io unless Timeliner gave you another one.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	// GET /api/v1/api-key answers any valid key, whatever its scopes. An empty
	// base URL falls back to production and a trailing slash is dropped, the
	// same way the node builds its request URLs (requests.ts apiUrl).
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{ ($credentials.baseUrl || "https://timeliner.io").trim().replace(/\\/+$/, "") || "https://timeliner.io" }}',
			url: '/api/v1/api-key',
		},
	};
}
