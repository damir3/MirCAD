import { needsWebGL, setBlocked, waitFor } from './blocked';
import { constructionModes } from './construction';
import { bodyIdsBefore, isFlatPatternBody, isSurfaceBody, openUnfolds } from './project';
import type { WorkspaceBindings } from './workspaceBindings';

/*
 * When a toolbar button is enabled, in Model and in Assembly alike:
 *
 * 1. Nothing starts before the editor is ready or while a document opens.
 * 2. A tool waits only while the document surely lacks what it works on. Hidden or unselected
 *    geometry does not count: the tool opens and asks to pick.
 * 3. A model that is still building counts as what it will be: the tools wait for it themselves.
 * 4. The button of the open tool stays enabled, so that it can be closed.
 * 5. A disabled button says why in its title, also while it only has to wait.
 * 6. Tools that work on material need solids: they start without surfaces and refuse them. Those that
 *    work on surfaces alone refuse solids.
 * 7. A flat pattern is not material. It can be looked at, measured, drawn after and removed, not changed.
 *
 * The button, its shortcut and the tool itself all ask here. To add a tool, add its needs below.
 */

/** How many of each there must be; any one of them is enough. */
type Need<Item extends string> = Partial<Record<Item, number>>;
type Contents<Item extends string> = Readonly<Record<Item, number>>;

type ModelItem = 'bodies' | 'solidBodies' | 'surfaces' | 'builtBodies' | 'sketches' | 'construction' | 'constructionPoints' | 'splines' | 'references' | 'unfolded' | 'flatPatterns';
type AssemblyItem = 'components' | 'solids' | 'motions' | 'selected';

/** What the active part has before the timeline marker. */
export interface ModelContents extends Contents<ModelItem> {
	/** The last build stopped at an operation. No tool can work on its bodies; `builtBodies` still counts them. */
	failed: boolean;
}

/** What the assembly has. Suppressed components do not count; `solids` are the components with a body. */
export interface AssemblyContents extends Contents<AssemblyItem> {
	exploded: boolean;
}

export type ModelTool = Exclude<WorkspaceBindings['tool'], 'select'> | 'pipe' | 'baseFlange' | 'bom';

/** What a tool needs to start: every entry of its list. */
const modelNeeds: Record<ModelTool, readonly Need<ModelItem>[]> = {
	// These can start from the origin.
	sketch: [],
	primitive: [],
	construct: [],
	// Profiles and paths come from sketches or from faces and edges.
	extrude: [{ sketches: 1, bodies: 1 }],
	revolve: [{ sketches: 1, bodies: 1 }],
	sweep: [{ sketches: 1, bodies: 1 }],
	pipe: [{ sketches: 1, bodies: 1, splines: 1 }],
	baseFlange: [{ sketches: 1, bodies: 1 }],
	contourFlange: [{ sketches: 1 }],
	flange: [{ solidBodies: 1 }],
	hem: [{ solidBodies: 1 }],
	tabSlot: [{ solidBodies: 1 }],
	crossSlot: [{ solidBodies: 2 }],
	bend: [{ sketches: 1 }, { solidBodies: 1 }],
	unfold: [{ solidBodies: 1 }],
	refold: [{ unfolded: 1 }],
	flatPattern: [{ solidBodies: 1 }],
	nest: [{ flatPatterns: 1 }],
	sheetRule: [],
	// A surface needs only curves, not a closed profile.
	surfaceExtrude: [{ sketches: 1 }],
	surfaceRevolve: [{ sketches: 1, bodies: 1, splines: 1 }],
	// A spline as the profile needs a path too: a sketch, an edge or another spline.
	surfaceSweep: [{ sketches: 1, bodies: 1, splines: 1 }, { sketches: 1, bodies: 1, splines: 2 }],
	surfaceLoft: [{ sketches: 1, bodies: 1, splines: 2 }],
	ruled: [{ sketches: 1, bodies: 1, splines: 1 }],
	patch: [{ sketches: 1, bodies: 1, splines: 1 }],
	stitch: [{ surfaces: 2 }],
	unstitch: [{ bodies: 1 }],
	reverseNormal: [{ surfaces: 1 }],
	thicken: [{ bodies: 1 }],
	// Construction planes can enclose a space without a body.
	boundaryFill: [{ bodies: 1, construction: 1 }],
	offsetSurface: [{ bodies: 1 }],
	// A plane or a sketch curve can trim a surface too.
	trim: [{ surfaces: 1 }],
	extend: [{ surfaces: 1 }],
	untrim: [{ surfaces: 1 }],
	// Profiles next to each other cannot share a plane, so one sketch is not enough.
	loft: [{ sketches: 2, bodies: 1 }],
	hole: [{ solidBodies: 1 }],
	cellGrid: [{ solidBodies: 1 }],
	emboss: [{ solidBodies: 1 }, { sketches: 1 }],
	thread: [{ solidBodies: 1 }],
	circularPattern: [{ bodies: 1, construction: 1 }],
	pattern: [{ bodies: 1, construction: 1 }],
	pathPattern: [{ bodies: 1, construction: 1 }, { sketches: 1, bodies: 1, splines: 1 }],
	mirror: [{ bodies: 1, construction: 1 }],
	fillet: [{ bodies: 1 }],
	chamfer: [{ bodies: 1 }],
	pull: [{ solidBodies: 1 }],
	draft: [{ solidBodies: 1 }],
	shell: [{ solidBodies: 1 }],
	combine: [{ solidBodies: 2 }],
	splitBody: [{ bodies: 1 }],
	move: [{ bodies: 1 }],
	align: [{ bodies: 1 }],
	scale: [{ bodies: 1 }],
	remove: [{ bodies: 1 }],
	section: [{ builtBodies: 1 }],
	measure: [{ bodies: 1, constructionPoints: 1 }],
	interference: [{ solidBodies: 2 }],
	analysis: [{ bodies: 1 }],
	compare: [{ references: 1 }, { bodies: 1 }],
	bom: [{ bodies: 1 }],
	// Opens from the panel of a selected reference.
	reference: [],
};

interface AssemblyRule {
	needs: readonly Need<AssemblyItem>[];
	/** Changes the document, so it waits while that cannot be edited. */
	edits?: boolean;
	/** Works on assembled positions, so it waits while the assembly is exploded. */
	assembled?: boolean;
}

const assemblyRules = {
	insert: { needs: [], edits: true },
	insertFile: { needs: [], edits: true },
	newPart: { needs: [], edits: true },
	move: { needs: [{ components: 1 }], edits: true },
	// One component is enough: it can go to the assembly's origin.
	align: { needs: [{ components: 1 }], edits: true, assembled: true },
	joint: { needs: [{ components: 2 }], edits: true, assembled: true },
	asBuilt: { needs: [{ components: 2 }], edits: true, assembled: true },
	// These two act on the selection at once, with nothing to pick later.
	ground: { needs: [{ selected: 1 }], edits: true },
	rigidGroup: { needs: [{ selected: 2 }], edits: true, assembled: true },
	motionLink: { needs: [{ motions: 2 }], edits: true, assembled: true },
	explode: { needs: [{ components: 1 }] },
	autoExplode: { needs: [{ components: 2 }], edits: true },
	section: { needs: [{ solids: 1 }] },
	measure: { needs: [{ solids: 1 }] },
	interference: { needs: [{ solids: 2 }], assembled: true },
	bom: { needs: [{ components: 1 }] },
} satisfies Record<string, AssemblyRule>;

export type AssemblyTool = keyof typeof assemblyRules;

/** Why joints, motion and interference wait while the assembly is exploded. */
export const explodedReason = 'The assembly is exploded: collapse it (E) to work with joints, motion and interference.';
const failedReason = 'An operation failed. Fix or suppress it first.';

/** One of an item, and two of it. */
const itemNames: Record<ModelItem | AssemblyItem, readonly [string, string]> = {
	bodies: ['a body', 'two bodies'],
	builtBodies: ['a body', 'two bodies'],
	solidBodies: ['a solid', 'two solids'],
	surfaces: ['a surface', 'two surfaces'],
	sketches: ['a sketch', 'two sketches'],
	construction: ['construction geometry', 'two construction items'],
	constructionPoints: ['a construction point', 'two construction points'],
	splines: ['a spline', 'two splines'],
	unfolded: ['a sheet laid flat with Unfold', 'two sheets laid flat with Unfold'],
	flatPatterns: ['a flat pattern', 'two flat patterns'],
	references: ['a mesh from an STL or 3MF file', 'two meshes'],
	components: ['a component', 'two components'],
	solids: ['a component with a body', 'two components with bodies'],
	motions: ['a joint motion', 'two joint motions'],
	selected: ['a selected component', 'two selected components'],
};

function firstUnmet<Item extends string>(needs: readonly Need<Item>[], contents: Contents<Item>): Need<Item> | undefined {
	return needs.find(need => !(Object.entries(need) as [Item, number][]).some(([item, count]) => contents[item] >= count));
}

function needReason(need: Need<ModelItem | AssemblyItem>): string {
	const names = (Object.entries(need) as [ModelItem | AssemblyItem, number][]).map(([item, count]) => itemNames[item][count > 1 ? 1 : 0]);
	// A flat pattern looks like an unfolded sheet, but there is nothing to bend back in it.
	return `Needs ${[names.slice(0, -1).join(', '), names[names.length - 1]].filter(Boolean).join(' or ')}.${need.unfolded ? ' A flat pattern stays flat.' : ''}`;
}

/** Whether a tool works on material, and so refuses surfaces. */
export function takesSolidsOnly(tool: WorkspaceBindings['tool']): boolean {
	return tool !== 'select' && modelNeeds[tool].some(need => need.solidBodies);
}

/** Whether a tool works on whole surfaces, and so refuses solids. Trim takes them too, as the tool that cuts. */
export function takesSurfacesOnly(tool: WorkspaceBindings['tool']): boolean {
	return tool !== 'select' && tool !== 'trim' && modelNeeds[tool].some(need => need.surfaces);
}

/** The tools that leave the bodies picked for them as they are, or remove them whole. */
const flatPatternTools: ReadonlySet<WorkspaceBindings['tool']> = new Set([
	'select', 'sketch', 'construct', 'primitive', 'extrude', 'revolve', 'loft', 'sweep', 'ruled', 'patch', 'surfaceLoft', 'surfaceSweep',
	'section', 'measure', 'analysis', 'compare', 'remove',
]);
export const flatPatternRefusal = 'This is a flat pattern. Change the part that it is made from.';

/** Why a tool cannot start on what the part has, or undefined when it can. */
export function modelToolBlock(tool: ModelTool, contents: ModelContents): string | undefined {
	const need = firstUnmet(modelNeeds[tool], contents);
	return need && (contents.failed && (need.bodies || need.solidBodies || need.surfaces || need.unfolded || need.flatPatterns) ? failedReason : needReason(need));
}

/** Why a tool cannot start on what the assembly has, or undefined when it can. */
export function assemblyToolBlock(tool: AssemblyTool, contents: AssemblyContents): string | undefined {
	const rule: AssemblyRule = assemblyRules[tool];
	if (rule.assembled && contents.exploded) return explodedReason;
	const need = firstUnmet(rule.needs, contents);
	return need && needReason(need);
}

/** Whether an Assembly tool changes the document. */
export function assemblyToolEdits(tool: AssemblyTool): boolean {
	const rule: AssemblyRule = assemblyRules[tool];
	return rule.edits === true;
}

export interface ToolButtonState {
	/** Whether tools can start at all now. */
	ready: boolean;
	/** The tool is open. */
	active: boolean;
	/** Why the tool cannot start. */
	blocked?: string;
}

/** Enable or disable a toolbar button. The reason goes below its name in the title. */
export function setToolButton(button: Pick<HTMLButtonElement, 'disabled' | 'title'>, { ready, active, blocked }: ToolButtonState): void {
	const reason = !ready ? waitFor.document : active ? undefined : blocked;
	setBlocked(button, reason, button.title.split('\n')[0]);
}

/** The reason `setToolButton` disabled a button for, if there is one. */
export function toolButtonReason(button: Pick<HTMLButtonElement, 'disabled' | 'title'>): string | undefined {
	return button.disabled ? button.title.split('\n')[1] : undefined;
}

type Workspace = Pick<WorkspaceBindings, 'documents' | 'modelBuild' | 'show' | 'sketchSession' | 'timeline' | 'tool' | 'view'>;

/** Which tools of the Model workspace can start on the active part. */
export class ModelTools {
	constructor(private readonly workspace: Workspace) {}

	/** Whether tools can start at all now. */
	get ready(): boolean {
		return this.workspace.sketchSession.isReady && !this.workspace.documents.isOpening;
	}

	/** The part's bodies: those built, or while the model builds, those the timeline will give. */
	private bodies(): { all: number; solid: number; surfaces: number; flat: number } {
		const { documents, modelBuild, timeline } = this.workspace;
		const current = modelBuild.solidRevision === modelBuild.revision && modelBuild.preparedSequence === modelBuild.buildSequence;
		if (current) {
			const surfaces = modelBuild.bodies.filter(body => body.kind === 'surface').length;
			const flat = modelBuild.bodies.filter(body => body.flat).length;
			return { all: modelBuild.bodies.length, solid: modelBuild.bodies.length - surfaces - flat, surfaces, flat };
		}
		const ids = bodyIdsBefore(documents.project, timeline.timelineActiveCount(), modelBuild.splitBodiesByFeature);
		const surfaces = ids.filter(id => isSurfaceBody(documents.project, id, timeline.timelineActiveCount(), modelBuild.bodies)).length;
		const flat = ids.filter(id => isFlatPatternBody(documents.project, id)).length;
		return { all: ids.length, solid: ids.length - surfaces - flat, surfaces, flat };
	}

	contents(): ModelContents {
		const { documents, modelBuild, timeline } = this.workspace;
		const entries = timeline.entries().slice(0, timeline.timelineSlotCount());
		const count = (kind: 'sketch' | 'construction') => entries.filter(entry => entry.kind === kind).length;
		const active = new Set(entries.map(entry => entry.id));
		const { failed } = modelBuild;
		const { all: bodies, solid: solidBodies, surfaces, flat: flatPatterns } = failed ? { all: 0, solid: 0, surfaces: 0, flat: 0 } : this.bodies();
		return {
			failed, bodies, solidBodies, surfaces, flatPatterns, builtBodies: failed ? modelBuild.bodies.length : bodies,
			sketches: count('sketch'), construction: count('construction'),
			constructionPoints: documents.project.construction.filter(item => active.has(item.id) && constructionModes[item.mode].kind === 'point').length,
			splines: documents.project.construction.filter(item => active.has(item.id) && constructionModes[item.mode].kind === 'curve').length,
			unfolded: failed ? 0 : openUnfolds(documents.project, timeline.timelineActiveCount()).length,
			references: documents.project.references?.length ?? 0,
		};
	}

	/** Why a tool cannot start, or undefined when it can. Pass `contents` to ask about many tools. */
	blocked(tool: ModelTool, contents = this.contents()): string | undefined {
		// Without the 3D view there is nothing to pick from. A sketch can be drawn all the same.
		if (!this.workspace.view && tool !== 'sketch' && tool !== 'bom') return needsWebGL;
		return modelToolBlock(tool, contents);
	}

	/** Whether the open tool cannot take a body, or its faces alone, because of what it is: a surface, a solid or a flat pattern. Says why. */
	refuses(body: number, faces = false): boolean {
		const { modelBuild, show, tool } = this.workspace;
		const { kind, flat } = modelBuild.bodies.find(entry => entry.id === body) ?? {};
		if (flat && !flatPatternTools.has(tool)) {
			show(flatPatternRefusal, true);
			return true;
		}
		if (kind === 'solid' && takesSurfacesOnly(tool)) {
			show('This tool works on surfaces. Select a surface.', true);
			return true;
		}
		const solidsOnly = takesSolidsOnly(tool);
		if (kind !== 'surface' || (!solidsOnly && !faces)) return false;
		show(solidsOnly ? 'This tool works on solids. Select a solid.' : 'This tool changes faces of solids. Select a face of a solid.', true);
		return true;
	}

	/** Whether a tool can open: to edit a saved item, or to start on what the part has. */
	canOpen(tool: ModelTool, editing = false): boolean {
		return this.ready && (editing || this.blocked(tool) === undefined);
	}
}
