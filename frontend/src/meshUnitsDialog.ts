import { button, element, segmented, select } from './dom';
import type { Point3 } from './modelProtocol';
import { meshUnits, type MeshUnit, type MeshUnits } from './referenceFile';

const millimeters = new Intl.NumberFormat('en', { maximumFractionDigits: 3, useGrouping: false });

/** Asks what an STL file leaves out: its units and which way is up. */
export class MeshUnitsDialog {
	private readonly dialog = element<HTMLDialogElement>('mesh-units-dialog');
	private readonly name = element('mesh-units-name');
	private readonly unit = select('mesh-units-unit');
	private readonly up = segmented<MeshUnits['up']>('mesh-units-up');
	private readonly size = element('mesh-units-size');
	private extent: Point3 = [0, 0, 0];
	private answer: ((units: MeshUnits | undefined) => void) | undefined;

	constructor() {
		button('mesh-units-cancel').onclick = () => this.finish(undefined);
		element<HTMLFormElement>('mesh-units-panel').onsubmit = event => {
			event.preventDefault();
			this.finish(this.units());
		};
		this.dialog.addEventListener('close', () => this.finish(undefined));
		this.unit.onchange = () => this.showSize();
		this.up.onchange = () => this.showSize();
	}

	get isOpen(): boolean {
		return this.dialog.open;
	}

	/** The answer, or undefined when the user gives the file up. */
	ask(fileName: string, extent: Point3): Promise<MeshUnits | undefined> {
		this.finish(undefined);
		this.extent = extent;
		this.name.textContent = fileName;
		this.unit.value = 'mm';
		this.up.value = 'z';
		this.showSize();
		this.dialog.showModal();
		return new Promise(resolve => { this.answer = resolve; });
	}

	private units(): MeshUnits {
		return { scale: meshUnits[this.unit.value as MeshUnit], up: this.up.value };
	}

	private showSize(): void {
		const { scale, up } = this.units();
		const [x, y, z] = this.extent;
		this.size.textContent = `${(up === 'z' ? [x, y, z] : [x, z, y]).map(value => millimeters.format(value * scale)).join(' × ')} mm`;
	}

	private finish(units: MeshUnits | undefined): void {
		const answer = this.answer;
		this.answer = undefined;
		if (this.dialog.open) this.dialog.close();
		answer?.(units);
	}
}
