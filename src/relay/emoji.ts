// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Custom emoji only resolve on the platform that hosts them, so the bridge
 * copies each one the first time it crosses and replaces its markup with the
 * copy's. Fluxer emoji become Discord application emoji, which belong to the
 * bot and work in any guild without using its slots. Discord emoji are
 * uploaded into the bridged Fluxer guild, where they resolve for the bot
 * without needing the "global expressions" perk.
 *
 * An emoji mirrored one way and sent back is mapped to its original instead
 * of being mirrored again. Failures leave `:name:` in the text, as before.
 */

import type { Client } from "discord.js";
import type { FluxerRest } from "../fluxer/rest.ts";
import { errorMessage, log } from "../log.ts";
import type { Store } from "../store.ts";

const EMOJI_MARKUP = /<a?:(\w{1,64}):(\d+)>/g;

/** Discord and Fluxer both require 2-32 characters of letters, digits and underscores. */
function mirrorName(name: string, sourceId: string): string {
	const base =
		name.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^_+|_+$/g, "") || "emoji";
	// The id suffix keeps names unique when two emoji share a name.
	return `${base.slice(0, 26)}_${sourceId.slice(-4)}`.padEnd(2, "_");
}

export class EmojiMirrors {
	private readonly store: Store;
	private readonly fluxer: FluxerRest;
	private readonly discord: Client;

	constructor(deps: { store: Store; fluxer: FluxerRest; discord: Client }) {
		this.store = deps.store;
		this.fluxer = deps.fluxer;
		this.discord = deps.discord;
	}

	/** Replaces Fluxer custom emoji markup with the Discord copy of each emoji. */
	async toDiscord(content: string): Promise<string> {
		return this.replace(content, async (name, id) => {
			const mirror = await this.fluxerEmoji(name, id);
			return mirror
				? `<${mirror.animated ? "a" : ""}:${mirror.name}:${mirror.targetId}>`
				: undefined;
		});
	}

	/** Replaces Discord custom emoji markup with the copy in the bridged Fluxer guild. */
	async toFluxer(content: string, fluxerGuildId: string): Promise<string> {
		return this.replace(content, async (name, id) => {
			const mirror = await this.discordEmoji(name, id, fluxerGuildId);
			return mirror
				? `<${mirror.animated ? "a" : ""}:${mirror.name}:${mirror.targetId}>`
				: undefined;
		});
	}

	private async replace(
		content: string,
		lookup: (name: string, id: string) => Promise<string | undefined>,
	): Promise<string> {
		const matches = [...content.matchAll(EMOJI_MARKUP)];
		if (matches.length === 0) return content;
		const replacements = await Promise.all(
			matches.map((match) => lookup(match[1] ?? "", match[2] ?? "")),
		);
		let result = "";
		let offset = 0;
		for (const [index, match] of matches.entries()) {
			const replacement = replacements[index] ?? `:${match[1]}:`;
			result += content.slice(offset, match.index) + replacement;
			offset = match.index + match[0].length;
		}
		return result + content.slice(offset);
	}

	private async fluxerEmoji(name: string, id: string) {
		// A Discord emoji mirrored from Fluxer earlier points back at its original.
		const original = this.store.emojiMirrorByTarget("discord", id);
		if (original) {
			this.store.saveEmojiMirror("discord", original);
			return { ...original, targetId: original.sourceId };
		}
		const known = this.store.emojiMirror("fluxer", id);
		if (known) {
			this.store.saveEmojiMirror("fluxer", known);
			return known;
		}
		try {
			const url = this.fluxer.emojiUrl(id);
			const response = await fetch(url, {
				headers: this.fluxer.downloadHeaders(url),
			});
			if (!response.ok) throw new Error(`download ${response.status}`);
			const image = await response.blob();
			const created = await this.discord.application?.emojis.create({
				attachment: Buffer.from(await image.arrayBuffer()),
				name: mirrorName(name, id),
			});
			if (!created) return undefined;
			const mirror = {
				sourceId: id,
				targetId: created.id,
				name: created.name,
				animated: created.animated ?? false,
			};
			this.store.saveEmojiMirror("fluxer", mirror);
			return mirror;
		} catch (error) {
			log.warn("Could not mirror Fluxer emoji to Discord", {
				emoji: id,
				error: errorMessage(error),
			});
			return undefined;
		}
	}

	private async discordEmoji(name: string, id: string, fluxerGuildId: string) {
		const original = this.store.emojiMirrorByTarget("fluxer", id);
		if (original) {
			this.store.saveEmojiMirror("fluxer", original);
			return { ...original, targetId: original.sourceId };
		}
		const known = this.store.emojiMirror("discord", id);
		if (known) {
			this.store.saveEmojiMirror("discord", known);
			return known;
		}
		try {
			const source = await this.discord.rest
				.get(`/emojis/${id}`)
				.catch(() => undefined);
			const animated = Boolean(
				(source as { animated?: boolean } | undefined)?.animated,
			);
			const cdn = `https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "webp"}?size=128&quality=lossless`;
			const response = await fetch(cdn);
			if (!response.ok) throw new Error(`download ${response.status}`);
			const image = await response.blob();
			const targetName = mirrorName(name, id);
			const targetId = await this.uploadToFluxer(
				fluxerGuildId,
				targetName,
				image,
			);
			const mirror = { sourceId: id, targetId, name: targetName, animated };
			this.store.saveEmojiMirror("discord", mirror);
			return mirror;
		} catch (error) {
			log.warn("Could not mirror Discord emoji to Fluxer", {
				emoji: id,
				error: errorMessage(error),
			});
			return undefined;
		}
	}

	/** Uploads, evicting the least recently used mirrored emoji when the guild's slots are full. */
	private async uploadToFluxer(
		guildId: string,
		name: string,
		image: Blob,
	): Promise<string> {
		try {
			return await this.fluxer.createGuildEmoji(guildId, name, image);
		} catch (error) {
			if (!(error instanceof Error) || !error.message.includes("MAX_EMOJIS"))
				throw error;
			const oldest = this.store.oldestEmojiMirrors("discord", 1)[0];
			if (!oldest) throw error;
			await this.fluxer.deleteGuildEmoji(guildId, oldest.targetId);
			this.store.deleteEmojiMirror("discord", oldest.sourceId);
			return this.fluxer.createGuildEmoji(guildId, name, image);
		}
	}
}
