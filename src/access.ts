// SPDX-License-Identifier: AGPL-3.0-or-later

import {ChannelType, type Client, type Guild, PermissionFlagsBits} from 'discord.js';
import {type FluxerCache, channelPermissions, guildPermissions, Permission} from './fluxer/cache.ts';
import {FluxerApiError, type FluxerRest} from './fluxer/rest.ts';
import type {FluxerGuild, FluxerMember} from './fluxer/schemas.ts';

const MEMBER_TTL_MS = 30_000;

/** The Discord bot posts copies itself. */
const DISCORD_BOT_PERMISSIONS =
	PermissionFlagsBits.ViewChannel |
	PermissionFlagsBits.ReadMessageHistory |
	PermissionFlagsBits.SendMessages |
	PermissionFlagsBits.AttachFiles;

/** The Fluxer bot posts copies itself. */
const FLUXER_BOT_PERMISSIONS: ReadonlyArray<[bigint, string]> = [
	[Permission.VIEW_CHANNEL, 'View Channel'],
	[Permission.SEND_MESSAGES, 'Send Messages'],
	[Permission.ATTACH_FILES, 'Attach Files'],
	[Permission.READ_MESSAGE_HISTORY, 'Read Message History'],
];

/** Who may configure what, checked fresh against Fluxer and Discord on each request (with a short member cache). */
export class Access {
	private readonly members = new Map<string, {member: FluxerMember | null; at: number}>();
	private readonly fluxer: FluxerRest;
	private readonly cache: FluxerCache;
	private readonly discord: Client;

	constructor(fluxer: FluxerRest, cache: FluxerCache, discord: Client) {
		this.fluxer = fluxer;
		this.cache = cache;
		this.discord = discord;
	}

	private async member(guildId: string, userId: string): Promise<FluxerMember | null> {
		const key = `${guildId}:${userId}`;
		const cached = this.members.get(key);
		if (cached && Date.now() - cached.at < MEMBER_TTL_MS) return cached.member;
		let member: FluxerMember | null;
		try {
			member = await this.fluxer.getMember(guildId, userId);
		} catch (error) {
			if (!(error instanceof FluxerApiError) || error.status !== 404) throw error;
			member = null;
		}
		this.members.set(key, {member, at: Date.now()});
		return member;
	}

	/** True when the user has Manage Community (or owns the guild / is administrator). */
	async canManageFluxerGuild(guildId: string, userId: string): Promise<boolean> {
		const guild = this.cache.getGuild(guildId);
		if (!guild) return false;
		const member = await this.member(guildId, userId);
		if (!member) return false;
		return (guildPermissions(guild, userId, member) & Permission.MANAGE_GUILD) !== 0n;
	}

	/** Fluxer communities with the bot in them that the user can configure. */
	async manageableFluxerGuilds(userId: string): Promise<Array<FluxerGuild>> {
		const guilds = this.cache.listGuilds();
		const allowed = await Promise.all(guilds.map((guild) => this.canManageFluxerGuild(guild.id, userId)));
		return guilds.filter((_, index) => allowed[index]);
	}

	/** Community-level permissions the Fluxer bot lacks for relaying (channel overrides aside). */
	async fluxerBotMissing(guildId: string): Promise<Array<string>> {
		const guild = this.cache.getGuild(guildId);
		const botId = this.cache.botUserId;
		const member = guild && botId ? await this.member(guildId, botId) : null;
		const granted = guild && botId && member ? guildPermissions(guild, botId, member) : 0n;
		return FLUXER_BOT_PERMISSIONS.filter(([bit]) => (granted & bit) === 0n).map(([, name]) => name);
	}

	/** Fluxer text channels with what the bot is missing in each, channel overwrites included. */
	async fluxerChannels(
		guildId: string,
	): Promise<Array<{id: string; name: string; category: string | null; missing: Array<string>}>> {
		const guild = this.cache.getGuild(guildId);
		if (!guild) return [];
		const botId = this.cache.botUserId;
		const member = botId ? await this.member(guildId, botId) : null;
		return this.cache.textChannels(guildId).map(({channel, category}) => {
			const granted = botId && member ? channelPermissions(guild, botId, member, channel) : 0n;
			const missing = FLUXER_BOT_PERMISSIONS.filter(([bit]) => (granted & bit) === 0n).map(([, name]) => name);
			return {id: channel.id, name: channel.name ?? channel.id, category, missing};
		});
	}

	discordGuild(guildId: string): Guild | undefined {
		return this.discord.guilds.cache.get(guildId);
	}

	/** Discord text channels with what the bot is missing in each. */
	discordChannels(guildId: string): Array<{id: string; name: string; category: string | null; missing: Array<string>}> {
		const guild = this.discordGuild(guildId);
		const me = guild?.members.me;
		if (!guild || !me) return [];
		return [...guild.channels.cache.values()]
			.filter((channel) => channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement)
			.sort((a, b) => {
				const categoryOrder = (a.parent?.rawPosition ?? -1) - (b.parent?.rawPosition ?? -1);
				return categoryOrder || a.rawPosition - b.rawPosition;
			})
			.map((channel) => {
				const permissions = channel.permissionsFor(me);
				const missing: Array<string> = [];
				if (!permissions.has(PermissionFlagsBits.ViewChannel)) missing.push('View Channel');
				if (!permissions.has(PermissionFlagsBits.ReadMessageHistory)) missing.push('Read Message History');
				if (!permissions.has(PermissionFlagsBits.SendMessages)) missing.push('Send Messages');
				if (!permissions.has(PermissionFlagsBits.AttachFiles)) missing.push('Attach Files');
				return {id: channel.id, name: channel.name, category: channel.parent?.name ?? null, missing};
			});
	}

	discordInviteUrl(clientId: string, guildId?: string): string {
		const url = new URL('https://discord.com/oauth2/authorize');
		url.searchParams.set('client_id', clientId);
		url.searchParams.set('scope', 'bot');
		url.searchParams.set('permissions', DISCORD_BOT_PERMISSIONS.toString());
		if (guildId) {
			url.searchParams.set('guild_id', guildId);
			url.searchParams.set('disable_guild_select', 'true');
		}
		return url.toString();
	}

	fluxerInviteUrl(applicationId: string): string {
		const url = new URL(`${this.fluxer.endpoints.webapp}/oauth2/authorize`);
		url.searchParams.set('client_id', applicationId);
		url.searchParams.set('scope', 'bot');
		url.searchParams.set(
			'permissions',
			FLUXER_BOT_PERMISSIONS.reduce((bits, [bit]) => bits | bit, 0n).toString(),
		);
		return url.toString();
	}
}
