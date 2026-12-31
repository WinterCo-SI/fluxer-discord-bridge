// SPDX-License-Identifier: AGPL-3.0-or-later

export interface MentionResolvers {
	/** Display name of a mentioned user. */
	readonly user: (id: string) => string | undefined;
	readonly role: (id: string) => string | undefined;
	/** Text for a channel mention on the other side: a native mention or `#name`. */
	readonly channel: (id: string) => string | undefined;
}

/**
 * Rewrites mention markup, which only resolves on the side it was written on,
 * into text the other side shows the same way. Custom emoji are left for the
 * emoji mirror.
 * Both platforms use the same markup, so this works in either direction.
 */
export function convertMarkup(content: string, resolve: MentionResolvers): string {
	return content.replace(
		/<@!?(\d+)>|<@&(\d+)>|<#(\d+)>/g,
		(match, userId?: string, roleId?: string, channelId?: string) => {
			if (userId) return `@${resolve.user(userId) ?? 'unknown-user'}`;
			if (roleId) return `@${resolve.role(roleId) ?? 'unknown-role'}`;
			if (channelId) return resolve.channel(channelId) ?? '#unknown-channel';
			return match;
		},
	);
}

/** Custom emoji markup as plain `:name:`, for text where the emoji itself can't be shown. */
export function plainEmoji(content: string): string {
	return content.replace(/<a?:(\w{1,64}):\d+>/g, ':$1:');
}

/** Splits text into pieces of at most `limit` characters, preferring line breaks, then spaces. */
export function splitContent(text: string, limit: number): Array<string> {
	const parts: Array<string> = [];
	let rest = text;
	while (rest.length > limit) {
		const window = rest.slice(0, limit);
		let cut = window.lastIndexOf('\n');
		if (cut < limit / 2) cut = window.lastIndexOf(' ');
		if (cut < limit / 2) cut = limit;
		parts.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).replace(/^[\n ]/, '');
	}
	if (rest.length > 0 || parts.length === 0) parts.push(rest);
	return parts;
}

/** The bold "Name: " that opens a copy posted by a bot, since a bot can't set a name per message. */
export function authorPrefix(name: string, fallback: string): string {
	const cleaned = name.replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[\\*_~`|>[\]<]/g, '\\$&') || fallback;
	return `**${cleaned}**: `;
}

/** The parts of a Discord or Fluxer embed the bridge reads to find a GIF's media. */
export interface SourceEmbed {
	readonly type?: string | null;
	readonly url?: string | null;
	readonly image?: {readonly url?: string | null} | null;
	readonly video?: {readonly url?: string | null} | null;
	readonly thumbnail?: {readonly url?: string | null} | null;
}

const LONE_LINK = /^https?:\/\/\S+$/;
const ANIMATED_FILE = /\.(gif|webp)$/i;
// Tenor serves one GIF in several formats under the same id; AAAPo is the MP4 and AAAAC the GIF.
const TENOR_MP4 = /^(https:\/\/media\.tenor\.com\/[^/]+)AAAPo(\/[^/]+)\.mp4$/;

/**
 * When a message is nothing but a link the source unfurled into a GIF, the URL of the animation itself, preferring a
 * GIF file over a video. Null for anything else, including links in angle brackets, which ask for no embed.
 */
export function gifMediaUrl(content: string, embeds: ReadonlyArray<SourceEmbed>): string | null {
	if (!isLoneLink(content)) return null;
	const embed = embeds.find((candidate) => candidate.type === 'gifv');
	if (!embed) return null;
	const urls = [embed.image?.url, embed.thumbnail?.url, embed.video?.url].filter((url): url is string => !!url);
	const animated = urls.find((url) => URL.canParse(url) && ANIMATED_FILE.test(new URL(url).pathname));
	if (animated) return animated;
	const video = embed.video?.url;
	if (!video) return null;
	const tenor = TENOR_MP4.exec(video.split('?')[0]!);
	return tenor ? `${tenor[1]}AAAAC${tenor[2]}.gif` : video;
}

export function isLoneLink(content: string): boolean {
	return LONE_LINK.test(content.trim());
}

/** A file name for media fetched from a URL. */
export function fileNameFromUrl(url: string): string {
	const base = URL.canParse(url) ? new URL(url).pathname.split('/').pop() : undefined;
	return base && base.includes('.') ? decodeURIComponent(base) : 'animation.gif';
}

/** A one-line quote of the message being replied to, for when the copy can't be a real reply. */
export function replyQuote(authorName: string, content: string): string {
	const flat = content.replace(/\s+/g, ' ').trim();
	const snippet = flat.length > 100 ? `${flat.slice(0, 99)}…` : flat || '(attachment)';
	return `> ↪ **${authorName}**: ${snippet}\n`;
}
