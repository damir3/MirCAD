import { setBlocked, waitFor } from './blocked';
import { button, element, iconOptions, input } from './dom';
import { mircadIcons } from './icons';
import { faceIndex, tabSlotStep } from './modelInputs';
import { maxTabs, sameEdgePick, sameFacePick, validTabCount } from './modelProtocol';
import type { BodyPick, EdgePick, FacePick, ModelResult, TabSlotMade, TabSlotMake, TabSlotStep } from './modelProtocol';
import type { Feature, TabSlotFeature } from './project';
import { RuleField } from './ruleField';
import { ensureSheetRule, minSheetSize, resolveSheetRule, validFlangeOffset, validProtrusion, validSheetSize, withSheetRule } from './sheetRule';
import type { SelectionMode } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'featureValueControls' | 'fieldNumber' | 'hasEdge' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'nextRequest' | 'previewHold'
	| 'profileRequestSeq' | 'profileSelection' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection'
	| 'selectedEdges' | 'selectedFeatureId' | 'show' | 'tool' | 'updateInspector' | 'view'
>;
/** An edge, and the wall its tabs go through once that is found or chosen. */
type Joint = TabSlotStep['joints'][number];
/** The operation by the panel, but for the walls, which the preview may still have to find. */
type Draft = Omit<TabSlotFeature, 'joints'>;

const prompt = 'Select straight edges of a sheet that faces a wall.';
const wallPrompt = 'Select the face of the wall that the edge selected last faces.';
export const missingTabJoint = 'The selected edges or their walls are missing. Edit the operation and select them again.';
const makeNames: Record<TabSlotMake, string> = { both: 'Tabs and Slots', tabs: 'Tabs Only', slots: 'Slots Only' };
const makeIcons: Record<TabSlotMake, string> = { both: mircadIcons.tabSlotBoth, tabs: mircadIcons.tabSlotTabs, slots: mircadIcons.tabSlotSlots };
const autoTitles = { followed: 'Chosen for the length and the thickness of each edge. Click to keep it as a value of this operation.', own: 'Choose it for each edge' };

const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, useGrouping: false });
const round = (value: number) => Number(value.toFixed(3));

/** What was made, in a line: how many tabs, and the sizes that all of them share. */
export function tabSlotSummary({ joints }: TabSlotMade, make: TabSlotMake): string {
	const total = joints.reduce((sum, { count }) => sum + count, 0);
	const range = (sizes: readonly number[]) => {
		const [low, high] = [Math.min(...sizes), Math.max(...sizes)].map(size => format.format(size));
		return low === high ? low : `${low}–${high}`;
	};
	const piece = make === 'slots' ? 'slot' : 'tab';
	const slots = `${range(joints.map(({ slot }) => slot[0]))} × ${range(joints.map(({ slot }) => slot[1]))} mm`;
	return [
		`${total} ${piece}${total === 1 ? '' : 's'}${joints.length > 1 ? ` on ${joints.length} edges` : ''}`,
		...make === 'slots' ? [slots] : [`${range(joints.map(({ width }) => width))} mm wide`],
		...make === 'both' ? [`slots ${slots}`] : [],
	].join(' · ');
}

/** The value all edges got, if it is the same. */
function shared(made: TabSlotMade | undefined, key: 'count' | 'width'): number | undefined {
	const values = new Set(made?.joints.map(joint => round(joint[key])));
	return values.size === 1 ? [...values][0] : undefined;
}

/** Tab & Slot: tabs on edges of a sheet, and slots for them in the walls that the edges face. */
export class TabSlotController {
	readonly toolButton = button('tab-slot-tool');
	readonly form = element<HTMLFormElement>('tab-slot-settings');
	private readonly ok = button('tab-slot-ok');
	private readonly pickEdges = button('tab-slot-pick-edges');
	private readonly clearEdges = button('tab-slot-clear-edges');
	private readonly pickWalls = button('tab-slot-pick-wall');
	private readonly clearWalls = button('tab-slot-clear-wall');
	private readonly make = iconOptions<TabSlotMake>('tab-slot-make', makeNames, makeIcons);
	private readonly countField = input('tab-slot-count');
	private readonly widthField = input('tab-slot-width');
	private readonly offsets = [input('tab-slot-offset-start'), input('tab-slot-offset-end')] as const;
	private readonly protrusion = input('tab-slot-protrusion');
	private readonly clearanceField = input('tab-slot-clearance');
	private readonly summary = element('tab-slot-summary');
	private readonly warnings = element('tab-slot-warnings');
	private readonly count = new RuleField(this.countField, () => shared(this.made, 'count'), () => this.switched(), autoTitles);
	private readonly width = new RuleField(this.widthField, () => shared(this.made, 'width'), () => this.switched(), autoTitles);
	private readonly clearance = new RuleField(this.clearanceField, () => this.ruleClearance(), () => this.switched());
	private editing = false;
	/** The saved operation being edited. */
	feature: TabSlotFeature | undefined;
	private joints: Joint[] = [];
	/** Whether a click chooses a wall, and not another edge. */
	pickingWall = false;
	/** Edges and walls of the edited operation that the model no longer has. */
	private dropped = { edges: 0, walls: 0 };
	private preview: { key: string; request: number; done?: boolean; failure?: string } | undefined;
	/** What the preview is of. */
	private step: TabSlotStep | undefined;
	private inFlight = false;
	/** What the last preview made, kept until the next one is ready. */
	private made: TabSlotMade | undefined;

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => this.begin();
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => workspace.chooseSketch(workspace.currentId);
		this.pickEdges.onclick = () => this.pick(false);
		this.pickWalls.onclick = () => this.pick(!this.pickingWall);
		this.clearEdges.onclick = () => {
			this.joints = [];
			this.pick(false);
		};
		this.clearWalls.onclick = () => {
			this.joints = this.joints.map(({ edge }) => ({ edge, wall: null }));
			this.pick(false);
		};
		for (const field of [this.countField, this.widthField, ...this.offsets, this.protrusion, this.clearanceField]) field.oninput = () => this.sync();
		this.make.onchange = () => this.sync();
		this.form.onsubmit = event => {
			event.preventDefault();
			this.apply();
		};
	}

	get edges(): EdgePick[] {
		return this.joints.map(({ edge }) => edge);
	}

	private pick(wall: boolean): void {
		this.pickingWall = wall;
		this.workspace.updateInspector(false);
	}

	private ruleClearance(): number {
		const { project, parameterValues } = this.workspace.documents;
		return resolveSheetRule(project.sheetRule, parameterValues).rule.clearance;
	}

	/** A value has changed along with where it comes from. */
	private switched(): void {
		this.sync();
		this.workspace.featureValueControls.refresh();
	}

	begin(feature?: TabSlotFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen('tabSlot', Boolean(feature)) || (workspace.tool === 'tabSlot' && this.feature === feature)) return;
		const edges = workspace.tool === 'select' ? workspace.selectedEdges.filter(({ edge }) => !('border' in edge)) : [];
		this.close();
		workspace.profileRequestSeq++;
		workspace.currentUnion = undefined;
		workspace.currentId = undefined;
		workspace.selectedFeatureId = feature?.id;
		workspace.profileSelection = [];
		workspace.sceneSelection = [];
		workspace.selectedEdges = [];
		workspace.tool = 'tabSlot';
		this.editing = true;
		this.feature = feature;
		this.joints = feature ? [...feature.joints] : edges.map(edge => ({ edge, wall: null }));
		this.form.reset();
		this.make.value = feature?.make ?? 'both';
		this.count.load(feature?.count ?? null);
		this.width.load(feature?.width ?? null);
		this.clearance.load(feature?.clearance ?? null);
		this.offsets.forEach((field, end) => { field.value = String(feature?.offsets[end] ?? 0); });
		this.protrusion.value = String(feature?.protrusion ?? 0);
		workspace.restoreFeatureExpressions(feature);
		workspace.updateInspector();
	}

	private ready(): boolean {
		const { documents, modelBuild } = this.workspace;
		return !documents.isOpening && modelBuild.filletBaseRevision === modelBuild.revision && modelBuild.rolledBackFeatureId === this.feature?.id;
	}

	pickEdge(pick: EdgePick, mode: SelectionMode): void {
		if (!this.editing || !this.ready()) return;
		if ('border' in pick.edge) {
			this.workspace.show('Select edges between two faces. An open edge has only one.', true);
			return;
		}
		const chosen = this.joints.some(({ edge }) => sameEdgePick(edge, pick));
		const joint: Joint = { edge: pick, wall: null };
		if (mode === 'replace') this.joints = [joint];
		else if (!chosen) this.joints = [...this.joints, joint];
		else if (mode === 'toggle') this.joints = this.joints.filter(({ edge }) => !sameEdgePick(edge, pick));
		this.workspace.updateInspector(false);
	}

	/** Take a face for the wall of the edge selected last. */
	pickWall(pick: BodyPick): void {
		const last = this.joints.at(-1);
		if (!this.editing || !this.ready() || !last || pick.face === undefined) return;
		const face = this.workspace.modelBuild.bodies.find(({ id }) => id === pick.body)?.faceKeys[pick.face];
		if (!face) return;
		this.joints = [...this.joints.slice(0, -1), { ...last, wall: { body: pick.body, face } }];
		this.pick(false);
	}

	/** A wall in the model now. */
	private index({ body, face }: FacePick): number {
		const found = this.workspace.modelBuild.bodies.find(({ id }) => id === body);
		return found ? faceIndex(found, face) : -1;
	}

	/** The operation as the panel describes it, or what it lacks. */
	private draft(): Draft | string {
		const { workspace, feature } = this;
		if (!this.joints.length) return prompt;
		const number = (field: HTMLInputElement) => workspace.fieldNumber(field);
		const count = this.count.following ? null : number(this.countField), width = this.width.following ? null : number(this.widthField);
		const offsets: [number, number] = [number(this.offsets[0]), number(this.offsets[1])];
		const protrusion = number(this.protrusion), clearance = this.clearance.following ? null : number(this.clearanceField);
		if (count !== null && !validTabCount(count)) return `Enter a whole number of tabs from 1 to ${maxTabs}.`;
		if (width !== null && !validSheetSize(width)) return `Enter a width of at least ${minSheetSize} mm.`;
		if (!offsets.every(validFlangeOffset)) return 'Enter offsets of zero or more.';
		if (!validProtrusion(protrusion)) return 'Enter how far the tabs come out of the wall.';
		if (clearance !== null && !validFlangeOffset(clearance)) return 'Enter a clearance of zero or more.';
		return {
			kind: 'tab_slot', id: feature?.id ?? workspace.newId(), ...(feature?.name ? { name: feature.name } : {}), make: this.make.value,
			count, width, offsets, protrusion, clearance, suppressed: feature?.suppressed,
		};
	}

	private close(): void {
		if (!this.editing) return;
		this.editing = this.pickingWall = false;
		this.feature = undefined;
		this.joints = [];
		this.dropped = { edges: 0, walls: 0 };
		this.preview = this.made = undefined;
		const { previewHold, view } = this.workspace;
		view?.setFaceToolSelection('tabWall', []);
		view?.setEdgeStarts([]);
		if (!previewHold) view?.setFilletPreview();
	}

	private dropMissing(): void {
		const kept = this.joints.filter(({ edge }) => this.workspace.hasEdge(edge));
		this.dropped.edges += this.joints.length - kept.length;
		const lost = kept.filter(({ wall }) => wall && this.index(wall) < 0).length;
		this.dropped.walls += lost;
		if (kept.length === this.joints.length && !lost) return;
		this.joints = kept.map(joint => joint.wall && this.index(joint.wall) < 0 ? { ...joint, wall: null } : joint);
	}

	private withDropped(message: string): string {
		const { edges, walls } = this.dropped;
		return [
			...edges ? [`${edges} ${edges === 1 ? 'edge was' : 'edges were'} not found and removed from the selection.`] : [],
			...walls ? [`${walls === 1 ? 'A wall was' : `${walls} walls were`} not found. Check the nearest ones, taken instead.`] : [], message,
		].join(' ');
	}

	sync(): void {
		if (!this.editing) return;
		const { workspace } = this;
		if (workspace.tool !== 'tabSlot' || workspace.documents.isOpening) return this.close();
		const ready = this.ready();
		if (ready) this.dropMissing();
		if (!this.joints.length) this.made = undefined;

		const draft = this.draft();
		const { project, parameterValues } = workspace.documents;
		const ruled = typeof draft === 'string' ? undefined : withSheetRule({ ...draft, joints: [] }, project.sheetRule, parameterValues);
		const problem = typeof draft === 'string' ? draft : ruled?.error;
		this.syncPreview(ready && ruled && !problem ? { ...tabSlotStep(ruled.feature as TabSlotFeature), joints: this.joints } : undefined);
		this.render();

		const { preview } = this;
		setBlocked(this.ok, !ready ? waitFor.model : problem ?? (preview?.done ? undefined : preview?.failure ?? waitFor.preview));
		if (!ready) return;
		if (problem) workspace.show(this.withDropped(problem), this.joints.length > 0);
		else if (this.pickingWall) workspace.show(wallPrompt);
		else if (preview?.failure) workspace.show(this.withDropped(preview.failure), true);
		else if (preview?.done) workspace.show(this.withDropped('Select more edges, change the sizes, or select OK.'));
	}

	private render(): void {
		const { joints, made, workspace } = this;
		for (const field of [this.count, this.width, this.clearance]) field.refresh();
		for (const [source, field] of [[this.count, this.countField], [this.width, this.widthField]] as const) field.placeholder = source.following ? 'Auto' : '';

		this.pickEdges.textContent = joints.length ? `${joints.length} selected` : 'Select in 3D';
		this.pickEdges.classList.toggle('empty', !joints.length);
		this.pickEdges.setAttribute('aria-pressed', String(!this.pickingWall));
		this.clearEdges.hidden = !joints.length;

		const walls = joints.flatMap(({ wall }) => wall ? [wall] : []);
		const bodies = [...new Set(walls.map(({ body }) => body))];
		const different = walls.filter((wall, i) => walls.findIndex(other => sameFacePick(other, wall)) === i).length;
		this.pickWalls.textContent = this.pickingWall ? 'Select in 3D' : !walls.length ? 'Nearest'
			: walls.length < joints.length ? `${walls.length} of ${joints.length} found` : different === 1 ? workspace.bodyName(bodies[0]) : `${different} walls`;
		this.pickWalls.classList.toggle('empty', !walls.length || this.pickingWall);
		this.pickWalls.setAttribute('aria-pressed', String(this.pickingWall));
		setBlocked(this.pickWalls, joints.length ? undefined : 'Select an edge first.', 'The wall that the tabs go through. Click to choose another for the edge selected last.');
		this.clearWalls.hidden = !walls.length;
		const last = joints.at(-1)?.wall;
		const index = last ? this.index(last) : -1;
		workspace.view?.setFaceToolSelection('tabWall', last && index >= 0 ? [{ body: last.body, face: index }] : []);

		// The tabs of the last preview stay in view while the next one is made, and so does what is said of them.
		this.summary.textContent = made ? tabSlotSummary(made, this.make.value) : '';
		this.summary.hidden = !made;
		this.warnings.textContent = made?.warnings.join(' ') ?? '';
		this.warnings.hidden = !made?.warnings.length;
		workspace.view?.setEdgeStarts(made?.joints.map(({ start }) => start) ?? []);
	}

	private previewKey(step: TabSlotStep): string {
		return JSON.stringify([this.workspace.modelBuild.revision, step]);
	}

	private syncPreview(step: TabSlotStep | undefined): void {
		const { modelBuild, modelWorker, nextRequest, previewHold, view } = this.workspace;
		this.step = step;
		if (!step) {
			this.preview = undefined;
			if (!previewHold) view?.setFilletPreview();
			return;
		}
		const key = this.previewKey(step);
		if (this.preview?.key !== key) this.preview = { key, request: nextRequest() };
		// The last preview stays until the next one is ready. Values passed over in between are not built.
		if (this.inFlight || this.preview.done || this.preview.failure !== undefined) return;
		this.inFlight = true;
		modelWorker.send({ type: 'tab-slot-preview', request: this.preview.request, steps: modelBuild.builtSteps, step });
	}

	receivePreview(data: Extract<ModelResult, { type: 'tab-slot-preview' }>): void {
		this.inFlight = false;
		const { preview, step } = this;
		if (this.editing && step && preview?.request === data.request) {
			preview.done = Boolean(data.bodies);
			preview.failure = data.bodies ? undefined : data.failure ?? 'Nothing was made.';
			this.made = data.made;
			// The walls that were found are kept, so that no change of the sizes moves the tabs to another.
			this.joints = this.joints.map((joint, i) => ({ ...joint, wall: joint.wall ?? data.made?.joints.find(({ joint }) => joint === i)?.wall ?? null }));
			preview.key = this.previewKey({ ...step, joints: this.joints });
			this.workspace.view?.setFilletPreview(data.bodies);
		}
		this.sync();
		if (this.editing) this.workspace.featureValueControls.refresh();
	}

	workerFailed(): void {
		this.inFlight = false;
		this.preview = undefined;
	}

	private apply(): void {
		const { workspace } = this;
		if (!this.editing || workspace.tool !== 'tabSlot' || this.ok.disabled || !this.preview?.done) return;
		const draft = this.draft();
		const joints = this.joints.flatMap(({ edge, wall }) => wall ? [{ edge, wall }] : []);
		if (typeof draft === 'string' || joints.length !== this.joints.length) return;
		const { kind, id, name, ...sizes } = draft;
		const updated: Feature & TabSlotFeature = { kind, id, ...(name ? { name } : {}), joints, ...sizes };
		workspace.saveFeatureExpressions(updated);
		const { feature } = this;
		const changed = JSON.stringify(updated) !== JSON.stringify(feature);
		if (changed) {
			const before = workspace.checkpoint();
			const { features } = workspace.documents.project;
			if (feature) features[features.indexOf(feature)] = updated;
			else workspace.insertFeature(updated);
			ensureSheetRule(workspace.documents.project);
			workspace.history.record(before);
		}
		const wasRolledBack = workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) workspace.holdToolPreview('fillet');
		workspace.tool = 'select';
		workspace.selectedFeatureId = updated.id;
		workspace.updateInspector();
		if (changed && !wasRolledBack) void workspace.modelBuild.rebuild(feature ? undefined : updated);
	}
}
