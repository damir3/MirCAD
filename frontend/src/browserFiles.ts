import { projectFileType } from './projectFile';

export function download(contents: BlobPart, name: string, type: string): void {
	const url = URL.createObjectURL(new Blob([contents], { type }));
	const link = document.createElement('a');
	link.href = url;
	link.download = name;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function pickProjectFile(suggestedName: string): Promise<FileSystemFileHandle | null | undefined> {
	const pickerWindow = window as Window & {
		showSaveFilePicker?(options: {
			suggestedName: string;
			types: { description: string; accept: Record<string, string[]> }[];
			excludeAcceptAllOption: boolean;
		}): Promise<FileSystemFileHandle>;
	};
	try {
		return await pickerWindow.showSaveFilePicker?.({
			suggestedName,
			types: [{ description: 'MirCAD document', accept: { [projectFileType]: ['.mircad'] } }],
			excludeAcceptAllOption: true,
		});
	} catch (error) {
		if (error instanceof DOMException) {
			if (error.name === 'AbortError') return null;
			if (error.name === 'SecurityError') return undefined;
		}
		throw error;
	}
}
