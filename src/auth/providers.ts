// SPDX-License-Identifier: AGPL-3.0-or-later

import {createHash} from 'node:crypto';
import {type CacheProvider, SAML, ValidateInResponseTo} from '@node-saml/node-saml';
import {z} from 'zod';
import type {SamlConfig} from '../config.ts';
import type {FluxerRest} from '../fluxer/rest.ts';
import {OAuthTokenSchema, ScimListSchema, UserSchema} from '../fluxer/schemas.ts';

export interface SignedInUser {
	readonly id: string;
	readonly name: string;
	readonly avatarUrl?: string;
}

export function pkceChallenge(verifier: string): string {
	return createHash('sha256').update(verifier).digest('base64url');
}

async function postForm(url: string, fields: Record<string, string>): Promise<unknown> {
	const response = await fetch(url, {
		method: 'POST',
		headers: {'Content-Type': 'application/x-www-form-urlencoded'},
		body: new URLSearchParams(fields),
	});
	if (!response.ok) throw new Error(`Token exchange failed with ${response.status}: ${await response.text()}`);
	return response.json();
}

async function getJson(url: string, authorization: string): Promise<unknown> {
	const response = await fetch(url, {headers: {Authorization: authorization}});
	if (!response.ok) throw new Error(`GET ${url} failed with ${response.status}`);
	return response.json();
}

// ----- Fluxer OAuth2 -------------------------------------------------------

export class FluxerOAuth {
	private readonly rest: FluxerRest;
	private readonly clientId: string;
	private readonly clientSecret: string;
	private readonly redirectUri: string;

	constructor(rest: FluxerRest, clientId: string, clientSecret: string, publicUrl: string) {
		this.rest = rest;
		this.clientId = clientId;
		this.clientSecret = clientSecret;
		this.redirectUri = `${publicUrl}/auth/fluxer/callback`;
	}

	authorizeUrl(state: string, verifier: string): string {
		const url = new URL(`${this.rest.endpoints.webapp}/oauth2/authorize`);
		url.search = new URLSearchParams({
			client_id: this.clientId,
			redirect_uri: this.redirectUri,
			response_type: 'code',
			scope: 'identify',
			state,
			code_challenge: pkceChallenge(verifier),
			code_challenge_method: 'S256',
		}).toString();
		return url.toString();
	}

	async complete(code: string, verifier: string): Promise<SignedInUser> {
		const token = OAuthTokenSchema.parse(
			await postForm(`${this.rest.endpoints.api}/v1/oauth2/token`, {
				grant_type: 'authorization_code',
				code,
				redirect_uri: this.redirectUri,
				code_verifier: verifier,
				client_id: this.clientId,
				client_secret: this.clientSecret,
			}),
		);
		const user = UserSchema.parse(
			await getJson(`${this.rest.endpoints.api}/v1/oauth2/userinfo`, `Bearer ${token.access_token}`),
		);
		// The console only needed to know who this is; the token is not kept.
		await postForm(`${this.rest.endpoints.api}/v1/oauth2/token/revoke`, {
			token: token.access_token,
			client_id: this.clientId,
			client_secret: this.clientSecret,
		}).catch(() => undefined);
		return {
			id: user.id,
			name: user.global_name || user.username,
			avatarUrl: this.rest.avatarUrl(user, undefined, undefined),
		};
	}
}

// ----- Discord OAuth2 ------------------------------------------------------

const DISCORD_API = 'https://discord.com/api/v10';
const DISCORD_MANAGE_GUILD = 1n << 5n;
const DISCORD_ADMINISTRATOR = 1n << 3n;

const DiscordUserSchema = z.object({id: z.string(), username: z.string(), global_name: z.string().nullish()});
const DiscordGuildsSchema = z.array(
	z.object({
		id: z.string(),
		name: z.string(),
		icon: z.string().nullable(),
		owner: z.boolean().optional(),
		permissions: z.string(),
	}),
);

export interface DiscordIdentity {
	readonly userId: string;
	readonly name: string;
	/** Servers where the person has Manage Server or Administrator, or owns them. */
	readonly guilds: Array<{id: string; name: string; icon: string | null}>;
}

export class DiscordOAuth {
	private readonly clientId: string;
	private readonly clientSecret: string;
	private readonly redirectUri: string;

	constructor(clientId: string, clientSecret: string, publicUrl: string) {
		this.clientId = clientId;
		this.clientSecret = clientSecret;
		this.redirectUri = `${publicUrl}/auth/discord/callback`;
	}

	authorizeUrl(state: string): string {
		const url = new URL('https://discord.com/oauth2/authorize');
		url.search = new URLSearchParams({
			client_id: this.clientId,
			redirect_uri: this.redirectUri,
			response_type: 'code',
			scope: 'identify guilds',
			state,
			prompt: 'none',
		}).toString();
		return url.toString();
	}

	async complete(code: string): Promise<DiscordIdentity> {
		const token = OAuthTokenSchema.parse(
			await postForm(`${DISCORD_API}/oauth2/token`, {
				grant_type: 'authorization_code',
				code,
				redirect_uri: this.redirectUri,
				client_id: this.clientId,
				client_secret: this.clientSecret,
			}),
		);
		const authorization = `Bearer ${token.access_token}`;
		const user = DiscordUserSchema.parse(await getJson(`${DISCORD_API}/users/@me`, authorization));
		const guilds = DiscordGuildsSchema.parse(await getJson(`${DISCORD_API}/users/@me/guilds`, authorization));
		await postForm(`${DISCORD_API}/oauth2/token/revoke`, {
			token: token.access_token,
			client_id: this.clientId,
			client_secret: this.clientSecret,
		}).catch(() => undefined);
		return {
			userId: user.id,
			name: user.global_name || user.username,
			guilds: guilds
				.filter((guild) => {
					const permissions = BigInt(guild.permissions);
					return guild.owner || (permissions & (DISCORD_MANAGE_GUILD | DISCORD_ADMINISTRATOR)) !== 0n;
				})
				.map(({id, name, icon}) => ({id, name, icon})),
		};
	}
}

// ----- SAML ----------------------------------------------------------------

/** Request IDs of AuthnRequests in flight, so a response is accepted once and only for a request we sent. */
class MemoryCache implements CacheProvider {
	private readonly entries = new Map<string, {value: string; expires: number}>();

	async saveAsync(key: string, value: string): Promise<{value: string; createdAt: number} | null> {
		this.sweep();
		if (this.entries.has(key)) return null;
		this.entries.set(key, {value, expires: Date.now() + 10 * 60 * 1000});
		return {value, createdAt: Date.now()};
	}

	async getAsync(key: string): Promise<string | null> {
		const entry = this.entries.get(key);
		return entry && entry.expires > Date.now() ? entry.value : null;
	}

	async removeAsync(key: string | null): Promise<string | null> {
		if (key === null) return null;
		const entry = this.entries.get(key);
		this.entries.delete(key);
		return entry?.value ?? null;
	}

	private sweep(): void {
		const now = Date.now();
		for (const [key, entry] of this.entries) if (entry.expires <= now) this.entries.delete(key);
	}
}

export class SamlLogin {
	private readonly saml: SAML;
	private readonly rest: FluxerRest;
	private readonly scimToken: string;
	readonly label: string;

	constructor(config: SamlConfig, publicUrl: string, rest: FluxerRest, scimToken: string) {
		this.rest = rest;
		this.scimToken = scimToken;
		this.label = config.label;
		this.saml = new SAML({
			callbackUrl: `${publicUrl}/auth/saml/acs`,
			entryPoint: config.entryPoint,
			issuer: config.entityId,
			idpCert: config.idpCert,
			identifierFormat: null,
			wantAssertionsSigned: true,
			wantAuthnResponseSigned: true,
			validateInResponseTo: ValidateInResponseTo.always,
			requestIdExpirationPeriodMs: 10 * 60 * 1000,
			cacheProvider: new MemoryCache(),
			acceptedClockSkewMs: 60_000,
		});
	}

	loginUrl(): Promise<string> {
		return this.saml.getAuthorizeUrlAsync('', undefined, {});
	}

	metadata(): string {
		return this.saml.generateServiceProviderMetadata(null, null);
	}

	/**
	 * Validates the IdP response and finds the Fluxer account of that person.
	 * The SAML NameID is the SCIM userName the IdP provisioned into Fluxer, and
	 * the SCIM user ID is the Fluxer user ID.
	 */
	async complete(body: Record<string, string>): Promise<SignedInUser> {
		const {profile, loggedOut} = await this.saml.validatePostResponseAsync(body);
		if (loggedOut || !profile?.nameID) throw new Error('The sign-in response has no NameID');
		const nameId = profile.nameID;
		const filter = `userName eq "${nameId.replace(/["\\]/g, '\\$&')}"`;
		const url = new URL(`${this.rest.endpoints.api}/scim/v2/Users`);
		url.searchParams.set('filter', filter);
		const list = ScimListSchema.parse(await getJson(url.toString(), `Bearer ${this.scimToken}`));
		const account = list.Resources.find((resource) => resource.userName === nameId);
		if (!account || account.active === false) {
			throw new Error(
				'Your SSO account has no active Fluxer account yet. Sign in to Fluxer with SSO once, or wait for the next directory sync.',
			);
		}
		const user = await this.rest.request('GET', `/users/${account.id}`).then(
			(raw) => UserSchema.parse(raw),
			() => undefined,
		);
		return {
			id: account.id,
			name: user?.global_name || user?.username || nameId,
			avatarUrl: user ? this.rest.avatarUrl(user, undefined, undefined) : undefined,
		};
	}
}
