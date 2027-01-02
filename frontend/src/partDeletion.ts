import type { ConfirmDialog } from './confirmDialog';
import type { DocumentController } from './documentController';

/** Why the document's parts cannot be deleted now, if they cannot. */
export function partDeletionBlocked(documents: Pick<DocumentController, 'parts'>): string | undefined {
	return documents.parts.length < 2 ? 'A document keeps at least one part' : undefined;
}

/** Ask whether to delete a part, with its components in the assembly and its milling setups. */
export async function confirmPartDeletion(
	dialog: Pick<ConfirmDialog, 'ask'>, documents: Pick<DocumentController, 'parts' | 'usage' | 'setupUsage'>, id: number,
): Promise<boolean> {
	const name = documents.parts.find(part => part.id === id)?.name;
	if (name === undefined) return false;
	const counted = (count: number, name: string) => count === 0 ? [] : [count === 1 ? `its ${name}` : `its ${count} ${name}s`];
	const components = counted(documents.usage(id), 'component').map(text => `${text} in the assembly`);
	const lost = ['everything in it', ...components, ...counted(documents.setupUsage(id), 'milling setup')];
	const answer = await dialog.ask({
		title: 'Delete Part',
		message: `Delete ${[name, ...lost].slice(0, -1).join(', ')} and ${lost.at(-1)}? You can undo this.`,
		buttons: [
			{ id: 'cancel', label: 'Cancel', autofocus: true },
			{ id: 'delete', label: 'Delete', tone: 'danger' },
		],
		cancelValue: 'cancel',
	});
	return answer === 'delete';
}
