// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {guildPermissions, Permission} from '../src/fluxer/cache.ts';
import type {FluxerGuild} from '../src/fluxer/schemas.ts';
import {
	convertMarkup,
	discordWebhookName,
	fluxerAuthorPrefix,
	parseFluxerAuthorPrefix,
	replyQuote,
	splitContent,
} from '../src/relay/format.ts';

describe('convertMarkup', () => {
	const resolve = {
		user: (id: string) => ({'1': 'Ada'})[id],
		role: (id: string) => ({'2': 'Mods'})[id],
		channel: (id: string) => ({'3': '<#99>'})[id],
	};

	it('turns platform-local mentions and emoji into portable text', () => {
		expect(convertMarkup('hi <@1> and <@!1>, ping <@&2> in <#3> <:wave:123> <a:party:456>', resolve)).toBe(
			'hi @Ada and @Ada, ping @Mods in <#99> :wave: :party:',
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

describe('discordWebhookName', () => {
	it('strips what Discord rejects in webhook names', () => {
		expect(discordWebhookName('Discord Fan @#: ```x')).toBe('Fan x');
		expect(discordWebhookName('clyde')).toBe('Fluxer user');
		expect(discordWebhookName('everyone')).toBe('Fluxer user');
		expect(discordWebhookName('n'.repeat(100))).toHaveLength(80);
	});
});

describe('replyQuote', () => {
	it('shortens long replies and links the copy', () => {
		const quote = replyQuote('Ada', `${'word '.repeat(40)}`, 'https://example.org/m/1', 'subtext');
		expect(quote.startsWith('-# ↪ **Ada**: word')).toBe(true);
		expect(quote).toContain('…');
		expect(quote.endsWith('[↗](https://example.org/m/1)\n')).toBe(true);
		expect(replyQuote('Ada', '', undefined, 'quote')).toBe('> ↪ **Ada**: (attachment)\n');
	});
});

describe('parseFluxerAuthorPrefix', () => {
	it('recovers the Discord sender from a relayed copy, markdown in the name included', () => {
		const name = 'A*da_[x]';
		expect(parseFluxerAuthorPrefix(`${fluxerAuthorPrefix(name)}hello **there**`)).toEqual({
			name,
			text: 'hello **there**',
		});
		expect(parseFluxerAuthorPrefix('> ↪ **Bob**: hi\n**Ada**: yes')).toEqual({name: 'Ada', text: 'yes'});
		expect(parseFluxerAuthorPrefix('plain message')).toBeNull();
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
