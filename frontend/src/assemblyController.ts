import { Box3, Quaternion, Vector3 } from 'three';
import {
	addOccurrence, addRigidGroup, anglesRotation, identityPose, jointName, jointTypeLabels, jointUsesAxis, movePose,
	nextJointIndex, occurrenceName, occurrenceNameLimit, poseAngles, poseMatrix, removeOccurrences, rigidGroupName, transformFrame,
	type Assembly, type Frame, type Joint, type JointAxis, type JointOrigin, type JointType, type Occurrence, type Pose, type Vec3,
} from './assembly';
import { settleAssembly, solveAssembly, type AssemblySolution, type FrameResolution, type JointStatus } from './assemblySolver';
import type { AssemblyPartView, AssemblyPickMode, AssemblyView, FrameMarker, SnapPick } from './assemblyView';
import type { ConfirmDialog } from './confirmDialog';
import type { ContextMenu, ContextMenuEntry } from './contextMenu';
import type { DocumentController } from './documentController';
import { button, element, input } from './dom';
import type { HistoryDirection } from './projectHistory';
import { mircadIcons } from './icons';
import { resolveSnap } from './jointSnaps';
import type { PartRecord } from './mircadDocument';
import type { PartBuild, PartBuildService, TimelineMarker } from './partBuildService';
import type { Project } from './project';

export interface AssemblyWorkspace {
	documents: Pick<DocumentController,
		'assembly' | 'parts' | 'project' | 'activePartId' | 'editAssembly' | 'refreshAssembly' | 'usage' | 'createPart' | 'canEdit' | 'isOpening' | 'isSaving'>;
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

/** The Joint and As-built Joint tools: pick a point on the moving component, then on the other, then adjust. */
interface JointTool {
	kind: 'joint' | 'asBuilt';
	stage: 'child' | 'parent' | 'edit';
	/** The saved joint this changes; a new joint while undefined. */
	editing?: number;
	/** Type and alignment to keep when the points are picked again. */
	template?: Joint;
	child?: SnapPick;
	/** The joint as the form sets it, shown in place of the saved one. */
	draft?: Joint;
}

const statusText: Partial<Record<JointStatus, string>> = {
	lost: 'A picked point is gone from its part. The joint uses where it was. Pick the points again.',
	conflict: 'This joint does not fit with the other joints and grounded components. Unground a component or change a joint.',
};
const tweenTime = 280;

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
	private solution: AssemblySolution | undefined;
	private tool: JointTool | undefined;
	/** A selected rigid group; its members show as selected. */
	private selectedGroup: number | undefined;
	/** Components gliding into place after a joint is made. */
	private tween: { from: Map<number, Pose>; start: number; frame: number } | undefined;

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
	private readonly jointButton = button('assembly-joint');
	private readonly asBuiltButton = button('assembly-as-built');
	private readonly rigidGroupButton = button('assembly-rigid-group');
	private readonly jointsSection = element('assembly-joints-section');
	private readonly jointList = element('assembly-joints');
	private readonly jointForm = element('assembly-joint-settings') as HTMLFormElement;
	private readonly jointTitle = element('assembly-joint-title');
	private readonly jointIcon = element('assembly-joint-icon');
	private readonly jointHint = element('assembly-joint-hint');
	private readonly jointOptions = element('assembly-joint-options');
	private readonly jointComponents = element('assembly-joint-components');
	private readonly jointType = element('assembly-joint-type') as HTMLSelectElement;
	private readonly jointAxis = element('assembly-joint-axis') as HTMLSelectElement;
	private readonly jointAxisRow = element('assembly-joint-axis-row');
	private readonly jointFields = {
		ox: input('assembly-joint-ox'), oy: input('assembly-joint-oy'), oz: input('assembly-joint-oz'), angle: input('assembly-joint-angle'),
	};
	private readonly jointFlip = input('assembly-joint-flip');
	private readonly jointStatus = element('assembly-joint-status');
	private readonly jointOk = button('assembly-joint-ok');
	private readonly jointCancel = button('assembly-joint-cancel');
	private readonly jointRepick = button('assembly-joint-repick');
	private readonly jointDelete = button('assembly-joint-delete');

	constructor(private readonly workspace: AssemblyWorkspace) {
		this.insertButton.onclick = () => this.openInsertMenu(this.insertButton);
		this.newPartButton.onclick = () => this.newPart();
		this.moveButton.onclick = () => this.setMoving(!this.moving);
		this.groundButton.onclick = () => this.toggleGround([...this.selected]);
		this.jointButton.onclick = () => this.tool?.kind === 'joint' && !this.tool.editing ? this.closeTool() : this.startJoint('joint');
		this.asBuiltButton.onclick = () => this.tool?.kind === 'asBuilt' && !this.tool.editing ? this.closeTool() : this.startJoint('asBuilt');
		this.rigidGroupButton.onclick = () => this.createRigidGroup([...this.selected]);
		this.jointForm.onsubmit = event => {
			event.preventDefault();
			this.commitJoint();
		};
		this.jointCancel.onclick = () => this.closeTool();
		this.jointRepick.onclick = () => this.repick();
		this.jointDelete.onclick = () => {
			const id = this.tool?.editing;
			this.closeTool();
			if (id !== undefined) this.deleteJoint(id);
		};
		this.jointType.onchange = () => this.applyJointFields();
		this.jointAxis.onchange = () => this.applyJointFields();
		this.jointFlip.onchange = () => this.applyJointFields();
		for (const field of Object.values(this.jointFields)) field.addEventListener('change', () => this.applyJointFields());
		this.jointList.addEventListener('contextmenu', event => {
			const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-joint], [data-group]') : null;
			if (!row) return;
			event.preventDefault();
			if (row.dataset.joint) this.openJointMenu(Number(row.dataset.joint), event.clientX, event.clientY, row);
			else this.openGroupMenu(Number(row.dataset.group), event.clientX, event.clientY, row);
		});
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
		this.closeTool(false);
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
		if (this.selectedGroup !== undefined && !this.assembly?.rigidGroups.some(group => group.id === this.selectedGroup)) this.selectedGroup = undefined;
		if (this.tool && !this.toolValid(ids)) this.closeTool(false);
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

	private get assembly(): Assembly | undefined {
		return this.workspace.documents.assembly;
	}

	/** Change the assembly as one undo step; components the joints place are saved where they land. */
	private edit(change: (assembly: Assembly) => void): boolean {
		return this.workspace.documents.editAssembly(assembly => {
			change(assembly);
			const solution = solveAssembly(assembly, { frame: origin => this.frameOf(origin, assembly) });
			settleAssembly(assembly, solution);
			for (const joint of assembly.joints) {
				for (const origin of [joint.child, joint.parent]) {
					const resolved = this.frameOf(origin, assembly);
					if (!resolved.lost) origin.frame = resolved.frame;
				}
			}
		});
	}

	/** A joint origin's frame in the newest build of its part. */
	private frameOf(origin: JointOrigin, assembly = this.assembly): FrameResolution {
		const part = assembly?.occurrences.find(entry => entry.id === origin.occurrence)?.part;
		const state = part === undefined ? undefined : this.partStates.get(part);
		if (!state?.build || origin.snap.kind === 'fixed') return { frame: origin.frame };
		const frame = resolveSnap(state.build, origin.snap);
		return frame ? { frame } : { frame: origin.frame, lost: Boolean(state.done) && !state.build.failure };
	}

	/** The assembly with the joint being made or changed in place of the saved one. */
	private working(): Assembly | undefined {
		const assembly = this.assembly;
		const draft = this.tool?.draft;
		if (!assembly || !draft) return assembly;
		return { ...assembly, joints: [...assembly.joints.filter(joint => joint.id !== draft.id), draft] };
	}

	private solve(): AssemblySolution | undefined {
		const assembly = this.working();
		this.solution = assembly && solveAssembly(assembly, { frame: origin => this.frameOf(origin), poses: this.drag?.poses });
		return this.solution;
	}

	/** Where a component shows now. */
	private shownPose(id: number): Pose | undefined {
		return this.solution?.poses.get(id) ?? this.occurrence(id)?.pose;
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
		const prompt = this.toolPrompt();
		if (prompt) message = prompt;
		else if (pending) message = `Building parts… ${this.partStates.size - pending} of ${this.partStates.size}`;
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
		const solution = this.solve();
		let poses: ReadonlyMap<number, Pose> | undefined = solution?.poses;
		if (this.tween && solution) {
			const t = Math.min(1, (performance.now() - this.tween.start) / tweenTime);
			const eased = 1 - (1 - t) ** 3;
			const blended = new Map(solution.poses);
			for (const [id, from] of this.tween.from) {
				const to = solution.poses.get(id);
				if (!to) continue;
				const position = new Vector3(...from.position).lerp(new Vector3(...to.position), eased);
				const rotation = new Quaternion(...from.rotation).slerp(new Quaternion(...to.rotation), eased);
				blended.set(id, { position: position.toArray(), rotation: rotation.toArray() as Pose['rotation'] });
			}
			poses = blended;
			if (t >= 1) this.tween = undefined;
			else if (!this.tween.frame) {
				this.tween.frame = requestAnimationFrame(() => {
					if (this.tween) this.tween.frame = 0;
					this.updateView();
				});
			}
		}
		view.update({ parts: this.viewParts(), occurrences: this.occurrences, selected: this.shownSelection(), isolated: this.isolated, poses });
		view.setMarkers(this.markers());
		if (solution) this.saveSolved(solution);
		if (this.fitPending && !this.pending()) {
			this.fitPending = false;
			this.workspace.fit();
		}
		this.updateGizmo();
	}

	/**
	 * Once every part is built, save where the joints place components and the frames their snaps
	 * resolve to, so the file and lost references fall back to the newest ones.
	 */
	private saveSolved(solution: AssemblySolution): void {
		const assembly = this.assembly;
		if (!assembly || this.tool || this.drag || this.tween || this.pending()) return;
		const poses = new Map<number, Pose>();
		for (const occurrence of assembly.occurrences) {
			const pose = solution.poses.get(occurrence.id);
			if (pose && solution.roots.get(occurrence.id) !== occurrence.id && JSON.stringify(pose) !== JSON.stringify(occurrence.pose)) {
				poses.set(occurrence.id, pose);
			}
		}
		const frames: { joint: number; side: 'child' | 'parent'; frame: Frame }[] = [];
		for (const joint of assembly.joints) {
			for (const side of ['child', 'parent'] as const) {
				const resolved = this.frameOf(joint[side], assembly);
				if (!resolved.lost && JSON.stringify(resolved.frame) !== JSON.stringify(joint[side].frame)) frames.push({ joint: joint.id, side, frame: resolved.frame });
			}
		}
		if (!poses.size && !frames.length) return;
		this.workspace.documents.refreshAssembly(target => {
			for (const occurrence of target.occurrences) {
				const pose = poses.get(occurrence.id);
				if (pose) occurrence.pose = pose;
			}
			for (const { joint, side, frame } of frames) {
				const entry = target.joints.find(item => item.id === joint);
				if (entry) entry[side].frame = frame;
			}
		});
	}

	/** Components shown as selected: the selection, a rigid group's members, or the joint's two components. */
	private shownSelection(): ReadonlySet<number> {
		const draft = this.tool?.draft;
		if (draft) return new Set([draft.child.occurrence, draft.parent.occurrence]);
		const group = this.assembly?.rigidGroups.find(entry => entry.id === this.selectedGroup);
		return group ? new Set(group.members.map(member => member.occurrence)) : this.selected;
	}

	private markers(): FrameMarker[] {
		const tool = this.tool;
		if (!tool) return [];
		if (tool.stage === 'parent' && tool.child) return [{ frame: tool.child.world, tone: 'picked' }];
		const draft = tool.draft;
		const pose = draft && this.shownPose(draft.parent.occurrence);
		if (!draft || !pose) return [];
		return [{ frame: transformFrame(this.frameOf(draft.parent).frame, poseMatrix(pose)), tone: 'joint' }];
	}

	/** The components a Move drag places: the free roots of the selected components' groups. */
	private movable(): Occurrence[] {
		const solution = this.solution;
		const roots = new Set<number>();
		for (const id of this.selected) {
			const root = solution?.roots.get(id) ?? id;
			if (!solution?.fixed.has(id) && !this.occurrence(id)?.grounded) roots.add(root);
		}
		return [...roots].flatMap(id => this.occurrence(id) ?? []);
	}

	private updateGizmo(): void {
		const view = this.workspace.view();
		if (!view || this.drag) return;
		const movable = this.moving && this.available && !this.tool ? this.movable() : [];
		const bounds = view.bounds(movable.length ? this.selected : []);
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
			const pivot = view.bounds(this.selected).getCenter(new Vector3()).toArray() as Vec3;
			this.drag = { start: new Map(movable.map(entry => [entry.id, entry.pose])), pivot, poses: new Map() };
		}
		const { start, pivot, poses } = this.drag;
		for (const [id, pose] of start) poses.set(id, movePose(pose, pivot, translation, rotation));
		if (!commit) {
			this.updateView();
			this.showPose(translation, rotation);
			return;
		}
		this.drag = undefined;
		const moved = [...poses];
		if (translation.some(value => value !== 0) || rotation.some(value => value !== 0)) {
			this.edit(assembly => {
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
		if (next) this.closeTool(false);
		this.moving = next;
		this.moveButton.setAttribute('aria-pressed', String(next));
		if (next && this.selected.size && !this.movable().length) this.workspace.show(this.heldMessage());
		else if (next && !this.selected.size) this.workspace.show('Select components to move.');
		this.updateGizmo();
	}

	select(id: number | undefined, mode: AssemblyPickMode): void {
		if (!this.active) return;
		this.closeTool(false);
		this.selectedGroup = undefined;
		if (id === undefined) {
			if (mode === 'replace') this.selected.clear();
		} else if (mode === 'replace') {
			this.selected.clear();
			this.selected.add(id);
		} else if (mode === 'toggle' && this.selected.has(id)) this.selected.delete(id);
		else this.selected.add(id);
		this.refresh();
		if (this.moving && this.selected.size && !this.movable().length) this.workspace.show(this.heldMessage());
	}

	private heldMessage(): string {
		return [...this.selected].some(id => this.occurrence(id)?.grounded)
			? 'Grounded components do not move. Unground them first.'
			: 'Joints hold these components to a grounded one.';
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
		const joinable = editable && this.occurrences.length > 1;
		this.jointButton.disabled = !joinable;
		this.asBuiltButton.disabled = !joinable;
		this.jointButton.setAttribute('aria-pressed', String(this.tool?.kind === 'joint' && this.tool.editing === undefined));
		this.asBuiltButton.setAttribute('aria-pressed', String(this.tool?.kind === 'asBuilt' && this.tool.editing === undefined));
		this.rigidGroupButton.disabled = !editable || this.selected.size < 2;
		this.moveButton.setAttribute('aria-pressed', String(this.moving));
		if (this.moving && !editable) this.setMoving(false);
		if (this.tool && !editable) this.closeTool(false);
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
		const selected = this.shownSelection();
		this.components.replaceChildren(...this.occurrences.map(occurrence => {
			const name = occurrenceName(occurrence, parts);
			const failure = this.partStates.get(occurrence.part)?.build?.failure;
			const meta = failure ? 'Build failed' : occurrence.grounded ? 'Grounded' : undefined;
			const { row, main } = this.treeRow(name, occurrence.grounded ? mircadIcons.ground : mircadIcons.body, selected.has(occurrence.id), meta);
			row.dataset.occurrence = String(occurrence.id);
			row.toggleAttribute('data-hidden', Boolean(occurrence.hidden) || Boolean(this.isolated && !this.isolated.has(occurrence.id)));
			main.title = failure ? `${name}: ${failure}` : name;
			main.onclick = event => this.select(occurrence.id, event.metaKey || event.ctrlKey ? 'toggle' : event.shiftKey ? 'add' : 'replace');
			main.ondblclick = () => this.workspace.editPart(occurrence.part);
			row.append(this.eye(name, !occurrence.hidden, () => this.setHidden([occurrence.id], !occurrence.hidden)));
			return row;
		}));
		this.updateJointTree();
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

	private updateJointTree(): void {
		const assembly = this.assembly;
		const joints = assembly?.joints ?? [];
		const groups = assembly?.rigidGroups ?? [];
		this.jointsSection.hidden = !joints.length && !groups.length;
		const parts = this.workspace.documents.parts;
		const name = (id: number) => {
			const occurrence = this.occurrence(id);
			return occurrence ? occurrenceName(occurrence, parts) : 'Missing component';
		};
		this.jointList.replaceChildren(
			...joints.map(joint => {
				const state = this.solution?.joints.get(joint.id);
				const meta = state === 'lost' ? 'Lost reference' : state === 'conflict' ? 'Conflict' : jointTypeLabels[joint.type];
				const editing = this.tool?.editing === joint.id;
				const { row, main } = this.treeRow(jointName(joint), joint.asBuilt ? mircadIcons.asBuiltJoint : mircadIcons.joint, editing, meta);
				row.dataset.joint = String(joint.id);
				row.toggleAttribute('data-blocked', state === 'lost' || state === 'conflict');
				row.toggleAttribute('data-suppressed', Boolean(joint.suppressed));
				const warning = state && statusText[state];
				main.title = `${name(joint.child.occurrence)} → ${name(joint.parent.occurrence)}${warning ? `\n${warning}` : ''}`;
				main.onclick = () => this.editJoint(joint.id);
				return row;
			}),
			...groups.map(group => {
				const { row, main } = this.treeRow(rigidGroupName(group), mircadIcons.rigidGroup, this.selectedGroup === group.id, `${group.members.length} components`);
				row.dataset.group = String(group.id);
				main.title = group.members.map(member => name(member.occurrence)).join(', ');
				main.onclick = () => this.selectGroup(group.id);
				return row;
			}),
		);
	}

	private updateInspector(): void {
		const tool = this.tool;
		this.jointForm.hidden = !tool;
		if (tool) {
			this.settings.hidden = true;
			this.settingsHint.hidden = true;
			this.updateJointForm(tool);
			return;
		}
		const group = this.assembly?.rigidGroups.find(entry => entry.id === this.selectedGroup);
		const occurrence = this.single();
		this.settings.hidden = !occurrence;
		this.settingsHint.hidden = Boolean(occurrence);
		this.settingsHint.textContent = group ? `${rigidGroupName(group)}: ${group.members.length} components move as one.`
			: this.selected.size > 1 ? `${this.selected.size} components selected.` : 'Select a component to see where it sits.';
		if (!occurrence) return;
		const parts = this.workspace.documents.parts;
		this.title.textContent = occurrenceName(occurrence, parts);
		this.partName.textContent = parts.find(part => part.id === occurrence.part)?.name ?? '';
		const pose = this.shownPose(occurrence.id) ?? occurrence.pose;
		const [rx, ry, rz] = poseAngles(pose);
		const values = { x: pose.position[0], y: pose.position[1], z: pose.position[2], rx, ry, rz };
		const placed = this.placed(occurrence.id);
		const editable = this.workspace.documents.canEdit && !occurrence.grounded && !placed;
		for (const [key, field] of Object.entries(this.poseFields)) {
			if (document.activeElement !== field) field.value = String(Math.round(values[key as keyof typeof values] * 1e6) / 1e6);
			field.disabled = !editable;
		}
		this.grounded.checked = Boolean(occurrence.grounded);
		this.grounded.disabled = !this.workspace.documents.canEdit;
		this.editPartButton.disabled = !this.workspace.documents.canEdit;
		const failure = this.partStates.get(occurrence.part)?.build?.failure;
		this.componentStatus.hidden = !failure && !occurrence.grounded && !placed;
		this.componentStatus.textContent = failure ?? (occurrence.grounded ? 'Grounded components stay where they are.'
			: this.solution?.fixed.has(occurrence.id) ? 'Joints hold this component to a grounded one.'
				: 'Joints place this component. Move the component they start from.');
		this.workspace.refreshFields();
	}

	/** Whether joints or a rigid group place this component from another one. */
	private placed(id: number): boolean {
		const root = this.solution?.roots.get(id);
		return root !== undefined && root !== id;
	}

	private applyPoseFields(): void {
		const occurrence = this.single();
		if (!occurrence || occurrence.grounded || this.placed(occurrence.id)) return;
		const { x, y, z, rx, ry, rz } = this.poseFields;
		const numbers = [x, y, z, rx, ry, rz].map(field => this.workspace.number(field));
		if (numbers.some(entry => !Number.isFinite(entry))) {
			this.updateInspector();
			return;
		}
		const pose: Pose = { position: [numbers[0], numbers[1], numbers[2]], rotation: anglesRotation([numbers[3], numbers[4], numbers[5]]) };
		this.edit(assembly => {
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
		this.edit(assembly => { id = addOccurrence(assembly, part, pose).id; });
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
		this.edit(assembly => {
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
		this.edit(assembly => {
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
		this.edit(assembly => {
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
		this.edit(assembly => removeOccurrences(assembly, ids));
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
			...(several ? [{ kind: 'action' as const, id: 'rigid-group', label: 'Rigid Group', icon: mircadIcons.rigidGroup, disabled: !editable, onSelect: () => this.createRigidGroup(ids) }] : []),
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
			this.edit(assembly => {
				const target = assembly.occurrences.find(entry => entry.id === renaming.id);
				if (!target) return;
				if (name) target.name = name;
				else delete target.name;
			});
		}
		this.updateTree();
	}

	// Joints.

	private toolValid(ids: ReadonlySet<number>): boolean {
		const tool = this.tool;
		if (!tool) return true;
		if (tool.editing !== undefined && !this.assembly?.joints.some(joint => joint.id === tool.editing)) return false;
		const used = [tool.child?.occurrence, tool.draft?.child.occurrence, tool.draft?.parent.occurrence];
		return ids.size > 1 && used.every(id => id === undefined || ids.has(id));
	}

	private toolPrompt(): string | undefined {
		const tool = this.tool;
		if (!tool) return;
		const name = tool.kind === 'asBuilt' ? 'As-built Joint' : 'Joint';
		if (tool.stage === 'child') {
			return tool.kind === 'asBuilt'
				? `${name}: pick the joint origin on the component that moves.`
				: `${name}: pick a point on the component that moves.`;
		}
		if (tool.stage === 'parent') {
			return tool.kind === 'asBuilt'
				? `${name}: click the component to join it to. Both stay where they are.`
				: `${name}: pick a point on the component to join it to.`;
		}
		return `${name}: choose the type and alignment, then press OK.`;
	}

	private componentLabel(id: number): string {
		const occurrence = this.occurrence(id);
		return occurrence ? occurrenceName(occurrence, this.workspace.documents.parts) : 'Missing component';
	}

	private startJoint(kind: JointTool['kind']): void {
		if (!this.available || this.occurrences.length < 2) return;
		this.finishRename(true);
		this.setMoving(false);
		this.selected.clear();
		this.selectedGroup = undefined;
		this.tool = { kind, stage: 'child' };
		this.workspace.view()?.setSnapping({});
		this.lastStatus = '';
		this.refresh();
	}

	/** A snap picked in the viewport while the Joint tool waits for a point. */
	snap(pick: SnapPick): void {
		const tool = this.tool;
		const assembly = this.assembly;
		const view = this.workspace.view();
		if (!tool || !assembly || !view || !this.available) return;
		if (tool.stage === 'child') {
			tool.child = pick;
			tool.stage = 'parent';
			view.setSnapping({ exclude: pick.occurrence });
			this.lastStatus = '';
			this.refresh();
			return;
		}
		if (tool.stage !== 'parent' || !tool.child || pick.occurrence === tool.child.occurrence) return;
		const picked = tool.child;
		const child: JointOrigin = { occurrence: picked.occurrence, snap: picked.snap, frame: picked.frame };
		const parentPose = this.shownPose(pick.occurrence);
		if (!parentPose) return;
		const parent: JointOrigin = tool.kind === 'asBuilt'
			// The parent's frame is the child's where it stands, so neither moves.
			? { occurrence: pick.occurrence, snap: { kind: 'fixed' }, frame: transformFrame(picked.world, poseMatrix(parentPose).invert()) }
			: { occurrence: pick.occurrence, snap: pick.snap, frame: pick.frame };
		const draft: Joint = tool.template
			? { ...structuredClone(tool.template), child, parent }
			: { id: assembly.nextId, index: nextJointIndex(assembly), type: 'rigid', axis: 'z', offset: [0, 0, 0], angle: 0, values: {}, child, parent };
		if (tool.kind === 'asBuilt') draft.asBuilt = true;
		else delete draft.asBuilt;
		this.tween = { from: new Map(this.solution?.poses ?? []), start: performance.now(), frame: 0 };
		tool.draft = draft;
		tool.child = undefined;
		tool.stage = 'edit';
		view.setSnapping(undefined);
		this.lastStatus = '';
		this.refresh();
	}

	private editJoint(id: number): void {
		const joint = this.assembly?.joints.find(entry => entry.id === id);
		if (!joint || !this.available) return;
		this.finishRename(true);
		this.setMoving(false);
		this.selected.clear();
		this.selectedGroup = undefined;
		this.tool = { kind: joint.asBuilt ? 'asBuilt' : 'joint', stage: 'edit', editing: id, draft: structuredClone(joint) };
		this.workspace.view()?.setSnapping(undefined);
		this.lastStatus = '';
		this.refresh();
	}

	/** Pick the two points again, keeping the type and alignment. */
	private repick(): void {
		const tool = this.tool;
		if (!tool?.draft) return;
		tool.template = tool.draft;
		tool.draft = undefined;
		tool.stage = 'child';
		this.workspace.view()?.setSnapping({});
		this.lastStatus = '';
		this.refresh();
	}

	private closeTool(refresh = true): void {
		if (!this.tool) return;
		this.tool = undefined;
		this.workspace.view()?.setSnapping(undefined);
		this.lastStatus = '';
		if (refresh) this.refresh();
		else this.scheduleRefresh();
	}

	private commitJoint(): void {
		const tool = this.tool;
		const draft = tool?.draft;
		if (!tool || !draft || !this.available) return;
		const saved = this.assembly?.joints.find(joint => joint.id === draft.id);
		this.tool = undefined;
		this.workspace.view()?.setSnapping(undefined);
		if (!saved || JSON.stringify(saved) !== JSON.stringify(draft)) {
			this.edit(assembly => {
				const index = assembly.joints.findIndex(joint => joint.id === draft.id);
				if (index >= 0) {
					assembly.joints[index] = draft;
					return;
				}
				draft.id = assembly.nextId++;
				draft.index = nextJointIndex(assembly);
				assembly.joints.push(draft);
			});
		}
		this.lastStatus = '';
		this.refresh();
		if (!saved) this.workspace.show(`${jointName(draft)} joins ${this.componentLabel(draft.child.occurrence)} to ${this.componentLabel(draft.parent.occurrence)}.`);
	}

	private updateJointForm(tool: JointTool): void {
		const draft = tool.draft;
		const shown = draft ?? tool.template;
		this.jointTitle.textContent = tool.editing !== undefined && shown ? `Edit ${jointName(shown)}` : tool.kind === 'asBuilt' ? 'As-built Joint' : 'Joint';
		this.jointIcon.innerHTML = tool.kind === 'asBuilt' ? mircadIcons.asBuiltJoint : mircadIcons.joint;
		this.jointHint.textContent = tool.stage === 'child'
			? tool.kind === 'asBuilt'
				? 'Pick the joint origin on the component that moves: a face centre, a round face\'s axis, or a point on an edge.'
				: 'Pick a point on the component that moves: a face centre, a round face\'s axis, or a point on an edge.'
			: tool.stage === 'parent'
				? tool.kind === 'asBuilt' ? 'Click the component to join it to.' : 'Pick a point on the component to join it to.'
				: tool.kind === 'asBuilt' ? 'The components stay where they are.' : 'The first component moves so the two points meet.';
		this.jointOptions.hidden = !draft;
		if (draft) {
			this.jointComponents.textContent = `${this.componentLabel(draft.child.occurrence)} → ${this.componentLabel(draft.parent.occurrence)}`;
			this.jointType.value = draft.type;
			this.jointAxis.value = draft.axis;
			this.jointAxisRow.hidden = !jointUsesAxis(draft.type);
			const values = { ox: draft.offset[0], oy: draft.offset[1], oz: draft.offset[2], angle: draft.angle };
			for (const [key, field] of Object.entries(this.jointFields)) {
				if (document.activeElement !== field) field.value = String(Math.round(values[key as keyof typeof values] * 1e6) / 1e6);
			}
			this.jointFlip.checked = Boolean(draft.flip);
		}
		const state = draft && this.solution?.joints.get(draft.id);
		const warning = state && statusText[state];
		this.jointStatus.hidden = !warning;
		this.jointStatus.textContent = warning ?? '';
		this.jointStatus.toggleAttribute('data-error', state === 'conflict');
		this.jointOk.disabled = !draft || !this.workspace.documents.canEdit;
		this.jointRepick.hidden = !draft;
		this.jointDelete.hidden = tool.editing === undefined;
		this.workspace.refreshFields();
	}

	private applyJointFields(): void {
		const draft = this.tool?.draft;
		if (!draft) return;
		const { ox, oy, oz, angle } = this.jointFields;
		const numbers = [ox, oy, oz, angle].map(field => this.workspace.number(field));
		if (numbers.every(entry => Number.isFinite(entry))) {
			draft.offset = [numbers[0], numbers[1], numbers[2]];
			draft.angle = numbers[3];
		}
		draft.type = this.jointType.value as JointType;
		draft.axis = this.jointAxis.value as JointAxis;
		if (this.jointFlip.checked) draft.flip = true;
		else delete draft.flip;
		this.updateView();
		this.updateTree();
		this.updateInspector();
	}

	private deleteJoint(id: number): void {
		if (!this.available) return;
		this.edit(assembly => {
			assembly.joints = assembly.joints.filter(joint => joint.id !== id);
		});
	}

	private setSuppressed(id: number, suppressed: boolean): void {
		if (!this.available) return;
		this.edit(assembly => {
			const joint = assembly.joints.find(entry => entry.id === id);
			if (!joint) return;
			if (suppressed) joint.suppressed = true;
			else delete joint.suppressed;
		});
	}

	private selectGroup(id: number): void {
		if (!this.active) return;
		this.closeTool(false);
		this.selected.clear();
		this.selectedGroup = id;
		this.refresh();
	}

	private createRigidGroup(ids: number[]): void {
		if (!this.available || ids.length < 2) return;
		let group: number | undefined;
		this.edit(assembly => { group = addRigidGroup(assembly, ids)?.id; });
		if (group === undefined) return;
		this.selected.clear();
		this.selectedGroup = group;
		this.refresh();
		this.workspace.show(`${ids.length} components now move as one.`);
		this.lastStatus = '';
	}

	private deleteGroup(id: number): void {
		if (!this.available) return;
		this.edit(assembly => {
			assembly.rigidGroups = assembly.rigidGroups.filter(group => group.id !== id);
		});
	}

	private openJointMenu(id: number, x: number, y: number, row: HTMLElement): void {
		const joint = this.assembly?.joints.find(entry => entry.id === id);
		if (!joint) return;
		const editable = this.available;
		this.workspace.menu.open({
			x, y, label: 'Joint', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				{ kind: 'action', id: 'edit-joint', label: 'Edit Joint', icon: mircadIcons.edit, disabled: !editable, onSelect: () => this.editJoint(id) },
				{ kind: 'action', id: 'suppress', label: joint.suppressed ? 'Unsuppress' : 'Suppress', icon: joint.suppressed ? mircadIcons.eye : mircadIcons.eyeOff, disabled: !editable, onSelect: () => this.setSuppressed(id, !joint.suppressed) },
				{ kind: 'separator' },
				{ kind: 'action', id: 'delete', label: 'Delete', icon: mircadIcons.remove, tone: 'danger', disabled: !editable, onSelect: () => {
					if (this.tool?.editing === id) this.closeTool(false);
					this.deleteJoint(id);
				} },
			],
		});
	}

	private openGroupMenu(id: number, x: number, y: number, row: HTMLElement): void {
		this.workspace.menu.open({
			x, y, label: 'Rigid Group', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				{ kind: 'action', id: 'delete', label: 'Delete', icon: mircadIcons.remove, tone: 'danger', disabled: !this.available, onSelect: () => this.deleteGroup(id) },
			],
		});
	}

	private keydown(event: KeyboardEvent): void {
		const { documents } = this.workspace;
		if (!this.active || event.defaultPrevented || this.workspace.confirmDialog.open || this.workspace.menu.isOpen || documents.isSaving) return;
		if (event.target instanceof Element && event.target.closest('input, select, textarea, [contenteditable]')) return;
		if (event.ctrlKey || event.metaKey) {
			if (event.code === 'KeyZ' || (event.ctrlKey && event.code === 'KeyY')) {
				event.preventDefault();
				this.closeTool(false);
				this.workspace.restoreHistory(event.shiftKey || event.code === 'KeyY' ? 'redo' : 'undo');
			}
			return;
		}
		if (event.altKey || event.repeat) return;
		const ids = [...this.selected];
		switch (event.key) {
			case 'Escape':
				if (this.tool) this.closeTool();
				else if (this.moving) this.setMoving(false);
				else this.select(undefined, 'replace');
				break;
			case 'Enter':
				if (!this.tool?.draft) return;
				this.commitJoint();
				break;
			case 'Delete':
			case 'Backspace': {
				const editing = this.tool?.editing;
				if (editing !== undefined) {
					this.closeTool(false);
					this.deleteJoint(editing);
				} else if (this.tool) return;
				else if (this.selectedGroup !== undefined) this.deleteGroup(this.selectedGroup);
				else this.remove(ids);
				break;
			}
			case 'F2': {
				const occurrence = this.single();
				if (occurrence) this.startRename(occurrence.id);
				break;
			}
			default:
				if (event.code === 'KeyJ') {
					this.startJoint(event.shiftKey ? 'asBuilt' : 'joint');
					break;
				}
				if (event.shiftKey) return;
				if (event.code === 'KeyM') this.setMoving(!this.moving);
				else if (event.code === 'KeyG') this.toggleGround(ids);
				else if (event.code === 'KeyZ') this.workspace.fit();
				else return;
		}
		event.preventDefault();
	}
}
