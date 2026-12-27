import { ICONS } from '../../../vendor/svg-sketcher/src/ui/icons';
import type { ContextMenuEntry } from '../contextMenu';
import { button, element, input } from '../dom';
import type { AgentConnection, AgentConnectionState } from './agentConnection';
import { connectionCode, readConnectionCode } from './protocol';

const stateLabels: Record<Exclude<AgentConnectionState, 'off'>, string> = {
	connecting: 'Connecting to the agent…',
	connected: 'An agent is connected',
	waiting: 'Waiting for the agent',
};

const shownEdits = 8;

/** Asks before an agent may connect, and shows in the header that one is. */
export class AgentPanel {
	private readonly dialog = element<HTMLDialogElement>('agent-dialog');
	private readonly field = input('agent-code');
	private readonly error = element('agent-error');
	private readonly indicator = button('agent-status');
	/** Shows in the sketch editor, which covers the header. */
	private readonly sketchIndicator = element('agent-sketch-status');

	constructor(
		private readonly connection: Pick<AgentConnection, 'state' | 'connect' | 'disconnect'>,
		private readonly openMenu: (anchor: HTMLButtonElement, label: string, items: ContextMenuEntry[]) => void,
		/** What agents changed in the document, the latest first. */
		private readonly edits: () => readonly string[],
	) {
		button('agent-cancel').onclick = () => this.dialog.close();
		element<HTMLFormElement>('agent-panel').onsubmit = event => {
			event.preventDefault();
			const code = readConnectionCode(this.field.value);
			if (!code) {
				this.showError('This is not a connection code. Paste the code or the link the agent gave you.');
				this.field.focus();
				return;
			}
			this.dialog.close();
			this.connection.connect(code);
		};
		this.field.oninput = () => this.showError('');
		this.dialog.addEventListener('close', () => { this.field.value = ''; });
		this.indicator.onclick = () => this.openMenu(this.indicator, 'Agent', [...this.recentEdits(), { kind: 'separator' }, this.menuItem()]);
	}

	get isOpen(): boolean { return this.dialog.open; }

	/** The item of the File menu, and of the indicator's. */
	menuItem(): ContextMenuEntry {
		return this.connection.state === 'off'
			? { kind: 'action', id: 'connect-agent', label: 'Connect Agent…', icon: ICONS.agent, onSelect: () => this.ask() }
			: { kind: 'action', id: 'disconnect-agent', label: 'Disconnect Agent', icon: ICONS.agent, onSelect: () => this.connection.disconnect() };
	}

	private recentEdits(): ContextMenuEntry[] {
		return this.edits().slice(0, shownEdits)
			.map((label, index) => ({ kind: 'action', id: `agent-edit-${index}`, label, blocked: 'A change the agent made. Undo takes changes back in order.', onSelect: () => {} }));
	}

	/** Takes the code of a connection link off the address, and asks whether to use it. */
	readLink(): void {
		if (!location.hash.startsWith('#mcp=')) return;
		const code = readConnectionCode(location.hash);
		history.replaceState(history.state, '', location.pathname + location.search);
		if (code) this.ask(connectionCode(code));
	}

	refresh(): void {
		const { state } = this.connection;
		this.indicator.hidden = this.sketchIndicator.hidden = state === 'off';
		if (state === 'off') return;
		this.indicator.dataset.state = this.sketchIndicator.dataset.state = state;
		this.sketchIndicator.textContent = stateLabels[state];
		this.indicator.title = stateLabels[state];
		this.indicator.setAttribute('aria-label', stateLabels[state]);
	}

	private ask(code = ''): void {
		this.field.value = code;
		this.showError('');
		if (!this.dialog.open) this.dialog.showModal();
		(code ? button('agent-connect') : this.field).focus();
	}

	private showError(message: string): void {
		this.error.textContent = message;
		this.error.hidden = !message;
		this.field.setAttribute('aria-invalid', String(Boolean(message)));
	}
}
