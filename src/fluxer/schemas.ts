// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";

// Gateway dispatches are outside input; only the fields the bridge reads are
// declared, and unknown fields pass through untouched.

export const UserSchema = z.object({
	id: z.string(),
	username: z.string(),
	global_name: z.string().nullish(),
	avatar: z.string().nullish(),
	bot: z.boolean().optional(),
});
export type FluxerUser = z.infer<typeof UserSchema>;

export const MemberSchema = z.object({
	user: UserSchema.optional(),
	nick: z.string().nullish(),
	avatar: z.string().nullish(),
	roles: z.array(z.string()).default([]),
});
export type FluxerMember = z.infer<typeof MemberSchema>;

export const RoleSchema = z.object({
	id: z.string(),
	name: z.string(),
	permissions: z
		.union([z.string(), z.number()])
		.transform((value) => BigInt(value)),
	position: z.number(),
});
export type FluxerRole = z.infer<typeof RoleSchema>;

export const OverwriteSchema = z.object({
	id: z.string(),
	type: z.number(),
	allow: z.union([z.string(), z.number()]).transform((value) => BigInt(value)),
	deny: z.union([z.string(), z.number()]).transform((value) => BigInt(value)),
});
export type FluxerOverwrite = z.infer<typeof OverwriteSchema>;

export const ChannelSchema = z.object({
	id: z.string(),
	type: z.number(),
	name: z.string().nullish(),
	parent_id: z.string().nullish(),
	position: z.number().optional(),
	guild_id: z.string().optional(),
	permission_overwrites: z.array(OverwriteSchema).default([]),
});
export type FluxerChannel = z.infer<typeof ChannelSchema>;

export const GuildSchema = z.object({
	id: z.string(),
	name: z.string(),
	icon: z.string().nullish(),
	owner_id: z.string(),
	unavailable: z.boolean().optional(),
	roles: z.array(RoleSchema).default([]),
	channels: z.array(ChannelSchema).default([]),
});
export type FluxerGuild = z.infer<typeof GuildSchema>;

// Fluxer's Guild Create and Guild Sync carry a guild ready object: name, icon
// and owner_id sit in a nested `properties` guild record next to the top-level
// roles and channels. Guild Update sends the guild record flat. Lift
// `properties` so both shapes parse as one guild.
function liftProperties(data: unknown): unknown {
	if (typeof data !== "object" || data === null || !("properties" in data))
		return data;
	const { properties, ...rest } = data as { properties: unknown };
	return typeof properties === "object" && properties !== null
		? { ...properties, ...rest }
		: data;
}

export const GuildCreateSchema = z.preprocess(
	liftProperties,
	GuildSchema.or(
		// A guild that is still loading arrives without name, owner or channels.
		z.object({ id: z.string(), unavailable: z.literal(true) }),
	),
);

export const GuildDeleteSchema = z.object({
	id: z.string(),
	unavailable: z.boolean().optional(),
});

export const RoleEventSchema = z.object({
	guild_id: z.string(),
	role: RoleSchema,
});
export const RoleDeleteSchema = z.object({
	guild_id: z.string(),
	role_id: z.string(),
});

export const AttachmentSchema = z.object({
	id: z.string(),
	filename: z.string(),
	size: z.number(),
	url: z.string().nullish(),
	description: z.string().nullish(),
});
export type FluxerAttachment = z.infer<typeof AttachmentSchema>;

const EmbedMediaSchema = z.object({ url: z.string().nullish() }).nullish();
const EmbedSchema = z.object({
	type: z.string().nullish(),
	url: z.string().nullish(),
	image: EmbedMediaSchema,
	video: EmbedMediaSchema,
	thumbnail: EmbedMediaSchema,
});

const MessageBaseSchema = z.object({
	id: z.string(),
	channel_id: z.string(),
	guild_id: z.string().optional(),
	author: UserSchema,
	member: MemberSchema.optional(),
	webhook_id: z.string().nullish(),
	type: z.number(),
	content: z.string().default(""),
	edited_timestamp: z.string().nullish(),
	mentions: z
		.array(UserSchema.extend({ member: MemberSchema.optional() }))
		.default([]),
	users: z.array(UserSchema).default([]),
	attachments: z.array(AttachmentSchema).default([]),
	stickers: z
		.array(
			z.object({
				id: z.string(),
				name: z.string(),
				animated: z.boolean().default(false),
			}),
		)
		.default([]),
	embeds: z.array(EmbedSchema).default([]),
});

export const MessageSchema = MessageBaseSchema.extend({
	referenced_message: MessageBaseSchema.nullish(),
});
export type FluxerMessage = z.infer<typeof MessageSchema>;

export const MessageDeleteSchema = z.object({
	id: z.string(),
	channel_id: z.string(),
});
export const MessageDeleteBulkSchema = z.object({
	ids: z.array(z.string()),
	channel_id: z.string(),
});

export const ReadyUserSchema = z.object({ user: UserSchema });

export const ScimListSchema = z.object({
	Resources: z
		.array(
			z.object({
				id: z.string(),
				userName: z.string(),
				active: z.boolean().optional(),
			}),
		)
		.default([]),
});

export const OAuthTokenSchema = z.object({
	access_token: z.string(),
	token_type: z.string(),
});
