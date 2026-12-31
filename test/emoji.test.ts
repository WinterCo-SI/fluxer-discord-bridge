// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Client } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { FluxerRest } from "../src/fluxer/rest.ts";
import { EmojiMirrors } from "../src/relay/emoji.ts";
import { Store } from "../src/store.ts";

function setup() {
	const store = new Store(":memory:");
	const fluxer = new FluxerRest(
		{
			api: "https://fluxer.example/api",
			gateway: "wss://fluxer.example/gateway",
			media: "https://fluxer.example/media",
			webapp: "https://fluxer.example",
		},
		"token",
	);
	const createAppEmoji = vi.fn(async ({ name }: { name: string }) => ({
		id: "9001",
		name,
		animated: false,
	}));
	const discord = {
		application: { emojis: { create: createAppEmoji } },
		rest: { get: vi.fn(async () => ({ animated: false })) },
	} as unknown as Client;
	const mirrors = new EmojiMirrors({ store, fluxer, discord });
	return { store, fluxer, discord, mirrors, createAppEmoji };
}

function stubImage() {
	return vi.stubGlobal(
		"fetch",
		vi.fn(
			async () => new Response(new Blob(["image"], { type: "image/webp" })),
		),
	);
}

describe("EmojiMirrors", () => {
	it("uploads a Fluxer emoji as a Discord application emoji and reuses it", async () => {
		const { mirrors, createAppEmoji } = setup();
		stubImage();
		const first = await mirrors.toDiscord("hi <:blob:1234>");
		const second = await mirrors.toDiscord("again <:blob:1234>");
		expect(first).toBe("hi <:blob_1234:9001>");
		expect(second).toBe("again <:blob_1234:9001>");
		expect(createAppEmoji).toHaveBeenCalledTimes(1);
	});

	it("leaves :name: when the mirror fails", async () => {
		const { mirrors, createAppEmoji } = setup();
		stubImage();
		createAppEmoji.mockRejectedValueOnce(new Error("nope"));
		expect(await mirrors.toDiscord("<:blob:1234>")).toBe(":blob:");
	});

	it("mirrors a Discord emoji into the bridged Fluxer guild", async () => {
		const { mirrors, fluxer } = setup();
		stubImage();
		const create = vi
			.spyOn(fluxer, "createGuildEmoji")
			.mockResolvedValue("777");
		expect(await mirrors.toFluxer("x <:blob:555>", "100")).toBe(
			"x <:blob_555:777>",
		);
		expect(create).toHaveBeenCalledWith("100", "blob_555", expect.any(Blob));
	});

	it("maps a mirrored emoji back to its original instead of mirroring again", async () => {
		const { store, mirrors, fluxer, createAppEmoji } = setup();
		stubImage();
		vi.spyOn(fluxer, "createGuildEmoji").mockResolvedValue("777");
		// Discord emoji 555 -> Fluxer 777, then Fluxer 777 comes back to Discord.
		await mirrors.toFluxer("<:blob:555>", "100");
		expect(await mirrors.toDiscord("<:blob_555:777>")).toBe("<:blob_555:555>");
		// And Discord 555 comes back to Fluxer.
		expect(await mirrors.toFluxer("<:blob_555:555>", "100")).toBe(
			"<:blob_555:777>",
		);
		expect(createAppEmoji).not.toHaveBeenCalled();
		expect(store.emojiMirror("discord", "555")?.targetId).toBe("777");
	});

	it("evicts the least recently used mirrored emoji when Fluxer slots are full", async () => {
		const { mirrors, fluxer } = setup();
		stubImage();
		const create = vi.spyOn(fluxer, "createGuildEmoji");
		create.mockResolvedValueOnce("777");
		create.mockRejectedValueOnce(
			new Error('POST failed with 400: {"code":"MAX_EMOJIS"}'),
		);
		create.mockResolvedValueOnce("888");
		const remove = vi.spyOn(fluxer, "deleteGuildEmoji").mockResolvedValue();
		await mirrors.toFluxer("<:old:1>", "100");
		await mirrors.toFluxer("<:old:1>", "100"); // refresh last_used
		await mirrors.toFluxer("<:new:2>", "100");
		expect(remove).toHaveBeenCalledWith("100", "777");
		expect(await mirrors.toFluxer("<:new:2>", "100")).toBe("<:new_2:888>");
	});
});
