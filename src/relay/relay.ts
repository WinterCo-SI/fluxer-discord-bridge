// SPDX-License-Identifier: AGPL-3.0-or-later

import { setTimeout as sleep } from "node:timers/promises";
import {
	type Client,
	DiscordAPIError,
	type Message,
	MessageType,
	type PartialMessage,
	RESTJSONErrorCodes,
	type SendableChannels,
} from "discord.js";
import type { FluxerCache } from "../fluxer/cache.ts";
import {
	FluxerApiError,
	type FluxerRest,
	type OutgoingFile,
} from "../fluxer/rest.ts";
import {
	type FluxerMessage,
	MessageDeleteBulkSchema,
	MessageDeleteSchema,
	MessageSchema,
} from "../fluxer/schemas.ts";
import { errorMessage, log } from "../log.ts";
import type { Bridge, Store } from "../store.ts";
import { EmojiMirrors } from "./emoji.ts";
import {
	authorPrefix,
	convertMarkup,
	fileNameFromUrl,
	plainEmoji,
	gifMediaUrl,
	isLoneLink,
	replyQuote,
	type SourceEmbed,
	splitContent,
} from "./format.ts";

const DISCORD_CONTENT_LIMIT = 2000;
// Bot messages follow the guild's message length limit, which is at least 2,000.
const FLUXER_CONTENT_LIMIT = 2000;
// A link is often unfurled a moment after the message arrives, so a lone link with no embed yet is looked at again.
const UNFURL_WAIT_MS = 2000;

/** Where a reply points on the other side (`target`, for a real reply) and the quote used when it can't point there. */
interface ReplyTarget {
	readonly target?: string;
	readonly quote: string;
}

const FLUXER_RELAYED_TYPES = new Set([0, 19]);
const DISCORD_RELAYED_TYPES = new Set<MessageType>([
	MessageType.Default,
	MessageType.Reply,
]);

export interface RelayLimits {
	readonly discordMaxUploadBytes: number;
	readonly fluxerMaxUploadBytes: number;
}

interface SourceAttachment {
	readonly name: string;
	readonly url: string;
	readonly size: number;
	readonly description?: string | null;
	readonly headers?: Record<string, string>;
}

/** Downloads attachments that fit the target's limit; the rest become links. */
async function collectFiles(
	attachments: ReadonlyArray<SourceAttachment>,
	limit: number,
): Promise<{ files: Array<OutgoingFile>; links: Array<string> }> {
	const files: Array<OutgoingFile> = [];
	const links: Array<string> = [];
	let total = 0;
	for (const attachment of attachments) {
		if (total + attachment.size > limit) {
			links.push(attachment.url);
			continue;
		}
		try {
			const response = await fetch(attachment.url, {
				headers: attachment.headers,
			});
			if (!response.ok) throw new Error(`status ${response.status}`);
			const data = await response.blob();
			// Media found through an embed has no known size until it is downloaded.
			if (total + data.size > limit) {
				links.push(attachment.url);
				continue;
			}
			total += data.size;
			files.push({
				name: attachment.name,
				data,
				description: attachment.description ?? undefined,
			});
		} catch (error) {
			log.warn("Attachment download failed; sending a link", {
				url: attachment.url,
				error: errorMessage(error),
			});
			links.push(attachment.url);
		}
	}
	return { files, links };
}

function joinBody(...parts: Array<string | undefined>): string {
	return parts.filter((part) => part && part.length > 0).join("\n");
}

export class Relay {
	private readonly queues = new Map<string, Promise<void>>();
	private readonly store: Store;
	private readonly fluxer: FluxerRest;
	private readonly fluxerCache: FluxerCache;
	private readonly discord: Client;
	private readonly limits: RelayLimits;
	private readonly emoji: EmojiMirrors;

	constructor(deps: {
		store: Store;
		fluxer: FluxerRest;
		fluxerCache: FluxerCache;
		discord: Client;
		limits: RelayLimits;
	}) {
		this.store = deps.store;
		this.fluxer = deps.fluxer;
		this.fluxerCache = deps.fluxerCache;
		this.discord = deps.discord;
		this.limits = deps.limits;
		this.emoji = new EmojiMirrors({
			store: deps.store,
			fluxer: deps.fluxer,
			discord: deps.discord,
		});
	}

	/**
	 * Runs tasks of one source channel one after another, so copies keep the
	 * order of the originals and an edit never overtakes its create.
	 */
	private enqueue(key: string, task: () => Promise<void>): void {
		const previous = this.queues.get(key) ?? Promise.resolve();
		const next = previous.then(task).catch((error: unknown) => {
			log.error("Relay task failed", { key, error: errorMessage(error) });
		});
		this.queues.set(key, next);
		void next.then(() => {
			if (this.queues.get(key) === next) this.queues.delete(key);
		});
	}

	/** Resolves when every queued task has run; used by shutdown and tests. */
	async drain(): Promise<void> {
		while (this.queues.size > 0) await Promise.all(this.queues.values());
	}

	/** The Discord channel the bridge posts into. */
	private async discordChannel(bridge: Bridge): Promise<SendableChannels> {
		const channel = await this.discord.channels.fetch(bridge.discordChannelId);
		if (!channel?.isSendable())
			throw new Error("The Discord channel no longer exists.");
		return channel;
	}

	private async track(
		bridge: Bridge,
		task: () => Promise<void>,
	): Promise<void> {
		try {
			await task();
			this.store.recordRelay(bridge.id);
			if (bridge.lastError) this.store.recordError(bridge.id, null);
		} catch (error) {
			this.store.recordError(bridge.id, errorMessage(error));
			throw error;
		}
	}

	// ----- Fluxer to Discord ----------------------------------------------

	onFluxerDispatch(event: string, data: unknown): void {
		switch (event) {
			case "MESSAGE_CREATE": {
				const message = MessageSchema.parse(data);
				const bridge = this.store.bridgeForFluxerChannel(message.channel_id);
				if (!bridge || !this.shouldRelayFluxer(bridge, message)) return;
				this.enqueue(`fluxer:${message.channel_id}`, () =>
					this.track(bridge, () => this.fluxerCreate(bridge, message)),
				);
				break;
			}
			case "MESSAGE_UPDATE": {
				const message = MessageSchema.parse(data);
				const bridge = this.store.bridgeForFluxerChannel(message.channel_id);
				if (
					!bridge ||
					!message.edited_timestamp ||
					!this.shouldRelayFluxer(bridge, message)
				)
					return;
				this.enqueue(`fluxer:${message.channel_id}`, () =>
					this.fluxerUpdate(bridge, message),
				);
				break;
			}
			case "MESSAGE_DELETE": {
				const { id, channel_id: channelId } = MessageDeleteSchema.parse(data);
				const bridge = this.store.bridgeForFluxerChannel(channelId);
				if (bridge)
					this.enqueue(`fluxer:${channelId}`, () =>
						this.fluxerDelete(bridge, [id]),
					);
				break;
			}
			case "MESSAGE_DELETE_BULK": {
				const { ids, channel_id: channelId } =
					MessageDeleteBulkSchema.parse(data);
				const bridge = this.store.bridgeForFluxerChannel(channelId);
				if (bridge)
					this.enqueue(`fluxer:${channelId}`, () =>
						this.fluxerDelete(bridge, ids),
					);
				break;
			}
		}
	}

	private shouldRelayFluxer(bridge: Bridge, message: FluxerMessage): boolean {
		if (!bridge.enabled || bridge.direction === "to_fluxer") return false;
		// The bridge's own copies are posted by the bot itself.
		if (message.author.id === this.fluxerCache.botUserId) return false;
		if (message.author.bot && !bridge.relayBots) return false;
		return FLUXER_RELAYED_TYPES.has(message.type);
	}

	private fluxerDisplayName(
		message: Pick<FluxerMessage, "author" | "member">,
	): string {
		return (
			message.member?.nick ||
			message.author.global_name ||
			message.author.username
		);
	}

	private async fluxerText(
		bridge: Bridge,
		message: FluxerMessage,
	): Promise<string> {
		const guild = this.fluxerCache.getGuild(bridge.fluxerGuildId);
		const users = new Map<string, string>();
		for (const user of message.users)
			users.set(user.id, user.global_name || user.username);
		for (const user of message.mentions)
			users.set(
				user.id,
				user.member?.nick || user.global_name || user.username,
			);
		const content = convertMarkup(message.content, {
			user: (id) => users.get(id),
			role: (id) => guild?.roles.find((role) => role.id === id)?.name,
			channel: (id) => {
				const bridged = this.store.bridgeForFluxerChannel(id);
				if (bridged) return `<#${bridged.discordChannelId}>`;
				const name = this.fluxerCache.getChannel(id)?.name;
				return name ? `#${name}` : undefined;
			},
		});
		return joinBody(
			await this.emoji.toDiscord(content),
			this.stickerText(message.stickers),
		);
	}

	/** Names of stickers that couldn't be sent as an image, so they aren't lost entirely. */
	private stickerText(
		stickers: ReadonlyArray<{ name: string }>,
		unsupported = false,
	): string {
		return unsupported
			? stickers.map((sticker) => `*[sticker: ${sticker.name}]*`).join(" ")
			: "";
	}

	/** What a Fluxer reply points at on Discord: the Discord side of the replied-to message when the bridge knows it. */
	private fluxerReply(message: FluxerMessage): ReplyTarget {
		const referenced = message.referenced_message;
		if (!referenced) return { quote: "" };
		const text = plainEmoji(
			convertMarkup(referenced.content, {
				user: () => undefined,
				role: () => undefined,
				channel: () => undefined,
			}),
		);
		return {
			target: this.store.pairsForFluxerMessage(referenced.id)[0]
				?.discordMessageId,
			quote: replyQuote(this.fluxerDisplayName(referenced), text),
		};
	}

	/**
	 * The GIF a message that is only a GIF link shows, so the copy can carry the animation instead of a link the other
	 * side may not unfurl. Waits briefly for the source to unfurl the link when it hasn't yet.
	 */
	private async loneGif(
		content: string,
		embeds: ReadonlyArray<SourceEmbed>,
		refetch: () => Promise<ReadonlyArray<SourceEmbed>>,
	): Promise<SourceAttachment | null> {
		if (!isLoneLink(content)) return null;
		let url = gifMediaUrl(content, embeds);
		if (!url && embeds.length === 0) {
			await sleep(UNFURL_WAIT_MS);
			url = gifMediaUrl(content, await refetch().catch(() => []));
		}
		return url ? { name: fileNameFromUrl(url), url, size: 0 } : null;
	}

	private async fluxerCreate(
		bridge: Bridge,
		message: FluxerMessage,
	): Promise<void> {
		const attachments: Array<SourceAttachment> = message.attachments.flatMap(
			(attachment) =>
				attachment.url
					? [
							{
								name: attachment.filename,
								url: attachment.url,
								size: attachment.size,
								description: attachment.description,
								headers: this.fluxer.downloadHeaders(attachment.url),
							},
						]
					: [],
		);
		const gif = await this.loneGif(
			message.content,
			message.embeds,
			async () =>
				(await this.fluxer.getMessage(message.channel_id, message.id)).embeds,
		);
		if (gif) attachments.push(gif);
		for (const sticker of message.stickers) {
			const url = this.fluxer.stickerUrl(sticker.id);
			attachments.push({
				name: `${sticker.name}.webp`,
				url,
				size: 0,
				headers: this.fluxer.downloadHeaders(url),
			});
		}
		const { files, links } = await collectFiles(
			attachments,
			this.limits.discordMaxUploadBytes,
		);
		const text = joinBody(
			gif ? "" : await this.fluxerText(bridge, message),
			...links,
		);
		if (text === "" && files.length === 0) return;
		const reply = this.fluxerReply(message);
		const prefix = authorPrefix(this.fluxerDisplayName(message), "Fluxer user");
		const discordFiles = await Promise.all(
			files.map(async (file) => ({
				attachment: Buffer.from(await file.data.arrayBuffer()),
				name: file.name,
				description: file.description,
			})),
		);
		const channel = await this.discordChannel(bridge);
		const post = async (replyTo: ReplyTarget) => {
			const parts = this.copyParts(
				prefix,
				text,
				replyTo,
				DISCORD_CONTENT_LIMIT,
			);
			for (const [index, content] of parts.entries()) {
				const sent = await channel.send({
					content,
					files: index === parts.length - 1 ? discordFiles : [],
					allowedMentions: { parse: [], repliedUser: false },
					...(index === 0 && replyTo.target
						? {
								reply: {
									messageReference: replyTo.target,
									failIfNotExists: true,
								},
							}
						: {}),
				});
				this.store.addPair(bridge.id, {
					fluxerMessageId: message.id,
					discordMessageId: sent.id,
					origin: "fluxer",
				});
			}
		};
		try {
			await post(reply);
		} catch (error) {
			// The replied-to message is gone on Discord, so the reply can't point at it: quote it instead.
			const gone =
				error instanceof DiscordAPIError &&
				(error.code === RESTJSONErrorCodes.UnknownMessage ||
					error.code === RESTJSONErrorCodes.InvalidFormBodyOrContentType);
			if (!reply.target || !gone) throw error;
			await post({ quote: reply.quote });
		}
	}

	private async fluxerUpdate(
		bridge: Bridge,
		message: FluxerMessage,
	): Promise<void> {
		const copies = this.store
			.pairsForFluxerMessage(message.id)
			.filter((pair) => pair.origin === "fluxer");
		if (copies.length === 0) return;
		const parts = this.copyParts(
			authorPrefix(this.fluxerDisplayName(message), "Fluxer user"),
			await this.fluxerText(bridge, message),
			this.fluxerReply(message),
			DISCORD_CONTENT_LIMIT,
		);
		const channel = await this.discordChannel(bridge);
		for (const [index, copy] of copies.entries()) {
			const content = parts[index] ?? "\u200b";
			await channel.messages
				.edit(copy.discordMessageId, {
					content,
					allowedMentions: { parse: [] },
				})
				.catch((error: unknown) =>
					log.warn("Could not edit Discord copy", {
						error: errorMessage(error),
					}),
				);
		}
	}

	private async fluxerDelete(
		bridge: Bridge,
		messageIds: ReadonlyArray<string>,
	): Promise<void> {
		for (const id of messageIds) {
			const copies = this.store
				.pairsForFluxerMessage(id)
				.filter((pair) => pair.origin === "fluxer");
			const channel =
				copies.length > 0 ? await this.discordChannel(bridge) : undefined;
			for (const copy of copies) {
				await channel?.messages
					.delete(copy.discordMessageId)
					.catch((error: unknown) =>
						log.warn("Could not delete Discord copy", {
							error: errorMessage(error),
						}),
					);
			}
			if (copies.length > 0) this.store.deletePairs("fluxer", id);
		}
	}

	// ----- Discord to Fluxer ----------------------------------------------

	onDiscordCreate(message: Message): void {
		const bridge = this.store.bridgeForDiscordChannel(message.channelId);
		if (!bridge || !this.shouldRelayDiscord(bridge, message)) return;
		this.enqueue(`discord:${message.channelId}`, () =>
			this.track(bridge, () => this.discordCreate(bridge, message)),
		);
	}

	onDiscordUpdate(
		previous: Message | PartialMessage,
		next: Message | PartialMessage,
	): void {
		const bridge = this.store.bridgeForDiscordChannel(next.channelId);
		if (!bridge) return;
		if (!previous.partial && previous.content === next.content) return;
		this.enqueue(`discord:${next.channelId}`, async () => {
			const message = next.partial ? await next.fetch() : next;
			if (!message.editedTimestamp || !this.shouldRelayDiscord(bridge, message))
				return;
			await this.discordUpdate(bridge, message);
		});
	}

	onDiscordDelete(message: Message | PartialMessage): void {
		const bridge = this.store.bridgeForDiscordChannel(message.channelId);
		if (bridge)
			this.enqueue(`discord:${message.channelId}`, () =>
				this.discordDelete(bridge, [message.id]),
			);
	}

	onDiscordBulkDelete(
		channelId: string,
		messageIds: ReadonlyArray<string>,
	): void {
		const bridge = this.store.bridgeForDiscordChannel(channelId);
		if (bridge)
			this.enqueue(`discord:${channelId}`, () =>
				this.discordDelete(bridge, messageIds),
			);
	}

	private shouldRelayDiscord(bridge: Bridge, message: Message): boolean {
		if (!bridge.enabled || bridge.direction === "to_discord") return false;
		if (message.author.id === this.discord.user?.id) return false;
		if ((message.author.bot || message.webhookId) && !bridge.relayBots)
			return false;
		return !message.system && DISCORD_RELAYED_TYPES.has(message.type);
	}

	private discordDisplayName(message: Message): string {
		return message.member?.displayName ?? message.author.displayName;
	}

	private async discordText(bridge: Bridge, message: Message): Promise<string> {
		const content = convertMarkup(message.content, {
			user: (id) => {
				const member =
					message.mentions.members?.get(id) ??
					message.guild?.members.cache.get(id);
				return (
					member?.displayName ?? message.mentions.users.get(id)?.displayName
				);
			},
			role: (id) => message.guild?.roles.cache.get(id)?.name,
			channel: (id) => {
				const bridged = this.store.bridgeForDiscordChannel(id);
				if (bridged) return `<#${bridged.fluxerChannelId}>`;
				const channel = this.discord.channels.cache.get(id);
				return channel && "name" in channel && channel.name
					? `#${channel.name}`
					: undefined;
			},
		});
		// Lottie stickers are JSON animations, not images, so only they stay as text.
		const unsupported = [...message.stickers.values()].filter(
			(sticker) => sticker.format === 3,
		);
		return joinBody(
			await this.emoji.toFluxer(content, bridge.fluxerGuildId),
			this.stickerText(unsupported, true),
		);
	}

	/**
	 * What a Discord reply points at on Fluxer: the Fluxer side of the replied-to message when the bridge knows it
	 * (a native reply), and a quote for when it doesn't or the target is gone.
	 */
	private async discordReply(message: Message): Promise<ReplyTarget> {
		if (message.type !== MessageType.Reply || !message.reference?.messageId)
			return { quote: "" };
		const referenced = await message.fetchReference().catch(() => undefined);
		if (!referenced) return { quote: "" };
		const copy = this.store.pairsForDiscordMessage(referenced.id)[0];
		return {
			target: copy?.fluxerMessageId,
			quote: replyQuote(
				this.discordDisplayName(referenced),
				referenced.cleanContent,
			),
		};
	}

	private async discordCreate(bridge: Bridge, message: Message): Promise<void> {
		const attachments: Array<SourceAttachment> = [
			...message.attachments.values(),
		].map((attachment) => ({
			name: attachment.name,
			url: attachment.url,
			size: attachment.size,
			description: attachment.description,
		}));
		const gif = await this.loneGif(
			message.content,
			message.embeds.map((embed) => embed.data),
			async () => (await message.fetch(true)).embeds.map((embed) => embed.data),
		);
		if (gif) attachments.push(gif);
		for (const sticker of message.stickers.values()) {
			if (sticker.url)
				attachments.push({
					name: `${sticker.name}.${sticker.format === 4 ? "gif" : "png"}`,
					url: sticker.url,
					size: 0,
				});
		}
		const { files, links } = await collectFiles(
			attachments,
			this.limits.fluxerMaxUploadBytes,
		);
		const text = joinBody(
			gif ? "" : await this.discordText(bridge, message),
			...links,
		);
		if (text === "" && files.length === 0) return;
		const reply = await this.discordReply(message);
		const prefix = authorPrefix(
			this.discordDisplayName(message),
			"Discord user",
		);
		try {
			await this.postToFluxer(bridge, message.id, prefix, text, files, reply);
		} catch (error) {
			// The replied-to message is gone on Fluxer, so the reply can't point at it: quote it instead.
			if (
				!reply.target ||
				!(error instanceof FluxerApiError) ||
				(error.status !== 400 && error.status !== 404)
			) {
				throw error;
			}
			await this.postToFluxer(bridge, message.id, prefix, text, files, {
				quote: reply.quote,
			});
		}
	}

	/**
	 * Contents of a copy: the sender's name on every part, and on the first part either nothing
	 * (it is a real reply) or the reply quote ahead of the name.
	 */
	private copyParts(
		prefix: string,
		text: string,
		reply: ReplyTarget,
		limit: number,
	): Array<string> {
		const lead = reply.target ? "" : reply.quote;
		const parts =
			text === ""
				? [""]
				: splitContent(text, limit - prefix.length - lead.length);
		return parts.map(
			(part, index) => `${index === 0 ? lead : ""}${prefix}${part}`,
		);
	}

	/** Posts the parts of a Discord message as the bot, the first one replying when it can, the files on the last. */
	private async postToFluxer(
		bridge: Bridge,
		discordMessageId: string,
		prefix: string,
		text: string,
		files: ReadonlyArray<OutgoingFile>,
		reply: ReplyTarget,
	): Promise<void> {
		const parts = this.copyParts(prefix, text, reply, FLUXER_CONTENT_LIMIT);
		for (const [index, content] of parts.entries()) {
			const isLast = index === parts.length - 1;
			const sent = await this.fluxer
				.sendMessage(
					bridge.fluxerChannelId,
					{
						content,
						allowed_mentions: { parse: [], replied_user: false },
						...(index === 0 && reply.target
							? {
									message_reference: {
										message_id: reply.target,
										channel_id: bridge.fluxerChannelId,
									},
								}
							: {}),
					},
					isLast ? files : [],
				)
				.catch((error: unknown) => {
					if (error instanceof FluxerApiError && error.status === 403) {
						throw new Error(
							"The Fluxer bot needs View Channel, Send Messages and Attach Files in the Fluxer channel.",
						);
					}
					throw error;
				});
			this.store.addPair(bridge.id, {
				fluxerMessageId: sent.id,
				discordMessageId,
				origin: "discord",
			});
		}
	}

	private async discordUpdate(bridge: Bridge, message: Message): Promise<void> {
		const copies = this.store
			.pairsForDiscordMessage(message.id)
			.filter((pair) => pair.origin === "discord");
		if (copies.length === 0) return;
		const reply = await this.discordReply(message);
		const prefix = authorPrefix(
			this.discordDisplayName(message),
			"Discord user",
		);
		const parts = this.copyParts(
			prefix,
			await this.discordText(bridge, message),
			reply,
			FLUXER_CONTENT_LIMIT,
		);
		for (const [index, copy] of copies.entries()) {
			const content = parts[index] ?? "\u200b";
			await this.fluxer
				.editMessage(bridge.fluxerChannelId, copy.fluxerMessageId, content)
				.catch((error: unknown) =>
					log.warn("Could not edit Fluxer copy", {
						error: errorMessage(error),
					}),
				);
		}
	}

	private async discordDelete(
		bridge: Bridge,
		messageIds: ReadonlyArray<string>,
	): Promise<void> {
		for (const id of messageIds) {
			const copies = this.store
				.pairsForDiscordMessage(id)
				.filter((pair) => pair.origin === "discord");
			for (const copy of copies) {
				await this.fluxer
					.deleteMessage(bridge.fluxerChannelId, copy.fluxerMessageId)
					.catch((error: unknown) =>
						log.warn("Could not delete Fluxer copy", {
							error: errorMessage(error),
						}),
					);
			}
			if (copies.length > 0) this.store.deletePairs("discord", id);
		}
	}
}
