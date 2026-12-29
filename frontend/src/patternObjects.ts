import { constructionModes, type ConstructionItem } from './construction';
import { iconOptions } from './dom';
import { patternObjectIcons } from './icons';
import type { FacePick, PatternObjectType } from './modelProtocol';
import { sameFace } from './modelProtocol';
import type { WorkspaceBindings } from './workspaceBindings';

export function patternObjectControl(id: string) {
	return iconOptions<PatternObjectType>(id, {
		bodies: 'Bodies',
		faces: 'Faces',
		features: 'Features',
		construction: 'Construction Geometry',
	}, patternObjectIcons);
}

export interface PatternSelection {
	object: PatternObjectType;
	bodies: number[];
	faces: FacePick[];
	features: number[];
	constructionIds: number[];
}

type SelectionWorkspace = Pick<WorkspaceBindings, 'tool' | 'constructionEntry' | 'selectedConstructionId' | 'selectedFeatureId'
	| 'sceneSelection' | 'selectedFaceRefs' | 'selectedBodyIds'>;

export function initialPatternSelection(workspace: SelectionWorkspace, hasBodies: boolean, saved?: Omit<PatternSelection, 'constructionIds'>) {
	const useSelection = !saved && workspace.tool === 'select';
	const construction = useSelection ? workspace.constructionEntry(workspace.selectedConstructionId) : undefined;
	const constructionIds = construction && copiesConstruction(construction) ? [construction.id] : [];
	const features = useSelection && !constructionIds.length && !workspace.sceneSelection.length && workspace.selectedFeatureId !== undefined
		? [workspace.selectedFeatureId] : [];
	const fromScene = useSelection && !constructionIds.length && !features.length;
	const faces = fromScene && !workspace.sceneSelection.some(pick => pick.face === undefined) ? workspace.selectedFaceRefs() : [];
	const bodies = fromScene && !faces.length ? workspace.selectedBodyIds(true) : [];
	const object: PatternObjectType = constructionIds.length ? 'construction' : features.length ? 'features'
		: faces.length ? 'faces' : bodies.length || hasBodies ? 'bodies' : 'construction';
	const selection: PatternSelection = saved
		? { object: saved.object, bodies: [...saved.bodies], faces: [...saved.faces], features: [...saved.features], constructionIds }
		: { object, bodies, faces, features, constructionIds };
	return { selection, hasPreselected: Boolean(constructionIds.length || features.length || faces.length || bodies.length) };
}

/** Whether patterns and mirrors copy a construction item: a spline follows its points instead. */
export function copiesConstruction(item: ConstructionItem): boolean {
	return constructionModes[item.mode].kind !== 'curve';
}

export const splineCopyRefusal = 'A spline is not copied: it follows its points.';

export function toggleId(ids: number[], id: number): number[] {
	return ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id];
}

export function toggleFace(faces: FacePick[], pick: FacePick): FacePick[] {
	const remaining = faces.filter(item => item.body !== pick.body || !sameFace(item.face, pick.face));
	return remaining.length === faces.length ? [...faces, pick] : remaining;
}
