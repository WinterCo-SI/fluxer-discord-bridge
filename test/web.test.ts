// SPDX-License-Identifier: AGPL-3.0-or-later

import type {Hono} from 'hono';
import {beforeEach, describe, expect, it, type Mock, vi} from 'vitest';
import type {Access} from '../src/access.ts';
import type {DiscordOAuth} from '../src/auth/providers.ts';
import {loadConfig} from '../src/config.ts';
import {FluxerCache} from '../src/fluxer/cache.ts';
import type {FluxerRest} from '../src/fluxer/rest.ts';
import {Store} from '../src/store.ts';
import {createWebApp} from '../src/web/app.tsx';
import type {SessionEnv} from '../src/web/session.ts';

const MANAGER = '10';
const OUTSIDER = '11';
const CSRF = 'csrf-token-for-tests';

const config = loadConfig({
	PUBLIC_URL: 'https://bridge.test',
	SESSION_SECRET: 'x'.repeat(40),
	FLUXER_URL: 'https://fluxer.test',
	FLUXER_BOT_TOKEN: '555.secret',
	FLUXER_CLIENT_SECRET: 'fluxer-secret',
	DISCORD_BOT_TOKEN: 'discord-token',
	DISCORD_CLIENT_ID: '777',
	DISCORD_CLIENT_SECRET: 'discord-secret',
});

interface TestEnv {
	readonly store: Store;
	readonly app: Hono<SessionEnv>;
	readonly relay: {
		prepare: Mock<() => Promise<undefined>>;
		teardown: Mock<() => Promise<undefined>>;
	};
	readonly autoBridge: {syncLink: Mock<(link: unknown) => Promise<number>>};
}

function setup(): TestEnv {
	const store = new Store(':memory:');
	const cache = new FluxerCache();
	// Fluxer sends a guild ready object, with the guild record under `properties`.
	for (const id of ['100', '200']) {
		cache.handle('GUILD_CREATE', {
			id,
			properties: {id, name: `Guild ${id}`, owner_id: '1', icon: null},
			roles: [{id, name: '@everyone', permissions: '0', position: 0}],
			channels: [{id: `${id}1`, type: 0, name: 'general', guild_id: id}],
		});
	}
	const discordGuild = {
		id: '900',
		name: 'Discord Server',
		iconURL: () => null,
		channels: {cache: new Map([['9001', {name: 'general'}]])},
	};
	// Test seam: only the access checks the routes call, with the manager allowed in guild 100 alone.
	const access = {
		canManageFluxerGuild: async (guildId: string, userId: string) => guildId === '100' && userId === MANAGER,
		manageableFluxerGuilds: async (userId: string) => (userId === MANAGER ? [cache.getGuild('100')] : []),
		fluxerBotMissing: async () => [],
		fluxerChannels: async (guildId: string) =>
			guildId === '100'
				? [
						{id: '1001', name: 'general', category: null, missing: [] as Array<string>},
						{id: '1002', name: 'announcements', category: null, missing: ['Send Messages']},
					]
				: [],
		discordGuild: (id: string) => (id === '900' ? discordGuild : undefined),
		discordChannels: (id: string) =>
			id === '900' ? [{id: '9001', name: 'general', category: null, missing: [] as Array<string>}] : [],
		discordInviteUrl: () => 'https://discord.test/invite',
		fluxerInviteUrl: () => 'https://fluxer.test/invite',
	} as unknown as Access;
	const relay = {
		prepare: vi.fn(async () => undefined),
		teardown: vi.fn(async () => undefined),
	};
	const autoBridge = {syncLink: vi.fn(async () => 0)};
	const app = createWebApp({
		config,
		store,
		fluxer: {endpoints: {api: '', gateway: '', media: 'https://media.test', webapp: ''}} as unknown as FluxerRest,
		fluxerCache: cache,
		access,
		relay,
		autoBridge,
		fluxerOAuth: undefined,
		discordOAuth: {authorizeUrl: () => 'https://discord.test/oauth'} as unknown as DiscordOAuth,
		saml: undefined,
	});
	return {store, app, relay, autoBridge};
}

/** Starts a session, then fills it in directly in the store. */
async function signIn(env: TestEnv, userId: string, extra: Record<string, unknown> = {}): Promise<string> {
	const response = await env.app.request('/');
	const cookie = response.headers.get('set-cookie')?.split(';')[0];
	if (!cookie) throw new Error('no session cookie');
	const id = decodeURIComponent(cookie.split('=')[1] ?? '').split('.')[0] ?? '';
	env.store.putSession(
		id,
		JSON.stringify({csrf: CSRF, user: {id: userId, name: `user ${userId}`, via: 'fluxer'}, ...extra}),
		Date.now() + 60_000,
	);
	return cookie;
}

function post(env: TestEnv, cookie: string, path: string, fields: Record<string, string>) {
	return env.app.request(path, {
		method: 'POST',
		headers: {Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded'},
		body: new URLSearchParams(fields),
	});
}

describe('web console', () => {
	let env: TestEnv;
	beforeEach(() => {
		env = setup();
	});

	it('sends signed-out visitors to the sign-in page', async () => {
		const response = await env.app.request('/guilds/100');
		expect(response.status).toBe(303);
		expect(response.headers.get('location')).toBe('/');
	});

	it('shows a community only to people who can manage it', async () => {
		const manager = await signIn(env, MANAGER);
		expect((await env.app.request('/guilds/100', {headers: {Cookie: manager}})).status).toBe(200);
		expect((await env.app.request('/guilds/200', {headers: {Cookie: manager}})).status).toBe(403);
		const outsider = await signIn(env, OUTSIDER);
		expect((await env.app.request('/guilds/100', {headers: {Cookie: outsider}})).status).toBe(403);
	});

	it('links a Discord server only with a fresh Discord proof of managing it', async () => {
		const noProof = await signIn(env, MANAGER);
		await post(env, noProof, '/guilds/100/links', {_csrf: CSRF, discord_guild_id: '900'});
		expect(env.store.listLinks('100')).toEqual([]);

		const otherServer = await signIn(env, MANAGER, {
			discord: {userId: '5', name: 'me', guilds: [{id: '901', name: 'Other', icon: null}], at: Date.now()},
		});
		await post(env, otherServer, '/guilds/100/links', {_csrf: CSRF, discord_guild_id: '900'});
		expect(env.store.listLinks('100')).toEqual([]);

		const stale = await signIn(env, MANAGER, {
			discord: {userId: '5', name: 'me', guilds: [{id: '900', name: 'Discord Server', icon: null}], at: 0},
		});
		await post(env, stale, '/guilds/100/links', {_csrf: CSRF, discord_guild_id: '900'});
		expect(env.store.listLinks('100')).toEqual([]);

		const proven = await signIn(env, MANAGER, {
			discord: {userId: '5', name: 'me', guilds: [{id: '900', name: 'Discord Server', icon: null}], at: Date.now()},
		});
		await post(env, proven, '/guilds/100/links', {_csrf: CSRF, discord_guild_id: '900'});
		expect(env.store.listLinks('100').map((link) => link.discordGuildId)).toEqual(['900']);
	});

	it('creates bridges only with a valid CSRF token and channels of the right guilds', async () => {
		const link = env.store.createLink({fluxerGuildId: '100', discordGuildId: '900', discordGuildName: 'D', createdBy: MANAGER});
		const cookie = await signIn(env, MANAGER);
		const fields = {link_id: String(link.id), fluxer_channel_id: '1001', discord_channel_id: '9001', direction: 'both'};

		await post(env, cookie, '/guilds/100/bridges', {...fields, _csrf: 'wrong'});
		expect(env.store.listBridges('100')).toEqual([]);

		await post(env, cookie, '/guilds/100/bridges', {...fields, _csrf: CSRF, fluxer_channel_id: '2001'});
		expect(env.store.listBridges('100')).toEqual([]);

		const response = await post(env, cookie, '/guilds/100/bridges', {...fields, _csrf: CSRF});
		expect(response.status).toBe(303);
		const [bridge] = env.store.listBridges('100');
		expect(bridge).toMatchObject({fluxerChannelId: '1001', discordChannelId: '9001', direction: 'both'});
		expect(env.relay.prepare).toHaveBeenCalledOnce();

		await post(env, cookie, '/guilds/100/bridges', {...fields, _csrf: CSRF});
		expect(env.store.listBridges('100')).toHaveLength(1);
	});

	it('refuses a Fluxer channel where the bot lacks channel permissions', async () => {
		const link = env.store.createLink({fluxerGuildId: '100', discordGuildId: '900', discordGuildName: 'D', createdBy: MANAGER});
		const cookie = await signIn(env, MANAGER);
		const page = await (await env.app.request('/guilds/100', {headers: {Cookie: cookie}})).text();
		expect(page).toContain('bot needs Send Messages');
		await post(env, cookie, '/guilds/100/bridges', {
			_csrf: CSRF,
			link_id: String(link.id),
			fluxer_channel_id: '1002',
			discord_channel_id: '9001',
			direction: 'both',
		});
		expect(env.store.listBridges('100')).toEqual([]);
		expect(env.relay.prepare).not.toHaveBeenCalled();
		const after = await (await env.app.request('/guilds/100', {headers: {Cookie: cookie}})).text();
		expect(after).toContain('The Fluxer bot needs Send Messages in #announcements.');
	});

	it('toggles auto-bridging on a link and syncs it when turned on', async () => {
		const link = env.store.createLink({fluxerGuildId: '100', discordGuildId: '900', discordGuildName: 'D', createdBy: MANAGER});
		const cookie = await signIn(env, MANAGER);
		env.autoBridge.syncLink.mockResolvedValueOnce(2);
		const response = await post(env, cookie, `/guilds/100/links/${link.id}/auto`, {_csrf: CSRF, auto_bridge: '1'});
		expect(response.status).toBe(303);
		expect(env.store.getLink(link.id)?.autoBridge).toBe(true);
		expect(env.autoBridge.syncLink).toHaveBeenCalledOnce();
		expect(env.autoBridge.syncLink.mock.calls[0]?.[0]).toMatchObject({id: link.id, autoBridge: true});
		const page = await (await env.app.request('/guilds/100', {headers: {Cookie: cookie}})).text();
		expect(page).toContain('Auto-bridge: on');
		expect(page).toContain('Bridged 2 same-name channels.');

		await post(env, cookie, `/guilds/100/links/${link.id}/auto`, {_csrf: CSRF, auto_bridge: '0'});
		expect(env.store.getLink(link.id)?.autoBridge).toBe(false);
		expect(env.autoBridge.syncLink).toHaveBeenCalledOnce();
	});

	it('drops a bridge when its webhooks cannot be created', async () => {
		const link = env.store.createLink({fluxerGuildId: '100', discordGuildId: '900', discordGuildName: 'D', createdBy: MANAGER});
		env.relay.prepare.mockRejectedValueOnce(new Error('needs Manage Webhooks'));
		const cookie = await signIn(env, MANAGER);
		await post(env, cookie, '/guilds/100/bridges', {
			_csrf: CSRF,
			link_id: String(link.id),
			fluxer_channel_id: '1001',
			discord_channel_id: '9001',
			direction: 'both',
		});
		expect(env.store.listBridges('100')).toEqual([]);
		const page = await (await env.app.request('/guilds/100', {headers: {Cookie: cookie}})).text();
		expect(page).toContain('needs Manage Webhooks');
	});

	it('does not touch bridges of a community the person does not manage', async () => {
		const link = env.store.createLink({fluxerGuildId: '200', discordGuildId: '900', discordGuildName: 'D', createdBy: '1'});
		const bridge = env.store.createBridge({
			linkId: link.id,
			fluxerChannelId: '2001',
			discordChannelId: '9001',
			direction: 'both',
			relayBots: false,
			createdBy: '1',
		});
		const cookie = await signIn(env, MANAGER);
		await post(env, cookie, `/guilds/100/bridges/${bridge.id}/delete`, {_csrf: CSRF});
		await post(env, cookie, `/guilds/200/bridges/${bridge.id}/delete`, {_csrf: CSRF});
		expect(env.store.getBridge(bridge.id)).toBeDefined();
		expect(env.relay.teardown).not.toHaveBeenCalled();
	});
});
