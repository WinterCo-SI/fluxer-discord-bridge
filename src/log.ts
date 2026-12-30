// SPDX-License-Identifier: AGPL-3.0-or-later

function line(level: string, message: string, fields?: Record<string, unknown>): string {
	return JSON.stringify({time: new Date().toISOString(), level, msg: message, ...fields});
}

export const log = {
	info(message: string, fields?: Record<string, unknown>): void {
		console.log(line('info', message, fields));
	},
	warn(message: string, fields?: Record<string, unknown>): void {
		console.warn(line('warn', message, fields));
	},
	error(message: string, fields?: Record<string, unknown>): void {
		console.error(line('error', message, fields));
	},
};

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
