// SPDX-License-Identifier: AGPL-3.0-or-later

import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {beforeEach, describe, expect, it, type Mock, vi} from 'vitest';
import type {Access} from '../src/access.ts';
import {AutoBridge, normalizeChannelName} from '../src/autobridge.ts';
import {channelPermissions, FluxerCache, Permission} from '../src/fluxer/cache.ts';
import {type GuildLink, Store} from '../src/store.ts';

const BOT = '42';

interface Channel {
	id: string;
	name: string;
	category: string | null;
	missing: Array<string>;
}

interface TestEnv {
	readonly store: Store;
	readonly autoBridge: AutoBridge;
	readonly relay: {prepare: Mock<() => Promise<undefined>>; teardown: Mock<() => Promise<undefined>>};
	readonly link: GuildLink;
}

function setup(fluxerChannels: Array<Channel>, discordChannels: Array<Channel>): TestEnv {
	const store = new Store(':memory:');
	const cache = new FluxerCache();
	cache.handle('READY', {user: {id: BOT, username: 'bridge'}});
	cache.handle('GUILD_CREATE', {
		id: '100',
		properties: {id: '100', name: 'Guild', owner_id: '1', icon: null},
		roles: [{id: '100', name: '@everyone', permissions: '0', position: 0}],
		channels: [],
	});
	const access = {
		fluxerChannels: vi.fn(async () => fluxerChannels),
		discordChannels: vi.fn(() => discordChannels),
	} as unknown as Access;
	const relay = {
		prepare: vi.fn(async () => undefined),
		teardown: vi.fn(async () => undefined),
	};
	const autoBridge = new AutoBridge({store, fluxerCache: cache, access, relay});
	const link = store.createLink({fluxerGuildId: '100', discordGuildId: '900', discordGuildName: 'D', createdBy: '7'});
	return {store, autoBridge, relay, link};
}

const channel = (id: string, name: string, missing: Array<string> = []): Channel => ({id, name, category: null, missing});

describe('normalizeChannelName', () => {
	it('ignores case and separator style', () => {
		expect(normalizeChannelName('Mil Comm Main')).toBe(normalizeChannelName('mil-comm-main'));
		expect(normalizeChannelName('mil_comm__main')).toBe('mil-comm-main');
		expect(normalizeChannelName('  战报发布  ')).toBe('战报发布');
		expect(normalizeChannelName('--')).toBe('');
	});
});

describe('channelPermissions', () => {
	const guild = {
		id: '100',
		name: 'Guild',
		owner_id: '1',
		roles: [
			{id: '100', name: '@everyone', permissions: Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES, position: 0},
			{id: 'role', name: 'Bridge', permissions: Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES, position: 1},
		],
		channels: [],
	};
	const member = {roles: ['role']};
	const baseChannel = {id: 'c', type: 0, name: 'general', permission_overwrites: []};

	it('keeps guild permissions without overwrites', () => {
		const granted = channelPermissions(guild, BOT, member, baseChannel);
		expect(granted & Permission.SEND_MESSAGES).not.toBe(0n);
	});

	it('applies an @everyone deny from the channel', () => {
		const granted = channelPermissions(guild, BOT, member, {
			...baseChannel,
			permission_overwrites: [{id: '100', type: 0, allow: 0n, deny: Permission.SEND_MESSAGES}],
		});
		expect(granted & Permission.SEND_MESSAGES).toBe(0n);
		expect(granted & Permission.VIEW_CHANNEL).not.toBe(0n);
	});

	it('lets an allow on one of the member roles beat a deny on another', () => {
		const withRoles = {...guild, roles: [...guild.roles, {id: 'extra', name: 'Extra', permissions: 0n, position: 2}]};
		const granted = channelPermissions(withRoles, BOT, {roles: ['role', 'extra']}, {
			...baseChannel,
			permission_overwrites: [
				{id: '100', type: 0, allow: 0n, deny: Permission.SEND_MESSAGES},
				{id: 'role', type: 0, allow: 0n, deny: Permission.SEND_MESSAGES},
				{id: 'extra', type: 0, allow: Permission.SEND_MESSAGES, deny: 0n},
			],
		});
		expect(granted & Permission.SEND_MESSAGES).not.toBe(0n);
	});

	it('applies a member overwrite after role overwrites', () => {
		const granted = channelPermissions(guild, BOT, member, {
			...baseChannel,
			permission_overwrites: [{id: BOT, type: 1, allow: Permission.SEND_MESSAGES, deny: 0n}],
		});
		expect(granted & Permission.SEND_MESSAGES).not.toBe(0n);
		const denied = channelPermissions(guild, BOT, member, {
			...baseChannel,
			permission_overwrites: [{id: BOT, type: 1, allow: 0n, deny: Permission.SEND_MESSAGES}],
		});
		expect(denied & Permission.SEND_MESSAGES).toBe(0n);
	});

	it('ignores overwrites for administrators', () => {
		const admin = {...guild, roles: [...guild.roles, {id: 'admin', name: 'Admin', permissions: Permission.ADMINISTRATOR, position: 3}]};
		const granted = channelPermissions(admin, BOT, {roles: ['admin']}, {
			...baseChannel,
			permission_overwrites: [{id: '100', type: 0, allow: 0n, deny: Permission.SEND_MESSAGES}],
		});
		expect(granted & Permission.SEND_MESSAGES).not.toBe(0n);
	});
});

describe('Store', () => {
	it('adds auto_bridge to a database created before auto-bridging', () => {
		const dir = mkdtempSync(join(tmpdir(), 'bridge-store-'));
		const path = join(dir, 'bridge.sqlite');
		const db = new DatabaseSync(path);
		db.exec(
			`CREATE TABLE guild_links (id INTEGER PRIMARY KEY, fluxer_guild_id TEXT NOT NULL, discord_guild_id TEXT NOT NULL,
			discord_guild_name TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
			UNIQUE (fluxer_guild_id, discord_guild_id))`,
		);
		db.exec(
			`INSERT INTO guild_links (fluxer_guild_id, discord_guild_id, discord_guild_name, created_by, created_at)
			VALUES ('100', '900', 'D', '1', 1)`,
		);
		db.close();
		const store = new Store(path);
		expect(store.listLinks('100')[0]).toMatchObject({fluxerGuildId: '100', autoBridge: false});
		expect(store.setLinkAutoBridge(1, true)?.autoBridge).toBe(true);
		store.close();
		rmSync(dir, {recursive: true, force: true});
	});
});

describe('AutoBridge', () => {
	let env: TestEnv;
	beforeEach(() => {
		env = setup([channel('1001', 'general'), channel('1002', 'Mil Comm Main')], [channel('9001', 'general'), channel('9002', 'mil-comm-main')]);
	});

	it('bridges same-name channels and leaves them alone on the next sync', async () => {
		env.store.setLinkAutoBridge(env.link.id, true);
		const link = env.store.getLink(env.link.id);
		if (!link) throw new Error('link missing');
		expect(await env.autoBridge.syncLink(link)).toBe(2);
		const bridges = env.store.listBridges('100');
		expect(bridges.map((bridge) => [bridge.fluxerChannelId, bridge.discordChannelId])).toEqual([
			['1001', '9001'],
			['1002', '9002'],
		]);
		expect(bridges[0]).toMatchObject({direction: 'both', relayBots: false, createdBy: '7'});
		expect(env.relay.prepare).toHaveBeenCalledTimes(2);
		expect(await env.autoBridge.syncLink(link)).toBe(0);
		expect(env.store.listBridges('100')).toHaveLength(2);
	});

	it('does nothing while auto-bridging is off', async () => {
		expect(await env.autoBridge.syncLink(env.link)).toBe(0);
		expect(env.store.listBridges('100')).toEqual([]);
	});

	it('skips names that are ambiguous on either side', async () => {
		env = setup(
			[channel('1001', 'general'), channel('1003', 'General'), channel('1002', 'news')],
			[channel('9001', 'general'), channel('9002', 'news'), channel('9003', 'NEWS')],
		);
		env.store.setLinkAutoBridge(env.link.id, true);
		const link = env.store.getLink(env.link.id);
		if (!link) throw new Error('link missing');
		expect(await env.autoBridge.syncLink(link)).toBe(0);
		expect(env.store.listBridges('100')).toEqual([]);
	});

	it('skips channels where either bot lacks permissions', async () => {
		env = setup(
			[channel('1001', 'general', ['Send Messages']), channel('1002', 'news')],
			[channel('9001', 'general'), channel('9002', 'news', ['Manage Webhooks'])],
		);
		env.store.setLinkAutoBridge(env.link.id, true);
		const link = env.store.getLink(env.link.id);
		if (!link) throw new Error('link missing');
		expect(await env.autoBridge.syncLink(link)).toBe(0);
		expect(env.store.listBridges('100')).toEqual([]);
	});

	it('skips channels that are already bridged', async () => {
		env.store.createBridge({
			linkId: env.link.id,
			fluxerChannelId: '1001',
			discordChannelId: '9999',
			direction: 'to_discord',
			relayBots: false,
			createdBy: '7',
		});
		env.store.setLinkAutoBridge(env.link.id, true);
		const link = env.store.getLink(env.link.id);
		if (!link) throw new Error('link missing');
		expect(await env.autoBridge.syncLink(link)).toBe(1);
		expect(env.store.listBridges('100').map((bridge) => bridge.fluxerChannelId)).toEqual(['1001', '1002']);
	});

	it('drops an auto-bridge whose webhook cannot be created', async () => {
		env.relay.prepare.mockRejectedValueOnce(new Error('needs Manage Webhooks'));
		env.store.setLinkAutoBridge(env.link.id, true);
		const link = env.store.getLink(env.link.id);
		if (!link) throw new Error('link missing');
		expect(await env.autoBridge.syncLink(link)).toBe(1);
		expect(env.store.listBridges('100').map((bridge) => bridge.fluxerChannelId)).toEqual(['1002']);
		expect(env.relay.teardown).toHaveBeenCalledOnce();
	});

	it('syncs links when a Fluxer channel event arrives', async () => {
		env.store.setLinkAutoBridge(env.link.id, true);
		env.autoBridge.onFluxerDispatch('CHANNEL_CREATE', {id: '1005', guild_id: '100', type: 0, name: 'new'});
		await env.autoBridge.syncGuild('100');
		expect(env.store.listBridges('100')).toHaveLength(2);
	});
});
