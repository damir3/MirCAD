import { Box3, Vector3, type Matrix4 } from 'three';
import { poseMatrix } from '../assembly';
import { partBodyMaterials } from '../bodySources';
import { fromBase64 } from './base64';
import { editAssembly, tryPositions } from './assemblyEdit';
import { bomReport } from './bomReport';
import { editCam, type CamHost } from './camEdit';
import { chosenProgram, chosenSetup, exportProgram, momentPlace, onPart, programReport } from './camProgram';
import type { CamTool } from '../cam/camTool';
import { camReport } from './camReport';
import { CamWork, type MadeSetup } from './camWork';
import { leastTolerance } from '../cam/simEvents';
import type { CamSetup } from '../cam/camData';
import { programPrecautions, programRisk } from '../cam/programRisk';
import type { Point3 } from '../modelProtocol';
import { checkInterference, checkSeams, type CheckHost, type CheckSource } from './check';
import { checkVersion, editDocument } from './documentEdit';
import { documentReport, type DocumentSource, type PartSource } from './documentReport';
import { splineReports } from './constructionGeometry';
import { exportModel, newDocument, openFile, saveCopy, type FileHost } from './fileCommands';
import { findGeometry, referenceBounds } from './geometryQuery';
import { MeshReader } from './meshReader';
import { PartDraft } from './partDraft';
import { bodyChanges, draftContext, editPart, sizedBodies } from './partEdit';
import { referenceReport, sectionReport, surfacesReport } from './referenceQuery';
import { referenceAccuracy } from '../meshRecognition';
import { isMeshFile } from '../meshImport';
import { sheetRuleKeys } from './sheetReport';
import { describeOperations } from './operationGuide';
import { measureTargets, type MeasureSource } from './measureReport';
import { tryMotion } from './motion';
import { directionOf, layerChanges, viewDirections, viewReport, type ViewHost } from './viewEdit';
import {
	AgentError, camOperationKinds, camToolKinds, documentSections, dofNames, edgeTypes, exportFormats, faceTypes, fileUnits, fileUses, meshSurfaceTypes, itemKinds, jointAxisNames, jointTypeNames, programUnits, screenshotViews, sectionPlanes, shownWorkspaces, simulationColors, usualSections, viewLayers, viewWorkspaces,
	type AgentCommandName, type AgentCommands, type AssemblyEdit, type CamEdit, type CheckRequest, type DocumentEdit, type DocumentQuery, type ExportRequest, type FileToOpen, type GeometryQuery, type GeometryRef, type HistoryRequest, type InterferenceCheck, type JointPosition, type MeasureTargetRef, type MotionRequest, type MotionWatch,
	type PartEdit, type PartOperation, type ProgramMoment, type ProgramRequest, type ReferenceQuery, type SimulationPicture, type SimulationRequest,
	type Screenshot, type ScreenshotOptions, type SeamCheck, type SectionCut, type LayerItems, type ShownWorkspace, type Triple, type ViewChange, type ViewLayer, type ZoomPlace,
} from './protocol';

/** What the commands need of the application. It keeps them free of the page, so that tests can run them. */
export interface AutomationHost extends FileHost, CheckHost, ViewHost, CamHost {
	/** Opens a workspace, and waits until what it shows is built. Throws if it cannot. */
	showWorkspace(workspace: ShownWorkspace): Promise<void>;
	/** Resolves once the meshes that are to show are in the 3D view. */
	whenShown(): Promise<void>;
	/** Undefined when there is no 3D view to draw. `place` is the box to frame when the options have a zoom, and `direction` takes the place of that of the view. */
	screenshot(options: ScreenshotOptions, place?: Box3, direction?: Point3): Screenshot | undefined;
	/** The setup that Manufacture shows, or would show. */
	shownSetup(): number | undefined;
	/** Selects a setup, or one of its operations, in Manufacture, and waits until its toolpaths show. */
	showSetup(setup: number | undefined, operation: number | undefined): Promise<void>;
	/** Opens the simulation of a setup at a place among the moves of its program. False when there is no 3D view. */
	showProgram(setup: number, place: number, shows: { tolerance: number; colors: NonNullable<SimulationPicture['colors']>; tool: boolean }, program?: number): Promise<boolean>;
	/** Why the document cannot be read now. */
	unreadable(): string | undefined;
	/** The next step to undo or redo, with its label if an agent made it. */
	historyStep(direction: HistoryRequest['direction']): { label?: string } | undefined;
	/** Undoes or redoes a step, and waits for the build. False if it could not begin. */
	restore(direction: HistoryRequest['direction']): Promise<boolean>;
}

type Handlers = { [Name in AgentCommandName]: (params: unknown, signal?: AbortSignal) => AgentCommands[Name]['result'] | Promise<AgentCommands[Name]['result']> };

/** Longer than most builds take, and shorter than the server waits for an answer. */
const buildTimeout = 25_000;
/** An edit is built twice, and the server waits longer for it. */
const editTimeout = 120_000;
/** What a zoom to a point shows, in mm. */
const pointSurroundings = 20;
/** How much of what is around it a zoom to a face or an edge shows, of its own size on each side. */
const placeMargin = 0.25;
const maxOperations = 200;
const labelLimit = 100;
/** A reference to what an operation before made in the same edit. */
const itemName = /^\$[A-Za-z_]\w*$/;

const invalid = (message: string) => new AgentError('invalid_request', message);
const fields = <T>(params: unknown) => (params && typeof params === 'object' ? params : {}) as Partial<T>;

function ids(value: unknown, name: string): number[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || !value.every(Number.isInteger)) throw invalid(`${name} is a list of ids.`);
	return value as number[];
}

function id(value: unknown, name: string): number | undefined {
	if (value !== undefined && !Number.isInteger(value)) throw invalid(`${name} is an id.`);
	return value as number | undefined;
}

function triple(value: unknown, name: string): Triple | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite)) throw invalid(`${name} is three numbers.`);
	return value as Triple;
}

function sectionCut(value: unknown): SectionCut | undefined {
	if (value === undefined) return undefined;
	const { plane, offset = 0, flip = false } = fields<SectionCut>(value);
	if (!plane || !sectionPlanes.includes(plane)) throw invalid('The section plane is XY, XZ or YZ.');
	if (!Number.isFinite(offset) || typeof flip !== 'boolean') throw invalid('The section offset is a number, and flip is true or false.');
	return { plane, offset, flip };
}

function zoomPlace(value: unknown): ZoomPlace | undefined {
	if (value === undefined) return undefined;
	const { at, size } = fields<ZoomPlace>(value);
	if (size !== undefined && !(Number.isFinite(size) && size > 0)) throw invalid('The size of a zoom is a number of mm over 0.');
	return { at: Array.isArray(at) ? triple(at, 'at')! : geometryRef(at, 'at'), ...(size === undefined ? {} : { size }) };
}

function screenshotOptions(params: unknown): ScreenshotOptions {
	const { workspace, view = 'current', fit = false, maxSize = 1024, only, hide, frame, zoom, section, sketches, references, setup, operation } = fields<ScreenshotOptions>(params);
	if (workspace !== undefined && !shownWorkspaces.includes(workspace)) throw invalid(`workspace is one of: ${shownWorkspaces.join(', ')}.`);
	if ((setup !== undefined || operation !== undefined) && workspace !== 'manufacture') throw invalid('setup and operation are for workspace "manufacture".');
	if (!screenshotViews.includes(view)) throw invalid(`There is no view "${String(view)}".`);
	if (typeof fit !== 'boolean') throw invalid('fit is true or false.');
	if (sketches !== undefined && typeof sketches !== 'boolean') throw invalid('sketches is true or false.');
	if (references !== undefined && typeof references !== 'boolean') throw invalid('references is true or false.');
	if (!Number.isInteger(maxSize) || maxSize < 64 || maxSize > 2048) throw invalid('maxSize is a whole number from 64 to 2048.');
	const lists = { only: ids(only, 'only'), hide: ids(hide, 'hide'), frame: ids(frame, 'frame') };
	const cut = sectionCut(section);
	const place = zoomPlace(zoom);
	if (place && (frame || fit)) throw invalid('Give one of zoom, frame and fit.');
	if (workspace === 'manufacture' && (only || hide || frame || cut)) throw invalid('Manufacture shows a setup as it is: only, hide, frame and section are for the other workspaces. Take a closer picture with zoom.');
	return {
		...(workspace ? { workspace } : {}), view, fit, maxSize,
		...Object.fromEntries(Object.entries(lists).filter(([, list]) => list)),
		...(place ? { zoom: place } : {}), ...(cut ? { section: cut } : {}), ...(sketches === undefined ? {} : { sketches }), ...(references === undefined ? {} : { references }),
		...(setup === undefined ? {} : { setup: id(setup, 'setup') }), ...(operation === undefined ? {} : { operation: id(operation, 'operation') }),
	};
}

function layerItems(value: unknown, name: string): LayerItems | undefined {
	if (value === undefined) return undefined;
	const layers = Object.entries(fields<Record<string, unknown>>(value)).filter(([, items]) => items !== undefined);
	if (!layers.length || !layers.every(([layer]) => viewLayers.includes(layer as ViewLayer))) throw invalid(`${name} has some of: ${viewLayers.join(', ')}. Components of the assembly are hidden with edit_component.`);
	return Object.fromEntries(layers.map(([layer, items]) => [layer, items === 'all' ? items : ids(items, `${name}.${layer}`)!]));
}

function viewChange(params: unknown): ViewChange {
	const { workspace, view, fit = false, frame, show, hide } = fields<ViewChange>(params);
	if (workspace !== undefined && !viewWorkspaces.includes(workspace)) throw invalid(`workspace is one of: ${viewWorkspaces.join(', ')}.`);
	if (typeof view === 'string' ? !Object.hasOwn(viewDirections, view) : view !== undefined && !triple(view, 'view')!.some(value => value !== 0)) {
		throw invalid(`view is one of: ${Object.keys(viewDirections).join(', ')}; or three numbers, not all 0, that point from the model to the viewer.`);
	}
	if (typeof fit !== 'boolean') throw invalid('fit is true or false.');
	const change = { workspace, view, fit, frame: ids(frame, 'frame'), show: layerItems(show, 'show'), hide: layerItems(hide, 'hide') };
	for (const layer of viewLayers) {
		const [shown, hidden] = [change.show?.[layer], change.hide?.[layer]];
		if (shown === undefined || hidden === undefined) continue;
		if (shown === 'all' ? hidden === 'all' : hidden !== 'all' && shown.some(id => hidden.includes(id))) throw invalid(`The same ${layer} are to be shown and to be hidden.`);
	}
	return change;
}

function documentQuery(params: unknown): DocumentQuery {
	const { part, include, items } = fields<DocumentQuery>(params);
	if (include !== undefined && !(Array.isArray(include) && include.every(name => documentSections.includes(name)))) {
		throw invalid(`include lists some of: ${documentSections.join(', ')}.`);
	}
	return { part: id(part, 'part'), include, items: ids(items, 'items') };
}

function geometryRef(value: unknown, name: string): GeometryRef {
	const ref = fields<GeometryRef>(value);
	id(ref.part, 'part');
	id(ref.component, 'component');
	id(ref.index, 'index');
	if (!Number.isInteger(ref.body)) throw invalid(`${name} needs a body.`);
	if (ref.part !== undefined && ref.component !== undefined) throw invalid(`${name} is in a part or on a component, not both.`);
	if (ref.face !== undefined && ref.edge !== undefined) throw invalid(`${name} is a face or an edge, not both.`);
	const face = (key: unknown) => {
		const { feature, role } = fields<{ feature: number; role: string }>(key);
		return Number.isInteger(feature) && typeof role === 'string';
	};
	if (ref.face && !face(ref.face)) throw invalid(`${name} has a face that find_geometry did not give.`);
	if (ref.edge) {
		const { faces, face: owner, border, feature, signature, index } = fields<{ faces: unknown[]; face: unknown; border: string; feature: number; signature: string; index: number }>(ref.edge);
		const known = Array.isArray(faces) ? faces.length === 2 && faces.every(face)
			: owner !== undefined ? face(owner) && typeof border === 'string'
				: Number.isInteger(feature) && typeof signature === 'string' && Number.isInteger(index);
		if (!known) throw invalid(`${name} has an edge that find_geometry did not give.`);
	}
	return ref as GeometryRef;
}

function geometryQuery(params: unknown): GeometryQuery {
	const query = fields<GeometryQuery>(params);
	const { kind, type, radius, side, limit = 20 } = query;
	if (kind !== 'face' && kind !== 'edge') throw invalid('kind is face or edge.');
	const types: readonly string[] = kind === 'face' ? faceTypes : edgeTypes;
	if (type !== undefined && !types.includes(type)) throw invalid(`The type of ${kind === 'face' ? 'a face' : 'an edge'} is one of: ${types.join(', ')}.`);
	if (side !== undefined && side !== 'inside' && side !== 'outside') throw invalid('side is inside or outside.');
	if (radius !== undefined && !(Number.isFinite(radius?.min) && Number.isFinite(radius?.max) && radius.min <= radius.max)) throw invalid('radius has a min and a max.');
	if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid('limit is a whole number from 1 to 200.');
	if (kind === 'edge' && (query.normal || side)) throw invalid('normal and side are for faces. For edges, use parallelTo.');
	if (kind === 'face' && query.face) throw invalid('face is for edges.');
	if (query.part !== undefined && query.component !== undefined) throw invalid('Give a part or a component, not both.');
	return {
		kind, type, radius, side, limit,
		part: id(query.part, 'part'), component: id(query.component, 'component'), body: id(query.body, 'body'), feature: id(query.feature, 'feature'),
		normal: triple(query.normal, 'normal'), parallelTo: triple(query.parallelTo, 'parallelTo'), near: triple(query.near, 'near'),
		...(query.face ? { face: geometryRef(query.face, 'face') } : {}),
	};
}

function referenceQuery(params: unknown): ReferenceQuery {
	const { kind, reference: item, part, ...query } = fields<Record<string, unknown>>(params);
	const known = { surfaces: ['type', 'normal', 'parallelTo', 'radius', 'side', 'near', 'limit'], section: ['plane'] };
	if (kind !== 'surfaces' && kind !== 'section') throw invalid('kind is surfaces or section.');
	if (!Number.isInteger(item)) throw invalid('reference is the id of one. get_document lists them.');
	const other = Object.entries(query).find(([key, value]) => value !== undefined && !known[kind].includes(key));
	if (other) throw invalid(`Reading ${kind === 'section' ? 'a section' : 'surfaces'} has no "${other[0]}". It has: ${known[kind].join(', ')}.`);
	const of = { reference: item as number, part: id(part, 'part') };
	if (kind === 'section') {
		const { plane } = query;
		if (typeof plane !== 'string' && !(plane && typeof plane === 'object')) throw invalid('A section needs a plane, as add_sketch takes it, or that of a sketch: { "sketch": id }.');
		return { ...of, kind, plane: plane as Extract<ReferenceQuery, { kind: 'section' }>['plane'] };
	}
	const { type, radius, side, limit = 20 } = query as Partial<Extract<ReferenceQuery, { kind: 'surfaces' }>>;
	if (type !== undefined && !meshSurfaceTypes.includes(type)) throw invalid(`The type of a surface is one of: ${meshSurfaceTypes.join(', ')}.`);
	if (side !== undefined && side !== 'inside' && side !== 'outside') throw invalid('side is inside or outside.');
	if (radius !== undefined && !(Number.isFinite(radius?.min) && Number.isFinite(radius?.max) && radius.min <= radius.max)) throw invalid('radius has a min and a max.');
	if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid('limit is a whole number from 1 to 200.');
	return { ...of, kind, type, radius, side, limit, normal: triple(query.normal, 'normal'), parallelTo: triple(query.parallelTo, 'parallelTo'), near: triple(query.near, 'near') };
}

function measureParams(params: unknown): MeasureTargetRef[] {
	const { targets } = fields<{ targets: unknown[] }>(params);
	if (!Array.isArray(targets) || targets.length < 1 || targets.length > 2) throw invalid('Measure takes one or two targets.');
	const read = targets.map((value, index): MeasureTargetRef => {
		const target = fields<{ point: unknown; end: unknown }>(value);
		if (target.point !== undefined) return { point: triple(target.point, 'point')! };
		const ref = geometryRef(value, `Target ${index + 1}`);
		if (target.end === undefined) return ref;
		if (target.end !== 'start' && target.end !== 'end') throw invalid('end is start or end.');
		if (ref.edge === undefined) throw invalid('Only an edge has a start and an end.');
		return { ...ref, end: target.end };
	});
	const placed = new Set(read.flatMap(target => 'point' in target ? [] : [target.component !== undefined]));
	if (placed.size > 1) throw invalid('Measure two targets on components, or two in parts: a part has its own coordinates.');
	const parts = new Set(read.flatMap(target => 'point' in target || target.component !== undefined ? [] : [target.part]));
	if (parts.size > 1) throw invalid('These are in different parts, and each part has its own coordinates. Measure them one at a time, or as components of the assembly.');
	return read;
}

function operation(value: unknown, index: number): PartOperation {
	const source = fields<Record<string, unknown>>(value);
	const wrong = (message: string) => invalid(`Operation ${index + 1}: ${message}`);
	const text = (key: string) => {
		if (typeof source[key] !== 'string') throw wrong(`${key} is text.`);
	};
	const optional = (key: string, kind: string) => {
		if (source[key] !== undefined && typeof source[key] !== kind) throw wrong(`${key} is a ${kind}.`);
	};
	const isItem = (value: unknown) => Number.isInteger(value) || (typeof value === 'string' && itemName.test(value));
	const itemId = () => {
		if (!isItem(source.id)) throw wrong('id is an id, or $name of what an operation before made with as.');
	};
	const item = () => {
		if (!itemKinds.includes(source.kind as never)) throw wrong(`kind is one of: ${itemKinds.join(', ')}.`);
		itemId();
	};
	const list = (key: string) => {
		if (source[key] !== undefined && !Array.isArray(source[key])) throw wrong(`${key} is a list.`);
	};
	const named = () => {
		optional('name', 'string');
		if (source.as !== undefined && !(typeof source.as === 'string' && itemName.test(`$${source.as}`))) throw wrong('as is a name of letters, digits and _.');
	};
	const only = (...known: string[]) => {
		const other = Object.keys(source).find(key => key !== 'op' && !known.includes(key));
		if (other !== undefined) throw wrong(`${String(source.op)} has no "${other}". It has: ${known.join(', ')}.`);
	};
	switch (source.op) {
		case 'set_parameter':
			text('name');
			if (source.expression !== undefined && typeof source.expression !== 'string' && !Number.isFinite(source.expression)) throw wrong('expression is text or a number.');
			optional('comment', 'string');
			break;
		case 'rename_parameter': text('name'); text('to'); break;
		case 'delete_parameter': text('name'); break;
		case 'edit_feature':
			itemId();
			if (source.set !== undefined && (!source.set || typeof source.set !== 'object' || Array.isArray(source.set))) throw wrong('set has fields and their values.');
			if (source.unset !== undefined && !(Array.isArray(source.unset) && source.unset.every(key => typeof key === 'string'))) throw wrong('unset lists fields.');
			break;
		case 'add_feature':
			named();
			text('kind');
			break;
		case 'add_construction':
			named();
			text('mode');
			break;
		case 'edit_construction':
			itemId();
			text('mode');
			break;
		case 'set_material': {
			const { bodies, material } = source;
			if (!Array.isArray(bodies) || !bodies.length || !bodies.every(isItem)) throw wrong('bodies lists bodies.');
			if (material === undefined || Array.isArray(material) || typeof material === 'boolean') throw wrong('material is the id or the name of one, { "name", "color", "density" }, or null.');
			break;
		}
		case 'set_sheet_rule':
			only(...sheetRuleKeys);
			if (Array.isArray(source.material) || typeof source.material === 'boolean') throw wrong('material is the id or the name of one, { "name", "color", "density" }, or null.');
			break;
		case 'add_nest':
			only('as', 'name', 'parts', 'size', 'gap', 'margin', 'turns');
			named();
			list('parts');
			break;
		case 'edit_nest':
			only('id', 'parts', 'size', 'gap', 'margin', 'turns');
			itemId();
			list('parts');
			break;
		case 'set_marker':
			if (source.after !== null && source.after !== 'end' && !isItem(source.after)) throw wrong('after is the id of a timeline item, null or "end".');
			break;
		case 'add_sketch':
			only('as', 'name', 'plane', 'mesh', 'geometry', 'constraints');
			named();
			['geometry', 'constraints'].forEach(list);
			break;
		case 'edit_sketch':
			only('id', 'mesh', 'update_mesh', 'remove', 'dimensions', 'geometry', 'constraints');
			itemId();
			optional('update_mesh', 'boolean');
			['remove', 'dimensions', 'geometry', 'constraints'].forEach(list);
			if ((source.dimensions as unknown[] | undefined)?.some(entry => typeof fields<{ id: string }>(entry).id !== 'string')) throw wrong('dimensions are { "id", "expression" }.');
			break;
		case 'edit_reference':
			only('id', 'scale', 'position', 'rotation', 'place', 'move', 'turn', 'pivot', 'opacity', 'tolerance');
			itemId();
			break;
		case 'suppress':
			if (!Array.isArray(source.ids) || !source.ids.length || !source.ids.every(isItem)) throw wrong('ids lists operations.');
			optional('suppressed', 'boolean');
			break;
		case 'rename': item(); text('name'); break;
		case 'delete': item(); optional('cascade', 'boolean'); break;
		default: throw wrong(`there is no operation "${String(source.op)}".`);
	}
	return source as PartOperation;
}

function partEdit(params: unknown): PartEdit {
	const { expectedVersion, label, operations, part, dryRun = false, allowBroken = false } = fields<PartEdit>(params);
	if (typeof expectedVersion !== 'string') throw invalid('expectedVersion is the version from get_document, get_status or the last edit.');
	if (typeof label !== 'string' || !label.trim()) throw invalid('label says what the edit is, for the user.');
	if (!Array.isArray(operations) || !operations.length || operations.length > maxOperations) throw invalid(`operations has 1 to ${maxOperations} of them.`);
	if (typeof dryRun !== 'boolean' || typeof allowBroken !== 'boolean') throw invalid('dryRun and allowBroken are true or false.');
	return { expectedVersion, label: label.trim().slice(0, labelLimit), operations: operations.map(operation), part: id(part, 'part'), dryRun, allowBroken };
}

/** What the edits of the document and of the assembly share. */
function editRequest<Edit extends { expectedVersion: string; label: string; operations: { op: string }[] }>(params: unknown, kinds: Record<Edit['operations'][number]['op'], readonly string[]>): Edit {
	const { expectedVersion, label, operations } = fields<Edit>(params);
	if (typeof expectedVersion !== 'string') throw invalid('expectedVersion is the version from get_document, get_status or the last edit.');
	if (typeof label !== 'string' || !label.trim()) throw invalid('label says what the edit is, for the user.');
	if (!Array.isArray(operations) || !operations.length || operations.length > maxOperations) throw invalid(`operations has 1 to ${maxOperations} of them.`);
	const isItem = (value: unknown) => Number.isInteger(value) || (typeof value === 'string' && itemName.test(value));
	operations.forEach((value, index) => {
		const operation = fields<Record<string, unknown> & { op: string }>(value);
		const wrong = (message: string) => invalid(`Operation ${index + 1}: ${message}`);
		const { op } = operation;
		if (typeof op !== 'string' || !Object.hasOwn(kinds, op)) throw wrong(`there is no operation "${String(op)}". These are: ${Object.keys(kinds).join(', ')}.`);
		const known = kinds[op as Edit['operations'][number]['op']];
		for (const [key, entry] of Object.entries(operation)) {
			if (key === 'op' || entry === undefined) continue;
			if (!known.includes(key)) throw wrong(`${op} has no "${key}". It has: ${known.join(', ')}.`);
			const check = editFields[key];
			if (check && !check.fits(entry)) throw wrong(`${key} is ${check.what}.`);
		}
		if (known.includes('id') && !isItem(operation.id)) throw wrong('id is an id, or $name of what an operation before made with as.');
	});
	return { ...params as Edit, label: label.trim().slice(0, labelLimit) };
}

const text = { fits: (value: unknown) => typeof value === 'string', what: 'text' };
const flag = { fits: (value: unknown) => typeof value === 'boolean', what: 'true or false' };
const number = { fits: Number.isFinite, what: 'a number' };
const numbers = { fits: (value: unknown) => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite), what: 'three numbers' };
const numberOrText = (value: unknown) => Number.isFinite(value) || typeof value === 'string';
const entries = (value: unknown, fits: (key: string, value: unknown) => boolean) => Object.entries(fields<Record<string, unknown>>(value)).every(([key, entry]) => fits(key, entry));
const reference = (value: unknown) => Number.isInteger(value) || (typeof value === 'string' && itemName.test(value));
const place = { fits: (value: unknown) => reference(fields<{ component: unknown }>(value).component) && entries(value, key => key === 'component' || key === 'place'), what: '{ "component": id, "place": … }' };
const linkEnd = { fits: (value: unknown) => reference(fields<{ joint: unknown }>(value).joint) && entries(value, (key, entry) => key === 'joint' || (key === 'dof' && dofNames.includes(entry as never))), what: `{ "joint": id, "dof": one of ${dofNames.join(', ')} }` };

const moves = {
	fits: (value: unknown) => Array.isArray(value) && value.length > 0 && value.every(entry => {
		const { components, translation } = fields<{ components: unknown; translation: unknown }>(entry);
		return Array.isArray(components) && components.length > 0 && components.every(reference) && numbers.fits(translation) && entries(entry, key => key === 'components' || key === 'translation');
	}), what: '[{ "components": [id], "translation": [x, y, z] }]',
};
const turn = {
	fits: (value: unknown) => {
		const { pivot, angles } = fields<{ pivot: unknown; angles: unknown }>(value);
		return value === null || (numbers.fits(pivot) && numbers.fits(angles) && entries(value, key => key === 'pivot' || key === 'angles'));
	}, what: '{ "pivot": [x, y, z], "angles": [x, y, z] }, or null',
};

/** What the fields of `editDocument` and `editAssembly` hold. */
const editFields: Record<string, { fits(value: unknown): boolean; what: string }> = {
	as: { fits: value => typeof value === 'string' && itemName.test(`$${value}`), what: 'a name of letters, digits and _' },
	name: text, cascade: flag, grounded: flag, hidden: flag, suppressed: flag, flip: flag, asBuilt: flag, position: numbers, rotation: numbers, ratio: number,
	part: { fits: Number.isInteger, what: 'the id of a part' },
	components: { fits: value => Array.isArray(value) && value.every(reference), what: 'a list of components' },
	type: { fits: value => jointTypeNames.includes(value as never), what: `one of ${jointTypeNames.join(', ')}` },
	axis: { fits: value => jointAxisNames.includes(value as never), what: 'x, y or z' },
	moves, turn, shown: flag, after: { fits: value => value === null || reference(value), what: 'the id of an explode step, or null for the first place' },
	factor: { fits: value => Number.isFinite(value) && Number(value) >= 0 && Number(value) <= 1, what: 'a number from 0 to 1' },
	child: place, parent: place, driver: linkEnd, driven: linkEnd,
	angle: { fits: numberOrText, what: 'a number or an expression' },
	values: { fits: value => entries(value, (key, entry) => dofNames.includes(key as never) && numberOrText(entry)), what: 'such as { "rz": 30 }' },
	limits: { fits: value => entries(value, (key, entry) => dofNames.includes(key as never) && (entry === null || entries(entry, (bound, limit) => ['min', 'max', 'rest'].includes(bound) && Number.isFinite(limit)))), what: 'such as { "rz": { "min": 0, "max": 90 } }' },
};

const documentOperations: Record<DocumentEdit['operations'][number]['op'], readonly string[]> = {
	add_part: ['as', 'name'], rename_part: ['id', 'name'], duplicate_part: ['id', 'as', 'name'], activate_part: ['id'], delete_part: ['id', 'cascade'],
};
const jointFields = ['type', 'child', 'parent', 'asBuilt', 'axis', 'offset', 'angle', 'flip', 'values', 'limits', 'name', 'suppressed'];
const linkFields = ['driver', 'driven', 'ratio', 'offset', 'name'];
const assemblyOperations: Record<AssemblyEdit['operations'][number]['op'], readonly string[]> = {
	add_component: ['as', 'part', 'position', 'rotation', 'grounded', 'name'],
	edit_component: ['id', 'part', 'position', 'rotation', 'grounded', 'hidden', 'suppressed', 'name'],
	add_joint: ['as', ...jointFields], edit_joint: ['id', ...jointFields], add_motion_link: ['as', ...linkFields], edit_motion_link: ['id', ...linkFields],
	add_rigid_group: ['as', 'components', 'name'], add_explode_step: ['as', 'moves', 'turn', 'after'], edit_explode_step: ['id', 'moves', 'turn', 'after'], set_explode: ['shown', 'factor'], delete: ['id', 'cascade'],
};

function documentEdit(params: unknown): DocumentEdit {
	const edit = editRequest<DocumentEdit>(params, documentOperations);
	edit.operations.forEach((operation, index) => {
		if (operation.op === 'rename_part' && !operation.name) throw invalid(`Operation ${index + 1}: rename_part needs a name.`);
	});
	return edit;
}

function assemblyEdit(params: unknown): AssemblyEdit {
	const edit = editRequest<AssemblyEdit>(params, assemblyOperations);
	const { dryRun = false, allowBroken = false } = edit;
	if (typeof dryRun !== 'boolean' || typeof allowBroken !== 'boolean') throw invalid('dryRun and allowBroken are true or false.');
	edit.operations.forEach((operation, index) => {
		const wrong = (message: string) => invalid(`Operation ${index + 1}: ${message}`);
		if (operation.op === 'add_component' && operation.part === undefined) throw wrong('add_component needs a part.');
		if (operation.op === 'add_rigid_group' && !operation.components) throw wrong('add_rigid_group needs components.');
		if (operation.op === 'add_explode_step' && !operation.moves) throw wrong('add_explode_step needs moves.');
		if (operation.op === 'set_explode' && operation.shown === undefined && operation.factor === undefined) throw wrong('set_explode needs shown or factor.');
		const { offset } = operation as { offset?: unknown };
		const link = operation.op === 'add_motion_link' || operation.op === 'edit_motion_link';
		if (offset !== undefined && !(link ? Number.isFinite(offset) : Array.isArray(offset) && offset.length === 3 && offset.every(numberOrText))) throw wrong(`offset is ${link ? 'a number' : '[x, y, z]'}.`);
	});
	return { ...edit, dryRun, allowBroken };
}

const camTool = ['kind', 'diameter', 'number', 'name', 'corner', 'angle', 'tip', 'pitch', 'flutes', 'cutLength', 'stickout', 'shank', 'holder', 'speed', 'feed', 'plunge'];
const camSetup = ['name', 'part', 'bodies', 'fixtures', 'stock', 'up', 'flip', 'turn', 'origin', 'offset', 'machine', 'program'];
const camProgram = ['name', 'text', 'unit', 'tools'];

/** The fields of milling operations are checked with their kinds. */
function camEdit(params: unknown): CamEdit {
	const { expectedVersion, label, operations, dryRun = false, allowBroken = false } = fields<CamEdit>(params);
	if (typeof expectedVersion !== 'string') throw invalid('expectedVersion is the version from get_document, get_status or the last edit.');
	if (typeof label !== 'string' || !label.trim()) throw invalid('label says what the edit is, for the user.');
	if (!Array.isArray(operations) || !operations.length || operations.length > maxOperations) throw invalid(`operations has 1 to ${maxOperations} of them.`);
	if (typeof dryRun !== 'boolean' || typeof allowBroken !== 'boolean') throw invalid('dryRun and allowBroken are true or false.');
	const known: Record<string, readonly string[] | undefined> = {
		add_tool: ['as', ...camTool], edit_tool: ['id', ...camTool], add_setup: ['as', ...camSetup], edit_setup: ['id', ...camSetup], add_operation: undefined, edit_operation: undefined,
		add_program: ['as', 'setup', ...camProgram], edit_program: ['id', ...camProgram], move: ['id', 'after'], delete: ['id'],
	};
	const object = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value);
	const numeric = ['diameter', 'number', 'corner', 'angle', 'tip', 'pitch', 'flutes', 'cutLength', 'stickout', 'shank', 'speed', 'feed', 'plunge'];
	operations.forEach((value, index) => {
		const source = fields<Record<string, unknown>>(value), op = source.op as string;
		const wrong = (message: string) => invalid(`Operation ${index + 1}: ${message}`);
		if (typeof op !== 'string' || !Object.hasOwn(known, op)) throw wrong(`there is no operation "${String(op)}". These are: ${Object.keys(known).join(', ')}.`);
		const other = known[op] && Object.entries(source).find(([key, entry]) => key !== 'op' && entry !== undefined && !known[op]!.includes(key));
		if (other) throw wrong(`${op} has no "${other[0]}". It has: ${known[op]!.join(', ')}.`);
		const of = { as: editFields.as, name: text };
		for (const [key, check] of Object.entries(of)) if (source[key] !== undefined && !check.fits(source[key])) throw wrong(`${key} is ${check.what}.`);
		if (op.startsWith('edit_') || op === 'move' || op === 'delete') if (!reference(source.id)) throw wrong('id is an id, or $name of what an operation before made with as.');
		if (op === 'move' && source.after !== null && !reference(source.after)) throw wrong('after is the id of what comes before it, or null for the first place.');
		if (op.endsWith('_tool')) {
			if (source.kind !== undefined && !camToolKinds.includes(source.kind as never)) throw wrong(`kind is one of: ${camToolKinds.join(', ')}.`);
			const bad = numeric.find(key => source[key] !== undefined && !Number.isFinite(source[key]));
			if (bad) throw wrong(`${bad} is a number.`);
			if (source.holder !== undefined && !(object(source.holder) && entries(source.holder, (key, entry) => (key === 'diameter' || key === 'length') && Number.isFinite(entry)))) throw wrong('holder is { "diameter", "length" }.');
		}
		if (op.endsWith('_setup')) {
			for (const key of ['stock', 'origin']) if (source[key] !== undefined && !object(source[key])) throw wrong(`${key} is an object.`);
			if (source.part !== undefined && !Number.isInteger(source.part)) throw wrong('part is the id of a part.');
			if (source.fixtures !== undefined && !Array.isArray(source.fixtures)) throw wrong('fixtures lists bodies.');
			if (source.flip !== undefined && typeof source.flip !== 'boolean') throw wrong('flip is true or false.');
			if (source.machine !== undefined && typeof source.machine !== 'string' && !object(source.machine)) throw wrong('machine is the name or the control of one, or an object.');
		}
		if (op.endsWith('_operation')) {
			if (source.suppressed !== undefined && typeof source.suppressed !== 'boolean') throw wrong('suppressed is true or false.');
			for (const key of ['feeds', 'heights']) if (source[key] !== undefined && !object(source[key])) throw wrong(`${key} is an object.`);
			if (source.tool !== undefined && !reference(source.tool)) throw wrong('tool is the id of a tool of the document, or $name of one that this edit made.');
		}
		if (op.endsWith('_program')) {
			if (source.text !== undefined && typeof source.text !== 'string') throw wrong('text is what the file has.');
			if (source.unit !== undefined && !programUnits.includes(source.unit as never)) throw wrong(`unit is one of: ${programUnits.join(', ')}.`);
			if (source.tools !== undefined && !(Array.isArray(source.tools) && source.tools.every(entry => object(entry) && Number.isInteger(entry.number) && reference(entry.tool)))) throw wrong('tools is a list of { "number": T in the program, "tool": the id of a tool of the document }.');
			if (op === 'add_program' && !reference(source.setup)) throw wrong('setup is the id of a setup, or $name of one that this edit made.');
		}
		if (op === 'add_operation') {
			if (!reference(source.setup)) throw wrong('setup is the id of a setup, or $name of one that this edit made.');
			if (!camOperationKinds.includes(source.kind as never)) throw wrong(`kind is one of: ${camOperationKinds.join(', ')}.`);
			if (source.after !== undefined && source.after !== null && !reference(source.after)) throw wrong('after is the id of an operation of the same setup, or null for the first place.');
		}
	});
	return { expectedVersion, label: label.trim().slice(0, labelLimit), operations, dryRun, allowBroken };
}

function simulationRequest(params: unknown): SimulationRequest & { tolerance: number } {
	const { setup, program, at, tolerance = 0.1, picture } = fields<SimulationRequest>(params);
	const which = { setup: id(setup, 'setup'), ...(program === undefined ? {} : { program: id(program, 'program') }) };
	if (!(Number.isFinite(tolerance) && tolerance >= leastTolerance && tolerance <= 5)) throw invalid(`tolerance is a number of mm from ${leastTolerance} to 5.`);
	let moment: ProgramMoment | undefined;
	if (at !== undefined) {
		const [[key, value] = ['', undefined], ...more] = Object.entries(fields<Record<string, unknown>>(at)).filter(([, entry]) => entry !== undefined);
		if (more.length || !(key === 'operation' || key === 'line' ? Number.isInteger(value) && Number(value) > 0 : (key === 'time' || key === 'move') && Number.isFinite(value) && Number(value) >= 0)) {
			throw invalid('at is { "operation": id } for its end, { "line": number } of a program from a file, { "time": seconds } or { "move": number }.');
		}
		moment = { [key]: value } as unknown as ProgramMoment;
	}
	if (picture === undefined) return { ...which, ...(moment ? { at: moment } : {}), tolerance };
	const { view = 'home', maxSize = 1024, colors = 'operation', tool = true, zoom } = fields<SimulationPicture>(picture);
	if (!screenshotViews.includes(view)) throw invalid(`There is no view "${String(view)}".`);
	if (!Number.isInteger(maxSize) || maxSize < 64 || maxSize > 2048) throw invalid('maxSize is a whole number from 64 to 2048.');
	if (!simulationColors.includes(colors)) throw invalid(`colors is one of: ${simulationColors.join(', ')}.`);
	if (typeof tool !== 'boolean') throw invalid('tool is true or false.');
	const place = zoomPlace(zoom);
	if (place && !Array.isArray(place.at)) throw invalid('The picture of a program zooms to a point in its coordinates.');
	return { ...which, ...(moment ? { at: moment } : {}), tolerance, picture: { view, maxSize, colors, tool, ...(place ? { zoom: place as SimulationPicture['zoom'] } : {}) } };
}

function programRequest(params: unknown): ProgramRequest {
	const { setup, setupSheet = false, allowCollisions = false, riskAccepted = false } = fields<ProgramRequest>(params);
	if (![setupSheet, allowCollisions, riskAccepted].every(value => typeof value === 'boolean')) throw invalid('setupSheet, allowCollisions and riskAccepted are true or false.');
	return { setup: id(setup, 'setup'), setupSheet, allowCollisions, riskAccepted };
}

const maxPositions = 20;

function jointPositions(value: unknown): JointPosition[] | undefined {
	if (value === undefined) return undefined;
	const joints = (position: unknown) => Array.isArray(position) && position.length > 0 && position.every(entry => {
		const { joint, values } = fields<JointPosition[number]>(entry);
		return Number.isInteger(joint) && values && typeof values === 'object' && Object.keys(values).length > 0
			&& Object.entries(values).every(([dof, number]) => dofNames.includes(dof as never) && Number.isFinite(number));
	});
	if (!Array.isArray(value) || !value.length || !value.every(joints)) throw invalid('positions is a list of positions, each a list of joints with numbers: [[{ "joint": 4, "values": { "rz": 60 } }]].');
	if (value.length > maxPositions) throw invalid(`A check takes up to ${maxPositions} positions.`);
	return value as JointPosition[];
}

const maxSteps = 720;
const maxRows = 200;
const maxWatched = 50;

function motionRequest(params: unknown): MotionRequest {
	const { drive, steps = 20, watch = [], expect = [], rows = 11 } = fields<MotionRequest>(params);
	const known = (value: unknown, keys: readonly string[]) => entries(value, key => keys.includes(key));
	const dof = (value: unknown) => value === undefined || dofNames.includes(value as never);
	const optional = (value: unknown) => value === undefined || Number.isFinite(value);
	const drives = Array.isArray(drive) && drive.length > 0 && drive.length <= 20 && drive.every(entry => Number.isInteger(entry?.joint) && Number.isFinite(entry.to) && optional(entry.from)
		&& dof(entry.dof) && (entry.as === undefined || typeof entry.as === 'string') && known(entry, ['joint', 'dof', 'from', 'to', 'as']));
	if (!drives) throw invalid('drive has 1 to 20 joints with the range of each: [{ "joint": 4, "from": 0, "to": 90 }].');
	if (new Set(drive.map(({ joint, dof: way }) => `${joint} ${way ?? ''}`)).size < drive.length) throw invalid('drive has a joint twice.');
	if (!Number.isInteger(steps) || steps < 1 || steps > maxSteps) throw invalid(`steps is a whole number from 1 to ${maxSteps}.`);
	if (!Number.isInteger(rows) || rows < 0 || rows > maxRows) throw invalid(`rows is a whole number from 0 to ${maxRows}.`);
	const seen = (entry: MotionWatch) => typeof entry?.as === 'string' && ('joint' in entry ? Number.isInteger(entry.joint) && dof(entry.dof) && known(entry, ['as', 'joint', 'dof'])
		: Number.isInteger(entry.component) && (entry.at === undefined || numbers.fits(entry.at)) && known(entry, ['as', 'component', 'at']));
	if (!Array.isArray(watch) || watch.length > maxWatched || !watch.every(seen)) throw invalid(`watch has up to ${maxWatched} of { "as": name, "joint": id, "dof" } and { "as": name, "component": id, "at": [x, y, z] }.`);
	const expected = (entry: Partial<MotionRequest['expect'][number]>) => typeof entry?.value === 'string' && typeof entry.equals === 'string' && optional(entry.tolerance) && (entry.tolerance ?? 0) >= 0 && known(entry, ['value', 'equals', 'tolerance']);
	if (!Array.isArray(expect) || expect.length > maxWatched || !expect.every(expected)) throw invalid(`expect has up to ${maxWatched} of { "value": expression, "equals": expression, "tolerance": number }.`);
	return { drive, steps, watch, rows, expect: expect.map(({ value, equals, tolerance = 1e-3 }) => ({ value, equals, tolerance })) };
}

function checkRequest(params: unknown): ({ kind: 'interference' } & InterferenceCheck) | ({ kind: 'seams' } & SeamCheck) {
	const { kind, ...request } = fields<CheckRequest>(params);
	const known: Record<string, readonly string[]> = { interference: ['part', 'bodies', 'assembly', 'components', 'positions'], seams: ['part', 'bodies', 'tolerances', 'limit'] };
	if (kind !== 'interference' && kind !== 'seams') throw invalid('kind is interference or seams.');
	const other = Object.entries(request).find(([key, value]) => value !== undefined && !known[kind].includes(key));
	if (other) throw invalid(`A check of ${kind} has no "${other[0]}". It has: ${known[kind].join(', ')}.`);
	const scope = { part: id(request.part, 'part'), bodies: ids(request.bodies, 'bodies') };
	if (kind === 'interference') {
		const { components, positions, assembly = components !== undefined || positions !== undefined } = request as Partial<InterferenceCheck>;
		if (typeof assembly !== 'boolean') throw invalid('assembly is true or false.');
		if (assembly ? scope.part !== undefined || scope.bodies : components || positions) throw invalid('Give a part with its bodies, or the assembly with its components, not both.');
		return { kind, ...scope, assembly, components: ids(components, 'components'), positions: jointPositions(positions) };
	}
	const { tolerances = {}, limit = 20 } = request as Partial<SeamCheck>;
	const { gap = 0.01, angle = 0.1, curvature = 0.001 } = fields<SeamCheck['tolerances']>(tolerances);
	if (![gap, angle, curvature].every(value => Number.isFinite(value) && value >= 0)) throw invalid('Tolerances are numbers from 0: gap, angle and curvature.');
	if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid('limit is a whole number from 1 to 200.');
	return { kind, ...scope, tolerances: { gap, angle, curvature }, limit };
}

function historyRequest(params: unknown): HistoryRequest {
	const { direction, steps = 1, includeUser = false } = fields<HistoryRequest>(params);
	if (direction !== 'undo' && direction !== 'redo') throw invalid('direction is undo or redo.');
	if (!Number.isInteger(steps) || steps < 1 || steps > 100) throw invalid('steps is a whole number from 1 to 100.');
	if (typeof includeUser !== 'boolean') throw invalid('includeUser is true or false.');
	return { direction, steps, includeUser };
}

function fileToOpen(params: unknown): { file: File } & Omit<FileToOpen, 'name' | 'data'> {
	const { name, data, use = 'document', units, up, maxTriangles } = fields<FileToOpen>(params);
	if (!fileUses.includes(use)) throw invalid(`use is one of: ${fileUses.join(', ')}.`);
	const asReference = use === 'reference';
	if (typeof name !== 'string' || !(asReference ? isMeshFile(name) : /\.(mircad|step|stp)$/i.test(name))) {
		throw invalid(asReference ? 'name is that of an .stl or .3mf file: a reference is a mesh.'
			: `name is that of a .mircad, .step or .stp file.${typeof name === 'string' && isMeshFile(name) ? ' An STL or 3MF file is a mesh: add it as "reference" and draw the part after it.' : ''}`);
	}
	if (!asReference && (units !== undefined || up !== undefined || maxTriangles !== undefined)) throw invalid('units, up and maxTriangles are for a reference.');
	if (units !== undefined && !fileUnits.includes(units)) throw invalid(`units is one of: ${fileUnits.join(', ')}.`);
	if (up !== undefined && up !== 'y' && up !== 'z') throw invalid('up is y or z.');
	if (maxTriangles !== undefined && !(Number.isInteger(maxTriangles) && maxTriangles >= 1000)) throw invalid('maxTriangles is a whole number from 1000.');
	if (typeof data !== 'string') throw invalid('data is the file in base64.');
	let bytes: Uint8Array<ArrayBuffer>;
	try {
		bytes = fromBase64(data);
	} catch {
		throw invalid('data is the file in base64.');
	}
	return { file: new File([bytes], name), use, units, up, maxTriangles };
}

function exportRequest(params: unknown): ExportRequest {
	const { format, part, assembly = false, bodies, plate = false, item } = fields<ExportRequest>(params);
	if (!format || !exportFormats.includes(format)) throw invalid(`format is one of: ${exportFormats.join(', ')}.`);
	if (typeof assembly !== 'boolean' || typeof plate !== 'boolean') throw invalid('assembly and plate are true or false.');
	if (assembly && (part !== undefined || bodies !== undefined)) throw invalid('part and bodies are for the export of a part, not of the assembly.');
	if (plate && format !== '3mf') throw invalid('plate is for 3MF files.');
	const flat = format === 'dxf' || format === 'csv';
	if (flat && (assembly || bodies !== undefined)) throw invalid(`A ${format.toUpperCase()} file is of one flat pattern${format === 'dxf' ? ' or nest' : ''}: say which with item.`);
	if (!flat && item !== undefined) throw invalid('item is for DXF and CSV files.');
	return { format, assembly, plate, part: id(part, 'part'), bodies: ids(bodies, 'bodies'), ...(item === undefined ? {} : { item: id(item, 'item') }) };
}

/** Runs the commands of an agent. The list is closed: nothing else can be asked of the application. */
export function createCommands(host: AutomationHost, timeout = buildTimeout): (command: string, params: unknown, signal?: AbortSignal) => Promise<unknown> {
	/** Edits run one after another. */
	let edits: Promise<unknown> = Promise.resolve();
	function inTurn<T>(run: () => Promise<T>): Promise<T> {
		const result = edits.then(run);
		edits = result.catch(() => {});
		return result;
	}

	function readable(): DocumentSource {
		const reason = host.unreadable();
		if (reason) throw new AgentError('busy', reason);
		return host.document();
	}

	function partSource(part: number): PartSource {
		const source = host.part(part);
		if (source) return source;
		throw new AgentError('not_found', `There is no part ${part}. Parts: ${host.document().parts.map(({ id, name }) => `${id} (${name})`).join(', ')}.`);
	}

	async function within<T>(work: Promise<T>, limit: number, message: string): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new AgentError('busy', message)), limit);
		});
		try {
			return await Promise.race([work, late]);
		} finally {
			clearTimeout(timer);
		}
	}

	const trial = <T>(work: Promise<T>) => within(work, editTimeout, 'The part takes too long to build. Nothing was changed.');
	const built = (part: PartSource) => within(host.geometry(part), timeout, `${part.name} is still building. Try again later.`);

	const settled = () => within(host.settled(), timeout, 'The parts of the assembly are still building. Try again later.');

	/** What works out toolpaths starts with the first question about them. */
	let started: CamWork | undefined;
	const cam = () => started ??= new CamWork(host);

	async function camBuild(setup: CamSetup) {
		const part = partSource(setup.part);
		return within(host.partBuild(part), timeout, `${part.name} is still building. Try again later.`);
	}

	async function madeSetup(setup: CamSetup): Promise<MadeSetup> {
		const build = await camBuild(setup);
		return within(cam().made(structuredClone(setup), host.cam()!.tools as never, build), editTimeout, `The toolpaths of ${setup.name} take too long. Try again later.`);
	}

	/** The setup that Manufacture shows, on its part. */
	async function shownGeometry() {
		const id = host.shownSetup(), setup = id === undefined ? undefined : chosenSetup(host.cam(), id);
		return setup && { setup, geometry: cam().setup(setup, await camBuild(setup)).geometry };
	}

	/** In Manufacture, a side is one of the program: its top is where the tool comes from. */
	async function seenFrom(direction: Point3 | undefined, workspace: string): Promise<Point3 | undefined> {
		const shown = direction && workspace === 'manufacture' ? await shownGeometry() : undefined;
		return shown ? onPart(shown.geometry, direction!, true) : direction;
	}

	/** Gives up what takes too long, or what nobody waits for. */
	async function stoppable<T>(signal: AbortSignal | undefined, message: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const work = new AbortController(), stop = () => work.abort();
		if (signal?.aborted) stop();
		signal?.addEventListener('abort', stop, { once: true });
		try {
			return await within(run(work.signal), editTimeout, message);
		} finally {
			signal?.removeEventListener('abort', stop);
			stop();
		}
	}

	async function simulate({ setup: wanted, program: wantedProgram, at, tolerance, picture }: SimulationRequest & { tolerance: number }, signal: AbortSignal) {
		const { version } = readable(), file = chosenProgram(host.cam(), wanted, wantedProgram), setup = chosenSetup(host.cam(), file?.setup ?? wanted);
		// The toolpaths of the setup are of no use to a program from a file.
		const made = await madeSetup(file ? { ...setup, operations: [] } : setup);
		const program = file ? cam().file(made, file, host.cam()!.tools as CamTool[], tolerance) : cam().program(made, tolerance), position = momentPlace(program, at);
		const report = { version, ...programReport(made, program, await cam().play(program, position, signal), position, file) };
		if (!picture || signal.aborted) return report;
		if (host.document().version !== version) throw new AgentError('version_conflict', 'The document changed while the program was played. Try again.');
		await host.showWorkspace('manufacture');
		if (!await host.showProgram(setup.id, position, { tolerance, colors: picture.colors ?? 'operation', tool: picture.tool ?? true }, file?.id)) throw new AgentError('unavailable', 'A picture needs a MirCAD tab with WebGL 2. Ask for the simulation without picture.');
		const { view = 'home', maxSize = 1024, zoom } = picture;
		const direction = view === 'current' ? undefined : onPart(made.geometry, viewDirections[view], true);
		const box = zoom && new Box3().setFromCenterAndSize(new Vector3(...onPart(made.geometry, zoom.at)), new Vector3().setScalar(zoom.size ?? pointSurroundings));
		const image = host.screenshot({ view, fit: !zoom, maxSize }, box, direction);
		if (!image) throw new AgentError('unavailable', 'The 3D view is not on screen.');
		return { ...report, picture: image };
	}

	/** Goes through the agent's own changes, and stops at one that the user made. */
	async function restore({ direction, steps, includeUser }: HistoryRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
		const before = readable().activePart;
		const start = partSource(before);
		const old = await sizedBodies(host, start, await built(start));
		const done: string[] = [];
		let stopped: string | undefined;
		while (done.length < steps && !stopped && !signal?.aborted) {
			const reason = host.blocked();
			const step = host.historyStep(direction);
			if (reason) stopped = reason;
			else if (!step) stopped = `There is nothing more to ${direction}.`;
			else if (step.label === undefined && !includeUser) stopped = `The next change to ${direction} is the user’s, not yours. Ask the user before you ${direction} it with includeUser: true.`;
			else if (!await host.restore(direction)) stopped = 'MirCAD could not do it now.';
			else done.push(step.label ?? 'A change of the user');
		}
		if (!done.length) throw new AgentError(host.blocked() ? 'busy' : signal?.aborted ? 'failed' : 'invalid_operation', stopped ?? 'Cancelled. Nothing was changed.');
		const document = host.document();
		const part = partSource(document.activePart);
		return {
			[direction === 'undo' ? 'undone' : 'redone']: done, version: document.version,
			...(document.activePart === before ? { bodies: bodyChanges(old, await sizedBodies(host, part, await built(part)), part.project) } : { activePart: document.activePart }),
			...(stopped ? { stopped } : {}),
		};
	}

	/** The part a reference is in, and where its component stands. */
	async function locate({ part, component }: Pick<GeometryRef, 'part' | 'component'>): Promise<{ part: PartSource; matrix?: Matrix4; owner: Pick<GeometryRef, 'part' | 'component'> }> {
		const document = readable();
		if (component === undefined) {
			const source = partSource(part ?? document.activePart);
			return { part: source, owner: { part: source.id } };
		}
		const occurrence = document.assembly?.occurrences.find(entry => entry.id === component);
		if (!occurrence) throw new AgentError('not_found', `The assembly has no component ${component}. get_document lists them.`);
		return { part: partSource(occurrence.part), matrix: poseMatrix((await settled()).poses.get(component)!), owner: { component } };
	}

	async function measureSource(ref: GeometryRef): Promise<MeasureSource> {
		const { part, matrix } = await locate(ref);
		const { bodies, records } = await built(part);
		const materials = partBodyMaterials(part.project);
		return { bodies, records, matrix, density: body => materials?.[body]?.density };
	}

	/** The box around a place to zoom to, with some of what is around it. */
	async function zoomBox({ at, size }: ZoomPlace): Promise<Box3> {
		const box = new Box3(), { workspace } = await host.status();
		const shown = workspace === 'manufacture' ? await shownGeometry() : undefined;
		if (Array.isArray(at)) {
			box.expandByPoint(new Vector3(...shown ? onPart(shown.geometry, at) : at));
		} else if (shown) {
			const part = partSource(shown.setup.part);
			if (at.component !== undefined || (at.part ?? part.id) !== part.id) throw invalid(`The picture is of ${shown.setup.name}, which is on part ${part.id}. Take a place in this part.`);
			const body = (await camBuild(shown.setup)).bodies.find(({ id }) => id === at.body);
			if (!body) throw new AgentError('not_found', `${part.name} has no body ${at.body}.`);
			box.copy(referenceBounds(body, at));
		} else {
			const inAssembly = workspace === 'assembly';
			const { activePart } = readable();
			if (inAssembly !== (at.component !== undefined)) {
				throw invalid(inAssembly ? 'The picture is of the assembly, and this place is in a part. Take one on a component: find_geometry with component. Or ask for workspace "model".'
					: 'This place is on a component, and the picture is of a part. Ask for workspace "assembly", or take a place in the part.');
			}
			if (!inAssembly && at.part !== undefined && at.part !== activePart) throw invalid(`The picture is of part ${activePart}, the active one, and this place is in part ${at.part}.`);
			const { part, matrix } = await locate(at);
			const { bodies } = await built(part);
			const body = bodies.find(({ id }) => id === at.body);
			if (!body) throw new AgentError('not_found', `There is no body ${at.body}. Bodies: ${bodies.map(({ id }) => id).join(', ') || 'none'}.`);
			box.copy(referenceBounds(body, at, matrix));
			if (box.isEmpty()) throw new AgentError('unavailable', `Body ${body.id} has nothing to show there.`);
		}
		const extent = box.getSize(new Vector3());
		const largest = Math.max(extent.x, extent.y, extent.z);
		if (size !== undefined || largest < 1e-6) return box.setFromCenterAndSize(box.getCenter(new Vector3()), new Vector3().setScalar(size ?? pointSurroundings));
		return box.expandByScalar(largest * placeMargin);
	}

	const meshes = new MeshReader(host.meshes);

	/** The meshes that a part is drawn after, as they stand. */
	const references = ({ project, hiddenReferences }: PartSource) => within(Promise.all((project.references ?? []).map(async item => (
		{ ...await referenceReport(item, meshes), ...(hiddenReferences?.has(item.id) ? { hidden: true } : {}) }))), timeout, 'The meshes are still being read. Try again later.');

	async function readReference(document: DocumentSource, query: ReferenceQuery): Promise<Record<string, unknown>> {
		const part = partSource(query.part ?? document.activePart);
		const all = part.project.references ?? [];
		const item = all.find(entry => entry.id === query.reference);
		if (!item) throw new AgentError('not_found', `${part.name} has no reference ${query.reference}. ${all.length ? `References: ${all.map(({ id, name }) => `${id} (${name})`).join(', ')}.` : 'open_file adds an STL or 3MF file as one.'}`);
		const { noise } = await meshes.info(item);
		if (query.kind === 'surfaces') return surfacesReport(item, await meshes.surfaces(item), query, referenceAccuracy(item, noise));
		const { plane } = query;
		try {
			const context = draftContext(host, document, part, () => [], trial, () => {});
			const frame = typeof plane === 'object' && 'sketch' in plane ? (await context.placeSketch(part.project, undefined, plane.sketch)).plane : (await new PartDraft(context).sketchPlane(plane)).frame;
			return await sectionReport(item, frame, meshes);
		} catch (error) {
			throw error instanceof AgentError ? error : invalid(error instanceof Error ? error.message : String(error));
		}
	}

	const handlers: Handlers = {
		status: () => host.status(),
		screenshot: async params => {
			const options = screenshotOptions(params);
			if (options.workspace) await within(host.showWorkspace(options.workspace), timeout, 'The workspace is still building. Try again later.');
			let place: Box3 | undefined;
			if (options.setup !== undefined || options.operation !== undefined) await within(host.showSetup(options.setup, options.operation), editTimeout, 'The toolpaths are still being made. Try again later.');
			if (options.references !== false) await within(host.whenShown(), timeout, 'The meshes are still loading. Try again later.');
			if (options.zoom) place = await zoomBox(options.zoom);
			const direction = options.view === 'current' ? undefined : await seenFrom(viewDirections[options.view], (await host.status()).workspace ?? 'model');
			const image = host.screenshot(options, place, direction);
			if (!image) throw new AgentError('unavailable', 'The 3D view is not on screen: a sketch is open, or the browser has no WebGL 2.');
			return image;
		},
		setView: params => {
			const { workspace, view, fit, frame, show, hide } = viewChange(params);
			return inTurn(async () => {
				readable();
				const reason = host.blocked();
				if (reason) throw new AgentError('busy', `${reason} The view stays as it is.`);
				const source = () => partSource(host.document().activePart);
				const { bodies, flats } = await built(source());
				const { project: { sketches, construction, sections = [], references = [] } } = source();
				const listed = (items: readonly { id: number }[]) => items.map(({ id }) => id);
				const present = { bodies: [...listed(bodies), ...flats?.keys() ?? []], sketches: listed(sketches), construction: listed(construction), sections: listed(sections), references: listed(references) };
				const changes = layerChanges(host.view(), present, show, hide);
				if (frame && (workspace ?? host.view().workspace) === 'manufacture') throw invalid('Manufacture shows a setup as it is. Give fit in place of frame.');
				if (frame) {
					const inAssembly = (workspace ?? host.view().workspace) === 'assembly';
					const framed = inAssembly ? listed(host.document().assembly?.occurrences ?? []) : present.bodies;
					const unknown = frame.find(id => !framed.includes(id));
					if (unknown !== undefined) throw new AgentError('not_found', `There is no ${inAssembly ? 'component' : 'body'} ${unknown} to frame. ${framed.length ? `These are: ${framed.join(', ')}.` : 'There are none.'}`);
				}
				if (workspace) await within(host.openWorkspace(workspace), timeout, 'The workspace is still building. Try again later.');
				if (changes.length) host.setLayers(changes);
				if (view || fit || frame) {
					await within(host.whenShown(), timeout, 'The meshes are still loading. Try again later.');
					if (!await host.lookFrom(await seenFrom(directionOf(view), host.view().workspace), frame)) throw new AgentError('unavailable', 'The camera stays as it is: nothing shows, or the 3D view is not on screen.');
				}
				return viewReport(host.view(), present);
			});
		},
		document: async params => {
			const { part, include = usualSections, items = [] } = documentQuery(params);
			const document = readable();
			const source = partSource(part ?? document.activePart);
			const wanted = new Set(include);
			const placed = wanted.has('assembly') && document.assembly ? await settled() : undefined;
			const geometry = wanted.has('bodies') ? await built(source) : undefined;
			const splines = geometry && wanted.has('construction') ? await within(splineReports({
				project: source.project, geometry: async () => geometry, sketch: id => host.placeSketch(source.project, source.marker, id),
			}), timeout, `${source.name} is still building. Try again later.`) : undefined;
			const report = documentReport(document, source, geometry, wanted, items, placed, wanted.has('references') ? await references(source) : [], splines);
			const made: MadeSetup[] = [];
			if (wanted.has('cam')) for (const setup of host.cam()?.setups ?? []) made.push(await madeSetup(setup as CamSetup));
			return {
				...report, ...(wanted.has('bom') ? { bom: await bomReport(host, document, partSource, built) } : {}), ...(wanted.has('cam') ? { cam: camReport(host.cam(), made, cam().files) } : {}),
			};
		},
		findGeometry: async params => {
			const query = geometryQuery(params);
			const { part, matrix, owner } = await locate(query);
			const { bodies, failure } = await built(part);
			return { ...findGeometry({ bodies, matrix, owner }, query), ...(failure ? { buildFailure: failure } : {}) };
		},
		readReference: params => {
			const query = referenceQuery(params);
			const document = readable();
			return within(readReference(document, query), editTimeout, 'Reading the mesh takes too long. Open the file again with maxTriangles, which simplifies it.');
		},
		measure: params => measureTargets(measureParams(params), measureSource, host.measure),
		check: (params, signal) => {
			const request = checkRequest(params);
			const late = 'The check takes too long. Check fewer bodies or components at a time.';
			const source: CheckSource = { document: readable(), part: partSource, geometry: built, poses: async () => (await settled()).poses, tryPositions: positions => tryPositions(host, positions, trial) };
			return within(request.kind === 'interference' ? checkInterference(host, source, request, signal) : checkSeams(host, source, request), editTimeout, late);
		},
		tryMotion: (params, signal) => {
			const request = motionRequest(params);
			readable();
			return within(tryMotion(host, request, trial, signal), editTimeout, 'The motion takes too long. Take fewer steps.');
		},
		describeOperations: params => {
			const { kinds } = fields<{ kinds: string[] }>(params);
			if (kinds !== undefined && !(Array.isArray(kinds) && kinds.every(kind => typeof kind === 'string'))) throw invalid('kinds lists kinds of operations.');
			return describeOperations(kinds);
		},
		editPart: (params, signal) => {
			const edit = partEdit(params);
			return inTurn(async () => {
				const { part, ...rest } = edit;
				if (part !== undefined && part !== readable().activePart) {
					const { name } = partSource(part);
					checkVersion(host, edit.expectedVersion, signal);
					// Opening a part is no step of Undo, and leaves the version as it is.
					if (!await host.changeDocument(state => ({ ...state, activePart: part }), edit.label)) throw new AgentError('busy', `${name} could not be opened now. Nothing was changed. Try again.`);
				}
				return editPart(host, rest, trial, signal);
			});
		},
		editDocument: (params, signal) => {
			const edit = documentEdit(params);
			return inTurn(() => editDocument(host, edit, signal));
		},
		editAssembly: (params, signal) => {
			const edit = assemblyEdit(params);
			return inTurn(() => editAssembly(host, edit, trial, signal));
		},
		editCam: (params, signal) => {
			const edit = camEdit(params);
			return inTurn(() => editCam(host, cam(), edit, work => within(work, editTimeout, 'The toolpaths take too long. Nothing was changed.'), signal));
		},
		simulate: (params, signal) => {
			const request = simulationRequest(params);
			readable();
			return inTurn(() => stoppable(signal, 'The simulation takes too long. Take a larger tolerance or fewer operations.', stop => simulate(request, stop)));
		},
		exportProgram: (params, signal) => {
			const request = programRequest(params);
			readable();
			if (!request.riskAccepted) {
				throw new AgentError('needs_user', `Nothing was written. Show the user this warning, in their language, and ask whether to write the program: "${programRisk} ${programPrecautions.join(' ')}" Only if they agree, ask for it again with riskAccepted: true. Do not agree for them.`);
			}
			return inTurn(() => stoppable(signal, 'The program takes too long to check. Nothing was written.', async stop => {
				const document = readable(), setup = chosenSetup(host.cam(), request.setup), made = await madeSetup(setup);
				const result = await exportProgram(cam(), host.cam()!, made, partSource(setup.part), document.name || 'program', request, stop);
				if (host.document().version !== document.version) throw new AgentError('version_conflict', 'The document changed while its program was written. Nothing was written. Try again.');
				return { version: document.version, ...result };
			}));
		},
		history: (params, signal) => {
			const request = historyRequest(params);
			return inTurn(() => restore(request, signal));
		},
		newDocument: (_params, signal) => inTurn(() => newDocument(host, signal)),
		openFile: (params, signal) => {
			const file = fileToOpen(params);
			return inTurn(() => openFile(host, file, part => trial(host.geometry(part)), trial, signal));
		},
		saveCopy: () => inTurn(() => saveCopy(host)),
		exportModel: params => {
			const request = exportRequest(params);
			readable();
			return inTurn(() => exportModel(host, request, partSource, part => within(host.geometry(part), editTimeout, `${part.name} takes too long to build. Nothing was written.`)));
		},
	};
	return async (command, params, signal) => {
		if (!Object.hasOwn(handlers, command)) throw invalid(`This MirCAD has no command "${command}".`);
		return handlers[command as AgentCommandName](params, signal);
	};
}
