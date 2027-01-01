import { constructionReferences, type ConstructionItem } from './construction';
import { bodyOwner, edgeFeatures, type BodyPick, type BodySummary, type ModelStep } from './modelProtocol';
import { referenceDependencies } from './sketchReferences';
import { featurePointInputs, featureSketchIds, hasSketchInputs, isSheetFeature, sheetResults, tabSlotBodies, type Feature, type Project, type SketchFeature } from './project';

export type TimelineEntryKind = 'feature' | 'sketch' | 'construction';

export interface TimelineEntry {
	kind: TimelineEntryKind;
	id: number;
}

export interface FeatureHoverGeometry {
	faces: BodyPick[];
	bodies: number[];
}

function addDependency(
	deps: Map<number, Set<number>>,
	dependents: Map<number, Set<number>>,
	validIds: ReadonlySet<number>,
	prerequisiteId: number,
	consumerId: number,
): void {
	if (prerequisiteId === consumerId || !validIds.has(prerequisiteId) || !validIds.has(consumerId)) return;
	let set = deps.get(consumerId);
	if (!set) {
		set = new Set();
		deps.set(consumerId, set);
	}
	if (set.has(prerequisiteId)) return;
	set.add(prerequisiteId);
	let rev = dependents.get(prerequisiteId);
	if (!rev) {
		rev = new Set();
		dependents.set(prerequisiteId, rev);
	}
	rev.add(consumerId);
}

function collectTimelineEntryMap(project: Pick<Project, 'sketches' | 'construction' | 'features'>): Map<number, TimelineEntry> {
	const entries = new Map<number, TimelineEntry>();
	for (const sketch of project.sketches) entries.set(sketch.id, { kind: 'sketch', id: sketch.id });
	for (const item of project.construction) entries.set(item.id, { kind: 'construction', id: item.id });
	for (const feature of project.features) entries.set(feature.id, { kind: 'feature', id: feature.id });
	return entries;
}

function isSavedOrderValid(
	project: Pick<Project, 'sketches' | 'construction' | 'features' | 'timelineOrder'>,
	entryMap: ReadonlyMap<number, TimelineEntry>,
): boolean {
	const saved = project.timelineOrder;
	if (!saved || saved.length !== entryMap.size) return false;
	const seen = new Set<number>();
	let featureCursor = 0;
	for (const id of saved) {
		if (seen.has(id)) return false;
		const entry = entryMap.get(id);
		if (!entry) return false;
		seen.add(id);
		if (entry.kind === 'feature') {
			if (project.features[featureCursor]?.id !== id) return false;
			featureCursor++;
		}
	}
	return featureCursor === project.features.length;
}

/**
 * Derives a deterministic, dependency-safe unified timeline order across sketches,
 * construction items, and 3D features while preserving the exact relative order of
 * `project.features`.
 */
export function deriveTimelineOrder(project: Pick<Project, 'sketches' | 'construction' | 'features' | 'timelineOrder'>): number[] {
	const { ordered, circular } = sortTimeline(project);
	return [...ordered, ...circular];
}

/** Whether something in the project is made from itself, so that no order of the timeline can build it. */
export function isCircular(project: Pick<Project, 'sketches' | 'construction' | 'features' | 'timelineOrder'>): boolean {
	return sortTimeline(project).circular.length > 0;
}

/** The items after what they are made from, and those that are made from each other. */
function sortTimeline(project: Pick<Project, 'sketches' | 'construction' | 'features' | 'timelineOrder'>): { ordered: number[]; circular: number[] } {
	const entryMap = collectTimelineEntryMap(project);
	if (!entryMap.size) return { ordered: [], circular: [] };
	const validIds = new Set(entryMap.keys());
	const deps = new Map<number, Set<number>>();
	const dependents = new Map<number, Set<number>>();

	for (let i = 1; i < project.features.length; i++) {
		addDependency(deps, dependents, validIds, project.features[i - 1].id, project.features[i].id);
	}

	for (const sketch of project.sketches) {
		if (sketch.support) addDependency(deps, dependents, validIds, sketch.support.feature, sketch.id);
		for (const id of referenceDependencies(sketch)) addDependency(deps, dependents, validIds, id, sketch.id);
	}

	for (const item of project.construction) {
		for (const input of constructionReferences(item)) {
			switch (input.kind) {
				case 'construction':
				case 'sketch':
				case 'sketchLine':
				case 'sketchPoint':
					addDependency(deps, dependents, validIds, input.id, item.id);
					break;
				case 'face':
				case 'faceAxis':
				case 'faceCenter':
				case 'faceAxisCenter':
				case 'facePoint':
					addDependency(deps, dependents, validIds, input.face.feature, item.id);
					break;
				case 'edge':
					addDependency(deps, dependents, validIds, bodyOwner(input.body), item.id);
					for (const fid of edgeFeatures(input.edge)) addDependency(deps, dependents, validIds, fid, item.id);
					break;
				case 'edgePoint':
					addDependency(deps, dependents, validIds, input.face.feature, item.id);
					addDependency(deps, dependents, validIds, bodyOwner(input.body), item.id);
					for (const fid of edgeFeatures(input.edge)) addDependency(deps, dependents, validIds, fid, item.id);
					break;
			}
		}
	}

	for (const feature of project.features) {
		if (hasSketchInputs(feature)) {
			for (const sketchId of featureSketchIds(feature)) {
				addDependency(deps, dependents, validIds, sketchId, feature.id);
			}
		}
		for (const input of featurePointInputs(project, feature)) {
			if ('id' in input && (input.kind === 'construction' || input.kind === 'sketch' || input.kind === 'sketchPoint' || input.kind === 'sketchLine')) {
				addDependency(deps, dependents, validIds, input.id, feature.id);
			}
		}
	}

	// Base priority: respect any partial saved timelineOrder first, then monotonic ID order.
	const savedRank = new Map<number, number>();
	project.timelineOrder?.forEach((id, index) => {
		if (validIds.has(id) && !savedRank.has(id)) savedRank.set(id, index);
	});
	const priority = (id: number): number => savedRank.get(id) ?? (savedRank.size + id);

	const indegree = new Map<number, number>();
	for (const id of validIds) indegree.set(id, deps.get(id)?.size ?? 0);

	const ready: number[] = [];
	for (const [id, deg] of indegree) {
		if (deg === 0) ready.push(id);
	}
	ready.sort((a, b) => priority(a) - priority(b));

	const ordered: number[] = [];
	const placed = new Set<number>();
	while (ready.length) {
		const next = ready.shift()!;
		ordered.push(next);
		placed.add(next);
		for (const consumer of dependents.get(next) ?? []) {
			const remaining = (indegree.get(consumer) ?? 1) - 1;
			indegree.set(consumer, remaining);
			if (remaining === 0) {
				// Insert in priority order.
				const p = priority(consumer);
				let idx = ready.length;
				while (idx > 0 && priority(ready[idx - 1]) > p) idx--;
				ready.splice(idx, 0, consumer);
			}
		}
	}

	return { ordered, circular: [...validIds].filter(id => !placed.has(id)).sort((a, b) => priority(a) - priority(b)) };
}

export type NewTimelineItem = { kind: 'feature'; item: Feature } | { kind: 'sketch'; item: SketchFeature } | { kind: 'construction'; item: ConstructionItem };

export function resolveTimelineEntries(project: Pick<Project, 'sketches' | 'construction' | 'features' | 'timelineOrder'>): TimelineEntry[] {
	const entryMap = collectTimelineEntryMap(project);
	if (!entryMap.size) return [];
	const order = isSavedOrderValid(project, entryMap) ? project.timelineOrder! : deriveTimelineOrder(project);
	return order.flatMap(id => {
		const entry = entryMap.get(id);
		return entry ? [entry] : [];
	});
}

export function ensureTimelineOrder(project: Project): number[] {
	const entryMap = collectTimelineEntryMap(project);
	if (!entryMap.size) {
		delete project.timelineOrder;
		return [];
	}
	if (!isSavedOrderValid(project, entryMap)) {
		project.timelineOrder = deriveTimelineOrder(project);
	}
	return project.timelineOrder!;
}

/** Moves the sketch behind what its references are taken from, when the timeline has them later. */
export function placeAfterReferences(project: Project, sketch: SketchFeature): void {
	const order = project.timelineOrder;
	if (!order) return;
	const index = order.indexOf(sketch.id);
	if (referenceDependencies(sketch).some(id => order.indexOf(id) > index)) project.timelineOrder = deriveTimelineOrder(project);
}

/** How many entries are before a marker as the timeline keeps it: undefined is the end, null is before the first entry. */
export function timelineSlot(entries: readonly Pick<TimelineEntry, 'id'>[], marker: number | null | undefined): number {
	if (marker === null) return 0;
	const index = marker === undefined ? -1 : entries.findIndex(entry => entry.id === marker);
	return index >= 0 ? index + 1 : entries.length;
}

/** A marker for the entries there are: the end when its entry is gone or is the last one. */
export function normalizedMarker(entries: readonly Pick<TimelineEntry, 'id'>[], marker: number | null | undefined): number | null | undefined {
	if (!entries.length || marker === undefined) return undefined;
	if (marker === null) return null;
	const index = entries.findIndex(entry => entry.id === marker);
	return index < 0 || index >= entries.length - 1 ? undefined : marker;
}

/** Puts a new item into the project after `slot` entries of its timeline, or at the end. Returns whether any come after it. */
export function insertTimelineItem(project: Project, entry: NewTimelineItem, slot: number): boolean {
	const entries = resolveTimelineEntries(project);
	const list: { id: number }[] = { feature: project.features, sketch: project.sketches, construction: project.construction }[entry.kind];
	const before = entries.slice(0, slot).filter(({ kind }) => kind === entry.kind).length;
	const inside = slot < entries.length;
	list.splice(inside ? before : list.length, 0, entry.item);
	// The order as it was: with the new item in the project, the saved one no longer fits it.
	project.timelineOrder = entries.map(({ id }) => id).toSpliced(slot, 0, entry.item.id);
	return inside;
}

export function removeTimelineOrderIds(project: Project, removed: ReadonlySet<number>): void {
	if (!project.timelineOrder) return;
	const next = project.timelineOrder.filter(id => !removed.has(id));
	if (next.length) project.timelineOrder = next;
	else delete project.timelineOrder;
}

export function countActiveFeatures(entries: readonly TimelineEntry[], activeSlot: number): number {
	const limit = Math.max(0, Math.min(entries.length, activeSlot));
	let count = 0;
	for (let i = 0; i < limit; i++) {
		if (entries[i].kind === 'feature') count++;
	}
	return count;
}

export function activeTimelineIdsByKind(entries: readonly TimelineEntry[], activeSlot: number): {
	features: Set<number>;
	sketches: Set<number>;
	construction: Set<number>;
} {
	const limit = Math.max(0, Math.min(entries.length, activeSlot));
	const features = new Set<number>();
	const sketches = new Set<number>();
	const construction = new Set<number>();
	for (let i = 0; i < limit; i++) {
		const entry = entries[i];
		if (entry.kind === 'feature') features.add(entry.id);
		else if (entry.kind === 'sketch') sketches.add(entry.id);
		else construction.add(entry.id);
	}
	return { features, sketches, construction };
}

export function findTimelineEntry(
	project: Pick<Project, 'sketches' | 'construction' | 'features'>,
	entry: TimelineEntry,
): { kind: 'feature'; item: Feature } | { kind: 'sketch'; item: SketchFeature } | { kind: 'construction'; item: ConstructionItem } | undefined {
	if (entry.kind === 'feature') {
		const item = project.features.find(f => f.id === entry.id);
		return item ? { kind: 'feature', item } : undefined;
	}
	if (entry.kind === 'sketch') {
		const item = project.sketches.find(s => s.id === entry.id);
		return item ? { kind: 'sketch', item } : undefined;
	}
	const item = project.construction.find(c => c.id === entry.id);
	return item ? { kind: 'construction', item } : undefined;
}

/**
 * Resolves live 3D faces and whole bodies corresponding to a feature for hover highlighting.
 */
export function resolveFeatureHoverGeometry(
	feature: Feature,
	bodies: readonly BodySummary[],
	splitBodiesByFeature: ReadonlyMap<number, number[]>,
	builtSteps: readonly ModelStep[],
	blocked = false,
): FeatureHoverGeometry {
	if (feature.suppressed || blocked) return { faces: [], bodies: [] };
	const faces: BodyPick[] = [];
	const wholeBodies: number[] = [];

	for (const body of bodies) {
		const matched: number[] = [];
		const faceCount = Math.max(body.faceKeys.length, body.faces.length);
		for (let i = 0; i < faceCount; i++) {
			const key = body.faceKeys[i] ?? body.faces[i]?.key;
			if (key?.feature === feature.id) matched.push(i);
		}
		if (!matched.length) continue;
		for (const face of matched) faces.push({ body: body.id, face });
		if (faceCount > 0 && matched.length === faceCount) wholeBodies.push(body.id);
	}

	if (faces.length || wholeBodies.length) {
		return { faces, bodies: wholeBodies };
	}

	// Fallback for whole-body operations (Move, Scale, Union, Combine, SplitBody, etc.)
	// whose resulting faces retain earlier Feature FaceKeys.
	const liveBodyIds = new Set(bodies.map(body => body.id));
	const tracked = new Set<number>(
		feature.kind === 'fillet' || feature.kind === 'chamfer' || feature.kind === 'flange' || feature.kind === 'hem'
			? feature.edges.map(edge => edge.body)
			: feature.kind === 'tab_slot' ? tabSlotBodies(feature)
			: feature.kind === 'flat_pattern' ? [feature.id]
			: feature.kind === 'unfold' ? [feature.face.body]
			: feature.kind === 'bend' || feature.kind === 'refold' ? [feature.body]
			: feature.kind === 'pull' || feature.kind === 'thread'
				? feature.faces.map(face => face.body)
				: feature.kind === 'move'
					? (feature.object === 'bodies' ? (feature.createCopy ? [feature.id] : feature.bodies) : feature.faces.map(face => face.body))
					: feature.kind === 'align'
						? (feature.createCopy ? [feature.id] : feature.bodies)
					: feature.kind === 'scale' || feature.kind === 'split_body' || feature.kind === 'cross_slot'
						? feature.bodies
						: feature.kind === 'mirror' || feature.kind === 'rectangular_pattern'
								|| feature.kind === 'circular_pattern' || feature.kind === 'path_pattern'
									? (feature.object === 'bodies' ? (feature.operation === 'new' ? [feature.id] : feature.bodies) : feature.object === 'faces' ? feature.faces.map(face => face.body) : [feature.id])
									: feature.kind === 'cell_grid' ? feature.targets
								: isSheetFeature(feature) ? sheetResults(feature)
								: feature.kind === 'remove'
										? feature.selection.filter(pick => pick.kind === 'face').map(pick => pick.body)
										: ['target' in feature ? feature.target ?? feature.id : feature.id],
	);
	for (const id of splitBodiesByFeature.get(feature.id) ?? []) tracked.add(id);

	const stepIndex = builtSteps.findIndex(step => step.id === feature.id);
	if (stepIndex >= 0) {
		for (const step of builtSteps.slice(stepIndex + 1)) {
			if (step.kind === 'union' && tracked.delete(step.source)) tracked.add(step.target);
			if (step.kind === 'combine' && !step.keepTools) {
				for (const id of step.tools) if (tracked.delete(id)) tracked.add(step.target);
			}
			if (step.kind === 'combine' && tracked.has(step.target)) {
				for (const id of splitBodiesByFeature.get(step.id) ?? []) tracked.add(id);
			}
			if (step.kind === 'stitch' && step.bodies.some(id => tracked.has(id))) {
				for (const id of splitBodiesByFeature.get(step.id) ?? []) tracked.add(id);
			}
			if (step.kind === 'remove') {
				for (const pick of step.selection) if (pick.kind === 'body') tracked.delete(pick.body);
			}
		}
	}

	const surviving = [...tracked].filter(id => liveBodyIds.has(id));
	return { faces: [], bodies: surviving };
}
