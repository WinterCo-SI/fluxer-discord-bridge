// SPDX-License-Identifier: AGPL-3.0-or-later

export interface MentionResolvers {
	/** Display name of a mentioned user. */
	readonly user: (id: string) => string | undefined;
	readonly role: (id: string) => string | undefined;
	/** Text for a channel mention on the other side: a native mention or `#name`. */
	readonly channel: (id: string) => string | undefined;
}

/**
 * Rewrites mention and custom emoji markup, which only resolves on the side it
 * was written on, into text the other side shows the same way.
 * Both platforms use the same markup, so this works in either direction.
 */
export function convertMarkup(content: string, resolve: MentionResolvers): string {
	return content.replace(
		/<@!?(\d+)>|<@&(\d+)>|<#(\d+)>|<a?:(\w{1,64}):\d+>/g,
		(match, userId?: string, roleId?: string, channelId?: string, emojiName?: string) => {
			if (userId) return `@${resolve.user(userId) ?? 'unknown-user'}`;
			if (roleId) return `@${resolve.role(roleId) ?? 'unknown-role'}`;
			if (channelId) return resolve.channel(channelId) ?? '#unknown-channel';
			if (emojiName) return `:${emojiName}:`;
			return match;
		},
	);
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

const DISCORD_FORBIDDEN_NAME_PARTS = /discord|clyde|```|[@#:]/gi;

/**
 * Discord rejects webhook names that contain "discord", "clyde", `@`, `#`, `:`
 * or a code fence, that are "everyone" or "here", or that are over 80 characters.
 */
export function discordWebhookName(name: string, suffix = ''): string {
	let cleaned = name.replace(DISCORD_FORBIDDEN_NAME_PARTS, '').replace(/\s+/g, ' ').trim();
	if (cleaned === '' || /^(everyone|here)$/i.test(cleaned)) cleaned = 'Fluxer user';
	return `${cleaned.slice(0, 80 - suffix.length)}${suffix}`;
}

/** The bold "Name: " that opens a Discord message posted by the bot, since a Fluxer bot can't set a name per message. */
export function fluxerAuthorPrefix(name: string): string {
	const cleaned = name.replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[\\*_~`|>[\]]/g, '\\$&') || 'Discord user';
	return `**${cleaned}**: `;
}

// A copy may open with a fallback reply quote line before the name.
const AUTHOR_PREFIX = /^(?:> ↪ [^\n]*\n)?\*\*((?:\\.|[^*\\])+)\*\*: /;

/** Splits a bot-posted Fluxer copy back into the Discord sender's name and the text, or null for other messages. */
export function parseFluxerAuthorPrefix(content: string): {name: string; text: string} | null {
	const match = AUTHOR_PREFIX.exec(content);
	if (!match) return null;
	return {name: match[1]!.replace(/\\(.)/g, '$1'), text: content.slice(match[0].length)};
}

/**
 * A one-line quote of the message being replied to, for a side where the copy can't be a real reply.
 * Discord gets small subtext so it reads like a reply header; Fluxer, where it is only a fallback, a blockquote.
 */
export function replyQuote(authorName: string, content: string, link: string | undefined, style: 'subtext' | 'quote'): string {
	const flat = content.replace(/\s+/g, ' ').trim();
	const snippet = flat.length > 100 ? `${flat.slice(0, 99)}…` : flat || '(attachment)';
	const target = link ? ` [↗](${link})` : '';
	return `${style === 'subtext' ? '-#' : '>'} ↪ **${authorName}**: ${snippet}${target}\n`;
}
