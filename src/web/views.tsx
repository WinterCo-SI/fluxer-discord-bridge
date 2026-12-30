// SPDX-License-Identifier: AGPL-3.0-or-later

import type {Child, FC} from 'hono/jsx';
import type {Direction} from '../store.ts';
import type {SessionData} from './session.ts';
import {STYLES} from './styles.ts';

export interface Viewer {
	readonly name: string;
	readonly avatarUrl?: string;
	readonly csrf: string;
}

const Avatar: FC<{url?: string | null; name: string; large?: boolean}> = ({url, name, large}) =>
	url ? (
		<img class={large ? 'avatar lg' : 'avatar'} src={url} alt="" />
	) : (
		<span class={large ? 'avatar lg' : 'avatar'} aria-hidden="true">
			{name.slice(0, 1).toUpperCase()}
		</span>
	);

const Csrf: FC<{viewer: Viewer}> = ({viewer}) => <input type="hidden" name="_csrf" value={viewer.csrf} />;

export const Layout: FC<{title: string; viewer?: Viewer; children: Child}> = ({title, viewer, children}) => (
	<html lang="en">
		<head>
			<meta charset="utf-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1" />
			<title>{`${title} · Fluxer ⇄ Discord Bridge`}</title>
			<style>{STYLES}</style>
		</head>
		<body>
			<header class="top">
				<a class="brand" href="/">
					Fluxer <span class="swap">⇄</span> Discord Bridge
				</a>
				{viewer && (
					<div class="me">
						<Avatar url={viewer.avatarUrl} name={viewer.name} />
						<span>{viewer.name}</span>
						<form class="inline" method="post" action="/logout">
							<Csrf viewer={viewer} />
							<button class="btn secondary sm" type="submit">
								Sign out
							</button>
						</form>
					</div>
				)}
			</header>
			<main>{children}</main>
		</body>
	</html>
);

const Flash: FC<{flash: SessionData['flash']}> = ({flash}) =>
	flash ? <div class={`flash ${flash.kind}`}>{flash.text}</div> : null;

// ----- sign in -------------------------------------------------------------

export const LoginPage: FC<{fluxerEnabled: boolean; samlLabel?: string; error?: string}> = ({
	fluxerEnabled,
	samlLabel,
	error,
}) => (
	<Layout title="Sign in">
		<div class="login">
			<h1>Bridge your community</h1>
			<p class="lead">Relay messages between Fluxer and Discord channels. Sign in to set up bridges for communities you manage.</p>
			{error && <div class="flash error">{error}</div>}
			<div class="card">
				{fluxerEnabled && (
					<a class="btn fluxer lg" href="/auth/fluxer">
						Sign in with Fluxer
					</a>
				)}
				{fluxerEnabled && samlLabel && <div class="divider">or</div>}
				{samlLabel && (
					<a class="btn secondary lg" href="/auth/saml">
						Sign in with {samlLabel}
					</a>
				)}
				<p class="muted small">You need the Manage Community permission in a Fluxer community to bridge it.</p>
			</div>
		</div>
	</Layout>
);

// ----- community list ------------------------------------------------------

export interface GuildSummary {
	readonly id: string;
	readonly name: string;
	readonly iconUrl?: string;
	readonly bridgeCount: number;
}

export const GuildsPage: FC<{viewer: Viewer; guilds: Array<GuildSummary>; fluxerInviteUrl: string}> = ({
	viewer,
	guilds,
	fluxerInviteUrl,
}) => (
	<Layout title="Your communities" viewer={viewer}>
		<div class="section-head">
			<div>
				<h1>Your communities</h1>
				<p class="lead">Fluxer communities where you have Manage Community and the bridge bot is a member.</p>
			</div>
			<a class="btn secondary" href={fluxerInviteUrl} target="_blank" rel="noopener">
				Add the bot to a community
			</a>
		</div>
		{guilds.length === 0 ? (
			<div class="card empty">
				<p>
					<strong>No communities yet.</strong>
				</p>
				<p>
					Add the bridge bot to your Fluxer community first, then come back here. If the bot is already there, make
					sure you have the Manage Community permission.
				</p>
				<a class="btn" href={fluxerInviteUrl} target="_blank" rel="noopener">
					Add the bot to Fluxer
				</a>
			</div>
		) : (
			<div class="grid">
				{guilds.map((guild) => (
					<a class="card guild-card" href={`/guilds/${guild.id}`}>
						<Avatar url={guild.iconUrl} name={guild.name} large />
						<div>
							<div>
								<strong>{guild.name}</strong>
							</div>
							<div class="muted small">
								{guild.bridgeCount === 0
									? 'No bridges yet'
									: `${guild.bridgeCount} bridge${guild.bridgeCount === 1 ? '' : 's'}`}
							</div>
						</div>
					</a>
				))}
			</div>
		)}
	</Layout>
);

// ----- one community -------------------------------------------------------

export interface ChannelOption {
	readonly id: string;
	readonly name: string;
	readonly category: string | null;
	/** Why the channel can't be picked, if it can't. */
	readonly unavailable?: string;
}

export interface LinkView {
	readonly id: number;
	readonly name: string;
	readonly iconUrl?: string;
	readonly botPresent: boolean;
	readonly autoBridge: boolean;
	readonly discordChannels: Array<ChannelOption>;
	readonly inviteUrl: string;
}

export interface BridgeView {
	readonly id: number;
	readonly fluxerChannel: string;
	readonly discordServer: string;
	readonly discordChannel: string;
	readonly direction: Direction;
	readonly enabled: boolean;
	readonly relayBots: boolean;
	readonly lastError: string | null;
	readonly lastErrorAt: number | null;
	readonly relayedCount: number;
}

const DIRECTIONS: Array<{value: Direction; arrow: string; title: string; text: string}> = [
	{value: 'both', arrow: '⇄', title: 'Both ways', text: 'Messages flow in both directions'},
	{value: 'to_discord', arrow: '→', title: 'Fluxer → Discord', text: 'Only Fluxer messages are copied'},
	{value: 'to_fluxer', arrow: '←', title: 'Discord → Fluxer', text: 'Only Discord messages are copied'},
];

const ChannelSelect: FC<{id: string; name: string; options: Array<ChannelOption>; placeholder: string}> = ({
	id,
	name,
	options,
	placeholder,
}) => {
	const groups = new Map<string, Array<ChannelOption>>();
	for (const option of options) {
		const key = option.category ?? '';
		groups.set(key, [...(groups.get(key) ?? []), option]);
	}
	const render = (option: ChannelOption) => (
		<option value={option.id} disabled={Boolean(option.unavailable)}>
			{`#${option.name}${option.unavailable ? ` — ${option.unavailable}` : ''}`}
		</option>
	);
	return (
		<select id={id} name={name} required>
			<option value="" disabled selected>
				{placeholder}
			</option>
			{[...groups.entries()].map(([category, items]) =>
				category ? <optgroup label={category}>{items.map(render)}</optgroup> : items.map(render),
			)}
		</select>
	);
};

const BridgeCard: FC<{viewer: Viewer; guildId: string; bridge: BridgeView}> = ({viewer, guildId, bridge}) => {
	const arrow = DIRECTIONS.find((d) => d.value === bridge.direction)?.arrow ?? '⇄';
	let status = <span class="pill ok">● Active</span>;
	if (!bridge.enabled) status = <span class="pill off">Paused</span>;
	else if (bridge.lastError) status = <span class="pill error">● Problem</span>;
	return (
		<div class="card bridge">
			<div class="row spread">
				{status}
				<span class="muted small">{`${bridge.relayedCount} message${bridge.relayedCount === 1 ? '' : 's'} relayed`}</span>
			</div>
			<div class="ends">
				<div class="end">
					<span class="platform">Fluxer</span>
					<span class="name">#{bridge.fluxerChannel}</span>
				</div>
				<div class="arrow" title={DIRECTIONS.find((d) => d.value === bridge.direction)?.title}>
					{arrow}
				</div>
				<div class="end">
					<span class="platform">Discord · {bridge.discordServer}</span>
					<span class="name">#{bridge.discordChannel}</span>
				</div>
			</div>
			{bridge.enabled && bridge.lastError && (
				<div class="error-text">
					Last error{bridge.lastErrorAt ? ` (${new Date(bridge.lastErrorAt).toUTCString()})` : ''}: {bridge.lastError}
				</div>
			)}
			<div class="row spread">
				<form class="controls" method="post" action={`/guilds/${guildId}/bridges/${bridge.id}`}>
					<Csrf viewer={viewer} />
					<select name="direction" aria-label="Direction">
						{DIRECTIONS.map((d) => (
							<option value={d.value} selected={d.value === bridge.direction}>
								{d.value === 'both' ? `${d.arrow} ${d.title}` : d.title}
							</option>
						))}
					</select>
					<label class="check">
						<input type="checkbox" name="enabled" value="1" checked={bridge.enabled} /> Enabled
					</label>
					<label class="check" title="Also copy messages sent by bots and other webhooks">
						<input type="checkbox" name="relay_bots" value="1" checked={bridge.relayBots} /> Relay bots
					</label>
					<button class="btn secondary sm" type="submit">
						Save
					</button>
				</form>
				<form
					class="inline"
					method="post"
					action={`/guilds/${guildId}/bridges/${bridge.id}/delete`}
					onsubmit="return confirm('Remove this bridge? Messages already relayed stay where they are.')"
				>
					<Csrf viewer={viewer} />
					<button class="btn danger sm" type="submit">
						Remove
					</button>
				</form>
			</div>
		</div>
	);
};

const NewBridgeForm: FC<{
	viewer: Viewer;
	guildId: string;
	link: LinkView;
	fluxerChannels: Array<ChannelOption>;
}> = ({viewer, guildId, link, fluxerChannels}) => (
	<form class="stack" method="post" action={`/guilds/${guildId}/bridges`}>
		<Csrf viewer={viewer} />
		<input type="hidden" name="link_id" value={String(link.id)} />
		<div class="pickers">
			<div class="field">
				<label for={`fluxer-channel-${link.id}`}>Fluxer channel</label>
				<ChannelSelect
					id={`fluxer-channel-${link.id}`}
					name="fluxer_channel_id"
					options={fluxerChannels}
					placeholder="Pick a Fluxer channel"
				/>
			</div>
			<div class="arrow">⇄</div>
			<div class="field">
				<label for={`discord-channel-${link.id}`}>Discord channel in {link.name}</label>
				<ChannelSelect
					id={`discord-channel-${link.id}`}
					name="discord_channel_id"
					options={link.discordChannels}
					placeholder="Pick a Discord channel"
				/>
			</div>
		</div>
		<div class="field">
			<span>Direction</span>
			<div class="directions">
				{DIRECTIONS.map((d, index) => (
					<label>
						<span>
							<input type="radio" name="direction" value={d.value} checked={index === 0} /> <strong>{d.title}</strong>
						</span>
						<span class="muted small">{d.text}</span>
					</label>
				))}
			</div>
		</div>
		<label class="check">
			<input type="checkbox" name="relay_bots" value="1" /> Also relay messages from bots and other webhooks
		</label>
		<div>
			<button class="btn" type="submit">
				Create bridge
			</button>
		</div>
	</form>
);

export const GuildPage: FC<{
	viewer: Viewer;
	flash: SessionData['flash'];
	guild: {id: string; name: string; iconUrl?: string};
	links: Array<LinkView>;
	bridges: Array<BridgeView>;
	fluxerChannels: Array<ChannelOption>;
	fluxerBotMissing: Array<string>;
}> = ({viewer, flash, guild, links, bridges, fluxerChannels, fluxerBotMissing}) => (
	<Layout title={guild.name} viewer={viewer}>
		<p class="small">
			<a href="/guilds">← All communities</a>
		</p>
		<div class="row" style="margin-block-end: 1.5rem">
			<Avatar url={guild.iconUrl} name={guild.name} large />
			<div>
				<h1>{guild.name}</h1>
				<span class="muted">Bridges between this Fluxer community and Discord</span>
			</div>
		</div>
		<Flash flash={flash} />
		{fluxerBotMissing.length > 0 && (
			<div class="notice">
				The bridge bot is missing <strong>{fluxerBotMissing.join(', ')}</strong> in this community. Give it a role with
				those permissions, or bridges can't read or post Fluxer messages.
			</div>
		)}

		<section class="section">
			<div class="section-head">
				<h2>
					<span class="step">1</span>Discord servers
				</h2>
				<a class="btn secondary sm" href={`/guilds/${guild.id}/discord`}>
					+ Link a Discord server
				</a>
			</div>
			{links.length === 0 ? (
				<div class="card empty">
					<p>Link a Discord server you manage. You'll sign in with Discord to confirm you can manage it.</p>
					<a class="btn" href={`/guilds/${guild.id}/discord`}>
						Link a Discord server
					</a>
				</div>
			) : (
				<div class="grid">
					{links.map((link) => (
						<div class="card row spread">
							<div class="row">
								<Avatar url={link.iconUrl} name={link.name} />
								<div>
									<strong>{link.name}</strong>
									<div class="small">
										{link.botPresent ? (
											<span class="pill ok">Bot connected</span>
										) : (
											<a href={link.inviteUrl} target="_blank" rel="noopener">
												Bot missing — add it
											</a>
										)}
									</div>
								</div>
							</div>
							<div class="row">
								<form class="inline" method="post" action={`/guilds/${guild.id}/links/${link.id}/auto`}>
									<Csrf viewer={viewer} />
									<input type="hidden" name="auto_bridge" value={link.autoBridge ? '0' : '1'} />
									<button
										class={`btn sm${link.autoBridge ? '' : ' secondary'}`}
										type="submit"
										title="Bridge channels with the same name on both sides automatically"
									>
										{link.autoBridge ? 'Auto-bridge: on' : 'Auto-bridge: off'}
									</button>
								</form>
								<form
									class="inline"
									method="post"
									action={`/guilds/${guild.id}/links/${link.id}/delete`}
									onsubmit="return confirm('Unlink this Discord server? Every bridge to it is removed too.')"
								>
									<Csrf viewer={viewer} />
									<button class="btn danger sm" type="submit">
										Unlink
									</button>
								</form>
							</div>
						</div>
					))}
				</div>
			)}
		</section>

		<section class="section">
			<div class="section-head">
				<h2>
					<span class="step">2</span>Channel bridges
				</h2>
			</div>
			<div class="stack">
				{bridges.length === 0 && (
					<div class="card empty">No bridges yet. Pick a Fluxer channel and a Discord channel below to connect them.</div>
				)}
				{bridges.map((bridge) => (
					<BridgeCard viewer={viewer} guildId={guild.id} bridge={bridge} />
				))}
				{links
					.filter((link) => link.botPresent)
					.map((link) => (
						<details class="card add" open={bridges.length === 0}>
							<summary>
								<span class="btn secondary sm">+ New bridge to {link.name}</span>
							</summary>
							<NewBridgeForm viewer={viewer} guildId={guild.id} link={link} fluxerChannels={fluxerChannels} />
						</details>
					))}
			</div>
		</section>
	</Layout>
);

// ----- pick a Discord server -----------------------------------------------

export interface DiscordServerChoice {
	readonly id: string;
	readonly name: string;
	readonly iconUrl?: string;
	readonly botPresent: boolean;
	readonly linked: boolean;
	readonly inviteUrl: string;
}

export const DiscordPickPage: FC<{
	viewer: Viewer;
	guild: {id: string; name: string};
	discordName: string;
	servers: Array<DiscordServerChoice>;
}> = ({viewer, guild, discordName, servers}) => (
	<Layout title="Link a Discord server" viewer={viewer}>
		<p class="small">
			<a href={`/guilds/${guild.id}`}>← Back to {guild.name}</a>
		</p>
		<h1>Link a Discord server</h1>
		<p class="lead">
			Signed in to Discord as <strong>{discordName}</strong>. These are the servers where you have Manage Server.{' '}
			<a href={`/guilds/${guild.id}/discord?refresh=1`}>Use another Discord account</a>
		</p>
		{servers.length === 0 ? (
			<div class="card empty">You don't manage any Discord server with this account.</div>
		) : (
			<div class="stack">
				{servers.map((server) => (
					<div class="card row spread">
						<div class="row">
							<Avatar url={server.iconUrl} name={server.name} />
							<strong>{server.name}</strong>
						</div>
						{server.linked ? (
							<span class="pill ok">Linked</span>
						) : server.botPresent ? (
							<form class="inline" method="post" action={`/guilds/${guild.id}/links`}>
								<Csrf viewer={viewer} />
								<input type="hidden" name="discord_guild_id" value={server.id} />
								<button class="btn sm" type="submit">
									Link
								</button>
							</form>
						) : (
							<div class="row">
								<a class="btn secondary sm" href={server.inviteUrl} target="_blank" rel="noopener">
									1. Add bot
								</a>
								<a class="btn sm" href={`/guilds/${guild.id}/discord`}>
									2. Refresh
								</a>
							</div>
						)}
					</div>
				))}
			</div>
		)}
	</Layout>
);

export const MessagePage: FC<{title: string; text: string; viewer?: Viewer; back?: string}> = ({
	title,
	text,
	viewer,
	back,
}) => (
	<Layout title={title} viewer={viewer}>
		<div class="card">
			<h1>{title}</h1>
			<p>{text}</p>
			<a class="btn secondary" href={back ?? '/'}>
				Back
			</a>
		</div>
	</Layout>
);
