// SPDX-License-Identifier: AGPL-3.0-or-later

import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
	type FluxerMember,
	type FluxerMessage,
	type FluxerUser,
	MemberSchema,
	MessageSchema,
	UserSchema,
} from "./schemas.ts";

export class FluxerApiError extends Error {
	readonly status: number;
	readonly code: string | undefined;

	constructor(status: number, code: string | undefined, message: string) {
		super(message);
		this.name = "FluxerApiError";
		this.status = status;
		this.code = code;
	}
}

export interface FluxerEndpoints {
	readonly api: string;
	readonly gateway: string;
	readonly media: string;
	readonly webapp: string;
}

export interface OutgoingFile {
	readonly name: string;
	readonly data: Blob;
	readonly description?: string;
}

/** A message the bridge bot posts on Fluxer. */
export interface OutgoingMessage {
	readonly content?: string;
	readonly allowed_mentions?: { parse: Array<string>; replied_user?: boolean };
	readonly message_reference?: { message_id: string; channel_id: string };
}

const DiscoverySchema = z.object({
	endpoints: z.object({
		api: z.string(),
		gateway: z.string(),
		media: z.string(),
		webapp: z.string(),
	}),
});
const ErrorBodySchema = z
	.object({ code: z.string().optional(), message: z.string().optional() })
	.catch({});
const RateLimitBodySchema = z
	.object({ retry_after: z.number().optional() })
	.catch({});

/** Discovers the instance endpoints from the base URL people use in the browser. */
export async function discoverFluxer(
	baseUrl: string,
): Promise<FluxerEndpoints> {
	const response = await fetch(`${baseUrl}/.well-known/fluxer`);
	if (!response.ok)
		throw new Error(
			`Fluxer discovery at ${baseUrl} failed with ${response.status}`,
		);
	return DiscoverySchema.parse(await response.json()).endpoints;
}

interface RequestOptions {
	readonly body?: unknown;
	readonly form?: FormData;
	/** Authorization header; the bot token when omitted. */
	readonly auth?: string;
	readonly query?: Record<string, string>;
}

export class FluxerRest {
	readonly endpoints: FluxerEndpoints;
	private readonly botToken: string;

	constructor(endpoints: FluxerEndpoints, botToken: string) {
		this.endpoints = endpoints;
		this.botToken = botToken;
	}

	/** Headers for downloading a file: attachments the Fluxer API serves need the bot's authorization. */
	downloadHeaders(url: string): Record<string, string> {
		return URL.canParse(url) &&
			new URL(url).origin === new URL(this.endpoints.api).origin
			? { Authorization: `Bot ${this.botToken}` }
			: {};
	}

	/** Sends a request and returns the parsed JSON body, or undefined for 204. */
	async request(
		method: string,
		path: string,
		options: RequestOptions = {},
	): Promise<unknown> {
		const url = new URL(`${this.endpoints.api}/v1${path}`);
		for (const [key, value] of Object.entries(options.query ?? {}))
			url.searchParams.set(key, value);
		const headers: Record<string, string> = {
			"User-Agent": "fluxer-discord-bridge",
		};
		headers.Authorization = options.auth ?? `Bot ${this.botToken}`;
		let body: BodyInit | undefined;
		if (options.form) {
			body = options.form;
		} else if (options.body !== undefined) {
			headers["Content-Type"] = "application/json";
			body = JSON.stringify(options.body);
		}
		for (let attempt = 0; ; attempt++) {
			const response = await fetch(url, { method, headers, body });
			if (response.status === 429 && attempt < 4) {
				const data = RateLimitBodySchema.parse(
					await response.json().catch(() => ({})),
				);
				const header = Number(response.headers.get("retry-after"));
				const seconds =
					data.retry_after ??
					(Number.isFinite(header) && header > 0 ? header : 1);
				await sleep(Math.ceil(seconds * 1000) + 50);
				continue;
			}
			if (response.status === 204) return undefined;
			const text = await response.text();
			const data: unknown = text ? JSON.parse(text) : undefined;
			if (!response.ok) {
				const error = ErrorBodySchema.parse(data ?? {});
				throw new FluxerApiError(
					response.status,
					error.code,
					`${method} ${path} failed with ${response.status}: ${error.message ?? text}`,
				);
			}
			return data;
		}
	}

	async getCurrentUser(): Promise<FluxerUser> {
		return UserSchema.parse(await this.request("GET", "/users/@me"));
	}

	/** Uploads a custom emoji to a guild; returns its id. */
	async createGuildEmoji(
		guildId: string,
		name: string,
		image: Blob,
	): Promise<string> {
		const body = (await this.request("POST", `/guilds/${guildId}/emojis`, {
			body: {
				name,
				image: `data:${image.type};base64,${Buffer.from(await image.arrayBuffer()).toString("base64")}`,
			},
		})) as { id: string };
		return body.id;
	}

	async deleteGuildEmoji(guildId: string, emojiId: string): Promise<void> {
		await this.request("DELETE", `/guilds/${guildId}/emojis/${emojiId}`);
	}

	emojiUrl(emojiId: string): string {
		return `${this.endpoints.media}/emojis/${emojiId}.webp?animated=true`;
	}

	stickerUrl(stickerId: string): string {
		return `${this.endpoints.media}/stickers/${stickerId}.webp?animated=true`;
	}

	async getMember(guildId: string, userId: string): Promise<FluxerMember> {
		return MemberSchema.parse(
			await this.request("GET", `/guilds/${guildId}/members/${userId}`),
		);
	}

	async sendMessage(
		channelId: string,
		message: OutgoingMessage,
		files: ReadonlyArray<OutgoingFile> = [],
	): Promise<FluxerMessage> {
		const path = `/channels/${channelId}/messages`;
		let options: RequestOptions = { body: message };
		if (files.length > 0) {
			const form = new FormData();
			form.set(
				"payload_json",
				JSON.stringify({
					...message,
					attachments: files.map((file, index) => ({
						id: index,
						filename: file.name,
						description: file.description,
					})),
				}),
			);
			files.forEach((file, index) =>
				form.set(`files[${index}]`, file.data, file.name),
			);
			options = { form };
		}
		return MessageSchema.parse(await this.request("POST", path, options));
	}

	async getMessage(
		channelId: string,
		messageId: string,
	): Promise<FluxerMessage> {
		return MessageSchema.parse(
			await this.request("GET", `/channels/${channelId}/messages/${messageId}`),
		);
	}

	async editMessage(
		channelId: string,
		messageId: string,
		content: string,
	): Promise<void> {
		await this.request(
			"PATCH",
			`/channels/${channelId}/messages/${messageId}`,
			{
				body: { content, allowed_mentions: { parse: [] } },
			},
		);
	}

	async deleteMessage(channelId: string, messageId: string): Promise<void> {
		await this.request(
			"DELETE",
			`/channels/${channelId}/messages/${messageId}`,
		);
	}

	avatarUrl(
		user: FluxerUser,
		member: FluxerMember | undefined,
		guildId: string | undefined,
	): string | undefined {
		if (member?.avatar && guildId) {
			return `${this.endpoints.media}/guilds/${guildId}/users/${user.id}/avatars/${member.avatar}.png?size=128`;
		}
		if (user.avatar)
			return `${this.endpoints.media}/avatars/${user.id}/${user.avatar}.png?size=128`;
		return undefined;
	}
}
