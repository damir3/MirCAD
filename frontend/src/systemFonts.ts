import type { ConfirmDialog } from './confirmDialog';

export interface FontBrowser {
	/** Undefined where the browser gives pages no fonts of the computer. */
	queryLocalFonts?: () => Promise<unknown>;
	/** What the user has decided about the fonts; 'prompt' until then. */
	permission(): Promise<PermissionState>;
}

export function fontBrowser(host: Window & Pick<FontBrowser, 'queryLocalFonts'> = window): FontBrowser {
	return {
		queryLocalFonts: host.queryLocalFonts && (async () => host.queryLocalFonts?.()),
		permission: async () => {
			try {
				return (await host.navigator.permissions.query({ name: 'local-fonts' as PermissionName })).state;
			} catch {
				return 'prompt';
			}
		},
	};
}

/**
 * Asks for the computer's fonts when a document has texts in one. The browser asks the user only
 * right after a click, so opening a file is not enough: the dialog's button is that click.
 */
export class SystemFontAccess {
	/** Fonts already asked about since a file was opened. */
	private readonly asked = new Set<string>();
	private asking = false;

	constructor(
		private readonly browser: FontBrowser,
		private readonly dialog: Pick<ConfirmDialog, 'ask' | 'open'>,
		/** Loads the fonts that were missing and builds what waits for them. */
		private readonly granted: () => void,
		private readonly show: (message: string, error?: boolean) => void,
	) {}

	/** Another file is open: ask again, whatever the answer was. */
	forget(): void {
		this.asked.clear();
	}

	async request(missing: Iterable<string>): Promise<void> {
		const { queryLocalFonts } = this.browser;
		const fonts = [...new Set(missing)].filter(font => !this.asked.has(font));
		if (!queryLocalFonts || !fonts.length || this.asking || this.dialog.open) return;
		this.asking = true;
		try {
			// With access given the font is not on this computer; with access refused the browser asks no more.
			if (await this.browser.permission() !== 'prompt') return;
			for (const font of fonts) this.asked.add(font);
			const answer = await this.dialog.ask({
				title: 'Use fonts from this computer?',
				message: 'Texts in this document use fonts that MirCAD does not include. To build them, MirCAD needs access to the fonts installed on this computer. The browser will ask you to confirm.',
				details: { heading: fonts.length === 1 ? 'Font' : 'Fonts', items: fonts },
				buttons: [
					{ id: 'cancel', label: 'Not Now' },
					{ id: 'allow', label: 'Allow Fonts', tone: 'primary', autofocus: true },
				],
				cancelValue: 'cancel',
			});
			if (answer !== 'allow') return;
			await queryLocalFonts().catch(() => undefined);
			if (await this.browser.permission() === 'granted') this.granted();
			else this.show('The browser gave no access to the fonts on this computer. Edit the sketch to load the font from a file or to choose another one.', true);
		} finally {
			this.asking = false;
		}
	}
}
