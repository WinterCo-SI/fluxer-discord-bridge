// SPDX-License-Identifier: AGPL-3.0-or-later

import type {Client, Message} from 'discord.js';
import {MessageType} from 'discord.js';
import {describe, expect, it, vi} from 'vitest';
import {FluxerCache} from '../src/fluxer/cache.ts';
import type {FluxerRest} from '../src/fluxer/rest.ts';
import {Relay} from '../src/relay/relay.ts';
import {Store} from '../src/store.ts';

const FLUXER_BOT = '555';

function setup() {
	const store = new Store(':memory:');
	const link = store.createLink({fluxerGuildId: '100', discordGuildId: '900', discordGuildName: 'D', createdBy: '1'});
	const bridge = store.createBridge({
		linkId: link.id,
		fluxerChannelId: '1001',
		discordChannelId: '9001',
		direction: 'both',
		relayBots: false,
		createdBy: '1',
	});
	store.setDiscordWebhook(bridge.id, {id: '7000', token: 'hook-token'});
	const cache = new FluxerCache();
	cache.handle('READY', {user: {id: FLUXER_BOT, username: 'bridge', bot: true}});
	const sendMessage = vi.fn(async () => ({
		id: '42',
		channel_id: '1001',
		author: {id: FLUXER_BOT, username: 'Ada', bot: true},
		type: 0,
		content: '',
		mentions: [],
		users: [],
		attachments: [],
		stickers: [],
	}));
	// Test seam: only the Fluxer calls the relay makes.
	const fluxer = {
		sendMessage,
		endpoints: {api: '', gateway: '', media: 'https://media.test', webapp: 'https://fluxer.test'},
	} as unknown as FluxerRest;
	const discord = {user: {id: '800'}, channels: {cache: new Map()}} as unknown as Client;
	const relay = new Relay({
		store,
		fluxer,
		fluxerCache: cache,
		discord,
		limits: {discordMaxUploadBytes: 1024, fluxerMaxUploadBytes: 1024},
	});
	return {store, relay, sendMessage};
}

// Test seam: the fields of a discord.js message the relay reads.
function discordMessage(fields: Record<string, unknown>): Message {
	return {
		id: '5001',
		channelId: '9001',
		webhookId: null,
		system: false,
		type: MessageType.Default,
		content: 'hi <@2>',
		author: {id: '1', bot: false, displayName: 'Ada', displayAvatarURL: () => 'https://cdn.discord.test/a.png'},
		member: null,
		guild: null,
		mentions: {members: null, users: new Map([['2', {displayName: 'Bob'}]])},
		stickers: new Map(),
		attachments: new Map(),
		reference: null,
		...fields,
	} as unknown as Message;
}

describe('relay', () => {
	it('posts Discord messages into Fluxer as the bot with the sender name and avatar', async () => {
		const {store, relay, sendMessage} = setup();
		relay.onDiscordCreate(discordMessage({}));
		await relay.drain();
		expect(sendMessage).toHaveBeenCalledWith(
			'1001',
			{
				content: 'hi @Bob',
				username: 'Ada',
				avatar_url: 'https://cdn.discord.test/a.png',
				allowed_mentions: {parse: []},
			},
			[],
		);
		expect(store.pairsForDiscordMessage('5001')).toEqual([
			{fluxerMessageId: '42', discordMessageId: '5001', origin: 'discord'},
		]);
	});

	it('does not echo its own copies back', async () => {
		const {relay, sendMessage} = setup();
		relay.onDiscordCreate(discordMessage({webhookId: '7000', author: {id: '7000', bot: true}}));
		relay.onFluxerDispatch('MESSAGE_CREATE', {
			id: '43',
			channel_id: '1001',
			author: {id: FLUXER_BOT, username: 'Ada', bot: true},
			type: 0,
			content: 'copy from Discord',
		});
		await relay.drain();
		expect(sendMessage).not.toHaveBeenCalled();
	});

	it('honours a one-way bridge', async () => {
		const {store, relay, sendMessage} = setup();
		const [bridge] = store.listBridges('100');
		store.updateBridge(bridge!.id, {direction: 'to_discord'});
		relay.onDiscordCreate(discordMessage({}));
		await relay.drain();
		expect(sendMessage).not.toHaveBeenCalled();
	});
});
