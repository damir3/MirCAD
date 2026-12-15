import { Box3, Vector3 } from 'three';
import {
	addOccurrence, anglesRotation, identityPose, movePose, occurrenceName, occurrenceNameLimit, poseAngles,
	type Occurrence, type Pose, type Vec3,
} from './assembly';
import type { AssemblyPartView, AssemblyPickMode, AssemblyView } from './assemblyView';
import type { ConfirmDialog } from './confirmDialog';
import type { ContextMenu, ContextMenuEntry } from './contextMenu';
import type { DocumentController } from './documentController';
import { button, element, input } from './dom';
import type { HistoryDirection } from './projectHistory';
import { mircadIcons } from './icons';
import type { PartRecord } from './mircadDocument';
import type { PartBuild, PartBuildService, TimelineMarker } from './partBuildService';
import type { Project } from './project';

export interface AssemblyWorkspace {
	documents: Pick<DocumentController,
		'assembly' | 'parts' | 'project' | 'activePartId' | 'editAssembly' | 'usage' | 'createPart' | 'canEdit' | 'isOpening' | 'isSaving'>;
	builds: Pick<PartBuildService, 'key' | 'build' | 'cached'>;
	/** The active part's timeline marker; other parts keep theirs in their scene. */
	activeMarker(): TimelineMarker;
	view(): AssemblyView | undefined;
	menu: Pick<ContextMenu, 'open' | 'close' | 'isOpen'>;
	confirmDialog: Pick<ConfirmDialog, 'ask' | 'open'>;
	editPart(id: number): void;
	restoreHistory(direction: HistoryDirection): void;
	fit(): void;
	/** A number field's value, which may be an expression of the document's parameters. */
	number(field: HTMLInputElement): number;
	/** Show number fields' new values. */
	refreshFields(): void;
	show(message: string, error?: boolean): void;
}

interface PartState {
	key: string;
	/** The newest finished build; while `done` is false it may be an older one. */
	build?: PartBuild;
	done?: boolean;
}

const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3 });

function boundsOf(build: PartBuild): Box3 {
	const bounds = new Box3();
	const point = new Vector3();
	for (const { mesh } of build.bodies) {
		if (!mesh) continue;
		for (let index = 0; index < mesh.positions.length; index += 3) {
			bounds.expandByPoint(point.fromArray(mesh.positions, index));
		}
	}
	return bounds;
}

/** The Assembly workspace: places the document's parts as components and moves them. */
export class AssemblyController {
	private active = false;
	private readonly selected = new Set<number>();
	private isolated: Set<number> | undefined;
	private moving = false;
	private drag: { start: Map<number, Pose>; pivot: Vec3; poses: Map<number, Pose> } | undefined;
	private readonly partStates = new Map<number, PartState>();
	private readonly keys = new WeakMap<PartRecord, { parameters: string; key: string }>();
	private refreshQueued = false;
	private renaming: { id: number; field: HTMLInputElement } | undefined;
	private lastStatus = '';
	private fitPending = false;

	private readonly components = element('assembly-components');
	private readonly componentsEmpty = element('assembly-components-empty');
	private readonly partList = element('assembly-parts');
	private readonly settings = element('assembly-settings') as HTMLFormElement;
	private readonly settingsHint = element('assembly-settings-hint');
	private readonly title = element('assembly-component-title');
	private readonly partName = element('assembly-component-part');
	private readonly componentStatus = element('assembly-component-status');
	private readonly poseFields = {
		x: input('assembly-x'), y: input('assembly-y'), z: input('assembly-z'),
		rx: input('assembly-rx'), ry: input('assembly-ry'), rz: input('assembly-rz'),
	};
	private readonly grounded = input('assembly-grounded');
	private readonly editPartButton = button('assembly-edit-part');
	private readonly insertButton = button('assembly-insert');
	private readonly newPartButton = button('assembly-new-part');
	private readonly moveButton = button('assembly-move');
	private readonly groundButton = button('assembly-ground');

	constructor(private readonly workspace: AssemblyWorkspace) {
		this.insertButton.onclick = () => this.openInsertMenu(this.insertButton);
		this.newPartButton.onclick = () => this.newPart();
		this.moveButton.onclick = () => this.setMoving(!this.moving);
		this.groundButton.onclick = () => this.toggleGround([...this.selected]);
		this.editPartButton.onclick = () => {
			const occurrence = this.single();
			if (occurrence) this.workspace.editPart(occurrence.part);
		};
		this.settings.onsubmit = event => event.preventDefault();
		for (const field of Object.values(this.poseFields)) field.addEventListener('change', () => this.applyPoseFields());
		this.grounded.onchange = () => {
			const occurrence = this.single();
			if (occurrence) this.setGrounded([occurrence.id], this.grounded.checked);
		};
		this.components.addEventListener('contextmenu', event => {
			const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-occurrence]') : null;
			if (!row) return;
			event.preventDefault();
			const id = Number(row.dataset.occurrence);
			if (!this.selected.has(id)) this.select(id, 'replace');
			this.openComponentMenu(event.clientX, event.clientY, row);
		});
		this.partList.addEventListener('contextmenu', event => {
			const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-part]') : null;
			if (!row) return;
			event.preventDefault();
			this.openPartMenu(Number(row.dataset.part), event.clientX, event.clientY, row);
		});
		window.addEventListener('keydown', event => this.keydown(event));
	}

	get isActive(): boolean {
		return this.active;
	}

	/** Start showing the assembly. The view should already be in the viewport. */
	enter(fit: boolean): void {
		this.active = true;
		this.fitPending = fit;
		this.lastStatus = '';
		this.refresh();
	}

	leave(): void {
		this.finishRename(false);
		this.setMoving(false);
		this.active = false;
		this.isolated = undefined;
		this.drag = undefined;
	}

	/** Refresh soon; several changes in one task refresh once. */
	scheduleRefresh(): void {
		if (!this.active || this.refreshQueued) return;
		this.refreshQueued = true;
		queueMicrotask(() => {
			this.refreshQueued = false;
			this.refresh();
		});
	}

	private get occurrences(): readonly Occurrence[] {
		return this.workspace.documents.assembly?.occurrences ?? [];
	}

	private occurrence(id: number): Occurrence | undefined {
		return this.occurrences.find(entry => entry.id === id);
	}

	private single(): Occurrence | undefined {
		return this.selected.size === 1 ? this.occurrence(this.selected.values().next().value!) : undefined;
	}

	private get available(): boolean {
		const { documents } = this.workspace;
		return this.active && documents.canEdit && !this.workspace.view()?.isDragging();
	}

	/** The part as the assembly builds it, with the document's parameters. */
	private partSource(id: number): { project: Project; marker: TimelineMarker; key: string } | undefined {
		const { documents, builds } = this.workspace;
		if (id === documents.activePartId) {
			const marker = this.workspace.activeMarker();
			return { project: documents.project, marker, key: builds.key(documents.project, marker) };
		}
		const record = documents.parts.find(part => part.id === id);
		if (!record) return;
		const project = { ...record.project, parameters: documents.project.parameters };
		const marker = record.scene?.timelineMarkerAfterId;
		const parameters = JSON.stringify(documents.project.parameters);
		let cached = this.keys.get(record);
		if (cached?.parameters !== parameters) {
			cached = { parameters, key: builds.key(project, marker) };
			this.keys.set(record, cached);
		}
		return { project, marker, key: cached.key };
	}

	private partMaterials(id: number): AssemblyPartView['materials'] {
		const { documents } = this.workspace;
		return id === documents.activePartId ? documents.project.bodyMaterials
			: documents.parts.find(part => part.id === id)?.project.bodyMaterials;
	}

	refresh(): void {
		if (!this.active) return;
		const ids = new Set(this.occurrences.map(entry => entry.id));
		for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
		if (this.isolated) for (const id of this.isolated) if (!ids.has(id)) this.isolated.delete(id);
		if (this.isolated?.size === 0) this.isolated = undefined;
		const used = new Set(this.occurrences.map(entry => entry.part));
		for (const part of [...this.partStates.keys()]) if (!used.has(part)) this.partStates.delete(part);
		for (const part of used) {
			const source = this.partSource(part);
			if (!source) continue;
			const state = this.partStates.get(part);
			if (state?.key === source.key) continue;
			// Keep showing the last build until the new one is ready.
			const next: PartState = { key: source.key, build: state?.build };
			this.partStates.set(part, next);
			void this.workspace.builds.build(source.project, source.marker, source.key).then(build => {
				if (this.partStates.get(part) !== next) return;
				next.build = build;
				next.done = true;
				this.updateView();
				this.updateStatus();
				this.updateTree();
			});
		}
		this.updateView();
		this.updateTree();
		this.updateInspector();
		this.updateToolbar();
		this.updateStatus();
	}

	private pending(): number {
		let count = 0;
		for (const state of this.partStates.values()) if (!state.done) count++;
		return count;
	}

	private updateStatus(): void {
		if (!this.active) return;
		const pending = this.pending();
		const failure = [...this.partStates.entries()].find(([, state]) => state.build?.failure);
		let message: string;
		let error = false;
		if (pending) message = `Building parts… ${this.partStates.size - pending} of ${this.partStates.size}`;
		else if (failure) {
			const name = this.workspace.documents.parts.find(part => part.id === failure[0])?.name ?? 'A part';
			message = `${name}: ${failure[1].build?.failure}`;
			error = true;
		} else message = this.occurrences.length ? 'Assembly ready.' : 'Insert a part to start the assembly.';
		if (message === this.lastStatus) return;
		this.lastStatus = message;
		this.workspace.show(message, error);
	}

	private updateView(): void {
		const view = this.workspace.view();
		if (!view) return;
		const parts = new Map<number, AssemblyPartView | undefined>();
		for (const [part, state] of this.partStates) {
			parts.set(part, state.build && { build: state.build, materials: this.partMaterials(part) });
		}
		view.update({ parts, occurrences: this.occurrences, selected: this.selected, isolated: this.isolated, poses: this.drag?.poses });
		if (this.fitPending && !this.pending()) {
			this.fitPending = false;
			this.workspace.fit();
		}
		this.updateGizmo();
	}

	private movable(): Occurrence[] {
		return [...this.selected].flatMap(id => {
			const occurrence = this.occurrence(id);
			return occurrence && !occurrence.grounded ? [occurrence] : [];
		});
	}

	private updateGizmo(): void {
		const view = this.workspace.view();
		if (!view || this.drag) return;
		const movable = this.moving && this.available ? this.movable() : [];
		const bounds = view.bounds(movable.map(entry => entry.id));
		if (!movable.length || bounds.isEmpty()) {
			view.setGizmo(undefined);
			return;
		}
		view.setGizmo({
			origin: bounds.getCenter(new Vector3()).toArray(),
			translation: [0, 0, 0],
			rotation: [0, 0, 0],
			translateAxes: ['x', 'y', 'z'],
			translatePlanes: ['xy', 'yz', 'xz'],
			rotateAxes: ['x', 'y', 'z'],
		});
	}

	/** A gizmo drag: preview while it moves, one undo step when it ends. */
	transform({ translation, rotation }: { translation: Vec3; rotation: Vec3 }, commit: boolean): void {
		const view = this.workspace.view();
		if (!view || !this.active) return;
		if (!this.drag) {
			const movable = this.movable();
			if (!movable.length) return;
			const pivot = view.bounds(movable.map(entry => entry.id)).getCenter(new Vector3()).toArray() as Vec3;
			this.drag = { start: new Map(movable.map(entry => [entry.id, entry.pose])), pivot, poses: new Map() };
		}
		const { start, pivot, poses } = this.drag;
		for (const [id, pose] of start) poses.set(id, movePose(pose, pivot, translation, rotation));
		if (!commit) {
			view.update({ parts: this.viewParts(), occurrences: this.occurrences, selected: this.selected, isolated: this.isolated, poses });
			this.showPose(translation, rotation);
			return;
		}
		this.drag = undefined;
		const moved = [...poses];
		if (translation.some(value => value !== 0) || rotation.some(value => value !== 0)) {
			this.workspace.documents.editAssembly(assembly => {
				for (const [id, pose] of moved) {
					const occurrence = assembly.occurrences.find(entry => entry.id === id);
					if (occurrence) occurrence.pose = pose;
				}
			});
		}
		this.refresh();
	}

	private viewParts(): Map<number, AssemblyPartView | undefined> {
		return new Map([...this.partStates].map(([part, state]) => [part, state.build && { build: state.build, materials: this.partMaterials(part) }]));
	}

	private showPose(translation: Vec3, rotation: Vec3): void {
		const moved = translation.map(value => number.format(value)).join(', ');
		const turned = rotation.some(value => value !== 0) ? `, turned ${rotation.map(value => `${number.format(value)}°`).join(', ')}` : '';
		this.workspace.show(`Moved ${moved} mm${turned}`);
		this.lastStatus = '';
	}

	private setMoving(next: boolean): void {
		if (next && !this.available) return;
		this.moving = next;
		this.moveButton.setAttribute('aria-pressed', String(next));
		if (next && this.selected.size && !this.movable().length) this.workspace.show('Grounded components do not move. Unground them first.');
		else if (next && !this.selected.size) this.workspace.show('Select components to move.');
		this.updateGizmo();
	}

	select(id: number | undefined, mode: AssemblyPickMode): void {
		if (!this.active) return;
		if (id === undefined) {
			if (mode === 'replace') this.selected.clear();
		} else if (mode === 'replace') {
			this.selected.clear();
			this.selected.add(id);
		} else if (mode === 'toggle' && this.selected.has(id)) this.selected.delete(id);
		else this.selected.add(id);
		this.refresh();
		if (this.moving && this.selected.size && !this.movable().length) this.workspace.show('Grounded components do not move. Unground them first.');
	}

	private updateToolbar(): void {
		const editable = this.workspace.documents.canEdit;
		this.insertButton.disabled = !editable;
		this.newPartButton.disabled = !editable;
		this.moveButton.disabled = !editable || !this.occurrences.length;
		this.groundButton.disabled = !editable || !this.selected.size;
		const allGrounded = this.selected.size > 0 && [...this.selected].every(id => this.occurrence(id)?.grounded);
		this.groundButton.setAttribute('aria-pressed', String(allGrounded));
		this.groundButton.title = allGrounded ? 'Unground (G)' : 'Ground (G)';
		this.groundButton.setAttribute('aria-label', allGrounded ? 'Unground' : 'Ground');
		if (this.moving && !editable) this.setMoving(false);
	}

	private treeRow(label: string, icon: string, selected: boolean, meta?: string): { row: HTMLDivElement; main: HTMLButtonElement } {
		const row = document.createElement('div');
		row.className = 'mircad-tree-row';
		const item = document.createElement('div');
		item.className = 'tree-item';
		item.classList.toggle('selected', selected);
		const main = document.createElement('button');
		main.type = 'button';
		main.className = 'tree-item-button';
		const info = document.createElement('span');
		info.className = 'tree-item-info';
		const graphic = document.createElement('span');
		graphic.className = 'tree-icon';
		graphic.innerHTML = icon;
		const name = document.createElement('span');
		name.className = 'tree-name';
		name.textContent = label;
		info.append(graphic, name);
		main.append(info);
		if (meta) {
			const detail = document.createElement('span');
			detail.className = 'tree-meta';
			detail.textContent = meta;
			main.append(detail);
		}
		item.append(main);
		row.append(item);
		return { row, main };
	}

	private eye(label: string, visible: boolean, onClick: () => void): HTMLButtonElement {
		const eye = document.createElement('button');
		eye.type = 'button';
		eye.className = 'tree-eye';
		eye.innerHTML = visible ? mircadIcons.eye : mircadIcons.eyeOff;
		eye.setAttribute('aria-pressed', String(visible));
		eye.setAttribute('aria-label', `Show ${label}`);
		eye.title = `${visible ? 'Hide' : 'Show'} ${label}`;
		eye.onclick = onClick;
		return eye;
	}

	private updateTree(): void {
		if (!this.active || this.renaming) return;
		const { documents } = this.workspace;
		const parts = documents.parts;
		this.componentsEmpty.hidden = this.occurrences.length > 0;
		this.components.replaceChildren(...this.occurrences.map(occurrence => {
			const name = occurrenceName(occurrence, parts);
			const failure = this.partStates.get(occurrence.part)?.build?.failure;
			const meta = failure ? 'Build failed' : occurrence.grounded ? 'Grounded' : undefined;
			const { row, main } = this.treeRow(name, occurrence.grounded ? mircadIcons.ground : mircadIcons.body, this.selected.has(occurrence.id), meta);
			row.dataset.occurrence = String(occurrence.id);
			row.toggleAttribute('data-hidden', Boolean(occurrence.hidden) || Boolean(this.isolated && !this.isolated.has(occurrence.id)));
			main.title = failure ? `${name}: ${failure}` : name;
			main.onclick = event => this.select(occurrence.id, event.metaKey || event.ctrlKey ? 'toggle' : event.shiftKey ? 'add' : 'replace');
			main.ondblclick = () => this.workspace.editPart(occurrence.part);
			row.append(this.eye(name, !occurrence.hidden, () => this.setHidden([occurrence.id], !occurrence.hidden)));
			return row;
		}));
		this.partList.replaceChildren(...parts.map(part => {
			const count = documents.usage(part.id);
			const { row, main } = this.treeRow(part.name, mircadIcons.body, false, count ? `×${count}` : 'Not used');
			row.dataset.part = String(part.id);
			main.title = `Insert ${part.name}`;
			main.onclick = () => void this.insert(part.id);
			main.ondblclick = event => event.preventDefault();
			return row;
		}));
	}

	private updateInspector(): void {
		const occurrence = this.single();
		this.settings.hidden = !occurrence;
		this.settingsHint.hidden = Boolean(occurrence);
		this.settingsHint.textContent = this.selected.size > 1 ? `${this.selected.size} components selected.` : 'Select a component to see where it sits.';
		if (!occurrence) return;
		const parts = this.workspace.documents.parts;
		this.title.textContent = occurrenceName(occurrence, parts);
		this.partName.textContent = parts.find(part => part.id === occurrence.part)?.name ?? '';
		const [rx, ry, rz] = poseAngles(occurrence.pose);
		const values = { x: occurrence.pose.position[0], y: occurrence.pose.position[1], z: occurrence.pose.position[2], rx, ry, rz };
		const editable = this.workspace.documents.canEdit && !occurrence.grounded;
		for (const [key, field] of Object.entries(this.poseFields)) {
			if (document.activeElement !== field) field.value = String(Math.round(values[key as keyof typeof values] * 1e6) / 1e6);
			field.disabled = !editable;
		}
		this.grounded.checked = Boolean(occurrence.grounded);
		this.grounded.disabled = !this.workspace.documents.canEdit;
		this.editPartButton.disabled = !this.workspace.documents.canEdit;
		const failure = this.partStates.get(occurrence.part)?.build?.failure;
		this.componentStatus.hidden = !failure && !occurrence.grounded;
		this.componentStatus.textContent = failure ?? 'Grounded components stay where they are.';
		this.workspace.refreshFields();
	}

	private applyPoseFields(): void {
		const occurrence = this.single();
		if (!occurrence || occurrence.grounded) return;
		const { x, y, z, rx, ry, rz } = this.poseFields;
		const numbers = [x, y, z, rx, ry, rz].map(field => this.workspace.number(field));
		if (numbers.some(entry => !Number.isFinite(entry))) {
			this.updateInspector();
			return;
		}
		const pose: Pose = { position: [numbers[0], numbers[1], numbers[2]], rotation: anglesRotation([numbers[3], numbers[4], numbers[5]]) };
		this.workspace.documents.editAssembly(assembly => {
			const target = assembly.occurrences.find(entry => entry.id === occurrence.id);
			if (target) target.pose = pose;
		});
	}

	private openInsertMenu(anchor: HTMLElement): void {
		if (!this.available) return;
		const bounds = anchor.getBoundingClientRect();
		this.workspace.menu.open({
			x: bounds.right + 4,
			y: bounds.top,
			anchorEl: anchor,
			label: 'Insert Part',
			focusFirst: true,
			items: this.workspace.documents.parts.map(part => ({
				kind: 'action', id: `insert-${part.id}`, label: part.name, icon: mircadIcons.body,
				onSelect: () => void this.insert(part.id),
			})),
		});
	}

	/** Place a copy of a part beside the components already there. The first one is grounded at the origin. */
	async insert(part: number): Promise<number | undefined> {
		if (!this.available) return;
		let pose = identityPose();
		const view = this.workspace.view();
		const existing = view?.bounds();
		if (this.occurrences.length && view && existing && !existing.isEmpty()) {
			const source = this.partSource(part);
			if (!source) return;
			this.workspace.show('Building part…');
			const partBounds = boundsOf(await this.workspace.builds.build(source.project, source.marker, source.key));
			if (!this.available) return;
			const now = view.bounds();
			if (!partBounds.isEmpty() && !now.isEmpty()) {
				const gap = Math.max(5, now.getSize(new Vector3()).length() * 0.05);
				pose = { position: [now.max.x + gap - partBounds.min.x, 0, 0], rotation: [0, 0, 0, 1] };
			}
		}
		let id: number | undefined;
		this.workspace.documents.editAssembly(assembly => { id = addOccurrence(assembly, part, pose).id; });
		if (id === undefined) return;
		this.selected.clear();
		this.selected.add(id);
		this.lastStatus = '';
		this.refresh();
		return id;
	}

	private async newPart(): Promise<void> {
		if (!this.available) return;
		const part = this.workspace.documents.createPart();
		if (part === undefined) return;
		if (await this.insert(part) !== undefined) this.workspace.editPart(part);
	}

	private setGrounded(ids: number[], grounded: boolean): void {
		if (!this.available || !ids.length) return;
		this.workspace.documents.editAssembly(assembly => {
			for (const occurrence of assembly.occurrences) {
				if (!ids.includes(occurrence.id)) continue;
				if (grounded) occurrence.grounded = true;
				else delete occurrence.grounded;
			}
		});
	}

	private toggleGround(ids: number[]): void {
		this.setGrounded(ids, !ids.every(id => this.occurrence(id)?.grounded));
	}

	private setHidden(ids: number[], hidden: boolean): void {
		if (!this.available || !ids.length) return;
		this.workspace.documents.editAssembly(assembly => {
			for (const occurrence of assembly.occurrences) {
				if (!ids.includes(occurrence.id)) continue;
				if (hidden) occurrence.hidden = true;
				else delete occurrence.hidden;
			}
		});
	}

	private toggleIsolate(ids: number[]): void {
		this.isolated = this.isolated ? undefined : new Set(ids);
		this.refresh();
	}

	private duplicate(ids: number[]): void {
		if (!this.available || !ids.length) return;
		const copies: number[] = [];
		this.workspace.documents.editAssembly(assembly => {
			for (const id of ids) {
				const source = assembly.occurrences.find(entry => entry.id === id);
				if (source) copies.push(addOccurrence(assembly, source.part, source.pose).id);
			}
		});
		this.selected.clear();
		for (const id of copies) this.selected.add(id);
		this.setMoving(true);
		this.refresh();
		this.workspace.show(`Duplicated ${copies.length === 1 ? 'the component' : `${copies.length} components`} in place. Drag the arrows to move ${copies.length === 1 ? 'it' : 'them'}.`);
		this.lastStatus = '';
	}

	private remove(ids: number[]): void {
		if (!this.available || !ids.length) return;
		this.workspace.documents.editAssembly(assembly => {
			assembly.occurrences = assembly.occurrences.filter(entry => !ids.includes(entry.id));
		});
	}

	private openComponentMenu(x: number, y: number, row: HTMLElement): void {
		const ids = [...this.selected];
		const occurrence = this.single();
		const several = ids.length > 1;
		const grounded = ids.every(id => this.occurrence(id)?.grounded);
		const hidden = ids.every(id => this.occurrence(id)?.hidden);
		const editable = this.available;
		const items: ContextMenuEntry[] = [];
		if (occurrence) {
			items.push(
				{ kind: 'action', id: 'edit-part', label: 'Edit Part', icon: mircadIcons.edit, disabled: !editable, onSelect: () => this.workspace.editPart(occurrence.part) },
				{ kind: 'separator' },
			);
		}
		items.push(
			{ kind: 'action', id: 'move', label: 'Move', icon: mircadIcons.move, shortcut: 'M', disabled: !editable, onSelect: () => this.setMoving(true) },
			{ kind: 'action', id: 'ground', label: grounded ? 'Unground' : 'Ground', icon: mircadIcons.ground, shortcut: 'G', disabled: !editable, onSelect: () => this.toggleGround(ids) },
			{ kind: 'action', id: 'hide', label: hidden ? 'Show' : 'Hide', icon: hidden ? mircadIcons.eye : mircadIcons.eyeOff, disabled: !editable, onSelect: () => this.setHidden(ids, !hidden) },
			{ kind: 'action', id: 'isolate', label: this.isolated ? 'Show All' : 'Isolate', icon: mircadIcons.eye, onSelect: () => this.toggleIsolate(ids) },
		);
		if (occurrence) {
			items.push({ kind: 'action', id: 'rename', label: 'Rename', icon: mircadIcons.rename, shortcut: 'F2', disabled: !editable, onSelect: () => this.startRename(occurrence.id) });
		}
		items.push(
			{ kind: 'action', id: 'duplicate', label: several ? `Duplicate ${ids.length} Components` : 'Duplicate', icon: mircadIcons.duplicate, disabled: !editable, onSelect: () => this.duplicate(ids) },
			{ kind: 'separator' },
			{ kind: 'action', id: 'delete', label: several ? `Delete ${ids.length} Components` : 'Delete', icon: mircadIcons.remove, shortcut: 'Del', tone: 'danger', disabled: !editable, onSelect: () => this.remove(ids) },
		);
		this.workspace.menu.open({ x, y, items, label: 'Component', anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined, highlightEl: row });
	}

	private openPartMenu(part: number, x: number, y: number, row: HTMLElement): void {
		const editable = this.available;
		this.workspace.menu.open({
			x, y, label: 'Part', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				{ kind: 'action', id: 'insert', label: 'Insert', icon: mircadIcons.insertPart, disabled: !editable, onSelect: () => void this.insert(part) },
				{ kind: 'action', id: 'edit-part', label: 'Edit Part', icon: mircadIcons.edit, disabled: !editable, onSelect: () => this.workspace.editPart(part) },
			],
		});
	}

	private startRename(id: number): void {
		if (!this.available || this.renaming) return;
		const occurrence = this.occurrence(id);
		const row = this.components.querySelector<HTMLElement>(`[data-occurrence="${id}"]`);
		const main = row?.querySelector<HTMLButtonElement>('.tree-item-button');
		if (!occurrence || !row || !main) return;
		const field = document.createElement('input');
		field.className = 'tree-rename-input';
		field.type = 'text';
		field.maxLength = occurrenceNameLimit;
		field.value = occurrenceName(occurrence, this.workspace.documents.parts);
		field.setAttribute('aria-label', 'Component name');
		main.hidden = true;
		main.after(field);
		this.renaming = { id, field };
		field.addEventListener('keydown', event => {
			if (event.key !== 'Enter' && event.key !== 'Escape') return;
			event.preventDefault();
			event.stopPropagation();
			this.finishRename(event.key === 'Enter');
		});
		field.addEventListener('blur', () => this.finishRename(true));
		field.focus();
		field.select();
	}

	private finishRename(commit: boolean): void {
		const renaming = this.renaming;
		if (!renaming) return;
		this.renaming = undefined;
		const name = renaming.field.value.trim().slice(0, occurrenceNameLimit);
		const occurrence = this.occurrence(renaming.id);
		if (commit && occurrence && name !== occurrenceName(occurrence, this.workspace.documents.parts)) {
			this.workspace.documents.editAssembly(assembly => {
				const target = assembly.occurrences.find(entry => entry.id === renaming.id);
				if (!target) return;
				if (name) target.name = name;
				else delete target.name;
			});
		}
		this.updateTree();
	}

	private keydown(event: KeyboardEvent): void {
		const { documents } = this.workspace;
		if (!this.active || event.defaultPrevented || this.workspace.confirmDialog.open || this.workspace.menu.isOpen || documents.isSaving) return;
		if (event.target instanceof Element && event.target.closest('input, select, textarea, [contenteditable]')) return;
		if (event.ctrlKey || event.metaKey) {
			if (event.code === 'KeyZ' || (event.ctrlKey && event.code === 'KeyY')) {
				event.preventDefault();
				this.workspace.restoreHistory(event.shiftKey || event.code === 'KeyY' ? 'redo' : 'undo');
			}
			return;
		}
		if (event.altKey || event.repeat) return;
		const ids = [...this.selected];
		switch (event.key) {
			case 'Escape':
				if (this.moving) this.setMoving(false);
				else this.select(undefined, 'replace');
				break;
			case 'Delete':
			case 'Backspace':
				this.remove(ids);
				break;
			case 'F2': {
				const occurrence = this.single();
				if (occurrence) this.startRename(occurrence.id);
				break;
			}
			default:
				if (event.shiftKey) return;
				if (event.code === 'KeyM') this.setMoving(!this.moving);
				else if (event.code === 'KeyG') this.toggleGround(ids);
				else if (event.code === 'KeyZ') this.workspace.fit();
				else return;
		}
		event.preventDefault();
	}
}
