// SPDX-License-Identifier: AGPL-3.0-or-later

import {EventEmitter} from 'node:events';
import WebSocket from 'ws';
import {z} from 'zod';

const PayloadSchema = z.object({
	op: z.number().int(),
	d: z.unknown().optional(),
	s: z.number().int().nullish(),
	t: z.string().nullish(),
});
type Payload = z.infer<typeof PayloadSchema>;

const HelloSchema = z.object({heartbeat_interval: z.number().positive()});
const ReadySchema = z.object({session_id: z.string()});

const NON_RESUMABLE_CLOSE_CODES = new Set([4004, 4010, 4011, 4012]);

// The bridge reads messages and guild structure only.
const IGNORED_EVENTS = [
	'TYPING_START',
	'PRESENCE_UPDATE',
	'MESSAGE_REACTION_ADD',
	'MESSAGE_REACTION_REMOVE',
	'MESSAGE_REACTION_REMOVE_ALL',
	'MESSAGE_REACTION_REMOVE_EMOJI',
	'VOICE_STATE_UPDATE',
	'PASSIVE_UPDATES',
];

export interface GatewayLogger {
	info(message: string): void;
	warn(message: string): void;
}

/**
 * Minimal Fluxer gateway session: heartbeats, resume and reconnect with backoff.
 * Emits `dispatch` with (eventName, data) for every Dispatch.
 */
export class FluxerGateway extends EventEmitter<{dispatch: [string, unknown]}> {
	private socket: WebSocket | undefined;
	private heartbeatTimer: NodeJS.Timeout | undefined;
	private sequence: number | null = null;
	private sessionId: string | undefined;
	private acknowledged = true;
	private reconnectAttempts = 0;
	private stopped = false;

	constructor(
		private readonly url: string,
		private readonly token: string,
		private readonly logger: GatewayLogger,
	) {
		super();
	}

	connect(): void {
		this.stopped = false;
		const url = new URL(this.url);
		url.searchParams.set('v', '1');
		url.searchParams.set('encoding', 'json');
		const socket = new WebSocket(url);
		this.socket = socket;
		socket.on('message', (raw) => this.onMessage(socket, raw.toString()));
		socket.on('close', (code, reason) => this.onClose(socket, code, reason.toString()));
		socket.on('error', (error) => this.logger.warn(`Fluxer gateway socket error: ${error.message}`));
	}

	close(): void {
		this.stopped = true;
		clearInterval(this.heartbeatTimer);
		this.socket?.close(1000);
	}

	private send(socket: WebSocket, payload: Payload): void {
		if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
	}

	private onMessage(socket: WebSocket, raw: string): void {
		const payload = PayloadSchema.parse(JSON.parse(raw));
		switch (payload.op) {
			case 10: {
				this.startHeartbeat(socket, HelloSchema.parse(payload.d).heartbeat_interval);
				if (this.sessionId && this.sequence !== null) {
					this.send(socket, {op: 6, d: {token: this.token, session_id: this.sessionId, seq: this.sequence}});
				} else {
					this.identify(socket);
				}
				break;
			}
			case 11:
				this.acknowledged = true;
				break;
			case 1:
				this.send(socket, {op: 1, d: this.sequence});
				break;
			case 7:
				socket.close(4000, 'Reconnect requested');
				break;
			case 9:
				this.sessionId = undefined;
				this.sequence = null;
				this.identify(socket);
				break;
			case 0: {
				if (typeof payload.s === 'number') this.sequence = payload.s;
				if (payload.t === 'READY') {
					this.sessionId = ReadySchema.parse(payload.d).session_id;
					this.reconnectAttempts = 0;
					this.logger.info('Fluxer gateway ready');
				} else if (payload.t === 'RESUMED') {
					this.reconnectAttempts = 0;
					this.logger.info('Fluxer gateway resumed');
				}
				if (payload.t) this.emit('dispatch', payload.t, payload.d);
				break;
			}
		}
	}

	private identify(socket: WebSocket): void {
		this.send(socket, {
			op: 2,
			d: {
				token: this.token,
				properties: {os: process.platform, browser: 'fluxer-discord-bridge', device: 'fluxer-discord-bridge'},
				ignored_events: IGNORED_EVENTS,
			},
		});
	}

	private startHeartbeat(socket: WebSocket, interval: number): void {
		clearInterval(this.heartbeatTimer);
		this.acknowledged = true;
		this.heartbeatTimer = setInterval(() => {
			if (!this.acknowledged) {
				socket.terminate();
				return;
			}
			this.acknowledged = false;
			this.send(socket, {op: 1, d: this.sequence});
		}, interval);
	}

	private onClose(socket: WebSocket, code: number, reason: string): void {
		if (socket !== this.socket) return;
		clearInterval(this.heartbeatTimer);
		if (this.stopped) return;
		if (code === 4004) {
			this.logger.warn('Fluxer gateway rejected the bot token; not reconnecting');
			return;
		}
		if (NON_RESUMABLE_CLOSE_CODES.has(code)) {
			this.sessionId = undefined;
			this.sequence = null;
		}
		const delay = Math.min(30_000, 1000 * 2 ** this.reconnectAttempts) + Math.floor(Math.random() * 1000);
		this.reconnectAttempts++;
		this.logger.warn(`Fluxer gateway closed (${code} ${reason}); reconnecting in ${delay} ms`);
		setTimeout(() => this.connect(), delay);
	}
}
