// SPDX-License-Identifier: AGPL-3.0-or-later

import type {Client, Message} from 'discord.js';
import {DiscordAPIError, MessageType, RESTJSONErrorCodes} from 'discord.js';
import {describe, expect, it, vi} from 'vitest';
import {FluxerCache} from '../src/fluxer/cache.ts';
import {FluxerApiError, FluxerRest} from '../src/fluxer/rest.ts';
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
	// Test seam: the real client with sending replaced.
	const fluxer = Object.assign(
		new FluxerRest(
			{api: 'https://api.fluxer.test', gateway: '', media: 'https://media.test', webapp: 'https://fluxer.test'},
			'bot-token',
		),
		{sendMessage},
	);
	const discordSend = vi.fn(async (_options: unknown) => ({id: '6001'}));
	const discordEdit = vi.fn(async (_id: string, _options: unknown) => undefined);
	const discordDelete = vi.fn(async (_id: string) => undefined);
	const discordChannel = {isSendable: () => true, send: discordSend, messages: {edit: discordEdit, delete: discordDelete}};
	const discord = {
		user: {id: '800'},
		channels: {cache: new Map(), fetch: async () => discordChannel},
	} as unknown as Client;
	const relay = new Relay({
		store,
		fluxer,
		fluxerCache: cache,
		discord,
		limits: {discordMaxUploadBytes: 1024, fluxerMaxUploadBytes: 1024},
	});
	return {store, relay, sendMessage, discordSend, discordEdit, discordDelete};
}

function fluxerMessage(fields: Record<string, unknown>) {
	return {
		id: '70',
		channel_id: '1001',
		author: {id: '31', username: 'ada', global_name: 'Ada', bot: false},
		type: 0,
		content: 'hello',
		...fields,
	};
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
		embeds: [],
		reference: null,
		...fields,
	} as unknown as Message;
}

describe('relay', () => {
	it('posts Discord messages into Fluxer as the bot with the sender name in the text', async () => {
		const {store, relay, sendMessage} = setup();
		relay.onDiscordCreate(discordMessage({}));
		await relay.drain();
		expect(sendMessage).toHaveBeenCalledWith(
			'1001',
			{
				content: '**Ada**: hi @Bob',
				allowed_mentions: {parse: [], replied_user: false},
			},
			[],
		);
		expect(store.pairsForDiscordMessage('5001')).toEqual([
			{fluxerMessageId: '42', discordMessageId: '5001', origin: 'discord'},
		]);
	});

	function discordReply(store: Store) {
		const [bridge] = store.listBridges('100');
		store.addPair(bridge!.id, {fluxerMessageId: '30', discordMessageId: '4000', origin: 'fluxer'});
		const referenced = discordMessage({
			id: '4000',
			content: 'original',
			cleanContent: 'original',
			author: {id: '9', displayName: 'Bob'},
		});
		return discordMessage({
			id: '5002',
			type: MessageType.Reply,
			content: 'agreed',
			reference: {messageId: '4000'},
			fetchReference: async () => referenced,
		});
	}

	it('turns a Discord reply into a real reply to the Fluxer side of the replied-to message', async () => {
		const {store, relay, sendMessage} = setup();
		relay.onDiscordCreate(discordReply(store));
		await relay.drain();
		expect(sendMessage).toHaveBeenCalledWith(
			'1001',
			{
				content: '**Ada**: agreed',
				allowed_mentions: {parse: [], replied_user: false},
				message_reference: {message_id: '30', channel_id: '1001'},
			},
			[],
		);
	});

	it('quotes the replied-to message when it is gone on Fluxer', async () => {
		const {store, relay, sendMessage} = setup();
		sendMessage.mockRejectedValueOnce(new FluxerApiError(400, 'UNKNOWN_MESSAGE', 'Unknown message'));
		relay.onDiscordCreate(discordReply(store));
		await relay.drain();
		expect(sendMessage).toHaveBeenLastCalledWith(
			'1001',
			{content: '> ↪ **Bob**: original\n**Ada**: agreed', allowed_mentions: {parse: [], replied_user: false}},
			[],
		);
		expect(store.pairsForDiscordMessage('5002')).toEqual([
			{fluxerMessageId: '42', discordMessageId: '5002', origin: 'discord'},
		]);
	});

	it('does not echo its own copies back', async () => {
		const {relay, sendMessage} = setup();
		relay.onDiscordCreate(discordMessage({author: {id: '800', bot: true}}));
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

	it('posts Fluxer messages into Discord as the bot with the sender name in the text', async () => {
		const {store, relay, discordSend} = setup();
		relay.onFluxerDispatch('MESSAGE_CREATE', fluxerMessage({}));
		await relay.drain();
		expect(discordSend).toHaveBeenCalledWith({
			content: '**Ada**: hello',
			files: [],
			allowedMentions: {parse: [], repliedUser: false},
		});
		expect(store.pairsForFluxerMessage('70')).toEqual([
			{fluxerMessageId: '70', discordMessageId: '6001', origin: 'fluxer'},
		]);
	});

	function fluxerReply(store: Store) {
		const [bridge] = store.listBridges('100');
		store.addPair(bridge!.id, {fluxerMessageId: '60', discordMessageId: '4100', origin: 'discord'});
		return fluxerMessage({
			id: '71',
			type: 19,
			content: 'agreed',
			referenced_message: fluxerMessage({id: '60', content: 'original'}),
		});
	}

	it('turns a Fluxer reply into a real reply to the Discord side of the replied-to message', async () => {
		const {store, relay, discordSend} = setup();
		relay.onFluxerDispatch('MESSAGE_CREATE', fluxerReply(store));
		await relay.drain();
		expect(discordSend).toHaveBeenCalledWith({
			content: '**Ada**: agreed',
			files: [],
			allowedMentions: {parse: [], repliedUser: false},
			reply: {messageReference: '4100', failIfNotExists: true},
		});
	});

	it('quotes the replied-to message when it is gone on Discord', async () => {
		const {store, relay, discordSend} = setup();
		const gone = Object.assign(Object.create(DiscordAPIError.prototype), {code: RESTJSONErrorCodes.UnknownMessage});
		discordSend.mockRejectedValueOnce(gone);
		relay.onFluxerDispatch('MESSAGE_CREATE', fluxerReply(store));
		await relay.drain();
		expect(discordSend).toHaveBeenLastCalledWith({
			content: '> ↪ **Ada**: original\n**Ada**: agreed',
			files: [],
			allowedMentions: {parse: [], repliedUser: false},
		});
	});

	it('sends a lone Tenor GIF link to Fluxer as the GIF file', async () => {
		const {relay, sendMessage} = setup();
		const download = vi.fn(async (_url: string) => new Response(new Blob([new Uint8Array(3)], {type: 'image/gif'})));
		vi.stubGlobal('fetch', download);
		try {
			relay.onDiscordCreate(
				discordMessage({
					content: 'https://tenor.com/view/cat-dance-gif-123',
					embeds: [
						{
							data: {
								type: 'gifv',
								url: 'https://tenor.com/view/cat-dance-gif-123',
								thumbnail: {url: 'https://media.tenor.com/abcAAAAe/cat-dance.png'},
								video: {url: 'https://media.tenor.com/abcAAAPo/cat-dance.mp4'},
							},
						},
					],
				}),
			);
			await relay.drain();
		} finally {
			vi.unstubAllGlobals();
		}
		expect(download.mock.calls.map(([url]) => url)).toEqual(['https://media.tenor.com/abcAAAAC/cat-dance.gif']);
		expect(sendMessage).toHaveBeenCalledWith(
			'1001',
			{content: '**Ada**: ', allowed_mentions: {parse: [], replied_user: false}},
			[expect.objectContaining({name: 'cat-dance.gif'})],
		);
	});

	it('downloads Fluxer attachments with the bot token and uploads them to Discord', async () => {
		const {relay, discordSend} = setup();
		const download = vi.fn(
			async (_url: string, _init?: RequestInit) => new Response(new Blob([new Uint8Array(4)], {type: 'image/png'})),
		);
		vi.stubGlobal('fetch', download);
		try {
			relay.onFluxerDispatch(
				'MESSAGE_CREATE',
				fluxerMessage({
					content: '',
					attachments: [
						{id: '1', filename: 'cat.png', size: 4, url: 'https://api.fluxer.test/channels/1001/attachments/1/cat.png'},
					],
				}),
			);
			await relay.drain();
		} finally {
			vi.unstubAllGlobals();
		}
		expect(download.mock.calls[0]?.[1]).toEqual({headers: {Authorization: 'Bot bot-token'}});
		expect(discordSend).toHaveBeenCalledWith(
			expect.objectContaining({files: [expect.objectContaining({name: 'cat.png'})]}),
		);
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
