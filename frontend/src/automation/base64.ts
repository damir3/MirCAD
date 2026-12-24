/** A multiple of three, so that the pieces join without padding, and small enough to pass as arguments. */
const piece = 3 * 8192;

export function toBase64(bytes: Uint8Array): string {
	const pieces: string[] = [];
	for (let offset = 0; offset < bytes.length; offset += piece) {
		pieces.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + piece))));
	}
	return pieces.join('');
}

/** Throws when the text is not base64. */
export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}
