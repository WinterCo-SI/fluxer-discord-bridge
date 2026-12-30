// SPDX-License-Identifier: AGPL-3.0-or-later

import type {Access} from './access.ts';
import type {FluxerCache} from './fluxer/cache.ts';
import {errorMessage, log} from './log.ts';
import type {Relay} from './relay/relay.ts';
import type {GuildLink, Store} from './store.ts';

/** Channel names compared without case, surrounding space, or the separator style (spaces, dashes, underscores). */
export function normalizeChannelName(name: string): string {
	return name
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[\s_-]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

interface Candidate {
	readonly id: string;
	readonly name: string;
}

function byName(channels: Array<Candidate>): Map<string, Array<Candidate>> {
	const groups = new Map<string, Array<Candidate>>();
	for (const channel of channels) {
		const key = normalizeChannelName(channel.name);
		if (!key) continue;
		groups.set(key, [...(groups.get(key) ?? []), channel]);
	}
	return groups;
}

/**
 * Creates bridges between channels that have the same name on both sides of a
 * link with auto-bridging on. A name is only bridged when each side has
 * exactly one unbridged channel with usable permissions for that name.
 */
export class AutoBridge {
	private readonly store: Store;
	private readonly cache: FluxerCache;
	private readonly access: Access;
	private readonly relay: Pick<Relay, 'prepare' | 'teardown'>;
	private chain: Promise<unknown> = Promise.resolve();

	constructor(deps: {store: Store; fluxerCache: FluxerCache; access: Access; relay: Pick<Relay, 'prepare' | 'teardown'>}) {
		this.store = deps.store;
		this.cache = deps.fluxerCache;
		this.access = deps.access;
		this.relay = deps.relay;
	}

	/** Serializes syncs so two channel events can't create the same bridge twice. */
	private run<T>(task: () => Promise<T>): Promise<T> {
		const next = this.chain.then(task, task);
		this.chain = next.catch(() => undefined);
		return next;
	}

	/** Syncs one link when auto-bridging is on for it; resolves to the number of bridges created. */
	syncLink(link: GuildLink): Promise<number> {
		return this.run(() => this.syncLinkNow(link));
	}

	/** Syncs every auto-bridged link of a Fluxer community. */
	syncGuild(fluxerGuildId: string): Promise<number> {
		return this.run(async () => {
			let created = 0;
			for (const link of this.store.listLinks(fluxerGuildId)) {
				if (link.autoBridge) created += await this.syncLinkNow(link);
			}
			return created;
		});
	}

	/** Syncs every auto-bridged link of a Discord server. */
	syncDiscordGuild(discordGuildId: string): Promise<number> {
		return this.run(async () => {
			let created = 0;
			for (const link of this.store.listLinksByDiscordGuild(discordGuildId)) {
				if (link.autoBridge) created += await this.syncLinkNow(link);
			}
			return created;
		});
	}

	/** Syncs every auto-bridged link, e.g. once Discord's cache is ready. */
	syncAll(): Promise<number> {
		return this.run(async () => {
			let created = 0;
			for (const link of this.store.listAutoLinks()) created += await this.syncLinkNow(link);
			return created;
		});
	}

	/** Runs a sync for the communities a Fluxer gateway dispatch touches. */
	onFluxerDispatch(event: string, data: unknown): void {
		if (event === 'CHANNEL_CREATE' || event === 'CHANNEL_UPDATE') {
			const guildId = (data as {guild_id?: unknown} | null)?.guild_id;
			if (typeof guildId === 'string') this.syncGuild(guildId).catch((error: unknown) => log.warn('Auto-bridge sync failed', {event, guild: guildId, error: errorMessage(error)}));
		} else if (event === 'GUILD_CREATE' || event === 'GUILD_SYNC') {
			const payload = data as {id?: unknown; properties?: {id?: unknown}} | null;
			const guildId = typeof payload?.id === 'string' ? payload.id : payload?.properties?.id;
			if (typeof guildId === 'string') this.syncGuild(guildId).catch((error: unknown) => log.warn('Auto-bridge sync failed', {event, guild: guildId, error: errorMessage(error)}));
		}
	}

	private async syncLinkNow(link: GuildLink): Promise<number> {
		if (!link.autoBridge || !this.cache.getGuild(link.fluxerGuildId)) return 0;
		const fluxerChannels = (await this.access.fluxerChannels(link.fluxerGuildId)).filter(
			(channel) => channel.missing.length === 0 && !this.store.bridgeForFluxerChannel(channel.id),
		);
		const discordChannels = this.access
			.discordChannels(link.discordGuildId)
			.filter((channel) => channel.missing.length === 0 && !this.store.bridgeForDiscordChannel(channel.id));
		const discordByName = byName(discordChannels);
		let created = 0;
		for (const [name, fluxerMatches] of byName(fluxerChannels)) {
			const discordMatches = discordByName.get(name);
			if (fluxerMatches.length !== 1 || discordMatches?.length !== 1) continue;
			const fluxerChannel = fluxerMatches[0] as Candidate;
			const discordChannel = discordMatches[0] as Candidate;
			if (this.store.bridgeForFluxerChannel(fluxerChannel.id) || this.store.bridgeForDiscordChannel(discordChannel.id)) continue;
			const bridge = this.store.createBridge({
				linkId: link.id,
				fluxerChannelId: fluxerChannel.id,
				discordChannelId: discordChannel.id,
				direction: 'both',
				relayBots: false,
				createdBy: link.createdBy,
			});
			try {
				await this.relay.prepare(bridge);
			} catch (error) {
				await this.relay.teardown(bridge);
				this.store.deleteBridge(bridge.id);
				log.warn('Could not set up auto-bridge', {
					fluxer_channel: fluxerChannel.id,
					discord_channel: discordChannel.id,
					error: errorMessage(error),
				});
				continue;
			}
			created += 1;
			log.info('Auto-bridged same-name channels', {
				bridge: bridge.id,
				fluxer_guild: link.fluxerGuildId,
				fluxer_channel: fluxerChannel.id,
				discord_channel: discordChannel.id,
			});
		}
		return created;
	}
}
