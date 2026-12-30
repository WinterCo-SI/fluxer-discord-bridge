# Fluxer ⇄ Discord Bridge

A sidecar service that relays messages between Fluxer channels and Discord channels. Community managers set up bridges in a web console; nothing is configured in files per community.

- Each bridge pairs one Fluxer channel with one Discord channel, both ways or one way.
- A link can turn on **auto-bridge**: channels with the same name (ignoring case, spaces, dashes and underscores) on both sides are bridged automatically when each side has exactly one such channel. It runs when turned on and whenever a channel is created or renamed.
- New messages, edits and deletes are relayed. Attachments are re-uploaded when they fit the target's size limit and sent as links otherwise. A reply on Discord becomes a real reply on Fluxer. Discord webhooks can't reply, so a reply on Fluxer shows on Discord as a small reply line with the original sender and a jump link; it falls back to a quote on Fluxer too when the replied-to message was never bridged.
- Mentions and custom emoji that only resolve on one side become plain `@name`, `#channel` and `:emoji:` text; a mention of another bridged channel becomes a native channel mention. Relayed messages never ping anyone.
- On Discord, Fluxer messages are posted through a webhook the bridge creates, with the sender's name and avatar. On Fluxer, the bridge bot posts Discord messages itself and starts each one with the sender's name in bold, because Fluxer bots can't set a name per message. This needs no fork changes.

## Who can configure what

- **Signing in**: with a Fluxer account (OAuth2), or with the SAML identity provider Fluxer uses. A SAML sign-in is matched to a Fluxer account through Fluxer's SCIM API: the NameID must be the SCIM `userName` the IdP provisions.
- **A Fluxer community**: people with Manage Community (or Administrator, or the owner) in it, checked against Fluxer on each request.
- **Linking a Discord server**: the same person signs in with Discord once, and can link only servers where that Discord account has Manage Server. The proof is valid for 15 minutes.
- **Bridges**: anyone who can manage the Fluxer community can create, change and remove bridges to its linked Discord servers.

## Setup

1. **Fluxer**: create an application with a bot. Add `${PUBLIC_URL}/auth/fluxer/callback` as a redirect URI, and note the bot token and client secret. The bot needs View Channel, Send Messages, Attach Files and Read Message History; the console offers an invite link with those. Channel overwrites count too: the console checks the bot's permissions in each channel and disables channels where the bot is missing any.
2. **Discord**: create an application with a bot, turn on the **Message Content** intent, and add `${PUBLIC_URL}/auth/discord/callback` as an OAuth2 redirect. The bot needs View Channel, Read Message History and Manage Webhooks; the console offers an invite link per server.
3. **SAML** (optional): register the bridge as a service provider at the IdP with entity ID `SAML_ENTITY_ID` (default `PUBLIC_URL`) and ACS `${PUBLIC_URL}/auth/saml/acs`, signing responses and assertions, with the same NameID source as Fluxer's SP. SP metadata is at `/auth/saml/metadata`.
4. Copy `.env.example` to `.env`, fill it in, and run:

```sh
docker build -t fluxer-discord-bridge .
docker run -d --name fluxer-discord-bridge --env-file .env -p 8080:8080 -v bridge-data:/data fluxer-discord-bridge
```

Put it behind HTTPS; cookies are marked secure when `PUBLIC_URL` is `https://`. State lives in one SQLite file in `DATA_DIR`.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm dev   # builds, then runs with .env
```

Node 24 or newer is needed (`node:sqlite`).
