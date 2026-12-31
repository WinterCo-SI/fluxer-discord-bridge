// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {guildPermissions, Permission} from '../src/fluxer/cache.ts';
import type {FluxerGuild} from '../src/fluxer/schemas.ts';
import {
	convertMarkup,
	authorPrefix,
	gifMediaUrl,
	replyQuote,
	splitContent,
} from '../src/relay/format.ts';

describe('convertMarkup', () => {
	const resolve = {
		user: (id: string) => ({'1': 'Ada'})[id],
		role: (id: string) => ({'2': 'Mods'})[id],
		channel: (id: string) => ({'3': '<#99>'})[id],
	};

	it('turns platform-local mentions into portable text and leaves emoji for the mirror', () => {
		expect(convertMarkup('hi <@1> and <@!1>, ping <@&2> in <#3> <:wave:123>', resolve)).toBe(
			'hi @Ada and @Ada, ping @Mods in <#99> <:wave:123>',
		);
	});

	it('names what it cannot resolve instead of leaking raw IDs', () => {
		expect(convertMarkup('<@5> <@&6> <#7>', resolve)).toBe('@unknown-user @unknown-role #unknown-channel');
	});
});

describe('splitContent', () => {
	it('keeps short text whole', () => {
		expect(splitContent('hello', 2000)).toEqual(['hello']);
	});

	it('splits at line breaks and never exceeds the limit', () => {
		const text = `${'a'.repeat(15)}\n${'b'.repeat(15)}\n${'c'.repeat(15)}`;
		const parts = splitContent(text, 32);
		expect(parts).toEqual([`${'a'.repeat(15)}\n${'b'.repeat(15)}`, 'c'.repeat(15)]);
		expect(parts.every((part) => part.length <= 32)).toBe(true);
	});

	it('hard-splits a single long word', () => {
		const parts = splitContent('x'.repeat(50), 20);
		expect(parts.map((part) => part.length)).toEqual([20, 20, 10]);
		expect(parts.join('')).toBe('x'.repeat(50));
	});
});

describe('replyQuote', () => {
	it('shortens long replies', () => {
		const quote = replyQuote('Ada', `${'word '.repeat(40)}`);
		expect(quote.startsWith('> ↪ **Ada**: word')).toBe(true);
		expect(quote).toContain('…');
		expect(replyQuote('Ada', '')).toBe('> ↪ **Ada**: (attachment)\n');
	});
});

describe('gifMediaUrl', () => {
	const tenor = {
		type: 'gifv',
		thumbnail: {url: 'https://media.tenor.com/abcAAAAe/cat.png'},
		video: {url: 'https://media.tenor.com/abcAAAPo/cat.mp4'},
	};

	it('prefers a GIF file, turning a Tenor MP4 into its GIF', () => {
		expect(gifMediaUrl('https://tenor.com/view/cat-gif-1', [tenor])).toBe('https://media.tenor.com/abcAAAAC/cat.gif');
		expect(
			gifMediaUrl(' https://klipy.com/gifs/cat ', [
				{type: 'gifv', image: {url: 'https://static.klipy.com/x/cat.gif'}, video: {url: 'https://static.klipy.com/x/cat.mp4'}},
			]),
		).toBe('https://static.klipy.com/x/cat.gif');
		expect(gifMediaUrl('https://example.org/v', [{type: 'gifv', video: {url: 'https://example.org/v.mp4'}}])).toBe(
			'https://example.org/v.mp4',
		);
	});

	it('leaves links with text around them, suppressed links and non-GIF embeds alone', () => {
		expect(gifMediaUrl('look https://tenor.com/view/cat-gif-1', [tenor])).toBeNull();
		expect(gifMediaUrl('<https://tenor.com/view/cat-gif-1>', [tenor])).toBeNull();
		expect(gifMediaUrl('https://example.org', [{type: 'article', image: {url: 'https://example.org/a.gif'}}])).toBeNull();
	});
});

describe('authorPrefix', () => {
	it('escapes markdown and mention syntax in the name and falls back for an empty one', () => {
		expect(authorPrefix('A*da_[x] <@1>', 'Someone')).toBe('**A\\*da\\_\\[x\\] \\<@1\\>**: ');
		expect(authorPrefix('  ', 'Someone')).toBe('**Someone**: ');
	});
});

describe('guildPermissions', () => {
	const guild: FluxerGuild = {
		id: '100',
		name: 'Guild',
		owner_id: '1',
		roles: [
			{id: '100', name: '@everyone', permissions: 0n, position: 0},
			{id: '200', name: 'Mods', permissions: Permission.MANAGE_GUILD, position: 1},
			{id: '300', name: 'Admin', permissions: Permission.ADMINISTRATOR, position: 2},
		],
		channels: [],
	};
	const has = (userId: string, roles: Array<string>) =>
		(guildPermissions(guild, userId, {roles}) & Permission.MANAGE_GUILD) !== 0n;

	it('grants Manage Community through the owner, a role or administrator only', () => {
		expect(has('1', [])).toBe(true);
		expect(has('2', ['200'])).toBe(true);
		expect(has('3', ['300'])).toBe(true);
		expect(has('4', [])).toBe(false);
		expect(has('5', ['999'])).toBe(false);
	});
});
