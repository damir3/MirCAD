import { constants } from 'node:fs';
import { chmod, lstat, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { gcodeExtensions } from '../../frontend/src/cam/gcodeExtensions';
import { AgentError, maxFileSize } from '../../frontend/src/automation/protocol';

export const documentExtensions = ['.mircad'] as const;
export const stepExtensions = ['.step', '.stp'] as const;
export const meshExtensions = ['.stl', '.3mf'] as const;
/** What is written of flat patterns. */
export const flatExtensions = ['.dxf', '.csv'] as const;

/** Programs of milling machines, and the sheet for whoever sets one up. */
export const programExtensions = ['.nc', '.ngc', '.tap', '.html'] as const;

/** G-code of other programs, to play it. */
export const gcodeFiles: readonly string[] = gcodeExtensions;

const listedFiles = 20;
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Whether a path is a folder or something in it. Both are real paths. */
function inside(folder: string, path: string): boolean {
	const way = relative(folder, path);
	return way === '' || (way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way));
}

/**
 * The folder the server was started in, unless it holds the user's home folder: some clients start
 * servers in the home folder or at the root of the disk, which is no choice of a working folder.
 */
export async function workingFolder(folder: string, home = homedir()): Promise<string[]> {
	const [real, realHome] = await Promise.all([realpath(folder), realpath(home).catch(() => home)]);
	return inside(real, realHome) ? [] : [real];
}

/** Reads and writes models in the folders that the user allowed, and nowhere else. */
export class FileAccess {
	/** `folders` are real paths, without links. */
	constructor(readonly folders: readonly string[], private readonly limit = maxFileSize) {}

	/** Allows folders by any of their paths. Fails when one is not there. */
	static async to(folders: readonly string[]): Promise<FileAccess> {
		const real: string[] = [];
		for (const folder of folders) {
			const path = await realpath(folder);
			if (!(await stat(path)).isDirectory()) throw new Error(`${folder} is not a folder.`);
			if (!real.includes(path)) real.push(path);
		}
		return new FileAccess(real);
	}

	async read(path: string, extensions: readonly string[]): Promise<{ path: string; name: string; data: Buffer }> {
		this.checkExtension(path, extensions);
		const { real, missing } = await this.locate(path);
		if (missing.length) throw await this.notFound(real, missing, extensions);
		// A link may lead to a file of another kind.
		this.checkExtension(real, extensions);
		// Without waiting, in case it is a pipe.
		const file = await open(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		try {
			const info = await file.stat();
			if (!info.isFile()) throw new AgentError('invalid_request', `${real} is not a file.`);
			if (info.size > this.limit) throw this.tooLarge(info.size);
			return { path: real, name: basename(path), data: await file.readFile() };
		} finally {
			await file.close();
		}
	}

	/** Where a file can be written. Ask before the work of making it, as `write` checks again. */
	async target(path: string, extensions: readonly string[], overwrite: boolean): Promise<string> {
		this.checkExtension(path, extensions);
		const { real, missing } = await this.locate(dirname(this.absolute(path)));
		if (missing.length) throw new AgentError('not_found', `There is no folder ${join(real, ...missing)}. Nothing was written.`);
		const target = join(real, basename(path));
		const found = await lstat(target).catch((error: unknown) => {
			if (codeOf(error) === 'ENOENT') return undefined;
			throw error;
		});
		if (!found) return target;
		if (!found.isFile()) throw new AgentError('not_allowed', `${target} is a ${found.isDirectory() ? 'folder' : 'link'}, not a file. Nothing was written.`);
		if (!overwrite) throw this.exists(target);
		return target;
	}

	/** Writes the whole file or nothing: what it replaces stays until the new one is complete. */
	async write(target: string, data: Uint8Array, overwrite: boolean): Promise<void> {
		const draft = overwrite ? join(dirname(target), `.${basename(target)}.${randomBytes(6).toString('hex')}`) : target;
		// Fails if anything is there, a link too.
		const file = await open(draft, 'wx').catch((error: unknown) => {
			throw codeOf(error) === 'EEXIST' ? this.exists(target) : error;
		});
		try {
			try {
				await file.writeFile(data);
			} finally {
				await file.close();
			}
			if (!overwrite) return;
			const old = await lstat(target).catch(() => undefined);
			if (old?.isFile()) await chmod(draft, old.mode);
			await rename(draft, target);
		} catch (error) {
			await rm(draft, { force: true });
			throw error;
		}
	}

	private absolute(path: string): string {
		if (!this.folders.length) {
			throw new AgentError('not_allowed', 'This server may not use any folder yet. Ask the user to add --root and a folder to the arguments of the MirCAD server in the settings of this client.');
		}
		const full = path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
		return resolve(this.folders[0], full);
	}

	/** The real path as far as it exists, and what is missing after it. Refuses what is not in an allowed folder, there or not. */
	private async locate(path: string): Promise<{ real: string; missing: string[] }> {
		const missing: string[] = [];
		let known = this.absolute(path);
		let real: string | undefined;
		while (real === undefined) {
			try {
				real = await realpath(known);
			} catch (error) {
				if (!['ENOENT', 'ENOTDIR'].includes(codeOf(error) ?? '') || dirname(known) === known) throw error;
				missing.unshift(basename(known));
				known = dirname(known);
			}
		}
		if (!this.folders.some(folder => inside(folder, join(real, ...missing)))) {
			throw new AgentError('not_allowed', `${path} is not in a folder this server may use. Folders: ${this.folders.join(', ')}. The user can allow another one with --root in the arguments of the MirCAD server.`);
		}
		return { real, missing };
	}

	private checkExtension(path: string, extensions: readonly string[]): void {
		if (!extensions.includes(extname(path).toLowerCase())) {
			throw new AgentError('invalid_request', `The name of the file has to end in ${extensions.join(', ').replace(/, ([^,]*)$/, ' or $1')}: ${basename(path)} does not.`);
		}
	}

	private async notFound(folder: string, missing: readonly string[], extensions: readonly string[]): Promise<AgentError> {
		const names = missing.length === 1 ? await readdir(folder).catch(() => []) : [];
		const files = names.filter(name => extensions.includes(extname(name).toLowerCase())).sort();
		return new AgentError('not_found', `There is no file ${join(folder, ...missing)}.`,
			files.length ? { filesThere: files.slice(0, listedFiles), ...(files.length > listedFiles ? { more: files.length - listedFiles } : {}) } : undefined);
	}

	private exists(path: string): AgentError {
		return new AgentError('file_exists', `${path} exists. Nothing was written. Choose another name, or replace it with overwrite: true if the user wants that.`);
	}

	private tooLarge(size: number): AgentError {
		return new AgentError('failed', `The file has ${Math.ceil(size / 1024 ** 2)} MB. The limit is ${Math.floor(this.limit / 1024 ** 2)} MB.`);
	}
}
