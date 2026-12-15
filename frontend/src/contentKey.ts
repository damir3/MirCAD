const byteKeys = new WeakMap<Uint8Array, string>();

/** FNV-1a over the bytes, remembered per array: imported solids are large and rarely change. */
function bytesKey(bytes: Uint8Array): string {
	let key = byteKeys.get(bytes);
	if (key === undefined) {
		let hash = 0x811c9dc5;
		for (let index = 0; index < bytes.length; index++) {
			hash ^= bytes[index];
			hash = Math.imul(hash, 0x01000193);
		}
		key = `#bytes:${bytes.length}:${(hash >>> 0).toString(36)}`;
		byteKeys.set(bytes, key);
	}
	return key;
}

/** A string that is equal for equal JSON-like values, with byte arrays reduced to a hash. */
export function contentKey(value: unknown): string {
	return JSON.stringify(value, (_key, entry: unknown) => entry instanceof Uint8Array ? bytesKey(entry) : entry);
}
