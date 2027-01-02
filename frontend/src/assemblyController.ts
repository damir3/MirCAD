import { setBlocked, waitFor } from './blocked';
import { handleToolKey } from './workspaceKeyboard';
import { Box3, Quaternion, type Ray, Vector3 } from 'three';
import {
	addOccurrence, addRigidGroup, anglesRotation, chainLimits, dropExplodeMoves, canLink, clampDof, dofLabel, drivable, dofs, dofUnit, dragExplodeStep, explodedPoses, explodeKeyframe, explodeStepName, explodeTrails, stepEndFactor, setStepAngles, setStepOffset, stepOffset, identityPose,
	isRotation, jointDofs, jointName, jointSuppressed, linkChain, nextExplodeIndex,
	jointTypeLabels, jointUsesAxis, linkName, movePose, nextJointIndex, occurrenceName, occurrenceNameLimit, poseAngles, poseMatrix,
	removeJoints, removeOccurrences, replacePart, rigidGroupName, transformFrame,
	type Assembly, type Dof, type DofLimit, type DofRef, type Explode, type ExplodeStep, type Frame, type Joint, type JointAxis, type JointExpressionKey, type JointOrigin, type JointType,
	type MotionLink, type Occurrence, type Pose, type Vec3,
} from './assembly';
import { alignSnapLabel, fixedSnapFrame, originSnaps, type OriginSnap } from './align';
import { alignedPose, alignGroup, applyAlign } from './assemblyAlign';
import { beginComponentDrag, dragTarget, type ComponentDrag, type DragResult, type DragView } from './assemblyDrag';
import { dragTiming } from './dragTiming';
import { glidePoses } from './assemblyGlide';
import { armFollower } from './assemblyArmDrag';
import { bom, bomCsv, type BomPart, type BomRow } from './assemblyBom';
import { autoExplode } from './assemblyExplode';
import { besideOffset, insertDocument, moveComponents } from './documentInsert';
import { exportColor, exportSpec } from './modelExport';
import { interferenceKey, type PlacedBody } from './assemblyInterference';
import { animationRange, animationSpeed, animationValue, freeDofs, gearRatio, partGear, type AnimateMode } from './assemblyMotion';
import { findCylinders } from './assemblyCylinders';
import { cylinderPath } from './assemblyLinkage';
import { driveAssembly, solveAssembly, solvedValues, type AssemblySolution, type FrameResolution, type JointStatus } from './assemblySolver';
import type { AssemblyPartView, AssemblyPickMode, AssemblyView, FrameMarker, SnapPick } from './assemblyView';
import type { ConfirmDialog } from './confirmDialog';
import type { ContextMenu, ContextMenuEntry } from './contextMenu';
import type { DocumentController } from './documentController';
import { button, element, input, segmented } from './dom';
import { controlExpression } from './featureParameters';
import type { HistoryDirection } from './projectHistory';
import { exportStatus, type AssemblyExportFormat, type AssemblyExportSpec, type BodySize, type ExportedModel, type InterferencePair, type InterferenceResult } from './modelProtocol';
import { AssemblyMeasure } from './assemblyMeasure';
import type { AssemblyMeasureTarget } from './assemblyMeasureLayer';
import type { SectionController } from './sectionController';
import { bomArea, bomMass, bomVolume, type BomColumn, type BomDialog } from './bomDialog';
import { BrowserTreeView, markTreeItem } from './browserTreeView';
import { mircadIcons } from './icons';
import { InterferenceTool, type InterferenceBodies } from './interferenceTool';
import { changeAssembly, evaluatedJoint, savedValues, settledAssembly, type SettledAssembly } from './jointEvaluation';
import { partSnaps, resolveSnap } from './jointSnaps';
import { type MeasurePlacement, type MeasureReport, type PlacedMeasurePick } from './measureProtocol';
import { partBodyMaterials } from './bodySources';
import type { DocumentMaterial } from './materials';
import type { PartRecord } from './mircadDocument';
import { confirmPartDeletion, partDeletionBlocked } from './partDeletion';
import type { PartBuild, PartBuildService, TimelineMarker } from './partBuildService';
import type { Project } from './project';
import { treeRow } from './treeRow';
import { assemblyToolBlock, assemblyToolEdits, explodedReason, setToolButton, type AssemblyContents, type AssemblyTool } from './toolAvailability';

export interface AssemblyWorkspace {
	sections: SectionController;
	documents: Pick<DocumentController,
		'assembly' | 'parts' | 'project' | 'activePartId' | 'editAssembly' | 'refreshAssembly' | 'usage' | 'createPart' | 'deletePart' | 'canEdit' | 'isOpening' | 'isSaving'
		| 'parameterValues' | 'readFile' | 'insertTarget' | 'insertDocument' | 'warn'>;
	builds: Pick<PartBuildService, 'key' | 'build' | 'cached'>;
	/** The active part's timeline marker; other parts keep theirs in their scene. */
	activeMarker(): TimelineMarker;
	view(): AssemblyView | undefined;
	menu: Pick<ContextMenu, 'open' | 'close' | 'isOpen'>;
	confirmDialog: Pick<ConfirmDialog, 'ask' | 'open'>;
	bomDialog: BomDialog;
	editPart(id: number): void;
	restoreHistory(direction: HistoryDirection): void;
	fit(): void;
	/** A number field's value, which may be an expression of the document's parameters. */
	number(field: HTMLInputElement): number;
	/** Show number fields' new values. */
	refreshFields(): void;
	/** Where pairs of placed bodies share material, checked by the modeling kernel. */
	checkInterference(records: Uint8Array[], pairs: InterferencePair[], options: { signal?: AbortSignal; progress?(done: number): void }): Promise<InterferenceResult[]>;
	/** Each solid's volume and each surface's area, null where it could not be measured. */
	measureBodies(records: Uint8Array[]): Promise<(BodySize | null)[]>;
	/** The document's materials as they show now: the Materials dialog's while it is open. */
	materials(): readonly DocumentMaterial[] | undefined;
	/** Whether a modal dialog of the document is open. */
	modalOpen(): boolean;
	/** Measure bodies where components stand, as Measure does. */
	measurePlaced(records: Uint8Array[], placements: MeasurePlacement[], picks: PlacedMeasurePick[]): Promise<MeasureReport>;
	exportAssembly(format: AssemblyExportFormat, spec: AssemblyExportSpec): Promise<ExportedModel>;
	/** Whether the assembly can be exported changed. */
	exportChanged(): void;
	download(contents: BlobPart, name: string, type: string): void;
	documentName(): string;
	show(message: string, error?: boolean): void;
	/** Shows why a tool did not start, until the next key or click. */
	showHint(message: string): void;
}

interface PartState {
	key: string;
	/** The newest finished build; while `done` is false it may be an older one. */
	build?: PartBuild;
	done?: boolean;
}

const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3 });
/** Why another file cannot be inserted while one is. */
const fileInsertion = 'Wait until the file is inserted.';
const round = (value: number) => Math.round(value * 1e6) / 1e6;
const bomColumns: readonly BomColumn[] = [
	{ title: 'Item', numeric: true }, { title: 'Part' }, { title: 'Qty', numeric: true }, { title: 'Bodies', numeric: true },
	{ title: 'Volume', numeric: true }, { title: 'Total Volume', numeric: true }, { title: 'Mass', numeric: true }, { title: 'Total Mass', numeric: true },
];
/** Shown when a part has surfaces, whose areas the volumes and masses leave out. */
const bomAreaColumns: readonly BomColumn[] = [{ title: 'Surface Area', numeric: true }, { title: 'Total Surface Area', numeric: true }];

/**
 * The Joint, As-built Joint and Align tools: pick a point on the moving component, then on the
 * other, then adjust. Align keeps its alignment in a rigid draft joint that only joins the
 * components when Create joint is on.
 */
interface JointTool {
	kind: 'joint' | 'asBuilt' | 'align';
	stage: 'child' | 'parent' | 'edit';
	/** The saved joint this changes; a new joint while undefined. */
	editing?: number;
	/** Type and alignment to keep when the points are picked again. */
	template?: Joint;
	child?: SnapPick;
	/** The joint as the form sets it, shown in place of the saved one. */
	draft?: Joint;
	/** The joint as it was before its points were picked again, to go back to. */
	previous?: Joint;
	/** Other joints' degrees of freedom the form moves through motion links, by `dofRefKey`. */
	driving?: Map<string, { ref: DofRef; value: number }>;
	/**
	 * Align: the root of the group that moves, its pose before, and the snaps' frames in world
	 * coordinates; `origin` when To is the assembly's origin, one of its axes or planes.
	 */
	align?: { root: number; members: ReadonlySet<number>; pose: Pose; from: Frame; to: Frame; origin?: OriginSnap };
	/** Align: the origin item the pointer is over in the browser, shown as a marker. */
	originHover?: Frame;
	/** Align: whether OK also joins the components with the draft joint. */
	createJoint?: boolean;
}

/** A component dragged along its joint, or freely. */
interface Motion {
	drag: ComponentDrag;
	values?: Map<number, Joint['values']>;
	/** The degrees of freedom the drag sets: the dragged ones, or what drives them through motion links. */
	heads?: DofRef[];
	pose?: { id: number; pose: Pose };
	/** Whether it is still on its way to the pointer, and what showed when that was cut short. */
	more?: boolean;
	from?: AssemblySolution;
	/** Whether the values are of all joints of a loop, which already close it. */
	loop?: boolean;
	/** The dragged joint's values as far as its loops close, and the loops that were open before it moved. */
	reached?: Joint['values'];
	open: ReadonlySet<number>;
}

/** A joint moving through its range; the document does not change until it stops with Keep position. */
interface Animation {
	joint: number;
	dof: Dof;
	range: { from: number; to: number };
	mode: AnimateMode;
	speed: number;
	/** When the sweep would have begun at the range's start, in ms. */
	origin: number;
	value: number;
	frame: number;
	/** Joints on loops that were open before it moved: they do not stop it. */
	open: ReadonlySet<number>;
	/** Whether a loop has turned it back. */
	turned?: boolean;
}

/** Whether moving opened a loop that was closed before. */
function opened(solution: AssemblySolution | undefined, before: ReadonlySet<number>): boolean {
	return [...solution?.open ?? []].some(joint => !before.has(joint));
}

/** How far of the way from 0, where loops close, to 1, where they do not, they still close. */
function reachable(opens: (part: number) => boolean): number {
	let part = 0;
	for (let step = 0.5; step > 1 / 1024; step /= 2) if (!opens(part + step)) part += step;
	return part;
}

/** The Motion Link tool: the link as the form sets it. */
interface LinkTool {
	editing?: number;
	draft: MotionLink;
	/** Whether the ratio came from the gears' teeth. */
	geared?: boolean;
}

interface DofSlot {
	root: HTMLElement;
	value: HTMLInputElement;
	range: HTMLInputElement;
	limited: HTMLInputElement;
	limits: HTMLElement;
	min: HTMLInputElement;
	max: HTMLInputElement;
	rested: HTMLInputElement;
	restRow: HTMLElement;
	rest: HTMLInputElement;
}

const dofRefKey = (ref: DofRef) => `${ref.joint}:${ref.dof}`;

/** Save a degree of freedom's value as a number, in place of any expression it had. */
function setJointValue(assembly: Assembly, ref: DofRef, value: number): void {
	const joint = assembly.joints.find(entry => entry.id === ref.joint);
	if (!joint) return;
	joint.values[ref.dof] = value;
	if (joint.expressions) {
		delete joint.expressions[ref.dof];
		if (!Object.keys(joint.expressions).length) delete joint.expressions;
	}
}

const statusText: Partial<Record<JointStatus, string>> = {
	lost: 'A picked point is gone from its part. The joint uses where it was. Pick the points again.',
	conflict: 'This joint does not fit with the other joints and grounded components. Unground a component or change a joint.',
};
const tweenTime = 280;
/** How long a drag may solve on one frame, in ms, so that the view keeps up with the pointer. */
const dragBudget = 8;
/** How long Play takes over each explode step, in ms. */
const explodeStepTime = 700;

/** What to tell about a joint's state; a joint suppressed with one of its components says so. */
function jointWarning(joint: Pick<Joint, 'suppressed'>, state: JointStatus | undefined): string | undefined {
	return state === 'suppressed' ? joint.suppressed ? undefined : 'A component of this joint is suppressed, so the joint is too. Unsuppress the component to use it.'
		: state && statusText[state];
}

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
	/** How far the part being built has come, by the key of its build. */
	private partProgress?: { key: string; percent: number };
	private readonly keys = new WeakMap<PartRecord, { parameters: string; key: string }>();
	private refreshQueued = false;
	private renaming: { id: number; field: HTMLInputElement } | undefined;
	/** The browser's folders, keyboard and tab stop; folders stay collapsed while the document is open. */
	private readonly tree = new BrowserTreeView(element('assembly-tree'));
	/** The component a Shift click or Shift arrow in the browser extends the selection from. */
	private treeAnchor: number | undefined;
	/** The row to focus once the browser is drawn again, as `treeRowKey` gives it. */
	private treeFocus: string | undefined;
	private lastStatus = '';
	private fitPending = false;
	/** Who waits for the parts to be built. */
	private readonly settled: (() => void)[] = [];
	private solution: AssemblySolution | undefined;
	private tool: JointTool | undefined;
	/** A selected rigid group; its members show as selected. */
	private selectedGroup: number | undefined;
	/** Components gliding into place after a joint is made. */
	/** On the way to a new place: each component by itself, or with `joints`, as a mechanism from the values they had. */
	private tween: { from: Map<number, Pose>; joints?: { values: ReadonlyMap<number, Joint['values']>; heads: DofRef[] }; start: number; frame: number } | undefined;
	private motion: Motion | undefined;
	private armPreview?: { frame: number; values: Map<number, Joint['values']>; assembly?: Assembly };
	private animation: Animation | undefined;
	private linkTool: LinkTool | undefined;
	/** The explode slider while it moves, or plays after Auto Explode; the saved factor otherwise. */
	private liveFactor: number | undefined;
	private factorFrame = 0;
	/** The explode slider plays on its own, from Play. */
	private explodePlaying = false;
	/** A gizmo drag in the exploded view: a step being made. */
	private explodeDraft: { ids: number[]; pivot: Vec3; translation: Vec3; rotation: Vec3 } | undefined;
	private selectedStep: number | undefined;
	private bomOpen = false;
	/** Body sizes by record: undefined while being measured, null where it failed. */
	private readonly sizes = new WeakMap<Uint8Array, BodySize | null | undefined>();
	private exporting = false;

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
	private readonly componentJointsSection = element('assembly-component-joints-section');
	private readonly componentJoints = element('assembly-component-joints');
	private readonly insertButton = button('assembly-insert');
	private readonly newPartButton = button('assembly-new-part');
	private readonly insertFileButton = button('assembly-insert-file');
	private readonly insertFileInput = element('assembly-insert-file-input') as HTMLInputElement;
	private insertingFile = false;
	private readonly moveButton = button('assembly-move');
	private readonly groundButton = button('assembly-ground');
	private readonly alignButton = button('assembly-align');
	private readonly jointButton = button('assembly-joint');
	private readonly asBuiltButton = button('assembly-as-built');
	private readonly rigidGroupButton = button('assembly-rigid-group');
	private readonly jointsSection = element('assembly-joints-section');
	private readonly originSection = element('assembly-origin-section');
	private readonly originList = element('assembly-origin');
	private readonly jointList = element('assembly-joints');
	private readonly jointForm = element('assembly-joint-settings') as HTMLFormElement;
	private readonly jointTitle = element('assembly-joint-title');
	private readonly jointIcon = element('assembly-joint-icon');
	private readonly jointHint = element('assembly-joint-hint');
	private readonly jointOptions = element('assembly-joint-options');
	private readonly jointComponents = button('assembly-joint-components');
	private readonly jointType = segmented<JointType>('assembly-joint-type');
	private readonly jointAxis = element('assembly-joint-axis') as HTMLSelectElement;
	private readonly jointAxisRow = element('assembly-joint-axis-row');
	private readonly jointFields = {
		ox: input('assembly-joint-ox'), oy: input('assembly-joint-oy'), oz: input('assembly-joint-oz'), angle: input('assembly-joint-angle'),
	};
	private readonly jointFlip = input('assembly-joint-flip');
	private readonly jointStatus = element('assembly-joint-status');
	private readonly jointOk = button('assembly-joint-ok');
	private readonly jointCancel = button('assembly-joint-cancel');
	private readonly jointMotion = element('assembly-joint-motion');
	private readonly jointTypeRow = element('assembly-joint-type-row');
	private readonly alignJointRow = element('assembly-align-joint-row');
	private readonly alignJoint = input('assembly-align-joint');
	private readonly dofSlots = Object.fromEntries(dofs.map(dof => [dof, {
		root: element(`assembly-dof-${dof}`),
		value: input(`assembly-dof-${dof}-value`),
		range: input(`assembly-dof-${dof}-range`),
		limited: input(`assembly-dof-${dof}-limited`),
		limits: element(`assembly-dof-${dof}-limits`),
		min: input(`assembly-dof-${dof}-min`),
		max: input(`assembly-dof-${dof}-max`),
		rested: input(`assembly-dof-${dof}-rested`),
		restRow: element(`assembly-dof-${dof}-rest-row`),
		rest: input(`assembly-dof-${dof}-rest`),
	}])) as Record<Dof, DofSlot>;
	private readonly linkButton = button('assembly-motion-link');
	private readonly linkForm = element('assembly-link-settings') as HTMLFormElement;
	private readonly linkTitle = element('assembly-link-title');
	private readonly linkDriver = element('assembly-link-driver') as HTMLSelectElement;
	private readonly linkDriven = element('assembly-link-driven') as HTMLSelectElement;
	private readonly linkRatio = input('assembly-link-ratio');
	private readonly linkReverse = input('assembly-link-reverse');
	private readonly linkStatus = element('assembly-link-status');
	private readonly linkOk = button('assembly-link-ok');
	private readonly linkCancel = button('assembly-link-cancel');
	private readonly linkDelete = button('assembly-link-delete');
	private readonly motionBar = element('assembly-motion-bar');
	private readonly animatePlay = button('assembly-animate-play');
	private readonly animateJoint = element('assembly-animate-joint') as HTMLSelectElement;
	private readonly animateMode = element('assembly-animate-mode') as HTMLSelectElement;
	private readonly animateSpeed = element('assembly-animate-speed') as HTMLSelectElement;
	private readonly animateKeep = input('assembly-animate-keep');
	private readonly interferenceButton = button('assembly-interference');
	private readonly interference: InterferenceTool;
	private readonly bomButton = button('assembly-bom');
	private readonly measureButton = button('assembly-measure');
	private readonly measureTool: AssemblyMeasure;
	private readonly sectionButton = button('assembly-section');
	private readonly sectionTool: SectionController;
	private readonly explodeButton = button('assembly-explode');
	private readonly autoExplodeButton = button('assembly-auto-explode');
	private readonly explodeSection = element('assembly-explode-section');
	private readonly explodeList = element('assembly-explode-steps');
	private readonly explodeBar = element('assembly-explode-bar');
	private readonly explodeFactor = input('assembly-explode-factor');
	private readonly explodeValue = element('assembly-explode-value');
	private readonly explodeHint = element('assembly-explode-hint');
	private readonly explodeAddButton = button('assembly-explode-add');
	private readonly explodePrevButton = button('assembly-explode-prev');
	private readonly explodeNextButton = button('assembly-explode-next');
	private readonly explodePlayButton = button('assembly-explode-play');
	private readonly explodeFrames = element('assembly-explode-frames');
	/** The next drag in the exploded view adds a step after the frame shown rather than changing it. */
	private explodeNewStep = false;
	private readonly stepForm = element<HTMLFormElement>('assembly-step-settings');
	private readonly stepTitle = element('assembly-step-title');
	private readonly stepHint = element('assembly-step-hint');
	private readonly stepOffsetFields = [input('assembly-step-x'), input('assembly-step-y'), input('assembly-step-z')] as const;
	private readonly stepAngleFields = [input('assembly-step-rx'), input('assembly-step-ry'), input('assembly-step-rz')] as const;
	private readonly stepComponents = element('assembly-step-components');
	private readonly stepShowButton = button('assembly-step-show');
	private readonly stepDeleteButton = button('assembly-step-delete');

	constructor(private readonly workspace: AssemblyWorkspace) {
		this.insertButton.onclick = () => this.openInsertMenu(this.insertButton);
		this.newPartButton.onclick = () => this.newPart();
		this.insertFileButton.onclick = () => this.insertFileInput.click();
		this.insertFileInput.onchange = () => {
			const file = this.insertFileInput.files?.[0];
			this.insertFileInput.value = '';
			if (file) void this.insertFile(file);
		};
		this.moveButton.onclick = () => this.setMoving(!this.moving);
		this.groundButton.onclick = () => this.toggleGround();
		this.alignButton.onclick = () => this.tool?.kind === 'align' ? this.closeTool() : this.startJoint('align');
		this.alignJoint.onchange = () => {
			if (this.tool) this.tool.createJoint = this.alignJoint.checked;
			this.updateJointPreview();
		};
		this.jointButton.onclick = () => this.tool?.kind === 'joint' && !this.tool.editing ? this.closeTool() : this.startJoint('joint');
		this.asBuiltButton.onclick = () => this.tool?.kind === 'asBuilt' && !this.tool.editing ? this.closeTool() : this.startJoint('asBuilt');
		this.rigidGroupButton.onclick = () => this.createRigidGroup([...this.selected]);
		this.jointForm.onsubmit = event => {
			event.preventDefault();
			this.commitJoint();
		};
		this.jointCancel.onclick = () => this.closeTool();
		this.jointComponents.onclick = () => this.toggleRepick();
		this.jointType.onchange = () => this.applyJointFields();
		this.jointAxis.onchange = () => this.applyJointFields();
		this.jointFlip.onchange = () => this.applyJointFields();
		for (const field of Object.values(this.jointFields)) field.addEventListener('change', () => this.applyJointFields());
		this.jointList.addEventListener('contextmenu', event => {
			const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-joint], [data-group], [data-link]') : null;
			if (!row) return;
			event.preventDefault();
			if (row.dataset.joint) this.openJointMenu(Number(row.dataset.joint), event.clientX, event.clientY, row);
			else if (row.dataset.link) this.openLinkMenu(Number(row.dataset.link), event.clientX, event.clientY, row);
			else this.openGroupMenu(Number(row.dataset.group), event.clientX, event.clientY, row);
		});
		for (const dof of dofs) {
			const slot = this.dofSlots[dof];
			slot.value.addEventListener('change', () => this.applyDofValue(dof));
			slot.range.addEventListener('input', () => this.applyDofRange(dof));
			slot.limited.onchange = () => this.applyDofLimited(dof);
			for (const field of [slot.min, slot.max, slot.rest]) field.addEventListener('change', () => this.applyDofLimits(dof));
			slot.rested.onchange = () => this.applyDofLimits(dof);
		}
		this.linkButton.onclick = () => this.linkTool && this.linkTool.editing === undefined ? this.closeLinkTool() : this.startLink();
		this.linkForm.onsubmit = event => {
			event.preventDefault();
			this.commitLink();
		};
		this.linkCancel.onclick = () => this.closeLinkTool();
		this.linkDelete.onclick = () => {
			const id = this.linkTool?.editing;
			this.closeLinkTool(false);
			if (id !== undefined) this.deleteLink(id);
		};
		this.linkDriver.onchange = () => this.applyLinkFields(true);
		this.linkDriven.onchange = () => this.applyLinkFields(true);
		this.linkRatio.addEventListener('change', () => this.applyLinkFields(false));
		this.linkReverse.onchange = () => this.applyLinkFields(false);
		this.animatePlay.onclick = () => this.animation ? this.stopAnimation() : this.startAnimation();
		this.animateJoint.onchange = () => {
			if (this.animation) {
				this.stopAnimation(false);
				this.startAnimation();
			}
		};
		this.animateMode.onchange = () => this.retimeAnimation();
		this.interferenceButton.onclick = () => this.interference.active ? this.closeInterference() : this.openInterference();
		this.interference = new InterferenceTool('assembly-interference', {
			subject: 'assembly',
			collect: selected => this.interferenceBodies(selected),
			currentKey: ({ components: ids }) => {
				return ids.some(id => !this.occurrence(id)) ? undefined : this.currentInterferenceKey(ids);
			},
			check: (records, pairs, options) => workspace.checkInterference(records, pairs, options),
			label: end => this.componentLabel(end.occurrence),
			showOverlaps: overlaps => workspace.view()?.setOverlaps(this.shownExplode() ? [] : overlaps),
			select: ({ a, b }) => {
				this.selectedGroup = undefined;
				this.selected.clear();
				this.selected.add(a.occurrence);
				this.selected.add(b.occurrence);
				this.refresh();
			},
			fit: () => workspace.fit(),
			close: () => this.closeInterference(),
		});
		this.bomButton.onclick = () => this.bomOpen ? this.closeBom() : this.openBom();
		this.measureTool = new AssemblyMeasure('assembly-measure', {
			shown: () => new Map(this.shown().map(entry => [entry.id, entry])),
			build: part => {
				const state = this.partStates.get(part);
				return state?.build && { build: state.build, done: Boolean(state.done) };
			},
			matrix: id => this.workspace.view()?.occurrenceMatrix(id),
			density: (part, body) => this.partMaterials(part)?.[body]?.density,
			componentName: id => {
				const occurrence = this.occurrence(id);
				return occurrence ? occurrenceName(occurrence, this.workspace.documents.parts) : 'Component';
			},
			bodyName: (part, body) => (this.partStates.get(part)?.build?.bodies.length ?? 0) > 1 ? this.bodyName(part, body) : undefined,
			measure: (records, placements, picks) => this.workspace.measurePlaced(records, placements, picks),
			setView: state => this.workspace.view()?.setMeasure(state),
		}, () => this.closeMeasure());
		this.measureButton.onclick = () => this.measureTool.active ? this.closeMeasure() : this.openMeasure();
		this.sectionTool = workspace.sections;
		this.sectionButton.onclick = () => this.sectionTool.assemblyActive ? this.closeSection() : this.openSection();
		this.explodeButton.onclick = () => this.setExploded(!this.exploded);
		this.autoExplodeButton.onclick = () => this.autoExplode();
		this.explodeFactor.addEventListener('input', () => {
			this.cancelFactor();
			this.liveFactor = Number(this.explodeFactor.value);
			this.updateView();
			this.updateExplodeBar();
		});
		this.explodeFactor.addEventListener('change', () => {
			const factor = this.snapFactor(Number(this.explodeFactor.value));
			this.liveFactor = undefined;
			this.explodeNewStep = false;
			this.workspace.documents.refreshAssembly(assembly => {
				if (assembly.explode) assembly.explode.factor = factor;
			});
			this.refresh();
		});
		this.explodeAddButton.onclick = () => this.toggleNewStep();
		this.explodePrevButton.onclick = () => this.stepFrame(-1);
		this.explodePlayButton.onclick = () => this.explodePlaying ? this.pauseExplode() : this.playExplode();
		this.explodeNextButton.onclick = () => this.stepFrame(1);
		this.stepForm.addEventListener('submit', event => event.preventDefault());
		this.stepOffsetFields.forEach((field, axis) => field.addEventListener('change', () => this.applyStepOffset(axis as 0 | 1 | 2)));
		for (const field of this.stepAngleFields) field.addEventListener('change', () => this.applyStepAngles());
		this.stepShowButton.onclick = () => this.showToStep();
		this.stepDeleteButton.onclick = () => {
			if (this.selectedStep !== undefined) this.deleteSteps([this.selectedStep]);
		};
		this.explodeList.addEventListener('contextmenu', event => {
			const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-step]') : null;
			if (!row) return;
			event.preventDefault();
			this.openStepMenu(Number(row.dataset.step), event.clientX, event.clientY, row);
		});
		this.animateSpeed.onchange = () => this.retimeAnimation();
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

	/** Part and occurrence ids are local to the file. Discard old builds before the first frame. */
	resetDocument(): void {
		this.stopArmPreview();
		this.partStates.clear();
		this.selected.clear();
		this.selectedGroup = undefined;
		this.selectedStep = undefined;
		if (this.tween?.frame) cancelAnimationFrame(this.tween.frame);
		this.tween = undefined;
	}

	get waitingForInitialFit(): boolean {
		return this.fitPending;
	}

	/** How the builds of the placed parts go. */
	get buildState(): 'empty' | 'building' | 'ready' | 'failed' {
		if (this.pending()) return 'building';
		if (!this.partStates.size) return 'empty';
		return [...this.partStates.values()].some(({ build }) => build?.failure) ? 'failed' : 'ready';
	}

	/** Another message took the place of the status, which the next refresh shows again. */
	forgetStatus(): void {
		this.lastStatus = '';
	}

	/** Resolves once every placed part is built. */
	async whenBuilt(): Promise<void> {
		while (this.pending()) await new Promise<void>(resolve => this.settled.push(resolve));
	}

	/** Whether a tool that changes the assembly is open, or a component is being dragged. */
	get editing(): boolean {
		return this.active && Boolean(this.tool || this.linkTool || this.drag || this.explodeDraft);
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
		this.stopAnimation(false, false);
		this.closeLinkTool(false);
		this.closeInterference(false);
		this.closeBom();
		this.closeMeasure(false);
		this.closeSection(false);
		this.cancelFactor();
		this.liveFactor = undefined;
		this.explodeDraft = undefined;
		this.stopArmPreview();
		this.motion = undefined;
		this.closeTool(false);
		this.setMoving(false);
		this.active = false;
		this.fitPending = false;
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

	/** Builds every part again, showing the last builds until then: something besides the document changed. */
	rebuildParts(): void {
		for (const state of this.partStates.values()) state.key = '';
		this.scheduleRefresh();
	}

	private get occurrences(): readonly Occurrence[] {
		return this.workspace.documents.assembly?.occurrences ?? [];
	}

	/** The components that take part: all but the suppressed ones. */
	private get included(): readonly Occurrence[] {
		return this.occurrences.filter(entry => !entry.suppressed);
	}

	/** The components that show now: included, not hidden, and isolated when some are. */
	private shown(): Occurrence[] {
		return this.included.filter(entry => !entry.hidden && (!this.isolated || this.isolated.has(entry.id)));
	}

	private occurrence(id: number): Occurrence | undefined {
		return this.occurrences.find(entry => entry.id === id);
	}

	private single(): Occurrence | undefined {
		return this.selected.size === 1 ? this.occurrence(this.selected.values().next().value!) : undefined;
	}

	/** Why a file cannot be inserted now. */
	get insertFileBlocked(): string | undefined {
		return this.insertingFile ? fileInsertion : this.editBlocked;
	}

	private get available(): boolean {
		const { documents } = this.workspace;
		return this.active && documents.canEdit && !this.workspace.view()?.isDragging();
	}

	/** Why the assembly cannot be changed now. */
	private get editBlocked(): string | undefined {
		return this.available ? undefined : waitFor.document;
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

	/** Each body's material in a part. */
	private partMaterials(id: number): Readonly<Record<number, DocumentMaterial>> | undefined {
		const { documents } = this.workspace;
		const { project } = documents;
		const part = id === documents.activePartId ? project : documents.parts.find(part => part.id === id)?.project;
		const materials = this.workspace.materials();
		return part && partBodyMaterials({ ...part, materials: materials && [...materials] });
	}

	/** Show the components in the materials as they are now. */
	refreshMaterials(): void {
		if (this.active) this.updateView();
	}

	refresh(): void {
		if (!this.active) return;
		const ids = new Set(this.occurrences.map(entry => entry.id));
		for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
		if (this.isolated) for (const id of this.isolated) if (!ids.has(id)) this.isolated.delete(id);
		if (this.isolated?.size === 0) this.isolated = undefined;
		if (this.selectedGroup !== undefined && !this.assembly?.rigidGroups.some(group => group.id === this.selectedGroup)) this.selectedGroup = undefined;
		if (this.tool && !this.toolValid(ids)) this.closeTool(false);
		const joints = new Set(this.assembly?.joints.map(joint => joint.id));
		if (this.linkTool && (![this.linkTool.draft.driver, this.linkTool.draft.driven].every(ref => joints.has(ref.joint))
			|| (this.linkTool.editing !== undefined && !this.assembly?.motionLinks.some(link => link.id === this.linkTool!.editing)))) this.closeLinkTool(false);
		if (this.animation && !joints.has(this.animation.joint)) this.stopAnimation(false, false);
		if (this.selectedStep !== undefined && !this.assembly?.explode?.steps.some(step => step.id === this.selectedStep)) this.selectedStep = undefined;
		const used = new Set(this.included.map(entry => entry.part));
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
				const settled = this.settled.splice(0);
				if (this.partStates.get(part) === next) Object.assign(next, { build, done: true });
				for (const resolve of settled) resolve();
				if (this.partStates.get(part) !== next || !this.active) return;
				this.updateView();
				this.updateStatus();
				this.updateTree();
				this.updateToolbar();
				if (this.bomOpen) {
					this.updateBom();
					void this.measureBom();
				}
			});
		}
		this.updateView();
		this.updateTree();
		this.updateInspector();
		this.updateToolbar();
		this.updateStatus();
		if (this.interference.active) this.interference.showOverlaps();
		if (this.bomOpen) void this.measureBom();
	}

	private get assembly(): Assembly | undefined {
		return this.workspace.documents.assembly;
	}

	/** Change the assembly as one undo step; components the joints place are saved where they land. */
	private edit(change: (assembly: Assembly) => void): boolean {
		const guess = this.active ? this.solution?.values : undefined;
		return this.workspace.documents.editAssembly(assembly => {
			changeAssembly(assembly, change, { parameters: this.workspace.documents.parameterValues, frame: (origin, assembly) => this.frameOf(origin, assembly), guess });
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

	private evaluated(joint: Joint): Joint {
		return evaluatedJoint(joint, this.workspace.documents.parameterValues);
	}

	/** The assembly as it shows: joints evaluated, with the joint or motion link being made or changed in place of the saved one. */
	private working(): Assembly | undefined {
		const assembly = this.assembly;
		if (!assembly) return;
		// Align's draft only keeps the alignment: the group moves by its root's pose.
		const draft = this.tool?.kind === 'align' ? undefined : this.tool?.draft;
		const joints = assembly.joints.filter(joint => joint.id !== draft?.id).map(joint => this.evaluated(joint));
		if (draft) joints.push(this.evaluated(draft));
		const link = this.linkTool?.draft;
		const motionLinks = link ? [...assembly.motionLinks.filter(entry => entry.id !== link.id), link] : assembly.motionLinks;
		return { ...assembly, joints, motionLinks };
	}

	/** Place the components as they show. Loops close from the saved values, and in motion from `shown`, the solution shown last. */
	private solve(shown = this.motion || this.armPreview || this.animation || this.tool ? this.solution : undefined): AssemblySolution | undefined {
		if (this.armPreview && this.armPreview.assembly !== this.assembly) this.stopArmPreview();
		const assembly = this.working();
		const motionPose = this.motion?.pose ?? this.alignPose();
		const poses = this.drag?.poses ?? (motionPose ? new Map([[motionPose.id, motionPose.pose]]) : undefined);
		this.solution = assembly && solveAssembly(assembly, {
			frame: origin => this.frameOf(origin), poses,
			values: this.armPreview?.values ?? this.motion?.values ?? this.animationValues(assembly) ?? this.drivingValues(assembly),
			pinned: this.tool?.draft && [this.tool.draft.id],
			guess: shown?.values ?? (this.assembly && savedValues(this.assembly.joints)),
		});
		return this.solution;
	}

	/** Where Align puts the root of the group it moves, once both snaps are picked. */
	private alignPose(): { id: number; pose: Pose } | undefined {
		const tool = this.tool;
		if (tool?.kind !== 'align' || !tool.align || !tool.draft) return;
		const { root, pose, from, to } = tool.align;
		return { id: root, pose: alignedPose(pose, from, to, this.evaluated(tool.draft)) };
	}

	/** Where a component shows now. */
	private shownPose(id: number): Pose | undefined {
		return this.solution?.poses.get(id) ?? this.occurrence(id)?.pose;
	}

	/**
	 * Where the joints place the components in the newest builds of the parts, whether or not the
	 * Assembly workspace shows them. The saved poses are of the last time it did.
	 */
	async settledAssembly(): Promise<SettledAssembly> {
		const { assembly } = this;
		if (!assembly) return { poses: new Map(), values: new Map() };
		return settledAssembly(assembly, this.workspace.documents.parameterValues, async part => {
			const source = this.partSource(part);
			return source && this.workspace.builds.build(source.project, source.marker, source.key);
		});
	}

	private pending(): number {
		let count = 0;
		for (const state of this.partStates.values()) if (!state.done) count++;
		return count;
	}

	/** A part being built has come this far. It may be one that the assembly does not wait for. */
	partProgressed(key: string, percent: number): void {
		this.partProgress = { key, percent };
		if (!this.active || !this.buildingPercent()) return;
		this.updateStatus();
		this.updateBom();
	}

	private buildingPercent(): number | undefined {
		const { partProgress } = this;
		return partProgress && [...this.partStates.values()].some(({ key, done }) => !done && key === partProgress.key) ? partProgress.percent : undefined;
	}

	private buildingStatus(pending: number): string {
		const percent = this.buildingPercent();
		return `Building parts… ${this.partStates.size - pending} of ${this.partStates.size}${percent ? ` (${percent}%)` : ''}`;
	}

	private updateStatus(): void {
		if (!this.active) return;
		const pending = this.pending();
		const failure = [...this.partStates.entries()].find(([, state]) => state.build?.failure);
		let message: string;
		let error = false;
		const prompt = this.toolPrompt();
		if (prompt) message = prompt;
		else if (pending) message = this.buildingStatus(pending);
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
		// Without a saved view, wait for the complete bounds before showing the first frame.
		if (this.fitPending && this.pending()) {
			view.update({ parts: new Map(), occurrences: [], selected: new Set() });
			return;
		}
		const solution = this.solve();
		let poses: ReadonlyMap<number, Pose> | undefined = solution?.poses;
		if (this.tween && solution) {
			const t = Math.min(1, (performance.now() - this.tween.start) / tweenTime);
			const eased = 1 - (1 - t) ** 3;
			const { joints, from } = this.tween;
			if (joints) {
				// Where a loop does not close on the way, what showed last stays for that frame.
				if (t < 1) poses = this.tween.from = glidePoses(this.working()!, joints.values, solution, eased, joints.heads, origin => this.frameOf(origin)) ?? from;
			} else {
				const blended = new Map(solution.poses);
				for (const [id, start] of from) {
					const to = solution.poses.get(id);
					if (!to) continue;
					const position = new Vector3(...start.position).lerp(new Vector3(...to.position), eased);
					const rotation = new Quaternion(...start.rotation).slerp(new Quaternion(...to.rotation), eased);
					blended.set(id, { position: position.toArray(), rotation: rotation.toArray() as Pose['rotation'] });
				}
				poses = blended;
			}
			if (t >= 1) this.tween = undefined;
			else if (!this.tween.frame) {
				this.tween.frame = requestAnimationFrame(() => {
					if (this.tween) this.tween.frame = 0;
					this.updateView();
				});
			}
		}
		let trails: Map<number, Pose[]> | undefined;
		const explode = this.shownExplode();
		if (poses && explode) {
			const shown = this.draftExplode(explode);
			trails = explodeTrails(poses, shown);
			poses = explodedPoses(poses, shown);
		}
		view.update({ parts: this.viewParts(), occurrences: this.included, selected: this.shownSelection(), isolated: this.isolated, poses, trails }, this.fitPending);
		this.fitPending = false;
		view.setMarkers(this.markers());
		if (this.measureTool.active && !this.measureTool.panel.hidden) this.measureTool.refresh();
		if (solution) this.saveSolved(solution);
		this.updateGizmo();
	}

	/**
	 * Once every part is built, save where the joints place components and the frames their snaps
	 * resolve to, so the file and lost references fall back to the newest ones.
	 */
	private saveSolved(solution: AssemblySolution): void {
		const assembly = this.assembly;
		if (!assembly || this.tool || this.linkTool || this.drag || this.tween || this.motion || this.armPreview || this.animation || this.pending()) return;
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
		// Joints whose expressions give new values now that the parameters changed.
		const evaluated = new Map<number, Joint>();
		for (const joint of assembly.joints) {
			const next = this.evaluated(joint);
			if (next !== joint && JSON.stringify(next) !== JSON.stringify(joint)) evaluated.set(joint.id, next);
		}
		const closed = solvedValues(assembly, solution, 1e-6);
		if (!poses.size && !frames.length && !evaluated.size && !closed.size) return;
		this.workspace.documents.refreshAssembly(target => {
			for (const joint of target.joints) {
				const next = evaluated.get(joint.id);
				if (next) {
					joint.values = next.values;
					joint.offset = next.offset;
					joint.angle = next.angle;
				}
				joint.values = closed.get(joint.id) ?? joint.values;
			}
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
		if (draft) return new Set(this.tool?.align?.origin ? [draft.child.occurrence] : [draft.child.occurrence, draft.parent.occurrence]);
		const group = this.assembly?.rigidGroups.find(entry => entry.id === this.selectedGroup);
		const step = this.assembly?.explode?.steps.find(entry => entry.id === this.selectedStep);
		return group ? new Set(group.members.map(member => member.occurrence))
			: step ? new Set(step.moves.map(move => move.occurrence)) : this.selected;
	}

	private markers(): FrameMarker[] {
		const tool = this.tool;
		if (!tool) return [];
		if (tool.stage === 'parent' && tool.child) {
			return [{ frame: tool.child.world, tone: 'picked' }, ...tool.originHover ? [{ frame: tool.originHover, tone: 'hover' as const }] : []];
		}
		// Align's To stays where it was picked: nothing it moves carries it.
		if (tool.kind === 'align' && tool.draft && tool.align) return [{ frame: tool.align.to, tone: 'joint' }];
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
			const occurrence = this.occurrence(id);
			if (occurrence && !occurrence.suppressed && !solution?.fixed.has(id) && !occurrence.grounded) roots.add(root);
		}
		return [...roots].flatMap(id => this.occurrence(id) ?? []);
	}

	private updateGizmo(): void {
		const view = this.workspace.view();
		if (!view || this.drag || this.explodeDraft) return;
		if (this.sectionTool.assemblyActive) {
			view.setGizmo(this.sectionTool.gizmo());
			return;
		}
		const movable = this.moving && this.available && !this.tool ? this.exploded ? this.explodable() : this.movable() : [];
		const bounds = view.bounds(!movable.length ? [] : this.exploded ? movable.map(entry => entry.id) : this.selected);
		if (!movable.length || bounds.isEmpty()) {
			view.setGizmo(undefined);
			return;
		}
		this.setGizmo(bounds.getCenter(new Vector3()).toArray() as Vec3, [0, 0, 0], [0, 0, 0]);
	}

	/** The gizmo at the pivot carried along by a drag, so it stays on what it moves. */
	private setGizmo(pivot: Vec3, translation: Vec3, rotation: Vec3): void {
		this.workspace.view()?.setGizmo({
			origin: pivot.map((value, axis) => value + translation[axis]) as Vec3,
			translation: [...translation],
			rotation: [...rotation],
			translateAxes: ['x', 'y', 'z'],
			translatePlanes: ['xy', 'yz', 'xz'],
			rotateAxes: ['x', 'y', 'z'],
		});
	}

	/** A gizmo drag: preview while it moves, one undo step when it ends. */
	transform({ translation, rotation }: { translation: Vec3; rotation: Vec3 }, commit: boolean): void {
		const view = this.workspace.view();
		if (!view || !this.active) return;
		if (this.sectionTool.assemblyActive) {
			this.sectionTool.dragGizmo({ translation, rotation }, commit);
			return;
		}
		if (this.exploded) {
			this.explodeTransform(translation, rotation, commit);
			return;
		}
		if (!this.drag) {
			const movable = this.movable();
			if (!movable.length) return;
			const pivot = view.bounds(this.selected).getCenter(new Vector3()).toArray() as Vec3;
			this.drag = { start: new Map(movable.map(entry => [entry.id, entry.pose])), pivot, poses: new Map() };
		}
		const { start, pivot, poses } = this.drag;
		for (const [id, pose] of start) poses.set(id, movePose(pose, pivot, translation, rotation));
		if (!commit) {
			this.setGizmo(pivot, translation, rotation);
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

	// Dragging components along their joints.

	private drive(assembly: Assembly, values: Map<number, Joint['values']>, moved: DofRef[]) {
		return driveAssembly(assembly, values, moved, origin => this.frameOf(origin, assembly));
	}

	canDragComponent(occurrence: number, alt: boolean): boolean {
		const assembly = this.working();
		if (!assembly || !this.solution) return false;
		return !!dragTarget(assembly, this.solution, occurrence, origin => this.frameOf(origin), alt);
	}

	/** A press on a component: whether a drag would move it, along the joint nearest it or freely. */
	dragStart(input: { occurrence: number; grab: Vec3; alt: boolean; viewDirection: Vec3 }): boolean {
		const assembly = this.working();
		const solution = this.solution;
		if (!this.available || this.tool || this.linkTool || this.animation || this.drag || this.exploded || !assembly || !solution || this.pending()) return false;
		const drag = beginComponentDrag({ assembly, solution, frame: origin => this.frameOf(origin), ...input });
		if (!drag) return false;
		this.stopArmPreview();
		this.motion = { drag, open: solution.open, reached: drag.joint === undefined ? undefined : solution.values.get(drag.joint) };
		return true;
	}

	/** Follow the pointer; the last time, all the way. Whether the component is still on its way there. */
	dragMove(ray: Ray, view: DragView, last = false): boolean {
		const motion = this.motion;
		if (!motion) return false;
		// What is left of the way when the pointer is let go is shown as a glide.
		if (last && motion.more) motion.from = this.solution;
		const result = dragTiming.time('solve', () => motion.drag.update(ray, view, last ? undefined : dragBudget));
		motion.more = result.more;
		if (result.chain) {
			motion.values = result.chain.values;
			motion.heads = result.chain.heads;
			if (this.solution) {
				if (!this.armPreview) this.followArm(motion, result.chain.heads, this.solution);
				return false;
			}
		}
		if (result.loop) {
			motion.values = result.loop.values;
			motion.heads = result.loop.heads;
			motion.loop = true;
		}
		const assembly = this.working();
		const stopped = Boolean(result.joint && assembly) && this.dragJoint(motion, result.joint!, assembly!);
		if (result.pose) motion.pose = result.pose;
		this.showDrag(motion, result, assembly, stopped);
		return result.more ?? false;
	}

	/**
	 * Move the dragged joint, and what drives it. Where a loop cannot follow, it goes as far
	 * towards the pointer as the loop still closes. Whether a loop stopped it.
	 */
	private dragJoint(motion: Motion, target: NonNullable<DragResult['joint']>, assembly: Assembly): boolean {
		const { dofs } = motion.drag;
		const moved = dofs.map(dof => ({ joint: target.id, dof }));
		const shown = this.solution;
		const opens = (values: Joint['values']) => {
			const back = this.drive(assembly, new Map([[target.id, values]]), moved);
			motion.values = back.values;
			motion.heads = back.heads;
			return opened(this.solve(shown), motion.open);
		};
		const wanted = target.values, reached = motion.reached;
		const stopped = opens(wanted) && reached !== undefined;
		if (stopped) {
			const towards = (t: number) => ({ ...wanted, ...Object.fromEntries(dofs.map(dof => [dof, (reached[dof] ?? 0) + ((wanted[dof] ?? 0) - (reached[dof] ?? 0)) * t])) });
			target.values = towards(reachable(part => opens(towards(part))));
			opens(target.values);
		}
		motion.reached = target.values;
		return stopped;
	}

	private stopArmPreview(): void {
		if (this.armPreview) cancelAnimationFrame(this.armPreview.frame);
		this.armPreview = undefined;
	}

	/** Pointer events update the target. Solve and display at most once per frame,
	 * continuing to the committed position if the mouse was released in motion. */
	private followArm(motion: Motion, heads: DofRef[], initial: AssemblySolution): void {
		const advance = armFollower(heads, initial.values);
		const preview = { frame: 0, values: initial.values, assembly: this.assembly };
		this.armPreview = preview;
		let previous = performance.now();
		const tick = (now: number) => {
			if (this.armPreview !== preview) return;
			const target = motion.values!;
			preview.values = advance(target, now - previous);
			previous = now;
			if (preview.values === target) this.armPreview = undefined;
			else preview.frame = requestAnimationFrame(tick);
			if (this.motion === motion) this.showDrag(motion, { chain: { values: preview.values, heads } }, this.working());
			else this.updateView();
		};
		preview.frame = requestAnimationFrame(tick);
	}

	private showDrag(motion: Motion, result: DragResult, assembly: Assembly | undefined, stopped = false): void {
		this.updateView();
		this.updateInspector();
		const joint = result.joint && this.assembly?.joints.find(entry => entry.id === result.joint!.id);
		if (joint) {
			const values = result.joint!.values;
			this.workspace.show(`${jointName(joint)}: ${motion.drag.dofs.map(dof => `${dofLabel(dof)} ${number.format(values[dof] ?? 0)}${dofUnit(dof) === '°' ? '°' : ' mm'}`).join(', ')}${stopped ? ' (a loop stops it here)' : ''}`);
			this.lastStatus = '';
		} else if (result.loop) {
			this.showPose(result.loop.moved, result.loop.turned);
		} else if (result.chain && assembly) {
			const { values, heads } = result.chain;
			const strokes = motion.drag.mode === 'slide' && this.solution ? findCylinders(assembly, this.solution).list.flatMap(({ slider, pivot }) => {
				if (!values.has(pivot.id)) return [];
				const dof: Dof = `t${slider.axis}`;
				const stroke = this.solution?.values.get(slider.id)?.[dof];
				return stroke === undefined ? [] : [`${jointName(slider)} ${number.format(stroke)} mm`];
			}) : [];
			const labels = strokes.length ? strokes : heads.map(({ joint, dof }) => {
				const pivot = assembly.joints.find(entry => entry.id === joint)!;
				return `${jointName(pivot)} ${number.format(values.get(joint)![dof]!)}°`;
			});
			this.workspace.show(labels.join(' · '));
			this.lastStatus = '';
		} else if (result.pose) {
			const start = this.occurrence(result.pose.id)?.pose.position ?? [0, 0, 0];
			this.showPose(result.pose.pose.position.map((value, index) => value - start[index]) as Vec3, [0, 0, 0]);
		}
	}

	/** One undo step for the drag; a degree of freedom with a rest value springs back to it. */
	dragEnd(commit: boolean): void {
		const motion = this.motion;
		this.motion = undefined;
		if (!motion) return;
		if (!commit || (!motion.values && !motion.pose)) {
			this.stopArmPreview();
			this.refresh();
			return;
		}
		const shown = motion.from ?? this.solution;
		let settled = this.dragSettled(motion);
		if (settled.rested) {
			// A rest value a loop cannot reach does not pull it apart: the joint stays where it was dragged.
			const assembly = this.working();
			const at = assembly && structuredClone(assembly);
			for (const { ref, value } of settled.values) if (at) setJointValue(at, ref, value);
			const solution = at && solveAssembly(at, { frame: origin => this.frameOf(origin), pinned: settled.values.map(({ ref }) => ref.joint), guess: this.solution?.values });
			if (opened(solution, motion.open)) settled = this.dragSettled(motion, false);
		}
		const rested = settled.rested;
		this.edit(assembly => {
			if (motion.pose) {
				const occurrence = assembly.occurrences.find(entry => entry.id === motion.pose!.id);
				if (occurrence) occurrence.pose = motion.pose.pose;
			}
			for (const { ref, value } of settled.values) setJointValue(assembly, ref, value);
		});
		if (this.armPreview) this.armPreview.assembly = this.assembly;
		if (shown && (rested || motion.from)) {
			this.stopArmPreview();
			this.tween = { from: shown.poses, joints: { values: shown.values, heads: settled.values.map(({ ref }) => ref) }, start: performance.now(), frame: 0 };
		}
		this.refresh();
	}

	/**
	 * Where a drag leaves the degrees of freedom it sets. A rest value springs back: the dragged
	 * joint's, or else that of what it moves through motion links; without `spring`, none does.
	 */
	private dragSettled(motion: Motion, spring = true): { values: { ref: DofRef; value: number }[]; rested: boolean } {
		const assembly = this.working();
		const dragged = assembly?.joints.find(entry => entry.id === motion.drag.joint);
		if (!assembly || !motion.values) return { values: [], rested: false };
		let values = motion.values, heads = motion.heads ?? [];
		const rests = dragged && spring ? motion.drag.dofs.filter(dof => dragged.limits?.[dof]?.rest !== undefined) : [];
		if (dragged && rests.length) {
			const back = this.drive(assembly, new Map([...values, [dragged.id, {
				...values.get(dragged.id) ?? dragged.values, ...Object.fromEntries(rests.map(dof => [dof, dragged.limits![dof]!.rest])),
			}]]), motion.drag.dofs.map(dof => ({ joint: dragged.id, dof })));
			values = back.values;
			heads = back.heads;
		}
		let rested = rests.length > 0;
		if (motion.loop && !rested) {
			// Only the grabbed joint, or what drives it, springs back; the loop then closes around it.
			const own = this.drive(assembly, values, motion.drag.dofs.map(dof => ({ joint: motion.drag.joint!, dof }))).heads;
			const rests = (ref: DofRef) => assembly.joints.find(entry => entry.id === ref.joint)?.limits?.[ref.dof]?.rest !== undefined;
			if (spring && own.some(rests)) heads = own;
			else spring = false;
		}
		const settled = heads.map(ref => {
			const rest = rests.length || !spring ? undefined : assembly.joints.find(entry => entry.id === ref.joint)?.limits?.[ref.dof]?.rest;
			if (rest !== undefined) rested = true;
			return { ref, value: rest ?? values.get(ref.joint)?.[ref.dof] ?? 0 };
		});
		return { values: settled, rested };
	}

	// Animate.

	/** The joints' values with the animated one in its place: one a motion link drives moves what drives it. */
	private animationDrive(assembly: Assembly): ReturnType<typeof driveAssembly> | undefined {
		const animation = this.animation;
		const joint = animation && assembly.joints.find(entry => entry.id === animation.joint);
		if (!animation || !joint) return;
		const overrides = new Map([[joint.id, { ...joint.values, [animation.dof]: animation.value }]]);
		return this.drive(assembly, overrides, [{ joint: joint.id, dof: animation.dof }]);
	}

	private animationValues(assembly: Assembly): Map<number, Joint['values']> | undefined {
		return this.animationDrive(assembly)?.values;
	}

	/** The degrees of freedom Animate can move: free ones of joints that are not suppressed. */
	private animatable(): { ref: DofRef; label: string }[] {
		const assembly = this.assembly;
		if (!assembly) return [];
		return assembly.joints.flatMap(joint => {
			const free = jointSuppressed(joint, assembly.occurrences) ? [] : cylinderPath(assembly, joint)
				? jointDofs(joint.type, joint.axis) : freeDofs(joint, assembly.motionLinks);
			return free.map(dof => ({ ref: { joint: joint.id, dof }, label: free.length > 1 ? `${jointName(joint)} · ${dofLabel(dof)}` : jointName(joint) }));
		});
	}

	private startAnimation(): void {
		const [joint, dof] = this.animateJoint.value.split(':');
		const assembly = this.working();
		const saved = assembly?.joints.find(entry => entry.id === Number(joint));
		if (!this.available || !assembly || !saved || !dofs.includes(dof as Dof) || this.pending() || this.blockedByExplode()) return;
		this.closeTool(false);
		this.closeLinkTool(false);
		this.setMoving(false);
		// A driven joint starts where its links hold it, and sweeps within what drives it.
		const start = this.solution?.values.get(saved.id)?.[dof as Dof] ?? saved.values[dof as Dof] ?? 0;
		const range = animationRange({ limits: { [dof]: chainLimits(assembly.joints, assembly.motionLinks, { joint: saved.id, dof: dof as Dof }) } }, dof as Dof, start);
		const mode = this.animateMode.value as AnimateMode;
		const speed = animationSpeed(dof as Dof, range) * Number(this.animateSpeed.value);
		// Begin where the joint stands when that is inside the range.
		const along = start >= range.from && start <= range.to ? start - range.from : 0;
		this.animation = { joint: saved.id, dof: dof as Dof, range, mode, speed, origin: performance.now() - (along / speed) * 1000, value: start, frame: 0, open: this.solution?.open ?? new Set() };
		this.tick();
		this.updateToolbar();
	}

	private tick(): void {
		const animation = this.animation;
		if (!animation) return;
		const shown = this.solution, previous = animation.value;
		animation.value = animationValue(animation.range, animation.mode, animation.speed, (performance.now() - animation.origin) / 1000);
		this.updateView();
		if (opened(this.solution, animation.open)) {
			// A loop goes no further: turn back, and swing between where it stops from now on.
			const { range } = animation, by = animation.value - previous, rising = by > 0;
			const end = previous + by * reachable(part => {
				animation.value = previous + by * part;
				return opened(this.solve(shown), animation.open);
			});
			// The first time, it goes back past where it began, to a limit or wherever a loop stops it there.
			const working = this.working();
			const limits = working && chainLimits(working.joints, working.motionLinks, { joint: animation.joint, dof: animation.dof });
			const from = animation.turned ? range.from : limits?.min ?? end - 360, to = animation.turned ? range.to : limits?.max ?? end + 360;
			animation.range = rising ? { from, to: end } : { from: end, to };
			animation.turned = true;
			animation.mode = 'pingPong';
			animation.value = end;
			const length = animation.range.to - animation.range.from;
			animation.origin = performance.now() - (rising ? length / animation.speed : 0) * 1000;
			this.solve(shown);
			if (length < 1e-6) {
				this.stopAnimation(false);
				this.workspace.show('A loop holds this joint.');
				return;
			}
			this.updateView();
		}
		this.updateInspector();
		animation.frame = requestAnimationFrame(() => this.tick());
	}

	/** New speed or repeat mode: carry on from where the joint is. */
	private retimeAnimation(): void {
		const animation = this.animation;
		if (!animation) return;
		const travelled = ((performance.now() - animation.origin) / 1000) * animation.speed;
		animation.mode = animation.turned ? 'pingPong' : this.animateMode.value as AnimateMode;
		animation.speed = animationSpeed(animation.dof, animation.range) * Number(this.animateSpeed.value);
		animation.origin = performance.now() - (travelled / animation.speed) * 1000;
	}

	/** Stop: the joint goes back where it was, or with Keep position stays, as one undo step. */
	private stopAnimation(keep = this.animateKeep.checked, refresh = true): void {
		const animation = this.animation;
		if (!animation) return;
		cancelAnimationFrame(animation.frame);
		const working = this.working();
		const drive = working && this.animationDrive(working);
		this.animation = undefined;
		if (keep && this.available && drive) {
			this.edit(assembly => {
				for (const ref of drive.heads) setJointValue(assembly, ref, drive.values.get(ref.joint)?.[ref.dof] ?? 0);
			});
		}
		if (refresh) this.refresh();
	}

	private updateMotionBar(): void {
		const options = this.animatable();
		// One bar at a time: an exploded view shows its own, and nothing animates while exploded.
		this.motionBar.hidden = !options.length || (this.exploded && !this.animation);
		const current = this.animation ? dofRefKey(this.animation) : this.animateJoint.value;
		const keys = options.map(option => dofRefKey(option.ref));
		if (this.animateJoint.options.length !== options.length || Array.from(this.animateJoint.options).some((option, index) => option.value !== keys[index] || option.textContent !== options[index].label)) {
			this.animateJoint.replaceChildren(...options.map((option, index) => new Option(option.label, keys[index])));
		}
		this.animateJoint.value = keys.includes(current) ? current : keys[0] ?? '';
		const playing = Boolean(this.animation);
		this.animatePlay.setAttribute('aria-pressed', String(playing));
		setBlocked(this.animatePlay, !options.length ? 'Add a joint that can move first.'
			: playing ? undefined
			: !this.workspace.documents.canEdit ? waitFor.document
			: this.exploded ? explodedReason : undefined, playing ? 'Stop' : 'Animate');
		this.animatePlay.setAttribute('aria-label', playing ? 'Stop' : 'Animate');
		this.animatePlay.innerHTML = playing ? mircadIcons.pause : mircadIcons.resume;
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
		if (next && !this.canStart('move')) return;
		if (next) {
			this.closeTool(false);
			this.closeMeasure(false);
			this.closeSection(false);
		}
		this.moving = next;
		this.moveButton.setAttribute('aria-pressed', String(next));
		if (next && this.exploded) {
			// In the exploded view any component moves, but only at the end of a step.
			const frame = this.explodeFrame();
			if (!this.explodable().length) {
				this.workspace.show(frame === undefined ? 'Slide to the end of a step to change it.'
					: frame === 0 && this.assembly?.explode?.steps.length && !this.explodeNewStep ? 'Slide to a step to change it, or add a step.'
					: 'Select components to move.');
			}
		} else if (next && this.selected.size && !this.movable().length) this.workspace.show(this.heldMessage());
		else if (next && !this.selected.size) this.workspace.show('Select components to move.');
		this.updateGizmo();
	}

	select(id: number | undefined, mode: AssemblyPickMode): void {
		if (!this.active) return;
		const next = new Set(mode === 'replace' ? [] : this.selected);
		if (id !== undefined) {
			if (mode === 'toggle' && next.has(id)) next.delete(id);
			else next.add(id);
		}
		this.setSelection([...next]);
	}

	/** Select these components and nothing else. */
	private setSelection(ids: readonly number[]): void {
		if (!this.active) return;
		this.closeTool(false);
		this.selectedGroup = undefined;
		this.selectedStep = undefined;
		this.selected.clear();
		for (const id of ids) this.selected.add(id);
		this.refresh();
		if (this.moving && this.selected.size && !this.movable().length) this.workspace.show(this.heldMessage());
	}

	private heldMessage(): string {
		return [...this.selected].some(id => this.occurrence(id)?.grounded)
			? 'Grounded components do not move. Unground them first.'
			: 'Joints hold these components to a grounded one.';
	}

	/** Whether a part has bodies. While it builds, any operation may give one. */
	private partHasBodies(id: number): boolean {
		const state = this.partStates.get(id);
		return Boolean(state?.done ? state.build?.bodies.length : this.partProject(id)?.features.length);
	}

	/** What the assembly has for the toolbar's tools to work on. */
	private toolContents(): AssemblyContents {
		const { included } = this;
		return {
			components: included.length, solids: included.filter(entry => this.partHasBodies(entry.part)).length,
			motions: this.linkOptions().length, selected: this.selected.size, exploded: this.exploded,
		};
	}

	/** Whether a tool can start now. When the assembly lacks what it needs, say so. */
	private canStart(tool: AssemblyTool): boolean {
		if (!(assemblyToolEdits(tool) ? this.available : this.active)) return false;
		const blocked = assemblyToolBlock(tool, this.toolContents());
		if (blocked) this.workspace.showHint(blocked);
		return !blocked;
	}

	private updateToolbar(): void {
		const editable = this.workspace.documents.canEdit;
		if (this.moving && !editable) this.setMoving(false);
		if (this.tool && !editable) this.closeTool(false);
		if (this.linkTool && !editable) this.closeLinkTool(false);
		const contents = this.toolContents();
		const update = (tool: AssemblyTool, button: HTMLButtonElement, active = false) => setToolButton(button, {
			ready: editable || !assemblyToolEdits(tool), active, blocked: assemblyToolBlock(tool, contents),
		});
		const toggle = (tool: AssemblyTool, button: HTMLButtonElement, active: boolean) => {
			update(tool, button, active);
			button.setAttribute('aria-pressed', String(active));
		};
		update('insert', this.insertButton);
		update('newPart', this.newPartButton);
		update('insertFile', this.insertFileButton);
		if (this.insertingFile) setBlocked(this.insertFileButton, fileInsertion, this.insertFileButton.title.split('\n')[0]);
		this.moveButton.title = this.exploded ? 'Move: change the explode step shown (M)' : 'Move (M)';
		toggle('move', this.moveButton, this.moving);
		toggle('align', this.alignButton, this.tool?.kind === 'align');
		const allGrounded = this.selected.size > 0 && [...this.selected].every(id => this.occurrence(id)?.grounded);
		this.groundButton.title = allGrounded ? 'Unground (G)' : 'Ground (G)';
		this.groundButton.setAttribute('aria-label', allGrounded ? 'Unground' : 'Ground');
		toggle('ground', this.groundButton, allGrounded);
		toggle('joint', this.jointButton, this.tool?.kind === 'joint' && this.tool.editing === undefined);
		toggle('asBuilt', this.asBuiltButton, this.tool?.kind === 'asBuilt' && this.tool.editing === undefined);
		update('rigidGroup', this.rigidGroupButton);
		toggle('motionLink', this.linkButton, this.linkTool !== undefined && this.linkTool.editing === undefined);
		toggle('explode', this.explodeButton, this.exploded);
		update('autoExplode', this.autoExplodeButton);
		toggle('section', this.sectionButton, this.sectionTool.assemblyActive);
		toggle('measure', this.measureButton, this.measureTool.active);
		toggle('interference', this.interferenceButton, this.interference.active);
		toggle('bom', this.bomButton, this.bomOpen);
		this.workspace.exportChanged();
		this.updateExplodeBar();
		this.updateMotionBar();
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
		const active = document.activeElement;
		const focus = this.treeFocus ?? (active instanceof Element && this.tree.root.contains(active) ? this.treeRowKey(active) : undefined);
		this.treeFocus = undefined;
		const { documents } = this.workspace;
		const parts = documents.parts;
		this.componentsEmpty.hidden = this.occurrences.length > 0;
		const selected = this.shownSelection();
		this.components.replaceChildren(...this.occurrences.flatMap(occurrence => {
			const name = occurrenceName(occurrence, parts);
			const failure = occurrence.suppressed ? undefined : this.partStates.get(occurrence.part)?.build?.failure;
			const meta = occurrence.suppressed ? 'Suppressed' : failure ? 'Build failed' : occurrence.grounded ? 'Grounded' : undefined;
			const { row, main } = treeRow(name, occurrence.grounded ? mircadIcons.ground : mircadIcons.body, selected.has(occurrence.id), meta);
			row.dataset.occurrence = String(occurrence.id);
			row.toggleAttribute('data-suppressed', Boolean(occurrence.suppressed));
			row.toggleAttribute('data-hidden', Boolean(occurrence.hidden) || Boolean(this.isolated && !this.isolated.has(occurrence.id)));
			main.title = failure ? `${name}: ${failure}` : name;
			main.onclick = event => this.clickComponent(occurrence.id, event);
			main.ondblclick = () => this.workspace.editPart(occurrence.part);
			row.append(this.eye(name, !occurrence.hidden, () => this.setHidden([occurrence.id], !occurrence.hidden)));
			markTreeItem(main, 2);
			const rows = [row];
			if (!this.sectionTool.pickingPlane) return rows;
			const build = this.partStates.get(occurrence.part)?.build;
			const view = this.workspace.view();
			if (!build || !view?.occurrenceMatrix(occurrence.id)) return rows;
			for (const { snap, label, plane } of partSnaps(build)) {
				if (!plane || snap.kind !== 'construction') continue;
				const child = treeRow(label, mircadIcons.plane, false);
				child.main.title = name + ' / ' + label;
				child.main.onclick = () => {
					const matrix = view.occurrenceMatrix(occurrence.id);
					if (!matrix) return;
					this.sectionTool.setPlane({
						plane: snap, label,
						base: {
							origin: new Vector3(...plane.origin).applyMatrix4(matrix).toArray(),
							x_dir: new Vector3(...plane.x_dir).transformDirection(matrix).toArray(),
							y_dir: new Vector3(...plane.y_dir).transformDirection(matrix).toArray(),
						},
					});
				};
				markTreeItem(child.main, 3);
				rows.push(child.row);
			}
			return rows;
		}));
		this.updateOriginTree();
		this.updateJointTree();
		this.updateExplodeTree();
		this.partList.replaceChildren(...parts.map(part => {
			const count = documents.usage(part.id);
			const { row, main } = treeRow(part.name, mircadIcons.body, false, count ? `×${count}` : 'Not used');
			row.dataset.part = String(part.id);
			main.title = `Double-click to insert ${part.name}`;
			// A click only picks the row, for Delete: inserting takes a double click, or Enter.
			// Safari does not focus a clicked button by itself.
			main.onclick = () => main.focus({ preventScroll: true });
			main.ondblclick = event => {
				event.preventDefault();
				void this.insert(part.id);
			};
			markTreeItem(main, 2);
			return row;
		}));
		this.tree.sync();
		const target = focus && Array.from(this.tree.root.querySelectorAll<HTMLElement>('.mircad-tree-row'))
			.find(row => this.treeRowKey(row) === focus)?.querySelector<HTMLButtonElement>('.tree-item-button');
		if (target && !target.closest('[hidden]')) {
			target.focus({ preventScroll: true });
			target.scrollIntoView({ block: 'nearest' });
			this.tree.syncTabStops();
		}
	}

	/** Align offers all origin items. Section Analysis uses just the planes. */
	private updateOriginTree(): void {
		const section = this.sectionTool.pickingPlane;
		const picking = section || (this.tool?.kind === 'align' && this.tool.stage === 'parent');
		this.originSection.hidden = !picking;
		this.originList.replaceChildren(...!picking ? [] : originSnaps.flatMap(({ snap, icon }) => {
			if (section && snap.kind !== 'datum') return [];
			const label = alignSnapLabel(snap);
			const frame = fixedSnapFrame(snap)!;
			const { row, main } = treeRow(label, mircadIcons[icon], false);
			row.dataset.origin = label;
			if (section && snap.kind === 'datum') {
				main.title = 'Section on ' + label;
				main.onclick = () => this.sectionTool.setPlane(snap);
			} else {
				main.title = `Align to the ${label}`;
				main.onclick = () => this.snapOrigin(snap);
				main.onmouseenter = () => this.hoverOrigin(frame);
				main.onmouseleave = () => this.hoverOrigin(undefined);
			}
			markTreeItem(main, 2);
			return row;
		}));
	}

	/** Which row `el` is in, by what the row shows: `occurrence:3`, `joint:5`, `part:1`. */
	private treeRowKey(el: Element): string | undefined {
		const folder = el.closest<HTMLElement>('.tree-folder');
		if (folder) return folder.dataset.folderKey;
		const row = el.closest<HTMLElement>('.mircad-tree-row');
		const kind = row && ['origin', 'occurrence', 'joint', 'group', 'link', 'step', 'part'].find(key => row.dataset[key] !== undefined);
		return kind ? `${kind}:${row.dataset[kind]}` : undefined;
	}

	/** A click on a component row: Ctrl or Cmd toggles it, Shift selects the range from the last one clicked. */
	private clickComponent(id: number, event: MouseEvent): void {
		if (event.shiftKey && !event.metaKey && !event.ctrlKey) {
			this.selectComponentRange(id);
			return;
		}
		this.treeAnchor = id;
		this.select(id, event.metaKey || event.ctrlKey ? 'toggle' : 'replace');
	}

	/** Select the components from the anchor to `id`, in browser order. */
	private selectComponentRange(id: number): void {
		const order = this.occurrences.map(entry => entry.id);
		const anchor = this.treeAnchor !== undefined && order.includes(this.treeAnchor) ? this.treeAnchor : id;
		this.treeAnchor = anchor;
		const [from, to] = [order.indexOf(anchor), order.indexOf(id)].sort((a, b) => a - b);
		this.setSelection(order.slice(from, to + 1));
	}

	/**
	 * Browser keys while a row or folder has focus: arrows move (and on components select, with
	 * Shift a range), Left and Right fold, Space shows or hides the selected components, and the
	 * menu key opens the row's menu. Enter inserts a part, and clicks any other row. Delete, in
	 * `keydown`, asks to delete a part.
	 */
	private treeKeydown(event: KeyboardEvent): boolean {
		const active = document.activeElement;
		if (!(active instanceof HTMLElement) || !this.tree.root.contains(active)) return false;
		if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
			const main = this.tree.controlOf(active);
			if (!main || main.classList.contains('tree-folder')) return false;
			const rect = main.getBoundingClientRect();
			main.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 24, clientY: rect.bottom }));
			return true;
		}
		if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
			return this.tree.moveAcrossLevels(event.key === 'ArrowRight' ? 'in' : 'out', active);
		}
		const directions = { ArrowUp: 'up', ArrowDown: 'down', Home: 'first', End: 'last' } as const;
		const direction = directions[event.key as keyof typeof directions];
		if (direction) {
			const extend = event.shiftKey;
			const from = this.tree.controlOf(active);
			const controls = this.tree.navigation(true).filter(control => !extend || control.closest('[data-occurrence]') || control === from);
			const next = this.tree.step(controls, from, direction);
			if (!next) return true;
			next.focus({ preventScroll: true });
			next.scrollIntoView({ block: 'nearest' });
			const id = next.closest<HTMLElement>('[data-occurrence]')?.dataset.occurrence;
			if (id !== undefined) {
				this.treeFocus = `occurrence:${id}`;
				if (extend) this.selectComponentRange(Number(id));
				else {
					this.treeAnchor = Number(id);
					this.select(Number(id), 'replace');
				}
			}
			this.tree.syncTabStops();
			return true;
		}
		const part = active.closest<HTMLElement>('[data-part]')?.dataset.part;
		if (event.key === 'Enter' && part !== undefined) {
			void this.insert(Number(part));
			return true;
		}
		if (event.key === ' ' && active.closest('[data-occurrence]') && !event.shiftKey) {
			const ids = [...this.selected];
			if (ids.length) this.setHidden(ids, !ids.every(id => this.occurrence(id)?.hidden));
			return true;
		}
		return false;
	}

	private updateJointTree(): void {
		const assembly = this.assembly;
		const joints = assembly?.joints ?? [];
		const groups = assembly?.rigidGroups ?? [];
		const links = assembly?.motionLinks ?? [];
		this.jointsSection.hidden = !joints.length && !groups.length && !links.length;
		const parts = this.workspace.documents.parts;
		const name = (id: number) => {
			const occurrence = this.occurrence(id);
			return occurrence ? occurrenceName(occurrence, parts) : 'Missing component';
		};
		this.jointList.replaceChildren(
			...joints.map(joint => {
				const state = this.solution?.joints.get(joint.id);
				const meta = state === 'lost' ? 'Lost reference' : state === 'conflict' ? 'Conflict'
					: state === 'suppressed' && !joint.suppressed ? 'Suppressed' : jointTypeLabels[joint.type];
				const editing = this.tool?.editing === joint.id;
				const { row, main } = treeRow(jointName(joint), joint.asBuilt ? mircadIcons.asBuiltJoint : mircadIcons.joint, editing, meta);
				row.dataset.joint = String(joint.id);
				row.toggleAttribute('data-blocked', state === 'lost' || state === 'conflict');
				row.toggleAttribute('data-suppressed', Boolean(joint.suppressed) || state === 'suppressed');
				const warning = jointWarning(joint, state);
				main.title = `${name(joint.child.occurrence)} → ${name(joint.parent.occurrence)}${warning ? `\n${warning}` : ''}`;
				main.onclick = () => this.editJoint(joint.id);
				markTreeItem(main, 2);
				return row;
			}),
			...groups.map(group => {
				const { row, main } = treeRow(rigidGroupName(group), mircadIcons.rigidGroup, this.selectedGroup === group.id, `${group.members.length} components`);
				row.dataset.group = String(group.id);
				main.title = group.members.map(member => name(member.occurrence)).join(', ');
				main.onclick = () => this.selectGroup(group.id);
				markTreeItem(main, 2);
				return row;
			}),
			...links.map(link => {
				const { row, main } = treeRow(linkName(link), mircadIcons.motionLink, this.linkTool?.editing === link.id, `×${number.format(link.ratio)}`);
				row.dataset.link = String(link.id);
				const label = (ref: DofRef) => {
					const joint = joints.find(entry => entry.id === ref.joint);
					return joint ? `${jointName(joint)} ${dofLabel(ref.dof)}` : 'Missing joint';
				};
				main.title = `${label(link.driven)} follows ${label(link.driver)}`;
				main.onclick = () => this.editLink(link.id);
				markTreeItem(main, 2);
				return row;
			}),
		);
	}

	private updateInspector(): void {
		const tool = this.tool;
		this.jointForm.hidden = !tool;
		this.linkForm.hidden = !this.linkTool;
		const measuring = this.measureTool.active || this.sectionTool.assemblyActive;
		this.measureTool.panel.hidden = Boolean(tool || this.linkTool) || !this.measureTool.active;
		this.sectionTool.sectionSettings.hidden = Boolean(tool || this.linkTool) || !this.sectionTool.assemblyActive;
		this.interference.panel.hidden = Boolean(tool || this.linkTool || measuring) || !this.interference.active;
		const step = this.assembly?.explode?.steps.find(entry => entry.id === this.selectedStep);
		this.stepForm.hidden = Boolean(tool || this.linkTool || measuring || this.interference.active) || !step;
		if (tool || this.linkTool || measuring || this.interference.active || step) {
			this.settings.hidden = true;
			this.settingsHint.hidden = true;
			if (step && !this.stepForm.hidden) {
				this.updateStepForm(step);
				return;
			}
			if (tool) this.updateJointForm(tool);
			else if (this.linkTool) this.updateLinkForm(this.linkTool);
			else if (this.measureTool.active) this.measureTool.refresh();
			else if (measuring) return;
			else if (this.interference.active) this.interference.refresh();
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
			field.title = editable ? '' : !this.workspace.documents.canEdit ? waitFor.document
				: occurrence.grounded ? 'Turn off Grounded to move the component.' : 'Joints place this component: edit them to move it.';
		}
		this.grounded.checked = Boolean(occurrence.grounded);
		this.grounded.disabled = !this.workspace.documents.canEdit;
		const failure = occurrence.suppressed ? undefined : this.partStates.get(occurrence.part)?.build?.failure;
		this.componentStatus.hidden = !occurrence.suppressed && !failure && !occurrence.grounded && !placed;
		this.componentStatus.textContent = occurrence.suppressed ? 'Suppressed: left out of the assembly with its joints. Unsuppress it from its menu.'
			: failure ?? (occurrence.grounded ? 'Grounded components stay where they are.'
			: this.solution?.fixed.has(occurrence.id) ? 'Joints hold this component to a grounded one.'
				: 'Joints place this component. Move the component they start from.');
		this.updateComponentJoints(occurrence.id);
		this.workspace.refreshFields();
	}

	/** List the joints a component takes part in, each with the component at its other end. */
	private updateComponentJoints(id: number): void {
		const parts = this.workspace.documents.parts;
		const joints = (this.assembly?.joints ?? []).filter(joint => joint.child.occurrence === id || joint.parent.occurrence === id);
		this.componentJointsSection.hidden = !joints.length;
		this.componentJoints.replaceChildren(...joints.map(joint => {
			const other = this.occurrence(joint.child.occurrence === id ? joint.parent.occurrence : joint.child.occurrence);
			const otherName = other ? occurrenceName(other, parts) : 'Missing component';
			const state = this.solution?.joints.get(joint.id);
			const { row, main } = treeRow(jointName(joint), joint.asBuilt ? mircadIcons.asBuiltJoint : mircadIcons.joint, false,
				this.jointProblem(joint) ?? otherName);
			row.setAttribute('role', 'listitem');
			row.toggleAttribute('data-blocked', state === 'lost' || state === 'conflict');
			row.toggleAttribute('data-suppressed', Boolean(joint.suppressed) || state === 'suppressed');
			const warning = jointWarning(joint, state);
			setBlocked(main, this.workspace.documents.canEdit ? undefined : waitFor.document,
				`Edit ${jointName(joint)} with ${otherName}${warning ? `\n${warning}` : ''}`);
			main.onclick = () => this.editJoint(joint.id);
			return row;
		}));
	}

	/** Why a joint does not hold its components now, in a word or two. */
	private jointProblem(joint: Joint): string | undefined {
		const state = this.solution?.joints.get(joint.id);
		return state === 'lost' ? 'Lost reference' : state === 'conflict' ? 'Conflict'
			: state === 'suppressed' || joint.suppressed ? 'Suppressed' : undefined;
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
			items: [
				...this.workspace.documents.parts.map(part => ({
					kind: 'action' as const, id: `insert-${part.id}`, label: part.name, icon: mircadIcons.body,
					onSelect: () => void this.insert(part.id),
				})),
				{ kind: 'separator' as const },
				{ kind: 'action' as const, id: 'insert-file', label: 'From File…', icon: mircadIcons.insertFile, blocked: this.insertingFile && fileInsertion, onSelect: () => this.insertFileInput.click() },
			],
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

	/**
	 * Insert a MirCAD or STEP file: its parts join the document and its components the assembly,
	 * set down to the right of what is already there.
	 */
	async insertFile(file: File): Promise<void> {
		if (!this.available || this.insertingFile) return;
		this.insertingFile = true;
		this.updateToolbar();
		try {
			const { documents } = this.workspace;
			const read = await documents.readFile(file);
			if (!this.available) return;
			const options = { imported: read.imported, ...read.name ? { name: read.name } : {} };
			const target = () => documents.insertTarget(this.workspace.activeMarker());
			let insertion = insertDocument(target(), read.document, options);
			if (!insertion.components.length) {
				this.workspace.show(`${file.name} has no parts to insert.`, true);
				return;
			}
			let delta: Vec3 | undefined;
			const view = this.workspace.view();
			if (this.occurrences.length && view && !view.bounds().isEmpty()) {
				const parts = insertion.newParts.length + insertion.reused.length;
				this.workspace.show(`Building ${parts === 1 ? 'the part' : `${parts} parts`}…`);
				delta = await besideOffset(insertion, () => view.bounds(), async (project, marker) => boundsOf(await this.workspace.builds.build(project, marker)));
				if (!this.available) return;
			}
			// The document may have changed while the parts were built: insert into it as it is now.
			insertion = insertDocument(target(), read.document, options);
			if (delta) moveComponents(insertion.assembly, insertion.components, delta);
			if (!documents.insertDocument(insertion)) return;
			documents.warn(file, read.warnings);
			this.selected.clear();
			for (const id of insertion.components) this.selected.add(id);
			const what = `${insertion.components.length} ${insertion.components.length === 1 ? 'component' : 'components'}`;
			const reused = !insertion.reused.length ? ''
				: insertion.newParts.length ? ` Parts already in the document were used again: ${insertion.reused.length}.`
					: insertion.reused.length === 1 ? ' Its part was already in the document.' : ' Its parts were already in the document.';
			const renamed = insertion.renamed.length
				? ` Parameters renamed: ${insertion.renamed.map(([from, to]) => `${from} → ${to}`).join(', ')}.` : '';
			this.lastStatus = '';
			this.refresh();
			// Say what came in once its parts are built, so the build status does not cover it.
			const built = await Promise.all(insertion.newParts.map(id => {
				const source = this.partSource(id);
				return source && this.workspace.builds.build(source.project, source.marker, source.key);
			}));
			await new Promise(resolve => setTimeout(resolve));
			if (this.active && built.every(build => build && !build.failure)) this.workspace.show(`Inserted ${what} from ${file.name}.${reused}${renamed}`);
		} catch (error) {
			this.workspace.show(error instanceof Error ? error.message : String(error), true);
		} finally {
			this.insertingFile = false;
			this.updateToolbar();
		}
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

	private toggleGround(): void {
		if (!this.canStart('ground')) return;
		const ids = [...this.selected];
		this.setGrounded(ids, !ids.every(id => this.occurrence(id)?.grounded));
	}

	/** Whether every selected component is hidden, or undefined when none is selected or it cannot change. */
	get selectionHidden(): boolean | undefined {
		const ids = [...this.selected];
		return this.available && ids.length ? ids.every(id => this.occurrence(id)?.hidden) : undefined;
	}

	/** Hides the selected components, or shows them when all are hidden. */
	toggleSelectionHidden(): void {
		const hidden = this.selectionHidden;
		if (hidden !== undefined) this.setHidden([...this.selected], !hidden);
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

	/** Leave components out of the assembly, or bring them back. Their joints follow. */
	private setComponentsSuppressed(ids: number[], suppressed: boolean): void {
		if (!this.available || !ids.length) return;
		this.edit(assembly => {
			for (const occurrence of assembly.occurrences) {
				if (!ids.includes(occurrence.id)) continue;
				if (suppressed) occurrence.suppressed = true;
				else delete occurrence.suppressed;
			}
		});
		if (suppressed && this.isolated) for (const id of ids) this.isolated.delete(id);
		this.setMoving(this.moving);
		this.lastStatus = '';
		this.refresh();
		const count = ids.length === 1 ? 'the component' : `${ids.length} components`;
		// The status the refresh settled on stays current, so this message shows until it changes.
		this.workspace.show(suppressed ? `Suppressed ${count}: left out of the assembly with ${ids.length === 1 ? 'its' : 'their'} joints.` : `Unsuppressed ${count}.`);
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
		const suppressed = ids.every(id => this.occurrence(id)?.suppressed);
		const blocked = this.editBlocked;
		const items: ContextMenuEntry[] = [];
		if (occurrence) {
			items.push(
				{ kind: 'action', id: 'edit-part', label: 'Edit Part', icon: mircadIcons.edit, blocked, onSelect: () => this.workspace.editPart(occurrence.part) },
				{ kind: 'separator' },
			);
		}
		items.push(
			{ kind: 'action', id: 'move', label: 'Move', icon: mircadIcons.move, shortcut: 'M', blocked, onSelect: () => this.setMoving(true) },
			{ kind: 'action', id: 'ground', label: grounded ? 'Unground' : 'Ground', icon: mircadIcons.ground, shortcut: 'G', blocked, onSelect: () => this.toggleGround() },
			{ kind: 'action', id: 'hide', label: hidden ? 'Show' : 'Hide', icon: hidden ? mircadIcons.eye : mircadIcons.eyeOff, shortcut: 'H', blocked, onSelect: () => this.setHidden(ids, !hidden) },
			{ kind: 'action', id: 'isolate', label: this.isolated ? 'Show All' : 'Isolate', icon: mircadIcons.eye, onSelect: () => this.toggleIsolate(ids) },
			{
				kind: 'action', id: 'suppress', label: suppressed ? 'Unsuppress' : 'Suppress', icon: suppressed ? mircadIcons.eye : mircadIcons.eyeOff,
				title: suppressed ? undefined : 'Leave out of the assembly: not built, solved, checked, listed or exported',
				blocked, onSelect: () => this.setComponentsSuppressed(ids, !suppressed),
			},
		);
		if (occurrence) {
			items.push({ kind: 'action', id: 'rename', label: 'Rename', icon: mircadIcons.rename, shortcut: 'F2', blocked, onSelect: () => this.startRename(occurrence.id) });
		}
		const partsOf = new Set(ids.flatMap(id => this.occurrence(id)?.part ?? []));
		const [only] = partsOf.size === 1 ? partsOf : [];
		const copies = only === undefined ? 0 : this.occurrences.filter(entry => entry.part === only).length;
		const otherParts = this.workspace.documents.parts.length > 1;
		const anchor = row.querySelector<HTMLElement>('.tree-item-button') ?? undefined;
		items.push({
			kind: 'action', id: 'replace-part', label: 'Replace Part…', icon: mircadIcons.insertPart, blocked: blocked ?? (!otherParts && 'The document has no other part: add one first'),
			onSelect: () => this.openReplaceMenu(ids, x, y, row, anchor),
		});
		if (only !== undefined && copies > ids.length) {
			const all = this.occurrences.filter(entry => entry.part === only).map(entry => entry.id);
			items.push({
				kind: 'action', id: 'replace-all', label: `Replace All ${copies} Copies…`, icon: mircadIcons.insertPart, blocked,
				onSelect: () => this.openReplaceMenu(all, x, y, row, anchor),
			});
		}
		items.push(
			{ kind: 'action', id: 'duplicate', label: several ? `Duplicate ${ids.length} Components` : 'Duplicate', icon: mircadIcons.duplicate, blocked, onSelect: () => this.duplicate(ids) },
			...(several ? [{
				kind: 'action' as const, id: 'rigid-group', label: 'Rigid Group', icon: mircadIcons.rigidGroup, blocked: blocked ?? (this.exploded && explodedReason),
				onSelect: () => this.createRigidGroup(ids),
			}] : []),
			{ kind: 'separator' },
			{ kind: 'action', id: 'delete', label: several ? `Delete ${ids.length} Components` : 'Delete', icon: mircadIcons.remove, shortcut: 'Del', tone: 'danger', blocked, onSelect: () => this.remove(ids) },
		);
		this.workspace.menu.open({ x, y, items, label: 'Component', anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined, highlightEl: row });
	}

	/** Choose the part the components become. */
	private openReplaceMenu(ids: number[], x: number, y: number, row: HTMLElement, anchor?: HTMLElement): void {
		if (!this.available) return;
		const current = new Set(ids.flatMap(id => this.occurrence(id)?.part ?? []));
		const [only] = current.size === 1 ? current : [];
		this.workspace.menu.open({
			x, y, label: ids.length === 1 ? 'Replace Part' : `Replace Part of ${ids.length} Components`, focusFirst: true, highlightEl: row, anchorEl: anchor,
			items: this.workspace.documents.parts.map(part => ({
				kind: 'action' as const, id: `replace-${part.id}`, label: part.name,
				icon: part.id === only ? mircadIcons.check : mircadIcons.body, blocked: part.id === only && 'This is the part now: choose another one',
				onSelect: () => void this.replaceParts(ids, part.id),
			})),
		});
	}

	/**
	 * Make components copies of another part, as one undo step. Joints find their points on the new
	 * part where they can; the others keep where they were and show as lost until picked again.
	 */
	private async replaceParts(ids: number[], part: number): Promise<void> {
		if (!this.available) return;
		let count = 0;
		this.edit(assembly => { count = replacePart(assembly, ids, part); });
		if (!count) return;
		const name = this.workspace.documents.parts.find(entry => entry.id === part)?.name ?? 'the part';
		const replaced = new Set(ids);
		this.lastStatus = '';
		this.refresh();
		const source = this.partSource(part);
		if (source) await this.workspace.builds.build(source.project, source.marker, source.key);
		// Let the build's own refresh settle the joints first.
		await new Promise(resolve => setTimeout(resolve));
		if (!this.active) return;
		const lost = (this.assembly?.joints ?? []).filter(joint => this.solution?.joints.get(joint.id) === 'lost'
			&& (replaced.has(joint.child.occurrence) || replaced.has(joint.parent.occurrence))).length;
		const what = count === 1 ? 'the component' : `${count} components`;
		this.workspace.show(lost
			? `Replaced the part of ${what} with ${name}. ${lost === 1 ? '1 joint lost its point' : `${lost} joints lost their points`} on the new part: pick ${lost === 1 ? 'it' : 'them'} again.`
			: `Replaced the part of ${what} with ${name}.`, Boolean(lost));
	}

	private openPartMenu(part: number, x: number, y: number, row: HTMLElement): void {
		const blocked = this.editBlocked;
		this.workspace.menu.open({
			x, y, label: 'Part', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				{ kind: 'action', id: 'insert', label: 'Insert', icon: mircadIcons.insertPart, blocked, onSelect: () => void this.insert(part) },
				{ kind: 'action', id: 'edit-part', label: 'Edit Part', icon: mircadIcons.edit, blocked, onSelect: () => this.workspace.editPart(part) },
				{ kind: 'separator' },
				{
					kind: 'action', id: 'delete-part', label: 'Delete Part', icon: mircadIcons.remove, shortcut: 'Del', tone: 'danger',
					blocked: blocked ?? partDeletionBlocked(this.workspace.documents), onSelect: () => void this.deletePart(part),
				},
			],
		});
	}

	/** Delete a part and its components, once confirmed. */
	private async deletePart(part: number): Promise<void> {
		if (!this.available) return;
		const { documents, confirmDialog } = this.workspace;
		const blocked = partDeletionBlocked(documents);
		if (blocked) {
			this.workspace.show(`${blocked}.`, true);
			return;
		}
		if (!await confirmPartDeletion(confirmDialog, documents, part) || !this.available) return;
		// Keep the keyboard in the list: the part that takes the deleted one's place gets the focus.
		const index = documents.parts.findIndex(entry => entry.id === part);
		const next = documents.parts[index + 1] ?? documents.parts[index - 1];
		if (next) this.treeFocus = `part:${next.id}`;
		documents.deletePart(part);
	}

	/** The part whose row in the browser has the focus. */
	private focusedPart(): number | undefined {
		const part = document.activeElement?.closest<HTMLElement>('[data-part]');
		return part && this.partList.contains(part) ? Number(part.dataset.part) : undefined;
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
		if (document.activeElement === renaming.field) this.treeFocus = `occurrence:${renaming.id}`;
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
		const toOrigin = Boolean(tool.align?.origin && tool.draft);
		const used = [tool.child?.occurrence, tool.draft?.child.occurrence, toOrigin ? undefined : tool.draft?.parent.occurrence];
		return ids.size > (tool.kind === 'align' ? 0 : 1) && used.every(id => id === undefined || ids.has(id));
	}

	private toolPrompt(): string | undefined {
		const tool = this.tool;
		if (!tool) return;
		if (tool.kind === 'align') {
			return tool.stage === 'child' ? 'Align: pick the point to move from, on the component that moves.'
				: tool.stage === 'parent' ? 'Align: pick the point to align to, on another component or the origin in the browser.'
					: 'Align: flip, turn or offset the components, then press OK.';
		}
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
		if (!this.canStart(kind)) return;
		this.finishRename(true);
		this.stopAnimation(false, false);
		this.closeLinkTool(false);
		this.closeInterference(false);
		this.closeBom();
		this.closeMeasure(false);
		this.closeSection(false);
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
			let exclude: ReadonlySet<number> = new Set([pick.occurrence]);
			if (tool.kind === 'align') {
				const group = this.solution && alignGroup(assembly, this.solution, pick.occurrence);
				if (!group || typeof group === 'string') {
					this.workspace.show(group === 'grounded'
						? 'Grounded components do not move. Unground it first, or pick another component.'
						: 'Joints hold this component to a grounded one. Pick another component.');
					return;
				}
				exclude = group.members;
			}
			tool.child = pick;
			tool.stage = 'parent';
			view.setSnapping({ exclude });
			this.lastStatus = '';
			this.refresh();
			return;
		}
		if (tool.stage !== 'parent' || !tool.child || pick.occurrence === tool.child.occurrence) return;
		const picked = tool.child;
		if (tool.kind === 'align') {
			const group = this.solution && alignGroup(assembly, this.solution, picked.occurrence);
			const root = group && typeof group !== 'string' ? this.occurrence(group.root) : undefined;
			if (!group || typeof group === 'string' || !root || group.members.has(pick.occurrence)) return;
			tool.align = { root: root.id, members: group.members, pose: root.pose, from: picked.world, to: pick.world };
			tool.originHover = undefined;
		}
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
		if (tool.kind === 'align') draft.type = 'rigid';
		this.tween = { from: new Map(this.solution?.poses ?? []), start: performance.now(), frame: 0 };
		tool.draft = draft;
		tool.previous = undefined;
		tool.child = undefined;
		tool.stage = 'edit';
		view.setSnapping(undefined);
		this.lastStatus = '';
		this.refresh();
	}

	/** Align's To on the assembly's origin, one of its axes or planes, picked in the browser. */
	snapOrigin(snap: OriginSnap): void {
		const tool = this.tool;
		const assembly = this.assembly;
		const picked = tool?.child;
		const to = fixedSnapFrame(snap);
		if (tool?.kind !== 'align' || tool.stage !== 'parent' || !picked || !assembly || !to || !this.available) return;
		const group = this.solution && alignGroup(assembly, this.solution, picked.occurrence);
		const root = group && typeof group !== 'string' ? this.occurrence(group.root) : undefined;
		if (!group || typeof group === 'string' || !root) return;
		tool.align = { root: root.id, members: group.members, pose: root.pose, from: picked.world, to, origin: snap };
		tool.originHover = undefined;
		// No joint holds a component to the origin: the draft only keeps the alignment.
		const child: JointOrigin = { occurrence: picked.occurrence, snap: picked.snap, frame: picked.frame };
		const draft: Joint = tool.template
			? { ...structuredClone(tool.template), child, parent: child, type: 'rigid' }
			: { id: assembly.nextId, index: nextJointIndex(assembly), type: 'rigid', axis: 'z', offset: [0, 0, 0], angle: 0, values: {}, child, parent: child };
		delete draft.asBuilt;
		this.tween = { from: new Map(this.solution?.poses ?? []), start: performance.now(), frame: 0 };
		tool.draft = draft;
		tool.previous = undefined;
		tool.child = undefined;
		tool.stage = 'edit';
		this.workspace.view()?.setSnapping(undefined);
		this.lastStatus = '';
		this.refresh();
	}

	/** Show where an origin item in the browser would put Align's To, or stop showing it. */
	private hoverOrigin(frame: Frame | undefined): void {
		const tool = this.tool;
		if (tool?.kind !== 'align' || tool.stage !== 'parent') return;
		tool.originHover = frame;
		this.workspace.view()?.setMarkers(this.markers());
	}

	private editJoint(id: number): void {
		const joint = this.assembly?.joints.find(entry => entry.id === id);
		if (!joint || !this.available || this.blockedByExplode()) return;
		this.finishRename(true);
		this.stopAnimation(false, false);
		this.closeLinkTool(false);
		this.closeInterference(false);
		this.closeBom();
		this.closeMeasure(false);
		this.closeSection(false);
		this.setMoving(false);
		this.selected.clear();
		this.selectedGroup = undefined;
		this.tool = { kind: joint.asBuilt ? 'asBuilt' : 'joint', stage: 'edit', editing: id, draft: structuredClone(joint) };
		this.workspace.view()?.setSnapping(undefined);
		this.lastStatus = '';
		this.refresh();
	}

	/**
	 * The Components button: pick the two points again, keeping the type and alignment; pressed
	 * again while picking, keep the points the joint had, or start the picks over.
	 */
	private toggleRepick(): void {
		const tool = this.tool;
		if (!tool) return;
		if (tool.draft) {
			tool.previous = tool.draft;
			tool.template = tool.draft;
			tool.draft = undefined;
		} else if (tool.previous) {
			tool.draft = tool.previous;
			tool.previous = undefined;
			tool.child = undefined;
			tool.stage = 'edit';
			this.workspace.view()?.setSnapping(undefined);
			this.lastStatus = '';
			this.refresh();
			return;
		} else if (tool.stage === 'child') return;
		tool.child = undefined;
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
		if (tool.kind === 'align') {
			this.commitAlign(tool, draft);
			return;
		}
		const saved = this.assembly?.joints.find(joint => joint.id === draft.id);
		const driving = [...tool.driving?.values() ?? []];
		this.tool = undefined;
		this.workspace.view()?.setSnapping(undefined);
		if (!saved || JSON.stringify(saved) !== JSON.stringify(draft) || driving.length) {
			this.edit(assembly => {
				for (const { ref, value } of driving) setJointValue(assembly, ref, value);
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

	/** Move the group where Align shows it, joined to the To component when Create joint is on. */
	private commitAlign(tool: JointTool, draft: Joint): void {
		const placed = this.alignPose();
		if (!placed) return;
		this.tool = undefined;
		this.workspace.view()?.setSnapping(undefined);
		let joint: Joint | undefined;
		this.edit(assembly => {
			joint = applyAlign(assembly, placed.id, placed.pose, tool.createJoint && !tool.align?.origin ? draft : undefined);
		});
		this.lastStatus = '';
		this.refresh();
		const origin = tool.align?.origin;
		const from = this.componentLabel(draft.child.occurrence), to = origin ? `the ${alignSnapLabel(origin)}` : this.componentLabel(draft.parent.occurrence);
		this.workspace.show(joint ? `${jointName(joint)} joins ${from} to ${to} where Align put it.` : `${from} is aligned to ${to}.`);
	}

	private updateJointForm(tool: JointTool): void {
		const draft = tool.draft;
		const shown = draft ?? tool.template;
		const align = tool.kind === 'align';
		this.jointTitle.textContent = align ? 'Align' : tool.editing !== undefined && shown ? `Edit ${jointName(shown)}` : tool.kind === 'asBuilt' ? 'As-built Joint' : 'Joint';
		this.jointIcon.innerHTML = align ? mircadIcons.align : tool.kind === 'asBuilt' ? mircadIcons.asBuiltJoint : mircadIcons.joint;
		this.jointTypeRow.hidden = align;
		this.alignJointRow.hidden = !align;
		// A joint needs a component on both sides: none joins one to the origin.
		const toOrigin = Boolean(tool.align?.origin && draft);
		this.alignJoint.checked = Boolean(tool.createJoint) && !toOrigin;
		this.alignJoint.disabled = toOrigin;
		this.alignJointRow.title = toOrigin ? 'A joint needs a component on both sides. Ground the component to keep it at the origin.' : '';
		this.jointHint.textContent = align
			? tool.stage === 'child' ? 'Pick the point to move from: a face centre, a round face\'s axis, or a point on an edge. Its component moves with everything joined to it.'
				: tool.stage === 'parent' ? 'Pick the point to align to, on another component, or the origin, an axis or a plane under Origin in the browser.'
					: toOrigin ? 'OK moves the components to the origin. Ground them to keep them there.'
						: tool.createJoint ? 'OK moves the components and joins them with a rigid joint.' : 'OK moves the components; no joint holds them.'
			: tool.stage === 'child'
			? tool.kind === 'asBuilt'
				? 'Pick the joint origin on the component that moves: a face centre, a round face\'s axis, or a point on an edge.'
				: 'Pick a point on the component that moves: a face centre, a round face\'s axis, or a point on an edge.'
			: tool.stage === 'parent'
				? tool.kind === 'asBuilt' ? 'Click the component to join it to.' : 'Pick a point on the component to join it to.'
				: tool.kind === 'asBuilt' ? 'The components stay where they are.' : 'The first component moves so the two points meet.';
		if (tool.stage === 'child' || (tool.stage === 'parent' && tool.kind !== 'asBuilt')) {
			this.jointHint.textContent += ' Hold Alt to show all of a component\'s points.';
		}
		this.jointOptions.hidden = !draft;
		if (draft) {
			this.jointType.value = draft.type;
			this.jointAxis.value = draft.axis;
			this.jointAxisRow.hidden = align || !jointUsesAxis(draft.type);
			const values = { ox: draft.offset[0], oy: draft.offset[1], oz: draft.offset[2], angle: draft.angle };
			for (const [key, field] of Object.entries(this.jointFields)) {
				if (document.activeElement !== field) field.value = draft.expressions?.[key as JointExpressionKey] ?? String(round(values[key as keyof typeof values]));
			}
			this.jointFlip.checked = Boolean(draft.flip);
			this.updateDofSlots(draft);
		}
		const state = draft && !align ? this.solution?.joints.get(draft.id) : undefined;
		const warning = draft && !align ? jointWarning(draft, state) : undefined;
		this.jointStatus.hidden = !warning;
		this.jointStatus.textContent = warning ?? '';
		this.jointStatus.toggleAttribute('data-error', state === 'conflict');
		setBlocked(this.jointOk, !this.workspace.documents.canEdit ? waitFor.document
			: draft ? undefined : `Pick the ${tool.stage === 'child' ? 'first' : 'second'} point.`);
		this.updateJointComponents(tool);
		this.workspace.refreshFields();
	}

	/** The Components button: the two components, or what is being picked. */
	private updateJointComponents(tool: JointTool): void {
		const button = this.jointComponents;
		const child = tool.draft?.child.occurrence ?? tool.child?.occurrence;
		const parent = tool.draft?.parent.occurrence;
		const origin = tool.draft && tool.align?.origin;
		const target = origin ? alignSnapLabel(origin) : parent === undefined ? 'Select' : this.componentLabel(parent);
		button.textContent = child === undefined ? 'Select' : `${this.componentLabel(child)} → ${target}`;
		button.classList.toggle('empty', child === undefined);
		button.setAttribute('aria-pressed', String(!tool.draft));
		button.title = tool.draft ? 'Pick the points again' : tool.previous ? 'Keep the points the joint had' : '';
		button.setAttribute('aria-label', tool.draft ? `Components: ${button.textContent}. Pick the points again.` : 'Select components');
	}

	/** Keep a field's expression with the joint, or drop it when the field holds a number. */
	private setExpression(joint: Joint, key: JointExpressionKey, field: HTMLInputElement): void {
		const text = controlExpression(field);
		if (text) (joint.expressions ??= {})[key] = text;
		else if (joint.expressions) {
			delete joint.expressions[key];
			if (!Object.keys(joint.expressions).length) delete joint.expressions;
		}
	}

	private applyJointFields(): void {
		const draft = this.tool?.draft;
		if (!draft) return;
		const { ox, oy, oz, angle } = this.jointFields;
		const numbers = [ox, oy, oz, angle].map(field => this.workspace.number(field));
		if (numbers.every(entry => Number.isFinite(entry))) {
			draft.offset = [numbers[0], numbers[1], numbers[2]];
			draft.angle = numbers[3];
			for (const [key, field] of Object.entries(this.jointFields)) this.setExpression(draft, key as JointExpressionKey, field);
		}
		if (draft.type !== this.jointType.value) delete draft.passive;
		draft.type = this.jointType.value;
		draft.axis = this.jointAxis.value as JointAxis;
		if (this.jointFlip.checked) draft.flip = true;
		else delete draft.flip;
		// Values, limits and expressions of motions the new type does not have go.
		const kept = new Set<string>([...jointDofs(draft.type, draft.axis), 'ox', 'oy', 'oz', 'angle']);
		for (const dof of dofs) {
			if (kept.has(dof)) continue;
			delete draft.values[dof];
			if (draft.limits) delete draft.limits[dof];
			if (draft.expressions) delete draft.expressions[dof];
		}
		if (draft.limits && !Object.keys(draft.limits).length) delete draft.limits;
		if (draft.expressions && !Object.keys(draft.expressions).length) delete draft.expressions;
		this.updateJointPreview();
	}

	private updateJointPreview(): void {
		this.updateView();
		this.updateTree();
		this.updateInspector();
	}

	/** Whether a motion link drives this degree of freedom, and whether moving it moves what drives it. */
	private driven(joint: number, dof: Dof): { driven: boolean; locked: boolean } {
		const links = this.working()?.motionLinks ?? [];
		const driven = links.some(link => link.driven.joint === joint && link.driven.dof === dof);
		return { driven, locked: driven && !drivable(links, { joint, dof }) };
	}

	/** The values of the joints the joint form moves through motion links. */
	private drivingValues(assembly: Assembly): Map<number, Joint['values']> | undefined {
		const driving = this.tool?.driving;
		if (!driving?.size) return;
		const values = new Map<number, Joint['values']>();
		for (const { ref, value } of driving.values()) {
			const joint = assembly.joints.find(entry => entry.id === ref.joint);
			if (joint) values.set(joint.id, { ...values.get(joint.id) ?? joint.values, [ref.dof]: value });
		}
		return values;
	}

	/**
	 * Set a degree of freedom of the joint being edited that a motion link drives, by moving what
	 * drives it. Whether it is one.
	 */
	private driveDof(draft: Joint, dof: Dof, value: number): boolean {
		const tool = this.tool;
		const assembly = this.working();
		const ref = { joint: draft.id, dof };
		if (!tool || !assembly || (!cylinderPath(assembly, draft) && linkChain(assembly.motionLinks, ref).length === 1)) return false;
		const overrides = new Map(this.drivingValues(assembly));
		overrides.set(draft.id, { ...draft.values, [dof]: value });
		const back = this.drive(assembly, overrides, [ref]);
		for (const head of back.heads) {
			const next = back.values.get(head.joint)?.[head.dof] ?? 0;
			if (head.joint === draft.id) draft.values[head.dof] = next;
			else (tool.driving ??= new Map()).set(dofRefKey(head), { ref: head, value: next });
		}
		return true;
	}

	private updateDofSlots(draft: Joint): void {
		const shown = this.evaluated(draft);
		const motions = jointDofs(draft.type, draft.axis);
		this.jointMotion.hidden = !motions.length;
		const assembly = this.working();
		const moves = assembly && this.solution && findCylinders(assembly, this.solution).list.find(({ slider }) => slider.id === draft.id)?.pivot;
		for (const dof of dofs) {
			const slot = this.dofSlots[dof];
			slot.root.hidden = !motions.includes(dof);
			if (slot.root.hidden) continue;
			const value = this.solution?.values.get(draft.id)?.[dof] ?? shown.values[dof] ?? 0;
			const limit = draft.limits?.[dof];
			const cylinder = draft.passive && this.assembly && cylinderPath(this.assembly, draft);
			const { driven, locked } = draft.passive ? { driven: false, locked: !cylinder } : this.driven(draft.id, dof);
			if (document.activeElement !== slot.value) slot.value.value = draft.expressions?.[dof] ?? String(round(value));
			slot.value.disabled = locked;
			slot.value.title = moves && !locked && !driven && !isRotation(dof) ? `Moves ${jointName(moves)}.` : draft.passive ? 'Calculated from the linkage pivots.'
				: locked ? 'A motion link drives this.' : driven ? 'A motion link drives this: changing it moves what drives it.' : '';
			// A driven slider stops where what drives it stops.
			const bounds = driven ? chainLimits(this.working()?.joints ?? [], this.working()?.motionLinks ?? [], { joint: draft.id, dof }) : limit;
			const span = isRotation(dof) ? 180 : 50;
			const min = bounds?.min ?? Math.min(-span, Math.floor(value));
			const max = bounds?.max ?? Math.max(span, Math.ceil(value));
			slot.range.min = String(min);
			slot.range.max = String(max);
			slot.range.value = String(value);
			slot.range.disabled = locked;
			const limited = limit?.min !== undefined || limit?.max !== undefined;
			slot.limited.checked = limited;
			slot.limits.hidden = !limited;
			if (document.activeElement !== slot.min) slot.min.value = String(round(limit?.min ?? min));
			if (document.activeElement !== slot.max) slot.max.value = String(round(limit?.max ?? max));
			slot.rested.checked = limit?.rest !== undefined;
			slot.restRow.hidden = limit?.rest === undefined;
			if (document.activeElement !== slot.rest) slot.rest.value = String(round(limit?.rest ?? value));
		}
	}

	private applyDofValue(dof: Dof): void {
		const draft = this.tool?.draft;
		if (!draft) return;
		const value = this.workspace.number(this.dofSlots[dof].value);
		if (!Number.isFinite(value)) return;
		if (this.driveDof(draft, dof, value)) {
			this.updateJointPreview();
			return;
		}
		draft.values[dof] = clampDof(draft, dof, value);
		this.setExpression(draft, dof, this.dofSlots[dof].value);
		this.updateJointPreview();
	}

	private applyDofRange(dof: Dof): void {
		const draft = this.tool?.draft;
		if (!draft) return;
		const slot = this.dofSlots[dof];
		if (this.driveDof(draft, dof, Number(slot.range.value))) {
			this.updateJointPreview();
			return;
		}
		draft.values[dof] = clampDof(draft, dof, Number(slot.range.value));
		slot.value.value = String(round(draft.values[dof]!));
		if (draft.expressions) {
			delete draft.expressions[dof];
			if (!Object.keys(draft.expressions).length) delete draft.expressions;
		}
		this.updateJointPreview();
	}

	private applyDofLimited(dof: Dof): void {
		const draft = this.tool?.draft;
		if (!draft) return;
		if (this.dofSlots[dof].limited.checked) {
			const value = draft.values[dof] ?? 0;
			const span = isRotation(dof) ? 90 : 10;
			(draft.limits ??= {})[dof] = { min: Math.min(0, Math.floor(value)), max: Math.max(span, Math.ceil(value)) };
		} else if (draft.limits) {
			delete draft.limits[dof];
			if (!Object.keys(draft.limits).length) delete draft.limits;
		}
		this.updateJointPreview();
	}

	private applyDofLimits(dof: Dof): void {
		const draft = this.tool?.draft;
		if (!draft) return;
		const slot = this.dofSlots[dof];
		const [min, max] = [slot.min, slot.max].map(field => this.workspace.number(field));
		if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
			this.workspace.show('The minimum must not be above the maximum.', true);
			this.lastStatus = '';
			return;
		}
		const limit: DofLimit = { min, max };
		if (slot.rested.checked) {
			const rest = this.workspace.number(slot.rest);
			limit.rest = Math.min(max, Math.max(min, Number.isFinite(rest) ? rest : draft.values[dof] ?? 0));
		}
		(draft.limits ??= {})[dof] = limit;
		draft.values[dof] = clampDof(draft, dof, draft.values[dof] ?? 0);
		this.updateJointPreview();
	}

	private deleteJoint(id: number): void {
		if (!this.available) return;
		this.edit(assembly => removeJoints(assembly, [id]));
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
		if (!this.canStart('rigidGroup')) return;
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

	// Bill of materials and export.

	private partProject(id: number): Project | undefined {
		const { documents } = this.workspace;
		return id === documents.activePartId ? documents.project : documents.parts.find(part => part.id === id)?.project;
	}

	private bodyName(part: number, body: number): string {
		return this.partProject(part)?.bodyNames?.[body] ?? `Body ${body}`;
	}

	/** Parts the components use, with the bodies that have records, once every part is built. */
	private usedParts(): { id: number; name: string; build: PartBuild; bodies: number[] }[] | undefined {
		if (this.pending()) return;
		const parts = this.workspace.documents.parts;
		return [...new Set(this.included.map(entry => entry.part))].flatMap(id => {
			const build = this.partStates.get(id)?.build;
			if (!build) return [];
			return [{ id, name: parts.find(part => part.id === id)?.name ?? 'Part', build, bodies: build.bodies.map(body => body.id) }];
		});
	}

	/** The BOM opens in a window over the assembly; tools stay as they are. */
	private openBom(): void {
		if (this.bomOpen || !this.canStart('bom')) return;
		this.finishRename(true);
		this.bomOpen = true;
		this.workspace.bomDialog.open({
			download: () => this.downloadBom(),
			closed: () => {
				this.bomOpen = false;
				this.updateToolbar();
			},
		});
		this.updateBom();
		this.updateToolbar();
		void this.measureBom();
	}

	private closeBom(): void {
		if (this.bomOpen) this.workspace.bomDialog.close();
	}

	/** Measure the bodies the BOM lists that have not been measured. */
	private async measureBom(): Promise<void> {
		const parts = this.usedParts();
		if (!parts) return;
		const records = parts.flatMap(part => part.bodies.flatMap(body => {
			const record = part.build.records?.get(body);
			return record && !this.sizes.has(record) ? [record] : [];
		}));
		if (!records.length) return;
		for (const record of records) this.sizes.set(record, undefined);
		this.updateBom();
		const sizes = await this.workspace.measureBodies(records);
		records.forEach((record, index) => this.sizes.set(record, sizes[index] ?? null));
		if (this.bomOpen) this.updateBom();
	}

	private bomRows(): BomRow[] {
		const parts = (this.usedParts() ?? []).map((part): BomPart => ({
			id: part.id, name: part.name, bodies: part.bodies, materials: this.partMaterials(part.id),
			sizes: new Map(part.bodies.map(body => {
				const record = part.build.records?.get(body);
				return [body, (record && this.sizes.get(record)) ?? null];
			})),
		}));
		return bom(this.included, parts);
	}

	private updateBom(): void {
		if (!this.bomOpen) return;
		const pending = this.pending();
		const rows = pending ? [] : this.bomRows();
		const measuring = this.usedParts()?.some(part => part.bodies.some(body => {
			const record = part.build.records?.get(body);
			return record && this.sizes.get(record) === undefined && this.sizes.has(record);
		}));
		const total = rows.reduce((sum, row) => sum + row.quantity, 0);
		const surfaces = rows.some(row => row.area !== undefined);
		this.workspace.bomDialog.render({
			status: pending ? this.buildingStatus(pending)
				: `${rows.length} ${rows.length === 1 ? 'part' : 'parts'}, ${total} ${total === 1 ? 'component' : 'components'}${measuring ? '. Measuring…' : '.'}`,
			columns: surfaces ? [...bomColumns, ...bomAreaColumns] : bomColumns,
			rows: rows.map(row => {
				const materials = this.partMaterials(row.part);
				const [only, ...others] = new Set((this.usedParts()?.find(part => part.id === row.part)?.bodies ?? []).map(id => materials?.[id]));
				const all = (value: number | undefined) => value === undefined ? undefined : value * row.quantity;
				return {
					cells: [String(row.item), row.name, String(row.quantity), String(row.bodies), bomVolume(row.volume), bomVolume(all(row.volume)), bomMass(row.mass), bomMass(all(row.mass)),
						...surfaces ? [bomArea(row.area), bomArea(all(row.area))] : []],
					appearance: { name: row.appearance, color: only && !others.length ? only.color : row.appearance === 'Mixed' ? 'mixed' : 'default' },
				};
			}),
			ready: !pending && rows.length > 0,
		});
	}

	private downloadBom(): void {
		const rows = this.bomRows();
		if (!rows.length) return;
		this.workspace.download(bomCsv(rows), `${this.workspace.documentName()} BOM.csv`, 'text/csv');
		this.workspace.show('BOM download started.');
		this.lastStatus = '';
	}

	/** Why the assembly cannot be exported now. */
	get exportBlocked(): string | undefined {
		if (!this.active) return waitFor.document;
		if (!this.included.some(entry => !entry.hidden)) return 'Nothing to export: insert or show a component first.';
		if (this.pending()) return 'Wait until the parts are built.';
		return this.exporting ? 'Wait until the export is done.' : undefined;
	}

	exportItems(): ContextMenuEntry[] {
		const formats: [AssemblyExportFormat, string][] = [['step', 'STEP'], ['stl', 'STL'], ['3mf', '3MF (Assembled)'], ['3mf-print', '3MF (Print Plate)']];
		return formats.map(([format, label]) => ({ kind: 'action', id: format, label, onSelect: () => void this.exportAs(format) }));
	}

	/** The shown components where they are assembled, as the kernel exports them. */
	private exportSpec(): AssemblyExportSpec | undefined {
		const parts = this.usedParts();
		const solution = this.solution;
		if (!parts || !solution) return;
		const names = this.workspace.documents.parts;
		return exportSpec(this.workspace.documentName(), parts.map(({ id, name, build, bodies }) => {
			const materials = this.partMaterials(id);
			return {
				id, name,
				bodies: bodies.flatMap(body => {
					const record = build.records?.get(body);
					return record ? [{ record, name: this.bodyName(id, body), ...exportColor(materials?.[body]) }] : [];
				}),
			};
		}), this.occurrences.filter(occurrence => !occurrence.hidden && !occurrence.suppressed).map(occurrence => ({
			part: occurrence.part, name: occurrenceName(occurrence, names), pose: poseMatrix(solution.poses.get(occurrence.id) ?? occurrence.pose).elements.slice(),
		})));
	}

	private async exportAs(format: AssemblyExportFormat): Promise<void> {
		if (this.exportBlocked) return;
		const spec = this.exportSpec();
		if (!spec) {
			this.workspace.show('Nothing to export: no shown component has a body.', true);
			return;
		}
		this.exporting = true;
		this.workspace.exportChanged();
		try {
			const { contents, surfaces } = await this.workspace.exportAssembly(format, spec);
			const extension = format === 'step' ? 'step' : format === 'stl' ? 'stl' : '3mf';
			const type = format === 'step' ? 'model/step' : format === 'stl' ? 'model/stl' : 'model/3mf';
			this.workspace.download(contents, `${spec.name}${format === '3mf-print' ? ' plate' : ''}.${extension}`, type);
			this.workspace.show(exportStatus(extension, surfaces));
		} catch (error) {
			this.workspace.show(error instanceof Error ? error.message : String(error), true);
		} finally {
			this.exporting = false;
			this.lastStatus = '';
			this.workspace.exportChanged();
		}
	}

	// Exploded view.

	private get exploded(): boolean {
		return Boolean(this.assembly?.explode?.active);
	}

	/** The exploded view as it shows now, if it moves anything. */
	private shownExplode(): Explode | undefined {
		const explode = this.assembly?.explode;
		if (!explode?.active) return;
		const factor = this.liveFactor ?? explode.factor;
		return factor > 0 || this.explodeDraft ? { ...explode, factor } : undefined;
	}

	/**
	 * Whether the assembly is exploded, so a tool that works on assembled positions cannot start; it
	 * says so. The exploded view is a mode of its own: those tools wait rather than collapse it.
	 */
	private blockedByExplode(): boolean {
		if (!this.exploded) return false;
		this.workspace.show(explodedReason);
		return true;
	}

	/**
	 * Show or collapse the exploded view. It is view state: no undo step. Exploding closes the tools
	 * that work on assembled positions: joints, motion links, animation and interference.
	 */
	private setExploded(active: boolean, refresh = true): void {
		if (active === this.exploded || (active && !this.canStart('explode'))) return;
		if (active) {
			this.stopAnimation(false, false);
			this.closeLinkTool(false);
			this.closeTool(false);
			this.closeInterference(false);
		}
		this.cancelFactor();
		this.liveFactor = undefined;
		this.explodeDraft = undefined;
		this.explodeNewStep = false;
		this.workspace.documents.refreshAssembly(assembly => {
			assembly.explode ??= { steps: [], active: false, factor: 1 };
			assembly.explode.active = active;
		});
		if (!active) this.selectedStep = undefined;
		if (refresh) this.refresh();
		else this.scheduleRefresh();
	}

	/** The frame the exploded view stands at, as steps done; undefined between the ends of steps. */
	private explodeFrame(): number | undefined {
		const explode = this.assembly?.explode;
		return explode ? explodeKeyframe(explode, this.liveFactor ?? explode.factor) : undefined;
	}

	/**
	 * Components a gizmo drag moves in the exploded view, grounded or held by joints too: the selected
	 * ones, or the selected step's when the view is at its end. Only at a frame, the end of a step,
	 * since the drag changes that step; at the start only to add a step.
	 */
	private explodable(): Occurrence[] {
		if (this.explodePlaying) return [];
		const frame = this.explodeFrame();
		const steps = this.assembly?.explode?.steps ?? [];
		if (frame === undefined || (frame === 0 && steps.length && !this.explodeNewStep)) return [];
		const step = steps.find(entry => entry.id === this.selectedStep);
		const ids = step && steps.indexOf(step) === frame - 1 ? step.moves.map(move => move.occurrence) : [...this.selected];
		return ids.flatMap(id => this.occurrence(id) ?? []).filter(entry => !entry.suppressed);
	}

	/**
	 * Make the next drag add a step after the frame shown, or stop. Between frames the view goes on to
	 * the end of the step playing, where the new one starts from.
	 */
	private toggleNewStep(): void {
		this.pauseExplode();
		const explode = this.assembly?.explode;
		if (!explode || !this.available) return;
		this.explodeNewStep = !this.explodeNewStep;
		const factor = this.liveFactor ?? explode.factor;
		if (this.explodeNewStep && explodeKeyframe(explode, factor) === undefined) {
			const end = Math.ceil(factor * explode.steps.length) / explode.steps.length;
			this.cancelFactor();
			this.liveFactor = undefined;
			this.workspace.documents.refreshAssembly(assembly => {
				if (assembly.explode) assembly.explode.factor = end;
			});
		}
		this.refresh();
	}

	/** A factor near the end of a step lands on it, so the frame there can be changed. */
	private snapFactor(factor: number): number {
		const count = this.assembly?.explode?.steps.length ?? 0;
		if (!count) return factor;
		const frame = Math.round(factor * count);
		return Math.abs(factor * count - frame) < 0.15 ? frame / count : factor;
	}

	/** A gizmo drag in the exploded view previews the move and, when it ends, puts it into the step of the frame shown. */
	private explodeTransform(translation: Vec3, rotation: Vec3, commit: boolean): void {
		const view = this.workspace.view();
		if (!view) return;
		if (!this.explodeDraft) {
			const ids = this.explodable().map(entry => entry.id);
			if (!ids.length) return;
			this.explodeDraft = { ids, pivot: view.bounds(ids).getCenter(new Vector3()).toArray() as Vec3, translation, rotation };
		}
		const draft = this.explodeDraft;
		draft.translation = translation;
		draft.rotation = rotation;
		if (!commit) {
			this.setGizmo(draft.pivot, translation, rotation);
			this.updateView();
			this.showPose(translation, rotation);
			return;
		}
		this.explodeDraft = undefined;
		const frame = this.explodeFrame() ?? 0;
		if (translation.some(value => value !== 0) || rotation.some(value => value !== 0)) {
			const insert = this.explodeNewStep;
			this.explodeNewStep = false;
			this.edit(assembly => {
				const step = dragExplodeStep(assembly, frame, draft.ids, draft.pivot, translation, rotation, insert);
				const explode = assembly.explode!;
				explode.active = true;
				explode.factor = stepEndFactor(explode, explode.steps.indexOf(step));
			});
		}
		this.refresh();
	}

	/**
	 * Explode the selected components, when there are several, or else all shown ones that are not
	 * grounded, away from the assembly's centre. Their earlier explode moves are replaced, not added to.
	 */
	private autoExplode(): void {
		const solution = this.solution;
		if (!this.canStart('autoExplode') || !solution || this.pending()) return;
		this.closeTool(false);
		this.closeInterference(false);
		const shown = this.shown();
		const selected = shown.filter(entry => this.selected.has(entry.id));
		const ids = (selected.length > 1 ? selected : shown.filter(entry => !entry.grounded)).map(entry => entry.id);
		const bounds = new Map<number, Box3>();
		const whole = new Box3();
		for (const occurrence of shown) {
			const build = this.partStates.get(occurrence.part)?.build;
			if (!build) continue;
			const box = boundsOf(build).applyMatrix4(poseMatrix(solution.poses.get(occurrence.id) ?? occurrence.pose));
			if (box.isEmpty()) continue;
			bounds.set(occurrence.id, box);
			whole.union(box);
		}
		const depth = new Map(ids.map(id => {
			let count = 0;
			for (let current = id; solution.via.has(current) && count <= this.occurrences.length; count++) current = solution.via.get(current)!.from;
			return [id, count];
		}));
		const base = new Box3();
		for (const [id, box] of bounds) if (!ids.includes(id)) base.union(box);
		const levels = autoExplode({ ids, bounds, depth, whole, base });
		if (!levels.length) {
			this.workspace.show('Nothing to explode: unground a component or select several.');
			return;
		}
		// The new steps take the place of what these components did before, so exploding again lays them out the same.
		this.edit(assembly => {
			dropExplodeMoves(assembly, ids);
			const explode = assembly.explode ??= { steps: [], active: true, factor: 1 };
			for (const moves of levels) explode.steps.push({ id: assembly.nextId++, index: nextExplodeIndex(assembly), moves });
			explode.active = true;
			explode.factor = 1;
		});
		this.playFactor(0, 1);
	}

	/** Glide to the end of the step before or after the frame shown; from between frames, to the nearer one that way. */
	private stepFrame(direction: -1 | 1): void {
		this.pauseExplode();
		const explode = this.assembly?.explode;
		const count = explode?.steps.length ?? 0;
		if (!explode || !count) return;
		const from = this.liveFactor ?? explode.factor;
		const done = from * count;
		const frame = explodeKeyframe(explode, from);
		const next = Math.min(count, Math.max(0, frame !== undefined ? frame + direction : direction < 0 ? Math.floor(done) : Math.ceil(done)));
		const to = next / count;
		if (Math.abs(to - from) < 1e-9) return;
		this.explodeNewStep = false;
		this.workspace.documents.refreshAssembly(assembly => {
			if (assembly.explode) assembly.explode.factor = to;
		});
		this.refresh();
		this.playFactor(from, to);
	}

	/**
	 * The exploded view with a gizmo drag already in the step it goes into, so components and their
	 * trails show as they will be: a step being changed moves the end of its trail with the drag.
	 */
	private draftExplode(explode: Explode): Explode {
		const draft = this.explodeDraft;
		if (!draft || !this.assembly) return explode;
		const preview: Assembly = { ...this.assembly, explode: structuredClone({ ...explode, active: true }) };
		const step = dragExplodeStep(preview, explodeKeyframe(explode, explode.factor) ?? 0, draft.ids, draft.pivot, draft.translation, draft.rotation, this.explodeNewStep);
		const steps = preview.explode!;
		return { ...steps, factor: stepEndFactor(steps, steps.steps.indexOf(step)) };
	}

	/** Stop the explode slider gliding or playing, leaving the saved factor as it is. */
	private cancelFactor(): void {
		cancelAnimationFrame(this.factorFrame);
		if (!this.explodePlaying) return;
		this.explodePlaying = false;
		this.updateExplodeBar();
	}

	/** Play the exploded view on to the end, a while for each step; from the end, from the start again. */
	private playExplode(): void {
		const explode = this.assembly?.explode;
		const count = explode?.steps.length ?? 0;
		if (!explode?.active || !count) return;
		this.cancelFactor();
		this.explodeNewStep = false;
		const current = this.liveFactor ?? explode.factor;
		const from = current > 1 - 1e-6 ? 0 : current;
		const duration = (1 - from) * count * explodeStepTime;
		const start = performance.now();
		this.explodePlaying = true;
		this.liveFactor = from;
		this.workspace.view()?.setGizmo(undefined);
		const tick = () => {
			if (!this.active || !this.explodePlaying) return;
			const t = Math.min(1, (performance.now() - start) / duration);
			this.liveFactor = from + (1 - from) * t;
			if (t < 1) {
				this.factorFrame = requestAnimationFrame(tick);
				this.updateView();
				this.updateExplodeBar();
				return;
			}
			this.pauseExplode();
		};
		tick();
	}

	/** Stop playing where the view is, and keep it there. */
	private pauseExplode(): void {
		if (!this.explodePlaying) return;
		const factor = this.liveFactor;
		this.cancelFactor();
		this.liveFactor = undefined;
		if (factor !== undefined) {
			this.workspace.documents.refreshAssembly(assembly => {
				if (assembly.explode) assembly.explode.factor = factor;
			});
		}
		this.refresh();
	}

	/** Glide the view between two factors without saving them. */
	private playFactor(from: number, to: number): void {
		this.cancelFactor();
		const start = performance.now();
		const tick = () => {
			const t = Math.min(1, (performance.now() - start) / 800);
			if (!this.active) return;
			this.liveFactor = t >= 1 ? undefined : from + (to - from) * (1 - (1 - t) ** 3);
			if (t < 1) this.factorFrame = requestAnimationFrame(tick);
			this.updateView();
			this.updateExplodeBar();
			if (t >= 1) this.updateGizmo();
		};
		tick();
	}

	private updateExplodeBar(): void {
		const explode = this.assembly?.explode;
		this.explodeBar.hidden = !this.active || !explode?.active || Boolean(this.animation);
		if (this.explodeBar.hidden || !explode) return;
		const factor = this.liveFactor ?? explode.factor;
		const steps = explode.steps;
		if (document.activeElement !== this.explodeFactor) this.explodeFactor.value = String(factor);
		this.explodeValue.textContent = `${Math.round(factor * 100)}%`;
		this.explodeFactor.disabled = !steps.length;
		const done = factor * steps.length;
		const noSteps = steps.length ? undefined : 'Add an explode step first.';
		const atStart = done < 1e-6, atEnd = done > steps.length - 1e-6;
		this.explodePlayButton.setAttribute('aria-pressed', String(this.explodePlaying));
		setBlocked(this.explodePlayButton, noSteps, this.explodePlaying ? 'Pause' : atEnd && !noSteps ? 'Play from the start' : 'Play');
		this.explodePlayButton.setAttribute('aria-label', this.explodePlaying ? 'Pause' : 'Play');
		const state = this.explodePlaying ? 'pause' : 'resume';
		if (this.explodePlayButton.dataset.state !== state) {
			this.explodePlayButton.innerHTML = mircadIcons[state];
			this.explodePlayButton.dataset.state = state;
		}
		const named = (frame: number) => frame ? explodeStepName(steps[frame - 1]) : 'the assembled view';
		const previousBlocked = noSteps ?? (atStart ? 'This is the assembled view.' : undefined);
		const nextBlocked = noSteps ?? (atEnd ? 'This is the last step.' : undefined);
		setBlocked(this.explodePrevButton, previousBlocked, previousBlocked ? 'Previous step' : `Previous step: ${named(Math.max(0, Math.ceil(done - 1e-6) - 1))}`);
		setBlocked(this.explodeNextButton, nextBlocked, nextBlocked ? 'Next step' : `Next step: ${named(Math.min(steps.length, Math.floor(done + 1e-6) + 1))}`);
		const ticks = steps.map((_, index) => String(stepEndFactor(explode, index)));
		if (Array.from(this.explodeFrames.children, option => (option as HTMLOptionElement).value).join() !== ['0', ...ticks].join()) {
			this.explodeFrames.replaceChildren(...['0', ...ticks].map(value => new Option('', value)));
		}
		const frame = explodeKeyframe(explode, factor);
		this.explodeAddButton.hidden = !steps.length;
		this.explodeAddButton.setAttribute('aria-pressed', String(this.explodeNewStep));
		const after = frame ?? Math.ceil(factor * steps.length);
		setBlocked(this.explodeAddButton, this.editBlocked, after === 0 ? 'Add a step before the others' : `Add a step after ${explodeStepName(steps[after - 1])}`);
		this.explodeHint.textContent = !steps.length ? 'Select components, press M and drag the arrows to add a step, or use Auto Explode.'
			: this.explodePlaying ? `Playing ${explodeStepName(steps[Math.min(steps.length - 1, Math.floor(done))])}…`
			: this.explodeNewStep ? `Move components (M) to add a step ${frame ? `after ${explodeStepName(steps[frame - 1])}` : 'before the others'}.`
			: frame === undefined ? 'Slide to the end of a step to change it.'
			: frame === 0 ? 'Slide to a step to change it, or add a step.'
			: `${explodeStepName(steps[frame - 1])}: move components (M) to change where they are here.`;
	}

	private updateExplodeTree(): void {
		const steps = this.assembly?.explode?.steps ?? [];
		this.explodeSection.hidden = !steps.length;
		const parts = this.workspace.documents.parts;
		this.explodeList.replaceChildren(...steps.map(step => {
			const count = step.moves.length;
			const { row, main } = treeRow(explodeStepName(step), mircadIcons.explode, this.selectedStep === step.id, `${count} ${count === 1 ? 'component' : 'components'}`);
			row.dataset.step = String(step.id);
			main.title = step.moves.map(move => {
				const occurrence = this.occurrence(move.occurrence);
				return occurrence ? occurrenceName(occurrence, parts) : 'Missing component';
			}).join(', ');
			main.onclick = () => this.selectStep(step.id);
			markTreeItem(main, 2);
			return row;
		}));
	}

	private selectStep(id: number): void {
		if (!this.active) return;
		this.closeTool(false);
		this.selected.clear();
		this.selectedGroup = undefined;
		this.selectedStep = id;
		this.setExploded(true, false);
		this.refresh();
	}

	private selectedStepEntry(): ExplodeStep | undefined {
		return this.assembly?.explode?.steps.find(entry => entry.id === this.selectedStep);
	}

	/** The selected step's moves, turn and components, to edit as numbers. */
	private updateStepForm(step: ExplodeStep): void {
		const editable = this.available;
		const steps = this.assembly?.explode?.steps ?? [];
		const position = steps.indexOf(step);
		this.stepTitle.textContent = explodeStepName(step);
		const offset = stepOffset(step);
		const mixed = offset.some(value => value === undefined);
		this.stepHint.textContent = mixed ? 'Its components move apart. Set an axis to move them all alike.' : 'Its components move alike.';
		this.stepOffsetFields.forEach((field, axis) => {
			const value = offset[axis];
			if (document.activeElement !== field) field.value = value === undefined ? '' : String(Math.round(value * 1e6) / 1e6);
			field.placeholder = value === undefined ? 'Mixed' : '';
			field.disabled = !editable;
		});
		const angles = step.rotation?.angles ?? [0, 0, 0];
		this.stepAngleFields.forEach((field, axis) => {
			if (document.activeElement !== field) field.value = String(Math.round(angles[axis] * 1e6) / 1e6);
			field.disabled = !editable;
		});
		const parts = this.workspace.documents.parts;
		this.stepComponents.replaceChildren(...step.moves.map(move => {
			const occurrence = this.occurrence(move.occurrence);
			const label = occurrence ? occurrenceName(occurrence, parts) : 'Missing component';
			const distance = Math.hypot(...move.translation);
			const { row, main } = treeRow(label, mircadIcons.body, false, mixed ? `${number.format(distance)} mm` : undefined);
			row.setAttribute('role', 'listitem');
			setBlocked(main, occurrence ? undefined : 'The component was deleted: take it out of the step.', occurrence ? `Select ${label}` : label);
			main.onclick = () => this.select(move.occurrence, 'replace');
			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'tree-eye';
			remove.innerHTML = mircadIcons.remove;
			remove.ariaLabel = `Take ${label} out of ${explodeStepName(step)}`;
			setBlocked(remove, editable ? undefined : waitFor.document, remove.ariaLabel);
			remove.onclick = () => this.edit(assembly => dropExplodeMoves(assembly, [move.occurrence], step.id));
			row.append(remove);
			return row;
		}));
		const shown = this.liveFactor ?? this.assembly?.explode?.factor ?? 0;
		const end = (position + 1) / steps.length;
		setBlocked(this.stepShowButton, Math.abs(shown - end) < 1e-9 ? 'The view already shows this step.' : undefined);
		if (!this.stepShowButton.disabled) this.stepShowButton.title = `Show the exploded view up to the end of ${explodeStepName(step)}`;
		setBlocked(this.stepDeleteButton, editable ? undefined : waitFor.document);
		this.workspace.refreshFields();
	}

	private applyStepOffset(axis: 0 | 1 | 2): void {
		const step = this.selectedStepEntry();
		if (!step || !this.available) return;
		const value = this.workspace.number(this.stepOffsetFields[axis]);
		if (!Number.isFinite(value)) {
			this.updateInspector();
			return;
		}
		this.edit(assembly => {
			const target = assembly.explode?.steps.find(entry => entry.id === step.id);
			if (target) setStepOffset(target, axis, value);
		});
	}

	private applyStepAngles(): void {
		const step = this.selectedStepEntry();
		if (!step || !this.available) return;
		const angles = this.stepAngleFields.map(field => this.workspace.number(field)) as Vec3;
		if (angles.some(value => !Number.isFinite(value))) {
			this.updateInspector();
			return;
		}
		const pivot = step.rotation?.pivot ?? this.stepPivot(step);
		if (!pivot) return;
		this.edit(assembly => {
			const target = assembly.explode?.steps.find(entry => entry.id === step.id);
			if (target) setStepAngles(target, angles, pivot);
		});
	}

	/** Where a step that has no turn yet turns its components: their centre as the step starts. */
	private stepPivot(step: ExplodeStep): Vec3 | undefined {
		const explode = this.assembly?.explode;
		const view = this.workspace.view();
		if (!explode || !view || !this.solution) return;
		const index = explode.steps.indexOf(step);
		const before = explodedPoses(this.solution.poses, { ...explode, active: true, factor: index / explode.steps.length });
		const bounds = view.boundsAt(before, step.moves.map(move => move.occurrence));
		return bounds.isEmpty() ? undefined : bounds.getCenter(new Vector3()).toArray() as Vec3;
	}

	/** Slide the exploded view to the end of the selected step. */
	private showToStep(): void {
		const steps = this.assembly?.explode?.steps ?? [];
		const position = steps.findIndex(entry => entry.id === this.selectedStep);
		if (position < 0) return;
		const factor = (position + 1) / steps.length;
		this.liveFactor = undefined;
		this.workspace.documents.refreshAssembly(assembly => {
			if (assembly.explode) {
				assembly.explode.active = true;
				assembly.explode.factor = factor;
			}
		});
		this.refresh();
	}

	private deleteSteps(ids: readonly number[]): void {
		if (!this.available || !ids.length) return;
		this.edit(assembly => {
			if (assembly.explode) assembly.explode.steps = assembly.explode.steps.filter(step => !ids.includes(step.id));
		});
	}

	private openStepMenu(id: number, x: number, y: number, row: HTMLElement): void {
		const blocked = this.editBlocked;
		const all = this.assembly?.explode?.steps.map(step => step.id) ?? [];
		this.workspace.menu.open({
			x, y, label: 'Explode Step', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				{ kind: 'action', id: 'delete', label: 'Delete', icon: mircadIcons.remove, tone: 'danger', blocked, onSelect: () => this.deleteSteps([id]) },
				{ kind: 'action', id: 'delete-all', label: 'Delete All Steps', icon: mircadIcons.remove, tone: 'danger', blocked: blocked ?? (all.length < 2 && 'There is only one step: use Delete'), onSelect: () => this.deleteSteps(all) },
			],
		});
	}

	// Measure.

	private openMeasure(): void {
		if (!this.canStart('measure')) return;
		this.finishRename(true);
		this.closeTool(false);
		this.closeLinkTool(false);
		this.closeInterference(false);
		this.closeBom();
		this.closeSection(false);
		this.setMoving(false);
		this.lastStatus = '';
		this.measureTool.start([...this.selected]);
		this.refresh();
	}

	private closeMeasure(refresh = true): void {
		if (!this.measureTool.active) return;
		this.measureTool.stop();
		if (refresh) this.refresh();
	}

	/** A click on geometry while Measure is open. */
	measurePick(target: AssemblyMeasureTarget): void {
		this.measureTool.pick(target);
	}

	// Section Analysis.

	private openSection(): void {
		if (!this.canStart('section')) return;
		this.finishRename(true);
		this.closeTool(false);
		this.closeLinkTool(false);
		this.closeInterference(false);
		this.closeBom();
		this.closeMeasure(false);
		this.setMoving(false);
		this.lastStatus = '';
		this.sectionTool.beginAssembly({
			bounds: () => this.workspace.view()?.bounds(),
			changed: () => this.showSection(),
			close: () => this.closeSection(),
		});
		this.refresh();
	}

	private closeSection(refresh = true): void {
		if (!this.sectionTool.assemblyActive) return;
		this.sectionTool.endAssembly();
		this.workspace.view()?.setSection(undefined);
		this.workspace.view()?.setGizmo(undefined);
		if (refresh) this.refresh();
	}

	/** Show the cut and its handles. */
	private showSection(): void {
		const view = this.workspace.view();
		if (!view || !this.sectionTool.assemblyActive) return;
		const picking = this.sectionTool.pickingPlane;
		if (picking !== view.overlay.pickingOriginPlane) this.updateTree();
		const preview = this.sectionTool.preview();
		view.setSection(preview, picking ? target => {
			if (typeof target === 'string') this.sectionTool.setPlane({ kind: 'datum', axis: target });
			else this.sectionTool.setPlane(target);
		} : undefined);
		view.setGizmo(this.sectionTool.gizmo(preview));
	}

	// Interference.

	private openInterference(): void {
		if (!this.canStart('interference')) return;
		this.finishRename(true);
		this.closeTool(false);
		this.closeLinkTool(false);
		this.stopAnimation(false, false);
		this.setMoving(false);
		this.closeBom();
		this.closeMeasure(false);
		this.closeSection(false);
		this.interference.open(this.selected.size > 1);
		this.refresh();
	}

	private closeInterference(refresh = true): void {
		if (!this.interference.active) return;
		this.interference.close();
		this.lastStatus = '';
		if (refresh) this.refresh();
	}

	/** What the results depend on now: the parts as built and where the components stand. */
	private currentInterferenceKey(ids: readonly number[]): string {
		const occurrences = ids.flatMap(id => this.occurrence(id) ?? []);
		const keys = new Map([...this.partStates].map(([part, state]) => [part, state.key]));
		const poses = new Map(occurrences.map(entry => [entry.id, this.shownPose(entry.id) ?? entry.pose]));
		return interferenceKey(occurrences, poses, keys);
	}

	/** The bodies of the shown components, or of the selected ones among them. */
	private interferenceBodies(selected: boolean): InterferenceBodies | string {
		if (this.pending()) return 'Wait for the parts to build.';
		const ids = this.shown().map(entry => entry.id).filter(id => !selected || this.selected.has(id));
		if (ids.length < 2) return selected ? 'Select two or more components to check.' : 'Show two or more components to check.';
		const bodies: PlacedBody[] = [];
		let skipped = 0;
		for (const id of ids) {
			const occurrence = this.occurrence(id)!;
			const build = this.partStates.get(occurrence.part)?.build;
			const pose = this.shownPose(id) ?? occurrence.pose;
			for (const body of build?.bodies ?? []) {
				const record = build?.records?.get(body.id);
				if (!record || !body.mesh || body.kind === 'surface') {
					skipped++;
					continue;
				}
				bodies.push({ occurrence: id, body: body.id, record, positions: body.mesh.positions, pose });
			}
		}
		return { bodies, components: ids, key: this.currentInterferenceKey(ids), skipped };
	}

	// Motion links.

	/** Every degree of freedom a link can use: those of joints that are not suppressed. */
	private linkOptions(): { ref: DofRef; label: string }[] {
		const occurrences = this.occurrences;
		return (this.assembly?.joints ?? []).flatMap(joint => {
			if (joint.passive || jointSuppressed(joint, occurrences)) return [];
			const motions = jointDofs(joint.type, joint.axis);
			return motions.map(dof => ({ ref: { joint: joint.id, dof }, label: `${jointName(joint)} · ${dofLabel(dof)}` }));
		});
	}

	/** The gear the joint's moving component is made of, if any. */
	private jointGear(id: number) {
		const joint = this.assembly?.joints.find(entry => entry.id === id);
		const part = joint && this.occurrence(joint.child.occurrence)?.part;
		if (part === undefined) return;
		const { documents } = this.workspace;
		const project = part === documents.activePartId ? documents.project : documents.parts.find(entry => entry.id === part)?.project;
		return project && partGear(project);
	}

	private startLink(): void {
		if (!this.canStart('motionLink')) return;
		const options = this.linkOptions();
		this.finishRename(true);
		this.closeTool(false);
		this.stopAnimation(false, false);
		this.setMoving(false);
		this.closeMeasure(false);
		this.closeSection(false);
		const assembly = this.assembly!;
		const taken = new Set(assembly.motionLinks.map(link => dofRefKey(link.driven)));
		const driver = options[0].ref;
		const driven = options.find(option => option.ref.joint !== driver.joint && !taken.has(dofRefKey(option.ref)))?.ref
			?? options.find(option => dofRefKey(option.ref) !== dofRefKey(driver))!.ref;
		const index = Math.max(0, ...assembly.motionLinks.map(link => link.index)) + 1;
		this.linkTool = { draft: { id: assembly.nextId, index, driver, driven, ratio: 1, offset: 0 } };
		this.suggestRatio();
		this.keepPlace();
		this.lastStatus = '';
		this.refresh();
	}

	private editLink(id: number): void {
		const link = this.assembly?.motionLinks.find(entry => entry.id === id);
		if (!link || !this.available || this.blockedByExplode()) return;
		this.finishRename(true);
		this.closeTool(false);
		this.stopAnimation(false, false);
		this.setMoving(false);
		this.closeMeasure(false);
		this.closeSection(false);
		this.linkTool = { editing: id, draft: structuredClone(link) };
		this.lastStatus = '';
		this.refresh();
	}

	private closeLinkTool(refresh = true): void {
		if (!this.linkTool) return;
		this.linkTool = undefined;
		this.lastStatus = '';
		if (refresh) this.refresh();
		else this.scheduleRefresh();
	}

	/** Set the ratio from the gears' teeth when both joints move gears that mesh. */
	private suggestRatio(): void {
		const tool = this.linkTool;
		if (!tool) return;
		const { driver, driven } = tool.draft;
		const a = this.jointGear(driver.joint), b = this.jointGear(driven.joint);
		const ratio = a && b ? gearRatio({ gear: a, dof: driver.dof }, { gear: b, dof: driven.dof }) : undefined;
		tool.geared = ratio !== undefined;
		if (ratio !== undefined) tool.draft.ratio = ratio;
	}

	/** Choose the offset so that nothing moves when the link is made: it starts from where both motions stand. */
	private keepPlace(): void {
		const draft = this.linkTool?.draft;
		const assembly = this.assembly;
		if (!draft || !assembly) return;
		const others = { ...assembly, motionLinks: assembly.motionLinks.filter(link => link.id !== draft.id) };
		const values = solveAssembly({ ...others, joints: others.joints.map(joint => this.evaluated(joint)) }, { frame: origin => this.frameOf(origin), guess: savedValues(others.joints) }).values;
		const value = (ref: DofRef) => values.get(ref.joint)?.[ref.dof] ?? 0;
		draft.offset = value(draft.driven) - draft.ratio * value(draft.driver);
	}

	private applyLinkFields(picked: boolean): void {
		const tool = this.linkTool;
		if (!tool) return;
		const parse = (value: string): DofRef => {
			const [joint, dof] = value.split(':');
			return { joint: Number(joint), dof: dof as Dof };
		};
		tool.draft.driver = parse(this.linkDriver.value);
		tool.draft.driven = parse(this.linkDriven.value);
		if (picked) this.suggestRatio();
		else {
			const ratio = this.workspace.number(this.linkRatio);
			if (Number.isFinite(ratio) && ratio !== 0) tool.draft.ratio = Math.abs(ratio) * (this.linkReverse.checked ? -1 : 1);
			tool.geared = false;
		}
		this.keepPlace();
		this.updateView();
		this.updateInspector();
	}

	private linkProblem(tool: LinkTool): string | undefined {
		const links = this.assembly?.motionLinks ?? [];
		const { driver, driven } = tool.draft;
		if (dofRefKey(driver) === dofRefKey(driven)) return 'Choose two different motions.';
		if (!canLink(links, driver, driven, tool.editing)) {
			return links.some(link => link.id !== tool.editing && dofRefKey(link.driven) === dofRefKey(driven))
				? 'Another motion link already drives this motion.'
				: 'The links would drive each other in a circle.';
		}
	}

	private updateLinkForm(tool: LinkTool): void {
		const options = this.linkOptions();
		const keys = options.map(option => dofRefKey(option.ref));
		for (const select of [this.linkDriver, this.linkDriven]) {
			select.replaceChildren(...options.map((option, index) => new Option(option.label, keys[index])));
		}
		this.linkDriver.value = dofRefKey(tool.draft.driver);
		this.linkDriven.value = dofRefKey(tool.draft.driven);
		this.linkTitle.textContent = tool.editing !== undefined ? `Edit ${linkName(tool.draft)}` : 'Motion Link';
		if (document.activeElement !== this.linkRatio) this.linkRatio.value = String(round(Math.abs(tool.draft.ratio)));
		this.linkReverse.checked = tool.draft.ratio < 0;
		const problem = this.linkProblem(tool);
		const unit = (dof: Dof) => isRotation(dof) ? '°' : ' mm';
		this.linkStatus.textContent = problem ?? `${tool.geared ? 'From the gears\' teeth: ' : ''}${number.format(tool.draft.ratio)}${unit(tool.draft.driven.dof)} for each ${isRotation(tool.draft.driver.dof) ? 'degree' : 'millimetre'}.`;
		this.linkStatus.toggleAttribute('data-error', Boolean(problem));
		setBlocked(this.linkOk, this.workspace.documents.canEdit ? problem : waitFor.document);
		this.linkDelete.hidden = tool.editing === undefined;
		this.workspace.refreshFields();
	}

	private commitLink(): void {
		const tool = this.linkTool;
		if (!tool || !this.available || this.linkProblem(tool)) return;
		const draft = tool.draft;
		this.linkTool = undefined;
		this.edit(assembly => {
			const index = assembly.motionLinks.findIndex(link => link.id === draft.id);
			if (index >= 0) {
				assembly.motionLinks[index] = draft;
				return;
			}
			draft.id = assembly.nextId++;
			assembly.motionLinks.push(draft);
		});
		this.lastStatus = '';
		this.refresh();
		if (tool.editing === undefined) this.workspace.show(`${linkName(draft)}: drag or animate the first motion to move the second.`);
	}

	private deleteLink(id: number): void {
		if (!this.available) return;
		this.edit(assembly => {
			assembly.motionLinks = assembly.motionLinks.filter(link => link.id !== id);
		});
	}

	private openLinkMenu(id: number, x: number, y: number, row: HTMLElement): void {
		const blocked = this.editBlocked;
		this.workspace.menu.open({
			x, y, label: 'Motion Link', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				{ kind: 'action', id: 'edit-link', label: 'Edit Motion Link', icon: mircadIcons.edit, blocked: blocked ?? (this.exploded && explodedReason), onSelect: () => this.editLink(id) },
				{ kind: 'separator' },
				{ kind: 'action', id: 'delete', label: 'Delete', icon: mircadIcons.remove, tone: 'danger', blocked, onSelect: () => {
					if (this.linkTool?.editing === id) this.closeLinkTool(false);
					this.deleteLink(id);
				} },
			],
		});
	}

	private openJointMenu(id: number, x: number, y: number, row: HTMLElement): void {
		const joint = this.assembly?.joints.find(entry => entry.id === id);
		if (!joint) return;
		const blocked = this.editBlocked;
		this.workspace.menu.open({
			x, y, label: 'Joint', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				{ kind: 'action', id: 'edit-joint', label: 'Edit Joint', icon: mircadIcons.edit, blocked: blocked ?? (this.exploded && explodedReason), onSelect: () => this.editJoint(id) },
				{ kind: 'action', id: 'suppress', label: joint.suppressed ? 'Unsuppress' : 'Suppress', icon: joint.suppressed ? mircadIcons.eye : mircadIcons.eyeOff, blocked, onSelect: () => this.setSuppressed(id, !joint.suppressed) },
				{ kind: 'separator' },
				{ kind: 'action', id: 'delete', label: 'Delete', icon: mircadIcons.remove, tone: 'danger', blocked, onSelect: () => {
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
				{ kind: 'action', id: 'delete', label: 'Delete', icon: mircadIcons.remove, tone: 'danger', blocked: this.editBlocked, onSelect: () => this.deleteGroup(id) },
			],
		});
	}

	private keydown(event: KeyboardEvent): void {
		const { documents } = this.workspace;
		if (!this.active || event.defaultPrevented || this.workspace.confirmDialog.open || this.workspace.modalOpen() || this.workspace.menu.isOpen || documents.isSaving) return;
		if (handleToolKey(event, 'assembly')) return;
		if (event.target instanceof Element && event.target.closest('input, select, textarea, [contenteditable]')) return;
		if (!event.ctrlKey && !event.metaKey && !event.altKey && this.treeKeydown(event)) {
			event.preventDefault();
			return;
		}
		if (event.ctrlKey || event.metaKey) {
			if (event.code === 'KeyZ' || (event.ctrlKey && event.code === 'KeyY')) {
				event.preventDefault();
				this.stopAnimation(false, false);
				this.closeLinkTool(false);
				this.closeTool(false);
				this.workspace.restoreHistory(event.shiftKey || event.code === 'KeyY' ? 'redo' : 'undo');
			}
			return;
		}
		if (event.altKey || event.repeat) return;
		const ids = [...this.selected];
		switch (event.key) {
			case 'Escape':
				if (this.animation) this.stopAnimation(false);
				else if (this.linkTool) this.closeLinkTool();
				else if (this.measureTool.active && !this.tool) this.closeMeasure();
				else if (this.sectionTool.assemblyActive && !this.tool) this.closeSection();
				else if (this.interference.active && !this.tool) this.closeInterference();
				else if (this.bomOpen && !this.tool && !this.linkTool) this.closeBom();
				else if (this.tool) this.closeTool();
				else if (this.moving) this.setMoving(false);
				else this.select(undefined, 'replace');
				break;
			case 'Delete':
			case 'Backspace': {
				const editing = this.tool?.editing;
				const link = this.linkTool?.editing;
				const part = this.focusedPart();
				if (link !== undefined) {
					this.closeLinkTool(false);
					this.deleteLink(link);
				} else if (this.linkTool) return;
				else if (editing !== undefined) {
					this.closeTool(false);
					this.deleteJoint(editing);
				} else if (this.tool) return;
				else if (part !== undefined) void this.deletePart(part);
				else if (this.selectedGroup !== undefined) this.deleteGroup(this.selectedGroup);
				else if (this.selectedStep !== undefined) this.deleteSteps([this.selectedStep]);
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
				if (event.code === 'KeyA') this.tool?.kind === 'align' ? this.closeTool() : this.startJoint('align');
				else if (event.code === 'KeyM') this.setMoving(!this.moving);
				else if (event.code === 'KeyI') this.interference.active ? this.closeInterference() : this.openInterference();
				else if (event.code === 'KeyE') this.setExploded(!this.exploded);
				else if (event.code === 'KeyB') this.bomOpen ? this.closeBom() : this.openBom();
				else if (event.code === 'KeyG') this.toggleGround();
				else if (event.code === 'KeyH') this.toggleSelectionHidden();
				else if (event.code === 'KeyZ') this.workspace.fit();
				else return;
		}
		event.preventDefault();
	}
}
