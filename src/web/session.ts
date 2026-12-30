// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomBytes, timingSafeEqual} from 'node:crypto';
import type {Context, MiddlewareHandler} from 'hono';
import {getSignedCookie, setSignedCookie} from 'hono/cookie';
import {z} from 'zod';
import type {Store} from '../store.ts';

const COOKIE = 'fdb_session';
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

const SessionSchema = z.object({
	csrf: z.string(),
	user: z
		.object({
			id: z.string(),
			name: z.string(),
			avatarUrl: z.string().optional(),
			via: z.enum(['fluxer', 'saml']),
		})
		.optional(),
	/** An OAuth round trip in progress. */
	pending: z
		.object({
			kind: z.enum(['fluxer', 'discord']),
			state: z.string(),
			verifier: z.string().optional(),
			fluxerGuildId: z.string().optional(),
		})
		.optional(),
	/** Discord servers this person can manage, from their last Discord sign-in. */
	discord: z
		.object({
			userId: z.string(),
			name: z.string(),
			guilds: z.array(z.object({id: z.string(), name: z.string(), icon: z.string().nullable()})),
			at: z.number(),
		})
		.optional(),
	flash: z.object({kind: z.enum(['ok', 'error']), text: z.string()}).optional(),
});
export type SessionData = z.infer<typeof SessionSchema>;

export class Session {
	readonly id: string;
	data: SessionData;
	private dirty = false;

	constructor(id: string, data: SessionData) {
		this.id = id;
		this.data = data;
	}

	update(patch: Partial<SessionData>): void {
		this.data = {...this.data, ...patch};
		this.dirty = true;
	}

	/** Reads and clears the flash message. */
	takeFlash(): SessionData['flash'] {
		const flash = this.data.flash;
		if (flash) this.update({flash: undefined});
		return flash;
	}

	get changed(): boolean {
		return this.dirty;
	}

	checkCsrf(token: unknown): boolean {
		if (typeof token !== 'string') return false;
		const expected = Buffer.from(this.data.csrf);
		const actual = Buffer.from(token);
		return expected.length === actual.length && timingSafeEqual(expected, actual);
	}
}

export function randomToken(bytes = 32): string {
	return randomBytes(bytes).toString('base64url');
}

export type SessionEnv = {Variables: {session: Session}};

export function sessionMiddleware(store: Store, secret: string, secure: boolean): MiddlewareHandler<SessionEnv> {
	return async (c, next) => {
		const cookieId = await getSignedCookie(c, secret, COOKIE);
		const raw = cookieId ? store.getSession(cookieId) : undefined;
		const parsed = raw ? SessionSchema.safeParse(JSON.parse(raw)) : undefined;
		c.set(
			'session',
			cookieId && parsed?.success
				? new Session(cookieId, parsed.data)
				: new Session(randomToken(), {csrf: randomToken(24)}),
		);
		await next();
		// rotateSession may have replaced the session during the request.
		const session = c.get('session');
		if (session.changed || cookieId !== session.id) {
			store.putSession(session.id, JSON.stringify(session.data), Date.now() + TTL_MS);
			await setSignedCookie(c, COOKIE, session.id, secret, {
				httpOnly: true,
				secure,
				sameSite: 'Lax',
				path: '/',
				maxAge: TTL_MS / 1000,
			});
		}
	};
}

/** Starts a fresh session after sign-in, so an earlier cookie can't be reused. */
export function rotateSession(c: Context<SessionEnv>, store: Store, data: SessionData): Session {
	const old = c.get('session');
	store.deleteSession(old.id);
	const session = new Session(randomToken(), {...data, csrf: randomToken(24)});
	session.update({});
	c.set('session', session);
	return session;
}
