function field(value: string): string {
	return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** Lines of text fields as CSV. */
export const csv = (lines: readonly string[][]) => lines.map(line => line.map(field).join(',')).join('\r\n') + '\r\n';
