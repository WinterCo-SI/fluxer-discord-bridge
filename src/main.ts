// SPDX-License-Identifier: AGPL-3.0-or-later

import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {serve} from '@hono/node-server';
import {Client, Events, GatewayIntentBits, Partials} from 'discord.js';
import {Access} from './access.ts';
import {AutoBridge} from './autobridge.ts';
import {DiscordOAuth, FluxerOAuth, SamlLogin} from './auth/providers.ts';
import {loadConfig} from './config.ts';
import {FluxerCache} from './fluxer/cache.ts';
import {FluxerGateway} from './fluxer/gateway.ts';
import {discoverFluxer, FluxerRest} from './fluxer/rest.ts';
import {errorMessage, log} from './log.ts';
import {Relay} from './relay/relay.ts';
import {Store} from './store.ts';
import {createWebApp} from './web/app.tsx';

const config = loadConfig();
mkdirSync(config.dataDir, {recursive: true});
const store = new Store(join(config.dataDir, 'bridge.sqlite'));

const fluxer = new FluxerRest(await discoverFluxer(config.fluxer.url), config.fluxer.botToken);
const fluxerCache = new FluxerCache();

const discord = new Client({
	intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
	// Edits and deletes of messages sent before a restart arrive as partials.
	partials: [Partials.Message, Partials.Channel],
});

const relay = new Relay({
	store,
	fluxer,
	fluxerCache,
	discord,
	limits: {
		discordMaxUploadBytes: config.discord.maxUploadBytes,
		fluxerMaxUploadBytes: config.fluxer.maxUploadBytes,
	},
});

const access = new Access(fluxer, fluxerCache, discord);
const autoBridge = new AutoBridge({store, fluxerCache, access});
const syncDiscord = (guildId: string, event: string) => {
	autoBridge.syncDiscordGuild(guildId).catch((error: unknown) => log.warn('Auto-bridge sync failed', {event, guild: guildId, error: errorMessage(error)}));
};

const gateway = new FluxerGateway(fluxer.endpoints.gateway, config.fluxer.botToken, log);
gateway.on('dispatch', (event, data) => {
	try {
		fluxerCache.handle(event, data);
		relay.onFluxerDispatch(event, data);
		autoBridge.onFluxerDispatch(event, data);
	} catch (error) {
		log.warn('Could not handle Fluxer event', {event, error: errorMessage(error)});
	}
});

discord.on(Events.MessageCreate, (message) => relay.onDiscordCreate(message));
discord.on(Events.MessageUpdate, (previous, next) => relay.onDiscordUpdate(previous, next));
discord.on(Events.MessageDelete, (message) => relay.onDiscordDelete(message));
discord.on(Events.MessageBulkDelete, (messages, channel) => relay.onDiscordBulkDelete(channel.id, [...messages.keys()]));
discord.on(Events.ChannelCreate, (channel) => {
	if ('guild' in channel) syncDiscord(channel.guild.id, 'CHANNEL_CREATE');
});
discord.on(Events.ChannelUpdate, (_previous, channel) => {
	if ('guild' in channel) syncDiscord(channel.guild.id, 'CHANNEL_UPDATE');
});
discord.once(Events.ClientReady, (client) => {
	log.info('Discord ready', {user: client.user.tag});
	// Fluxer messages are relayed into Discord channels, so the Fluxer side starts once Discord can take them.
	gateway.connect();
	autoBridge.syncAll().catch((error: unknown) => log.warn('Auto-bridge sync failed', {event: 'CLIENT_READY', error: errorMessage(error)}));
});
discord.on(Events.Error, (error) => log.warn('Discord client error', {error: error.message}));
const app = createWebApp({
	config,
	store,
	fluxer,
	fluxerCache,
	access,
	autoBridge,
	fluxerOAuth: config.fluxer.clientSecret
		? new FluxerOAuth(fluxer, config.fluxer.applicationId, config.fluxer.clientSecret, config.publicUrl)
		: undefined,
	discordOAuth: new DiscordOAuth(config.discord.clientId, config.discord.clientSecret, config.publicUrl),
	saml:
		config.saml && config.fluxer.scimToken
			? new SamlLogin(config.saml, config.publicUrl, fluxer, config.fluxer.scimToken)
			: undefined,
});

await discord.login(config.discord.botToken);
const server = serve({fetch: app.fetch, port: config.port}, (info) => log.info('Web console listening', {port: info.port}));

const pruneTimer = setInterval(
	() => store.prunePairs(config.messageMapRetentionDays * 24 * 60 * 60 * 1000),
	60 * 60 * 1000,
);

async function shutdown(signal: string): Promise<void> {
	log.info('Shutting down', {signal});
	clearInterval(pruneTimer);
	server.close();
	gateway.close();
	await relay.drain();
	await discord.destroy();
	store.close();
	process.exit(0);
}
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
