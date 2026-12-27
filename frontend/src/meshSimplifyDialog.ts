import { setBlocked } from './blocked';
import { button, element, input } from './dom';
import { simplifyAbove } from './meshSimplify';

export interface MeshReduction {
	/** What share of the triangles to keep, from 0 to 1. */
	share: number;
	/** How far the mesh may move from where it was, in millimeters. */
	tolerance: number;
}

/** The fewest triangles the slider goes down to. */
const fewest = 50_000;
const steps = 100;

/** Offers to leave out triangles of a mesh that has too many to work with smoothly. */
export class MeshSimplifyDialog {
	private readonly dialog = element<HTMLDialogElement>('mesh-simplify-dialog');
	private readonly name = element('mesh-simplify-name');
	private readonly count = element('mesh-simplify-count');
	private readonly triangles = input('mesh-simplify-triangles');
	private readonly target = element('mesh-simplify-target');
	private readonly tolerance = input('mesh-simplify-tolerance');
	private readonly apply = button('mesh-simplify-apply');
	private total = 0;
	private answer: ((reduction: MeshReduction | 'keep' | undefined) => void) | undefined;

	constructor() {
		button('mesh-simplify-cancel').onclick = () => this.finish(undefined);
		button('mesh-simplify-keep').onclick = () => this.finish('keep');
		element<HTMLFormElement>('mesh-simplify-panel').onsubmit = event => {
			event.preventDefault();
			if (this.tolerance.valueAsNumber > 0) this.finish({ share: this.left() / this.total, tolerance: this.tolerance.valueAsNumber });
		};
		this.dialog.addEventListener('close', () => this.finish(undefined));
		this.triangles.max = String(steps);
		this.triangles.oninput = this.tolerance.oninput = () => this.sync();
	}

	get isOpen(): boolean {
		return this.dialog.open;
	}

	/** What to do with a mesh of so many triangles: simplify it, keep them all, or give the file up. */
	ask(fileName: string, triangles: number, tolerance: number): Promise<MeshReduction | 'keep' | undefined> {
		this.finish(undefined);
		this.total = triangles;
		this.name.textContent = fileName;
		this.count.textContent = triangles.toLocaleString('en');
		this.triangles.value = String(Math.floor(Math.log(simplifyAbove / fewest) / Math.log(triangles / fewest) * steps));
		this.tolerance.value = String(tolerance);
		this.sync();
		this.dialog.showModal();
		return new Promise(resolve => { this.answer = resolve; });
	}

	/** Each step of the slider takes away the same share. */
	private left(): number {
		const exact = fewest * (this.total / fewest) ** (this.triangles.valueAsNumber / steps);
		return this.triangles.valueAsNumber >= steps ? this.total : Math.round(exact / 10_000) * 10_000;
	}

	private sync(): void {
		const text = this.left().toLocaleString('en');
		this.target.textContent = text;
		this.triangles.setAttribute('aria-valuetext', `${text} triangles`);
		setBlocked(this.apply, this.tolerance.valueAsNumber > 0 ? undefined : 'Enter a tolerance greater than zero.');
	}

	private finish(reduction: MeshReduction | 'keep' | undefined): void {
		const answer = this.answer;
		this.answer = undefined;
		if (this.dialog.open) this.dialog.close();
		answer?.(reduction);
	}
}
