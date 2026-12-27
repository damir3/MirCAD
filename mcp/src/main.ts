#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { TabBridge } from './bridge';
import { documentExtensions, FileAccess, stepExtensions, workingFolder } from './files';
import type { CommandHost } from './host';
import { defaultPairingFile, newToken, readPairing, savePairing } from './pairing';
import { createMirCadServer, type ServerOptions } from './server';

const defaultApp = 'https://damir3.github.io/MirCAD/';
const help = `mircad-mcp: lets an MCP client work with the document open in MirCAD.

  mircad-mcp [options]                     Works with a MirCAD tab in the browser
  mircad-mcp --headless [file] [options]   Works without a browser, on a .mircad or STEP file or an empty document

  --app <url>       Where MirCAD is served (default: ${defaultApp})
  --root <folder>   A folder whose models may be read and written; give it again for more
                    (default: the folder the server is started in, unless that is the home folder or above it)
  --pairing <file>  Where the port and token are kept (default: ${defaultPairingFile})

Without a browser there are no pictures, and the document is kept only by save_copy, in a folder of --root.
`;

/** Where MirCAD runs: the development server, the production build served locally, and the live demo. */
const knownOrigins = ['http://127.0.0.1:5174', 'http://localhost:5174', 'http://127.0.0.1:4173', 'http://localhost:4173', 'https://damir3.github.io'];

// Standard output belongs to the MCP protocol.
const log = (message: string) => console.error(`[mircad-mcp] ${message}`);

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		app: { type: 'string', default: defaultApp },
		headless: { type: 'boolean', default: false },
		root: { type: 'string', multiple: true },
		pairing: { type: 'string', default: defaultPairingFile },
		help: { type: 'boolean', default: false },
	},
});

/** Waits for a tab to connect. */
async function tabHost(): Promise<Pick<ServerOptions, 'host' | 'tab'>> {
	const saved = readPairing(values.pairing);
	const bridge = await TabBridge.start({
		port: saved?.port ?? 0,
		token: saved?.token ?? newToken(),
		origins: [...knownOrigins, new URL(values.app).origin],
		log,
	});
	if (!saved) {
		try {
			savePairing(values.pairing, bridge.code);
		} catch (error) {
			log(`Could not save the connection code, so it changes with each start: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	log(`Waiting for a MirCAD tab on port ${bridge.port}.`);
	return { host: bridge, tab: { connection: bridge, app: values.app } };
}

/** Opens the document in this process. The user named the file, so it need not be in an allowed folder. */
async function headlessHost(path: string | undefined): Promise<Pick<ServerOptions, 'host'>> {
	const module = new URL('./headless/host.mjs', import.meta.url);
	if (!existsSync(module)) throw new Error('This server was built without the modeling kernel. Run "npm run build" in the MirCAD folder, and then in mcp.');
	const file = path === undefined ? undefined
		: await new FileAccess([dirname(await realpath(path))]).read(await realpath(path), [...documentExtensions, ...stepExtensions]);
	const { startHeadless } = await import(fileURLToPath(module)) as { startHeadless(log: (message: string) => void): CommandHost };
	const host = startHeadless(log);
	if (!file) {
		log('Started without a browser, on an empty document.');
		return { host };
	}
	// The client need not wait for it, but its commands do.
	const opened = host.request('openFile', { name: file.name, data: file.data.toString('base64'), use: 'document' }, { timeout: 300_000 });
	opened.then(() => log(`Opened ${file.path}, without a browser.`), (error: Error) => log(error.message));
	return { host: {
		request: async (command, params, options) => {
			await opened;
			return host.request(command, params, options);
		},
		saved: version => host.saved?.(version),
		close: () => host.close(),
	} };
}

/** What keeps the server from starting is the user's to mend, so it is said without a stack. */
async function start(): Promise<void> {
	if (positionals.length > (values.headless ? 1 : 0)) throw new Error(values.headless ? 'Give one file to open.' : `${positionals[0]} is opened only with --headless.`);
	const files = await FileAccess.to(values.root ?? await workingFolder(process.cwd()));
	const options = await (values.headless ? headlessHost(positionals[0]) : tabHost());
	const server = serveStdio(() => createMirCadServer({ ...options, files }));
	let closing = false;
	const close = async () => {
		if (closing) return;
		closing = true;
		await Promise.allSettled([server.close(), options.host.close()]);
		process.exit(0);
	};
	process.once('SIGINT', close);
	process.once('SIGTERM', close);
	// The client went away.
	process.stdin.once('end', close);
	process.stdin.once('close', close);
	log(`Folders: ${files.folders.join(', ') || 'none; add one with --root'}.`);
}

if (values.help) {
	console.error(help);
} else {
	start().catch((error: unknown) => {
		log(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
