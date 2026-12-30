// SPDX-License-Identifier: AGPL-3.0-or-later

import {z} from 'zod';

const optional = z
	.string()
	.trim()
	.transform((value) => value || undefined)
	.optional();
const url = z
	.string()
	.trim()
	.url()
	.transform((value) => value.replace(/\/+$/, ''));
const bytes = z.coerce.number().int().positive();

const EnvSchema = z.object({
	PUBLIC_URL: url.describe('Where people reach the web console, for example https://bridge.example.org'),
	PORT: z.coerce.number().int().default(8080),
	DATA_DIR: z.string().default('./data'),
	SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),

	FLUXER_URL: url.describe('Base URL of the Fluxer instance, for example https://fluxer.example.org'),
	FLUXER_BOT_TOKEN: z.string().min(1),
	FLUXER_CLIENT_SECRET: optional,
	FLUXER_SCIM_TOKEN: optional,

	DISCORD_BOT_TOKEN: z.string().min(1),
	DISCORD_CLIENT_ID: z.string().min(1),
	DISCORD_CLIENT_SECRET: z.string().min(1),

	SAML_ENTRY_POINT: optional,
	SAML_IDP_CERT: optional,
	SAML_ENTITY_ID: optional,
	SAML_LABEL: z.string().default('Single sign-on'),

	DISCORD_MAX_UPLOAD_BYTES: bytes.default(10 * 1024 * 1024),
	FLUXER_MAX_UPLOAD_BYTES: bytes.default(25 * 1024 * 1024),
	MESSAGE_MAP_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
});

export interface SamlConfig {
	readonly entryPoint: string;
	readonly idpCert: string;
	readonly entityId: string;
	readonly label: string;
}

export interface Config {
	readonly publicUrl: string;
	readonly port: number;
	readonly dataDir: string;
	readonly sessionSecret: string;
	readonly secureCookies: boolean;
	readonly fluxer: {
		readonly url: string;
		readonly botToken: string;
		/** The application ID is the part of the bot token before the first dot. */
		readonly applicationId: string;
		readonly clientSecret: string | undefined;
		readonly scimToken: string | undefined;
		readonly maxUploadBytes: number;
	};
	readonly discord: {
		readonly botToken: string;
		readonly clientId: string;
		readonly clientSecret: string;
		readonly maxUploadBytes: number;
	};
	readonly saml: SamlConfig | undefined;
	readonly messageMapRetentionDays: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const parsed = EnvSchema.safeParse(env);
	if (!parsed.success) {
		const problems = parsed.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`).join('\n');
		throw new Error(`Invalid configuration:\n${problems}`);
	}
	const e = parsed.data;
	const applicationId = e.FLUXER_BOT_TOKEN.split('.')[0];
	if (!applicationId || !/^\d+$/.test(applicationId)) {
		throw new Error('FLUXER_BOT_TOKEN must have the form <application_id>.<secret>');
	}
	const samlFields = [e.SAML_ENTRY_POINT, e.SAML_IDP_CERT];
	if (samlFields.some(Boolean) && !samlFields.every(Boolean)) {
		throw new Error('SAML needs both SAML_ENTRY_POINT and SAML_IDP_CERT');
	}
	if (!e.FLUXER_CLIENT_SECRET && !e.SAML_ENTRY_POINT) {
		throw new Error('Configure at least one way to sign in: FLUXER_CLIENT_SECRET, or SAML_ENTRY_POINT and SAML_IDP_CERT');
	}
	if (e.SAML_ENTRY_POINT && !e.FLUXER_SCIM_TOKEN) {
		throw new Error('SAML sign-in needs FLUXER_SCIM_TOKEN to find the Fluxer account of the person signing in');
	}
	return {
		publicUrl: e.PUBLIC_URL,
		port: e.PORT,
		dataDir: e.DATA_DIR,
		sessionSecret: e.SESSION_SECRET,
		secureCookies: e.PUBLIC_URL.startsWith('https://'),
		fluxer: {
			url: e.FLUXER_URL,
			botToken: e.FLUXER_BOT_TOKEN,
			applicationId,
			clientSecret: e.FLUXER_CLIENT_SECRET,
			scimToken: e.FLUXER_SCIM_TOKEN,
			maxUploadBytes: e.FLUXER_MAX_UPLOAD_BYTES,
		},
		discord: {
			botToken: e.DISCORD_BOT_TOKEN,
			clientId: e.DISCORD_CLIENT_ID,
			clientSecret: e.DISCORD_CLIENT_SECRET,
			maxUploadBytes: e.DISCORD_MAX_UPLOAD_BYTES,
		},
		saml:
			e.SAML_ENTRY_POINT && e.SAML_IDP_CERT
				? {
						entryPoint: e.SAML_ENTRY_POINT,
						idpCert: e.SAML_IDP_CERT.replace(/\\n/g, '\n'),
						entityId: e.SAML_ENTITY_ID ?? e.PUBLIC_URL,
						label: e.SAML_LABEL,
					}
				: undefined,
		messageMapRetentionDays: e.MESSAGE_MAP_RETENTION_DAYS,
	};
}
