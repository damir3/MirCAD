import type { ConfirmDialog } from './confirmDialog';
import type { DocumentController } from './documentController';

/** Why the document's parts cannot be deleted now, if they cannot. */
export function partDeletionBlocked(documents: Pick<DocumentController, 'parts'>): string | undefined {
	return documents.parts.length < 2 ? 'A document keeps at least one part' : undefined;
}

/** Ask whether to delete a part, with its components in the assembly. */
export async function confirmPartDeletion(
	dialog: Pick<ConfirmDialog, 'ask'>, documents: Pick<DocumentController, 'parts' | 'usage'>, id: number,
): Promise<boolean> {
	const name = documents.parts.find(part => part.id === id)?.name;
	if (name === undefined) return false;
	const usage = documents.usage(id);
	const answer = await dialog.ask({
		title: 'Delete Part',
		message: usage
			? `Delete ${name}, everything in it and its ${usage === 1 ? 'component' : `${usage} components`} in the assembly? You can undo this.`
			: `Delete ${name} and everything in it? You can undo this.`,
		buttons: [
			{ id: 'cancel', label: 'Cancel', autofocus: true },
			{ id: 'delete', label: 'Delete', tone: 'danger' },
		],
		cancelValue: 'cancel',
	});
	return answer === 'delete';
}
