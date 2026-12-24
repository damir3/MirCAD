import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readConnectionCode, connectionCode, type ConnectionCode } from '../../frontend/src/automation/protocol';

export const defaultPairingFile = join(homedir(), '.mircad', 'mcp.json');

/** The saved port and token, or undefined when there are none that can be used. */
export function readPairing(file: string): ConnectionCode | undefined {
	try {
		const { port, token } = JSON.parse(readFileSync(file, 'utf8')) as Partial<ConnectionCode>;
		return readConnectionCode(connectionCode({ port: port!, token: token! }));
	} catch {
		return undefined;
	}
}

/** Keep the port and token, so that a tab finds the server again after it restarts. Only the user may read them. */
export function savePairing(file: string, { port, token }: ConnectionCode): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, JSON.stringify({ port, token }, undefined, '\t') + '\n', { mode: 0o600 });
}

export const newToken = (): string => randomBytes(24).toString('base64url');
