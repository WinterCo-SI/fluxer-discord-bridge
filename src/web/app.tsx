// SPDX-License-Identifier: AGPL-3.0-or-later

import {type Context, Hono} from 'hono';
import {secureHeaders} from 'hono/secure-headers';
import {z} from 'zod';
import type {Access} from '../access.ts';
import type {AutoBridge} from '../autobridge.ts';
import type {DiscordOAuth, FluxerOAuth, SamlLogin} from '../auth/providers.ts';
import type {Config} from '../config.ts';
import type {FluxerCache} from '../fluxer/cache.ts';
import type {FluxerRest} from '../fluxer/rest.ts';
import {errorMessage, log} from '../log.ts';
import type {Relay} from '../relay/relay.ts';
import type {Store} from '../store.ts';
import {randomToken, rotateSession, type SessionEnv, sessionMiddleware} from './session.ts';
import {
	type BridgeView,
	type ChannelOption,
	DiscordPickPage,
	GuildPage,
	GuildsPage,
	type LinkView,
	LoginPage,
	MessagePage,
	type Viewer,
} from './views.tsx';

/** How long a Discord sign-in counts as proof of managing the listed servers. */
const DISCORD_PROOF_TTL_MS = 15 * 60 * 1000;

export interface WebDeps {
	readonly config: Config;
	readonly store: Store;
	readonly fluxer: FluxerRest;
	readonly fluxerCache: FluxerCache;
	readonly access: Access;
	readonly relay: Pick<Relay, 'prepare' | 'teardown'>;
	readonly autoBridge: Pick<AutoBridge, 'syncLink'>;
	readonly fluxerOAuth: FluxerOAuth | undefined;
	readonly discordOAuth: DiscordOAuth;
	readonly saml: SamlLogin | undefined;
}

const NewBridgeForm = z.object({
	link_id: z.coerce.number().int(),
	fluxer_channel_id: z.string().regex(/^\d+$/),
	discord_channel_id: z.string().regex(/^\d+$/),
	direction: z.enum(['both', 'to_discord', 'to_fluxer']),
	relay_bots: z.literal('1').optional(),
});
const UpdateBridgeForm = z.object({
	direction: z.enum(['both', 'to_discord', 'to_fluxer']),
	enabled: z.literal('1').optional(),
	relay_bots: z.literal('1').optional(),
});
const LinkForm = z.object({discord_guild_id: z.string().regex(/^\d+$/)});
const AutoBridgeForm = z.object({auto_bridge: z.enum(['0', '1'])});
const SnowflakeParam = z.string().regex(/^\d+$/);

type Ctx = Context<SessionEnv>;

export function createWebApp(deps: WebDeps): Hono<SessionEnv> {
	const {config, store, fluxer, fluxerCache, access, relay, autoBridge} = deps;
	const app = new Hono<SessionEnv>();

	app.use(
		secureHeaders({
			contentSecurityPolicy: {
				defaultSrc: ["'self'"],
				imgSrc: ["'self'", 'https:', 'data:'],
				styleSrc: ["'unsafe-inline'"],
				scriptSrcAttr: ["'unsafe-inline'"],
				formAction: ["'self'"],
				frameAncestors: ["'none'"],
			},
		}),
	);
	app.use(sessionMiddleware(store, config.sessionSecret, config.secureCookies));

	const viewerOf = (c: Ctx): Viewer | undefined => {
		const {user, csrf} = c.get('session').data;
		return user ? {name: user.name, avatarUrl: user.avatarUrl, csrf} : undefined;
	};

	const flash = (c: Ctx, kind: 'ok' | 'error', text: string) => c.get('session').update({flash: {kind, text}});

	const fluxerIcon = (guild: {id: string; icon?: string | null}) =>
		guild.icon ? `${fluxer.endpoints.media}/icons/${guild.id}/${guild.icon}.png?size=128` : undefined;
	const discordIcon = (guild: {id: string; icon: string | null}) =>
		guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=128` : undefined;

	/** Reads a urlencoded form and rejects it unless the CSRF token matches. */
	const readForm = async (c: Ctx): Promise<Record<string, string> | undefined> => {
		const body = await c.req.parseBody();
		const fields: Record<string, string> = {};
		for (const [key, value] of Object.entries(body)) if (typeof value === 'string') fields[key] = value;
		return c.get('session').checkCsrf(fields._csrf) ? fields : undefined;
	};

	/** The signed-in user and the guild from the path, when that user may manage it. */
	const managedGuild = async (c: Ctx) => {
		const user = c.get('session').data.user;
		const guildId = SnowflakeParam.safeParse(c.req.param('guildId'));
		if (!user || !guildId.success) return undefined;
		const guild = fluxerCache.getGuild(guildId.data);
		if (!guild || !(await access.canManageFluxerGuild(guild.id, user.id))) return undefined;
		return {user, guild};
	};

	const denied = (c: Ctx) =>
		c.html(
			<MessagePage
				title="Not available"
				text="This community doesn't exist, the bridge bot isn't in it, or you don't have Manage Community there."
				viewer={viewerOf(c)}
				back="/guilds"
			/>,
			403,
		);

	const badForm = (c: Ctx, back: string) => {
		flash(c, 'error', 'The form was out of date. Please try again.');
		return c.redirect(back, 303);
	};

	// ----- sign in ---------------------------------------------------------

	app.get('/', (c) => {
		if (c.get('session').data.user) return c.redirect('/guilds');
		return c.html(<LoginPage fluxerEnabled={Boolean(deps.fluxerOAuth)} samlLabel={deps.saml?.label} />);
	});

	app.get('/auth/fluxer', (c) => {
		if (!deps.fluxerOAuth) return c.notFound();
		const state = randomToken();
		const verifier = randomToken(48);
		c.get('session').update({pending: {kind: 'fluxer', state, verifier}});
		return c.redirect(deps.fluxerOAuth.authorizeUrl(state, verifier));
	});

	app.get('/auth/fluxer/callback', async (c) => {
		const session = c.get('session');
		const pending = session.data.pending;
		const code = c.req.query('code');
		if (!deps.fluxerOAuth || pending?.kind !== 'fluxer' || !pending.verifier || pending.state !== c.req.query('state') || !code) {
			return c.html(<LoginPage fluxerEnabled={Boolean(deps.fluxerOAuth)} samlLabel={deps.saml?.label} error="Sign-in was cancelled or expired. Please try again." />, 400);
		}
		try {
			const user = await deps.fluxerOAuth.complete(code, pending.verifier);
			rotateSession(c, store, {csrf: '', user: {...user, via: 'fluxer'}});
			return c.redirect('/guilds', 303);
		} catch (error) {
			log.warn('Fluxer sign-in failed', {error: errorMessage(error)});
			return c.html(<LoginPage fluxerEnabled samlLabel={deps.saml?.label} error="Fluxer sign-in failed. Please try again." />, 400);
		}
	});

	app.get('/auth/saml', async (c) => {
		if (!deps.saml) return c.notFound();
		return c.redirect(await deps.saml.loginUrl());
	});

	app.get('/auth/saml/metadata', (c) => {
		if (!deps.saml) return c.notFound();
		return c.body(deps.saml.metadata(), 200, {'Content-Type': 'application/samlmetadata+xml'});
	});

	// The IdP posts here cross-site, so the session cookie isn't sent; the
	// request ID cache ties the response to a login we started.
	app.post('/auth/saml/acs', async (c) => {
		if (!deps.saml) return c.notFound();
		const body = await c.req.parseBody();
		const fields: Record<string, string> = {};
		for (const [key, value] of Object.entries(body)) if (typeof value === 'string') fields[key] = value;
		try {
			const user = await deps.saml.complete(fields);
			rotateSession(c, store, {csrf: '', user: {...user, via: 'saml'}});
			return c.redirect('/guilds', 303);
		} catch (error) {
			log.warn('SAML sign-in failed', {error: errorMessage(error)});
			return c.html(<LoginPage fluxerEnabled={Boolean(deps.fluxerOAuth)} samlLabel={deps.saml.label} error={errorMessage(error)} />, 400);
		}
	});

	app.post('/logout', async (c) => {
		if (await readForm(c)) {
			store.deleteSession(c.get('session').id);
			rotateSession(c, store, {csrf: ''});
		}
		return c.redirect('/', 303);
	});

	// Everything below needs a signed-in user.
	app.use('/guilds/*', async (c, next) => {
		if (!c.get('session').data.user) return c.redirect('/', 303);
		await next();
	});
	app.use('/guilds', async (c, next) => {
		if (!c.get('session').data.user) return c.redirect('/', 303);
		await next();
	});

	// ----- communities -----------------------------------------------------

	app.get('/guilds', async (c) => {
		const user = c.get('session').data.user;
		const viewer = viewerOf(c);
		if (!user || !viewer) return c.redirect('/');
		const guilds = await access.manageableFluxerGuilds(user.id);
		return c.html(
			<GuildsPage
				viewer={viewer}
				fluxerInviteUrl={access.fluxerInviteUrl(config.fluxer.applicationId)}
				guilds={guilds.map((guild) => ({
					id: guild.id,
					name: guild.name,
					iconUrl: fluxerIcon(guild),
					bridgeCount: store.listBridges(guild.id).length,
				}))}
			/>,
		);
	});

	app.get('/guilds/:guildId', async (c) => {
		const managed = await managedGuild(c);
		const viewer = viewerOf(c);
		if (!managed || !viewer) return denied(c);
		const {guild} = managed;
		const bridges = store.listBridges(guild.id);
		const links = store.listLinks(guild.id);
		const fluxerBridged = new Set(bridges.map((bridge) => bridge.fluxerChannelId));
		const discordBridged = new Set(bridges.map((bridge) => bridge.discordChannelId));

		const fluxerChannels: Array<ChannelOption> = (await access.fluxerChannels(guild.id)).map((channel) => ({
			id: channel.id,
			name: channel.name,
			category: channel.category,
			unavailable: fluxerBridged.has(channel.id)
				? 'already bridged'
				: channel.missing.length > 0
					? `bot needs ${channel.missing.join(', ')}`
					: undefined,
		}));
		const linkViews: Array<LinkView> = links.map((link) => {
			const discordGuild = access.discordGuild(link.discordGuildId);
			return {
				id: link.id,
				name: discordGuild?.name ?? link.discordGuildName,
				iconUrl: discordGuild ? (discordGuild.iconURL({size: 128, extension: 'png'}) ?? undefined) : undefined,
				botPresent: Boolean(discordGuild),
				autoBridge: link.autoBridge,
				inviteUrl: access.discordInviteUrl(config.discord.clientId, link.discordGuildId),
				discordChannels: access.discordChannels(link.discordGuildId).map((channel) => ({
					id: channel.id,
					name: channel.name,
					category: channel.category,
					unavailable: discordBridged.has(channel.id)
						? 'already bridged'
						: channel.missing.length > 0
							? `bot needs ${channel.missing.join(', ')}`
							: undefined,
				})),
			};
		});
		const bridgeViews: Array<BridgeView> = bridges.map((bridge) => {
			const discordGuild = access.discordGuild(bridge.discordGuildId);
			return {
				id: bridge.id,
				fluxerChannel: fluxerCache.getChannel(bridge.fluxerChannelId)?.name ?? `deleted channel ${bridge.fluxerChannelId}`,
				discordServer: discordGuild?.name ?? links.find((link) => link.id === bridge.linkId)?.discordGuildName ?? '?',
				discordChannel:
					discordGuild?.channels.cache.get(bridge.discordChannelId)?.name ?? `deleted channel ${bridge.discordChannelId}`,
				direction: bridge.direction,
				enabled: bridge.enabled,
				relayBots: bridge.relayBots,
				lastError: bridge.lastError,
				lastErrorAt: bridge.lastErrorAt,
				relayedCount: bridge.relayedCount,
			};
		});
		return c.html(
			<GuildPage
				viewer={viewer}
				flash={c.get('session').takeFlash()}
				guild={{id: guild.id, name: guild.name, iconUrl: fluxerIcon(guild)}}
				links={linkViews}
				bridges={bridgeViews}
				fluxerChannels={fluxerChannels}
				fluxerBotMissing={await access.fluxerBotMissing(guild.id)}
			/>,
		);
	});

	// ----- Discord servers -------------------------------------------------

	app.get('/guilds/:guildId/discord', async (c) => {
		const managed = await managedGuild(c);
		const viewer = viewerOf(c);
		if (!managed || !viewer) return denied(c);
		const session = c.get('session');
		const proof = session.data.discord;
		if (!proof || Date.now() - proof.at > DISCORD_PROOF_TTL_MS || c.req.query('refresh')) {
			const state = randomToken();
			session.update({pending: {kind: 'discord', state, fluxerGuildId: managed.guild.id}});
			return c.redirect(deps.discordOAuth.authorizeUrl(state));
		}
		const linked = new Set(store.listLinks(managed.guild.id).map((link) => link.discordGuildId));
		return c.html(
			<DiscordPickPage
				viewer={viewer}
				guild={{id: managed.guild.id, name: managed.guild.name}}
				discordName={proof.name}
				servers={proof.guilds.map((server) => ({
					id: server.id,
					name: server.name,
					iconUrl: discordIcon(server),
					botPresent: Boolean(access.discordGuild(server.id)),
					linked: linked.has(server.id),
					inviteUrl: access.discordInviteUrl(config.discord.clientId, server.id),
				}))}
			/>,
		);
	});

	app.get('/auth/discord/callback', async (c) => {
		const session = c.get('session');
		const pending = session.data.pending;
		const code = c.req.query('code');
		if (!session.data.user) return c.redirect('/', 303);
		if (pending?.kind !== 'discord' || pending.state !== c.req.query('state') || !pending.fluxerGuildId) {
			return c.redirect('/guilds', 303);
		}
		const back = `/guilds/${pending.fluxerGuildId}`;
		session.update({pending: undefined});
		if (!code) {
			flash(c, 'error', 'Discord sign-in was cancelled.');
			return c.redirect(back, 303);
		}
		try {
			const identity = await deps.discordOAuth.complete(code);
			session.update({discord: {...identity, at: Date.now()}});
			return c.redirect(`${back}/discord`, 303);
		} catch (error) {
			log.warn('Discord sign-in failed', {error: errorMessage(error)});
			flash(c, 'error', 'Discord sign-in failed. Please try again.');
			return c.redirect(back, 303);
		}
	});

	app.post('/guilds/:guildId/links', async (c) => {
		const managed = await managedGuild(c);
		if (!managed) return denied(c);
		const back = `/guilds/${managed.guild.id}`;
		const parsed = LinkForm.safeParse(await readForm(c));
		if (!parsed.success) return badForm(c, back);
		const proof = c.get('session').data.discord;
		const server = proof?.guilds.find((g) => g.id === parsed.data.discord_guild_id);
		if (!proof || Date.now() - proof.at > DISCORD_PROOF_TTL_MS || !server) {
			flash(c, 'error', 'Sign in with Discord again to confirm you manage that server.');
			return c.redirect(back, 303);
		}
		const discordGuild = access.discordGuild(server.id);
		if (!discordGuild) {
			flash(c, 'error', `Add the bridge bot to ${server.name} first.`);
			return c.redirect(`${back}/discord`, 303);
		}
		store.createLink({
			fluxerGuildId: managed.guild.id,
			discordGuildId: server.id,
			discordGuildName: discordGuild.name,
			createdBy: managed.user.id,
		});
		log.info('Linked Discord server', {fluxer_guild: managed.guild.id, discord_guild: server.id, by: managed.user.id});
		flash(c, 'ok', `Linked ${discordGuild.name}. Now create a bridge between two channels.`);
		return c.redirect(back, 303);
	});

	app.post('/guilds/:guildId/links/:linkId/auto', async (c) => {
		const managed = await managedGuild(c);
		if (!managed) return denied(c);
		const back = `/guilds/${managed.guild.id}`;
		const parsed = AutoBridgeForm.safeParse(await readForm(c));
		if (!parsed.success) return badForm(c, back);
		const link = store.getLink(Number(c.req.param('linkId')));
		if (!link || link.fluxerGuildId !== managed.guild.id) return badForm(c, back);
		const enabled = parsed.data.auto_bridge === '1';
		const updated = store.setLinkAutoBridge(link.id, enabled);
		if (!enabled || !updated) {
			flash(c, 'ok', 'Auto-bridge is off. Existing bridges are kept.');
			return c.redirect(back, 303);
		}
		let created = 0;
		try {
			created = await autoBridge.syncLink(updated);
		} catch (error) {
			log.warn('Auto-bridge sync failed', {link: link.id, error: errorMessage(error)});
		}
		log.info('Toggled auto-bridge', {link: link.id, enabled, created, by: managed.user.id});
		flash(
			c,
			'ok',
			created > 0
				? `Auto-bridge is on. Bridged ${created} same-name channel${created === 1 ? '' : 's'}.`
				: 'Auto-bridge is on. No same-name channels to bridge right now.',
		);
		return c.redirect(back, 303);
	});

	app.post('/guilds/:guildId/links/:linkId/delete', async (c) => {
		const managed = await managedGuild(c);
		if (!managed) return denied(c);
		const back = `/guilds/${managed.guild.id}`;
		if (!(await readForm(c))) return badForm(c, back);
		const link = store.getLink(Number(c.req.param('linkId')));
		if (!link || link.fluxerGuildId !== managed.guild.id) return badForm(c, back);
		for (const bridge of store.listBridges(managed.guild.id).filter((b) => b.linkId === link.id)) {
			await relay.teardown(bridge);
		}
		store.deleteLink(link.id);
		log.info('Unlinked Discord server', {fluxer_guild: managed.guild.id, discord_guild: link.discordGuildId, by: managed.user.id});
		flash(c, 'ok', `Unlinked ${link.discordGuildName}.`);
		return c.redirect(back, 303);
	});

	// ----- bridges ---------------------------------------------------------

	app.post('/guilds/:guildId/bridges', async (c) => {
		const managed = await managedGuild(c);
		if (!managed) return denied(c);
		const back = `/guilds/${managed.guild.id}`;
		const parsed = NewBridgeForm.safeParse(await readForm(c));
		if (!parsed.success) {
			flash(c, 'error', 'Pick a Fluxer channel, a Discord channel and a direction.');
			return c.redirect(back, 303);
		}
		const form = parsed.data;
		const link = store.getLink(form.link_id);
		if (!link || link.fluxerGuildId !== managed.guild.id) return badForm(c, back);
		const fluxerChannel = (await access.fluxerChannels(managed.guild.id)).find((channel) => channel.id === form.fluxer_channel_id);
		const discordChannel = access.discordChannels(link.discordGuildId).find((channel) => channel.id === form.discord_channel_id);
		if (!fluxerChannel || !discordChannel) {
			flash(c, 'error', 'One of those channels no longer exists.');
			return c.redirect(back, 303);
		}
		if (fluxerChannel.missing.length > 0) {
			flash(c, 'error', `The Fluxer bot needs ${fluxerChannel.missing.join(', ')} in #${fluxerChannel.name}.`);
			return c.redirect(back, 303);
		}
		if (discordChannel.missing.length > 0) {
			flash(c, 'error', `The Discord bot needs ${discordChannel.missing.join(', ')} in #${discordChannel.name}.`);
			return c.redirect(back, 303);
		}
		if (store.bridgeForFluxerChannel(fluxerChannel.id) || store.bridgeForDiscordChannel(discordChannel.id)) {
			flash(c, 'error', 'One of those channels is already bridged. Each channel can be in one bridge.');
			return c.redirect(back, 303);
		}
		const bridge = store.createBridge({
			linkId: link.id,
			fluxerChannelId: fluxerChannel.id,
			discordChannelId: discordChannel.id,
			direction: form.direction,
			relayBots: form.relay_bots === '1',
			createdBy: managed.user.id,
		});
		try {
			await relay.prepare(bridge);
		} catch (error) {
			const created = store.getBridge(bridge.id);
			if (created) await relay.teardown(created);
			store.deleteBridge(bridge.id);
			flash(c, 'error', `Couldn't set up the bridge: ${errorMessage(error)}`);
			return c.redirect(back, 303);
		}
		log.info('Created bridge', {bridge: bridge.id, fluxer_channel: bridge.fluxerChannelId, discord_channel: bridge.discordChannelId, by: managed.user.id});
		flash(c, 'ok', `Bridged #${fluxerChannel.name} with #${discordChannel.name}. New messages are relayed from now on.`);
		return c.redirect(back, 303);
	});

	const bridgeOf = (managed: {guild: {id: string}}, idParam: string | undefined) => {
		const bridge = store.getBridge(Number(idParam));
		return bridge && bridge.fluxerGuildId === managed.guild.id ? bridge : undefined;
	};

	app.post('/guilds/:guildId/bridges/:bridgeId', async (c) => {
		const managed = await managedGuild(c);
		if (!managed) return denied(c);
		const back = `/guilds/${managed.guild.id}`;
		const parsed = UpdateBridgeForm.safeParse(await readForm(c));
		const bridge = bridgeOf(managed, c.req.param('bridgeId'));
		if (!parsed.success || !bridge) return badForm(c, back);
		const enabled = parsed.data.enabled === '1';
		store.updateBridge(bridge.id, {direction: parsed.data.direction, enabled, relayBots: parsed.data.relay_bots === '1'});
		if (enabled) store.recordError(bridge.id, null);
		flash(c, 'ok', 'Bridge saved.');
		return c.redirect(back, 303);
	});

	app.post('/guilds/:guildId/bridges/:bridgeId/delete', async (c) => {
		const managed = await managedGuild(c);
		if (!managed) return denied(c);
		const back = `/guilds/${managed.guild.id}`;
		const bridge = bridgeOf(managed, c.req.param('bridgeId'));
		if (!(await readForm(c)) || !bridge) return badForm(c, back);
		await relay.teardown(bridge);
		store.deleteBridge(bridge.id);
		log.info('Removed bridge', {bridge: bridge.id, by: managed.user.id});
		flash(c, 'ok', 'Bridge removed.');
		return c.redirect(back, 303);
	});

	app.get('/healthz', (c) => c.json({ok: true}));

	app.onError((error, c) => {
		log.error('Request failed', {path: c.req.path, error: errorMessage(error)});
		return c.html(<MessagePage title="Something went wrong" text="The request failed. Please try again." viewer={viewerOf(c)} />, 500);
	});

	return app;
}
