// SPDX-License-Identifier: AGPL-3.0-or-later

import { DatabaseSync } from "node:sqlite";

export type Direction = "both" | "to_discord" | "to_fluxer";

export interface GuildLink {
	readonly id: number;
	readonly fluxerGuildId: string;
	readonly discordGuildId: string;
	readonly discordGuildName: string;
	readonly autoBridge: boolean;
	readonly createdBy: string;
	readonly createdAt: number;
}

export interface Bridge {
	readonly id: number;
	readonly linkId: number;
	readonly fluxerGuildId: string;
	readonly fluxerChannelId: string;
	readonly discordGuildId: string;
	readonly discordChannelId: string;
	readonly direction: Direction;
	readonly enabled: boolean;
	readonly relayBots: boolean;
	readonly lastError: string | null;
	readonly lastErrorAt: number | null;
	readonly relayedCount: number;
	readonly createdBy: string;
	readonly createdAt: number;
}

export type Origin = "fluxer" | "discord";

export interface MessagePair {
	readonly fluxerMessageId: string;
	readonly discordMessageId: string;
	readonly origin: Origin;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS guild_links (
	id INTEGER PRIMARY KEY,
	fluxer_guild_id TEXT NOT NULL,
	discord_guild_id TEXT NOT NULL,
	discord_guild_name TEXT NOT NULL,
	auto_bridge INTEGER NOT NULL DEFAULT 0,
	created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	UNIQUE (fluxer_guild_id, discord_guild_id)
);
CREATE TABLE IF NOT EXISTS bridges (
	id INTEGER PRIMARY KEY,
	link_id INTEGER NOT NULL REFERENCES guild_links(id) ON DELETE CASCADE,
	fluxer_channel_id TEXT NOT NULL UNIQUE,
	discord_channel_id TEXT NOT NULL UNIQUE,
	direction TEXT NOT NULL CHECK (direction IN ('both', 'to_discord', 'to_fluxer')),
	enabled INTEGER NOT NULL DEFAULT 1,
	relay_bots INTEGER NOT NULL DEFAULT 0,
	last_error TEXT,
	last_error_at INTEGER,
	relayed_count INTEGER NOT NULL DEFAULT 0,
	created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS message_pairs (
	bridge_id INTEGER NOT NULL REFERENCES bridges(id) ON DELETE CASCADE,
	fluxer_message_id TEXT NOT NULL,
	discord_message_id TEXT NOT NULL,
	origin TEXT NOT NULL CHECK (origin IN ('fluxer', 'discord')),
	created_at INTEGER NOT NULL,
	PRIMARY KEY (fluxer_message_id, discord_message_id)
);
CREATE INDEX IF NOT EXISTS message_pairs_discord ON message_pairs (discord_message_id);
CREATE INDEX IF NOT EXISTS message_pairs_created ON message_pairs (created_at);
CREATE TABLE IF NOT EXISTS sessions (
	id TEXT PRIMARY KEY,
	data TEXT NOT NULL,
	expires_at INTEGER NOT NULL
);
-- One custom emoji copied to the other platform, per source. The source column is the
-- side it came from ('fluxer' or 'discord'); target_id is the copy there.
CREATE TABLE IF NOT EXISTS emoji_mirrors (
	source TEXT NOT NULL CHECK (source IN ('fluxer', 'discord')),
	source_id TEXT NOT NULL,
	target_id TEXT NOT NULL,
	name TEXT NOT NULL,
	animated INTEGER NOT NULL DEFAULT 0,
	last_used INTEGER NOT NULL,
	PRIMARY KEY (source, source_id)
);
CREATE INDEX IF NOT EXISTS emoji_mirrors_target ON emoji_mirrors (source, target_id);
CREATE INDEX IF NOT EXISTS emoji_mirrors_used ON emoji_mirrors (source, last_used);
`;

export interface EmojiMirror {
	readonly sourceId: string;
	readonly targetId: string;
	readonly name: string;
	readonly animated: boolean;
}

const BRIDGE_SELECT = `
SELECT b.*, l.fluxer_guild_id, l.discord_guild_id FROM bridges b JOIN guild_links l ON l.id = b.link_id`;

type Row = Record<string, unknown>;

function toLink(row: Row): GuildLink {
	return {
		id: Number(row.id),
		fluxerGuildId: String(row.fluxer_guild_id),
		discordGuildId: String(row.discord_guild_id),
		discordGuildName: String(row.discord_guild_name),
		autoBridge: Number(row.auto_bridge) === 1,
		createdBy: String(row.created_by),
		createdAt: Number(row.created_at),
	};
}

function nullableString(value: unknown): string | null {
	return value == null ? null : String(value);
}

function toEmojiMirror(row: Row): EmojiMirror {
	return {
		sourceId: String(row.source_id),
		targetId: String(row.target_id),
		name: String(row.name),
		animated: Number(row.animated) === 1,
	};
}

function toBridge(row: Row): Bridge {
	return {
		id: Number(row.id),
		linkId: Number(row.link_id),
		fluxerGuildId: String(row.fluxer_guild_id),
		fluxerChannelId: String(row.fluxer_channel_id),
		discordGuildId: String(row.discord_guild_id),
		discordChannelId: String(row.discord_channel_id),
		direction: row.direction as Direction,
		enabled: Number(row.enabled) === 1,
		relayBots: Number(row.relay_bots) === 1,
		lastError: nullableString(row.last_error),
		lastErrorAt: row.last_error_at == null ? null : Number(row.last_error_at),
		relayedCount: Number(row.relayed_count),
		createdBy: String(row.created_by),
		createdAt: Number(row.created_at),
	};
}

export class Store {
	private readonly db: DatabaseSync;
	private bridgesByFluxerChannel = new Map<string, Bridge>();
	private bridgesByDiscordChannel = new Map<string, Bridge>();

	constructor(path: string) {
		this.db = new DatabaseSync(path);
		this.db.exec(
			"PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
		);
		this.db.exec(SCHEMA);
		// Databases created before auto-bridging lack the column.
		const linkColumns = this.db
			.prepare("PRAGMA table_info(guild_links)")
			.all() as Array<{ name: string }>;
		if (!linkColumns.some((column) => column.name === "auto_bridge")) {
			this.db.exec(
				"ALTER TABLE guild_links ADD COLUMN auto_bridge INTEGER NOT NULL DEFAULT 0",
			);
		}
		this.reloadBridgeIndex();
	}

	close(): void {
		this.db.close();
	}

	// Every message on either side looks its channel up, so bridges are kept in
	// memory and the index is rebuilt after each write.
	private reloadBridgeIndex(): void {
		const bridges = (this.db.prepare(BRIDGE_SELECT).all() as Array<Row>).map(
			toBridge,
		);
		this.bridgesByFluxerChannel = new Map(
			bridges.map((bridge) => [bridge.fluxerChannelId, bridge]),
		);
		this.bridgesByDiscordChannel = new Map(
			bridges.map((bridge) => [bridge.discordChannelId, bridge]),
		);
	}

	bridgeForFluxerChannel(channelId: string): Bridge | undefined {
		return this.bridgesByFluxerChannel.get(channelId);
	}

	bridgeForDiscordChannel(channelId: string): Bridge | undefined {
		return this.bridgesByDiscordChannel.get(channelId);
	}

	emojiMirror(
		source: "fluxer" | "discord",
		sourceId: string,
	): EmojiMirror | undefined {
		const row = this.db
			.prepare("SELECT * FROM emoji_mirrors WHERE source = ? AND source_id = ?")
			.get(source, sourceId) as Row | undefined;
		return row ? toEmojiMirror(row) : undefined;
	}

	/** Finds the original of an emoji that was itself mirrored from the other side. */
	emojiMirrorByTarget(
		source: "fluxer" | "discord",
		targetId: string,
	): EmojiMirror | undefined {
		const row = this.db
			.prepare("SELECT * FROM emoji_mirrors WHERE source = ? AND target_id = ?")
			.get(source, targetId) as Row | undefined;
		return row ? toEmojiMirror(row) : undefined;
	}

	saveEmojiMirror(source: "fluxer" | "discord", mirror: EmojiMirror): void {
		this.db
			.prepare(
				`INSERT INTO emoji_mirrors (source, source_id, target_id, name, animated, last_used)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT (source, source_id) DO UPDATE SET
				 target_id = excluded.target_id, name = excluded.name,
				 animated = excluded.animated, last_used = excluded.last_used`,
			)
			.run(
				source,
				mirror.sourceId,
				mirror.targetId,
				mirror.name,
				mirror.animated ? 1 : 0,
				Date.now(),
			);
	}

	/** Least recently used mirrored emoji on one side, oldest first. */
	oldestEmojiMirrors(
		source: "fluxer" | "discord",
		limit: number,
	): Array<EmojiMirror> {
		const rows = this.db
			.prepare(
				"SELECT * FROM emoji_mirrors WHERE source = ? ORDER BY last_used LIMIT ?",
			)
			.all(source, limit) as Array<Row>;
		return rows.map(toEmojiMirror);
	}

	deleteEmojiMirror(source: "fluxer" | "discord", sourceId: string): void {
		this.db
			.prepare("DELETE FROM emoji_mirrors WHERE source = ? AND source_id = ?")
			.run(source, sourceId);
	}

	getBridge(id: number): Bridge | undefined {
		const row = this.db.prepare(`${BRIDGE_SELECT} WHERE b.id = ?`).get(id) as
			| Row
			| undefined;
		return row ? toBridge(row) : undefined;
	}

	listBridges(fluxerGuildId: string): Array<Bridge> {
		return (
			this.db
				.prepare(`${BRIDGE_SELECT} WHERE l.fluxer_guild_id = ? ORDER BY b.id`)
				.all(fluxerGuildId) as Array<Row>
		).map(toBridge);
	}

	listLinks(fluxerGuildId: string): Array<GuildLink> {
		return (
			this.db
				.prepare(
					"SELECT * FROM guild_links WHERE fluxer_guild_id = ? ORDER BY id",
				)
				.all(fluxerGuildId) as Array<Row>
		).map(toLink);
	}

	listLinksByDiscordGuild(discordGuildId: string): Array<GuildLink> {
		return (
			this.db
				.prepare(
					"SELECT * FROM guild_links WHERE discord_guild_id = ? ORDER BY id",
				)
				.all(discordGuildId) as Array<Row>
		).map(toLink);
	}

	listAutoLinks(): Array<GuildLink> {
		return (
			this.db
				.prepare("SELECT * FROM guild_links WHERE auto_bridge = 1 ORDER BY id")
				.all() as Array<Row>
		).map(toLink);
	}

	getLink(id: number): GuildLink | undefined {
		const row = this.db
			.prepare("SELECT * FROM guild_links WHERE id = ?")
			.get(id) as Row | undefined;
		return row ? toLink(row) : undefined;
	}

	createLink(input: {
		fluxerGuildId: string;
		discordGuildId: string;
		discordGuildName: string;
		createdBy: string;
	}): GuildLink {
		this.db
			.prepare(
				`INSERT INTO guild_links (fluxer_guild_id, discord_guild_id, discord_guild_name, created_by, created_at)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (fluxer_guild_id, discord_guild_id) DO UPDATE SET discord_guild_name = excluded.discord_guild_name`,
			)
			.run(
				input.fluxerGuildId,
				input.discordGuildId,
				input.discordGuildName,
				input.createdBy,
				Date.now(),
			);
		const row = this.db
			.prepare(
				"SELECT * FROM guild_links WHERE fluxer_guild_id = ? AND discord_guild_id = ?",
			)
			.get(input.fluxerGuildId, input.discordGuildId) as Row;
		return toLink(row);
	}

	setLinkAutoBridge(id: number, enabled: boolean): GuildLink | undefined {
		this.db
			.prepare("UPDATE guild_links SET auto_bridge = ? WHERE id = ?")
			.run(enabled ? 1 : 0, id);
		return this.getLink(id);
	}

	deleteLink(id: number): void {
		this.db.prepare("DELETE FROM guild_links WHERE id = ?").run(id);
		this.reloadBridgeIndex();
	}

	createBridge(input: {
		linkId: number;
		fluxerChannelId: string;
		discordChannelId: string;
		direction: Direction;
		relayBots: boolean;
		createdBy: string;
	}): Bridge {
		const result = this.db
			.prepare(
				`INSERT INTO bridges (link_id, fluxer_channel_id, discord_channel_id, direction, relay_bots, created_by, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.linkId,
				input.fluxerChannelId,
				input.discordChannelId,
				input.direction,
				input.relayBots ? 1 : 0,
				input.createdBy,
				Date.now(),
			);
		this.reloadBridgeIndex();
		return this.getBridge(Number(result.lastInsertRowid)) as Bridge;
	}

	updateBridge(
		id: number,
		patch: { direction?: Direction; enabled?: boolean; relayBots?: boolean },
	): void {
		const current = this.getBridge(id);
		if (!current) return;
		this.db
			.prepare(
				"UPDATE bridges SET direction = ?, enabled = ?, relay_bots = ? WHERE id = ?",
			)
			.run(
				patch.direction ?? current.direction,
				(patch.enabled ?? current.enabled) ? 1 : 0,
				(patch.relayBots ?? current.relayBots) ? 1 : 0,
				id,
			);
		this.reloadBridgeIndex();
	}

	recordRelay(id: number): void {
		this.db
			.prepare(
				"UPDATE bridges SET relayed_count = relayed_count + 1 WHERE id = ?",
			)
			.run(id);
	}

	recordError(id: number, message: string | null): void {
		this.db
			.prepare(
				"UPDATE bridges SET last_error = ?, last_error_at = ? WHERE id = ?",
			)
			.run(message, message ? Date.now() : null, id);
		this.reloadBridgeIndex();
	}

	deleteBridge(id: number): void {
		this.db.prepare("DELETE FROM bridges WHERE id = ?").run(id);
		this.reloadBridgeIndex();
	}

	addPair(bridgeId: number, pair: MessagePair): void {
		this.db
			.prepare(
				`INSERT OR IGNORE INTO message_pairs (bridge_id, fluxer_message_id, discord_message_id, origin, created_at)
				VALUES (?, ?, ?, ?, ?)`,
			)
			.run(
				bridgeId,
				pair.fluxerMessageId,
				pair.discordMessageId,
				pair.origin,
				Date.now(),
			);
	}

	/** Relayed copies of a message, oldest first, so the first part is the one that carries a reply quote. */
	pairsForFluxerMessage(messageId: string): Array<MessagePair> {
		return this.pairs("fluxer_message_id", messageId);
	}

	pairsForDiscordMessage(messageId: string): Array<MessagePair> {
		return this.pairs("discord_message_id", messageId);
	}

	private pairs(
		column: "fluxer_message_id" | "discord_message_id",
		messageId: string,
	): Array<MessagePair> {
		return (
			this.db
				.prepare(
					`SELECT * FROM message_pairs WHERE ${column} = ? ORDER BY rowid`,
				)
				.all(messageId) as Array<Row>
		).map((row) => ({
			fluxerMessageId: String(row.fluxer_message_id),
			discordMessageId: String(row.discord_message_id),
			origin: row.origin as Origin,
		}));
	}

	deletePairs(column: Origin, messageId: string): void {
		this.db
			.prepare(`DELETE FROM message_pairs WHERE ${column}_message_id = ?`)
			.run(messageId);
	}

	prunePairs(olderThanMs: number): void {
		this.db
			.prepare("DELETE FROM message_pairs WHERE created_at < ?")
			.run(Date.now() - olderThanMs);
		this.db
			.prepare("DELETE FROM sessions WHERE expires_at < ?")
			.run(Date.now());
	}

	getSession(id: string): string | undefined {
		const row = this.db
			.prepare("SELECT data FROM sessions WHERE id = ? AND expires_at > ?")
			.get(id, Date.now()) as Row | undefined;
		return row ? String(row.data) : undefined;
	}

	putSession(id: string, data: string, expiresAt: number): void {
		this.db
			.prepare(
				"INSERT INTO sessions (id, data, expires_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at",
			)
			.run(id, data, expiresAt);
	}

	deleteSession(id: string): void {
		this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
	}
}
