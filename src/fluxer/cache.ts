// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	ChannelSchema,
	type FluxerChannel,
	type FluxerGuild,
	type FluxerMember,
	GuildCreateSchema,
	GuildDeleteSchema,
	ReadyUserSchema,
	RoleDeleteSchema,
	RoleEventSchema,
} from './schemas.ts';

export const Permission = {
	ADMINISTRATOR: 1n << 3n,
	MANAGE_GUILD: 1n << 5n,
	VIEW_CHANNEL: 1n << 10n,
	SEND_MESSAGES: 1n << 11n,
	ATTACH_FILES: 1n << 15n,
	READ_MESSAGE_HISTORY: 1n << 16n,
} as const;

/** Channel types a bridge can relay: text and announcement channels. */
export const FLUXER_TEXT_CHANNEL_TYPES = new Set([0, 5]);

/**
 * Guild-level permissions of a member: @everyone plus every role they hold.
 * The owner and ADMINISTRATOR get every bit.
 */
export function guildPermissions(guild: FluxerGuild, userId: string, member: FluxerMember): bigint {
	if (guild.owner_id === userId) return ~0n;
	const held = new Set([guild.id, ...member.roles]);
	let permissions = 0n;
	for (const role of guild.roles) {
		if (held.has(role.id)) permissions |= role.permissions;
	}
	return permissions & Permission.ADMINISTRATOR ? ~0n : permissions;
}

/**
 * Permissions in one channel: guild permissions with the channel's overwrites
 * applied in Fluxer's order (@everyone, the member's roles, the member).
 * Category overwrites are not inherited here; Fluxer copies them onto the
 * channel when they change.
 */
export function channelPermissions(guild: FluxerGuild, userId: string, member: FluxerMember, channel: FluxerChannel): bigint {
	const base = guildPermissions(guild, userId, member);
	if ((base & Permission.ADMINISTRATOR) !== 0n) return ~0n;
	let permissions = base;
	const overwrites = channel.permission_overwrites ?? [];
	const everyone = overwrites.find((overwrite) => overwrite.type === 0 && overwrite.id === guild.id);
	if (everyone) permissions = (permissions & ~everyone.deny) | everyone.allow;
	const held = new Set(member.roles);
	let allow = 0n;
	let deny = 0n;
	for (const overwrite of overwrites) {
		if (overwrite.type !== 0 || !held.has(overwrite.id)) continue;
		allow |= overwrite.allow;
		deny |= overwrite.deny;
	}
	permissions = (permissions & ~deny) | allow;
	const own = overwrites.find((overwrite) => overwrite.type === 1 && overwrite.id === userId);
	if (own) permissions = (permissions & ~own.deny) | own.allow;
	return permissions;
}

/** Keeps the guilds, roles and channels the bot sees, fed by gateway dispatches. */
export class FluxerCache {
	private readonly guilds = new Map<string, FluxerGuild>();
	private readonly channelGuild = new Map<string, string>();
	botUserId: string | undefined;

	handle(event: string, data: unknown): void {
		switch (event) {
			case 'READY':
				this.botUserId = ReadyUserSchema.parse(data).user.id;
				break;
			case 'GUILD_CREATE':
			case 'GUILD_SYNC':
			case 'GUILD_UPDATE': {
				const parsed = GuildCreateSchema.parse(data);
				if (!('owner_id' in parsed)) break;
				// Guild Update carries no channels or roles; keep the ones we have.
				const previous = this.guilds.get(parsed.id);
				const update = event === 'GUILD_UPDATE' && previous;
				const channels = update ? previous.channels : parsed.channels;
				const roles = update ? previous.roles : parsed.roles;
				this.setGuild({...parsed, channels, roles});
				break;
			}
			case 'GUILD_DELETE': {
				const {id, unavailable} = GuildDeleteSchema.parse(data);
				if (!unavailable) this.deleteGuild(id);
				break;
			}
			case 'GUILD_ROLE_CREATE':
			case 'GUILD_ROLE_UPDATE': {
				const {guild_id: guildId, role} = RoleEventSchema.parse(data);
				const guild = this.guilds.get(guildId);
				if (guild) this.setGuild({...guild, roles: [...guild.roles.filter((r) => r.id !== role.id), role]});
				break;
			}
			case 'GUILD_ROLE_DELETE': {
				const {guild_id: guildId, role_id: roleId} = RoleDeleteSchema.parse(data);
				const guild = this.guilds.get(guildId);
				if (guild) this.setGuild({...guild, roles: guild.roles.filter((r) => r.id !== roleId)});
				break;
			}
			case 'CHANNEL_CREATE':
			case 'CHANNEL_UPDATE': {
				const channel = ChannelSchema.parse(data);
				const guild = channel.guild_id ? this.guilds.get(channel.guild_id) : undefined;
				if (guild) {
					this.setGuild({...guild, channels: [...guild.channels.filter((c) => c.id !== channel.id), channel]});
				}
				break;
			}
			case 'CHANNEL_DELETE': {
				const channel = ChannelSchema.parse(data);
				const guild = channel.guild_id ? this.guilds.get(channel.guild_id) : undefined;
				if (guild) this.setGuild({...guild, channels: guild.channels.filter((c) => c.id !== channel.id)});
				this.channelGuild.delete(channel.id);
				break;
			}
		}
	}

	private setGuild(guild: FluxerGuild): void {
		this.guilds.set(guild.id, guild);
		for (const channel of guild.channels) this.channelGuild.set(channel.id, guild.id);
	}

	private deleteGuild(id: string): void {
		const guild = this.guilds.get(id);
		for (const channel of guild?.channels ?? []) this.channelGuild.delete(channel.id);
		this.guilds.delete(id);
	}

	getGuild(id: string): FluxerGuild | undefined {
		return this.guilds.get(id);
	}

	listGuilds(): Array<FluxerGuild> {
		return [...this.guilds.values()].sort((a, b) => a.name.localeCompare(b.name));
	}

	getChannel(id: string): FluxerChannel | undefined {
		const guildId = this.channelGuild.get(id);
		return guildId ? this.guilds.get(guildId)?.channels.find((channel) => channel.id === id) : undefined;
	}

	/** Text channels sorted by category and position, with the category name for grouping. */
	textChannels(guildId: string): Array<{channel: FluxerChannel; category: string | null}> {
		const guild = this.guilds.get(guildId);
		if (!guild) return [];
		const categories = new Map(guild.channels.filter((c) => c.type === 4).map((c) => [c.id, c]));
		const order = (channel: FluxerChannel) => {
			const category = channel.parent_id ? categories.get(channel.parent_id) : undefined;
			return [category?.position ?? -1, channel.position ?? 0] as const;
		};
		return guild.channels
			.filter((channel) => FLUXER_TEXT_CHANNEL_TYPES.has(channel.type))
			.sort((a, b) => {
				const [ac, ap] = order(a);
				const [bc, bp] = order(b);
				return ac - bc || ap - bp;
			})
			.map((channel) => ({
				channel,
				category: (channel.parent_id && categories.get(channel.parent_id)?.name) || null,
			}));
	}
}
