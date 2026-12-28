import { BufferAttribute, OrthographicCamera, Vector3, type Box3 } from 'three';
import { fitCamera, type ModelCameraState } from '../camera';
import type { Point3 } from '../modelProtocol';
import { AgentError, viewLayers, type LayerItems, type StandardView, type ViewChange, type ViewLayer, type ViewState, type ViewWorkspace } from './protocol';

/** From the model to the viewer. */
export const viewDirections: Record<StandardView, Point3> = {
	home: [1, -1, 1], front: [0, -1, 0], back: [0, 1, 0], left: [-1, 0, 0], right: [1, 0, 0], top: [0, 0, 1], bottom: [0, 0, -1],
};

export interface LayerChange {
	layer: ViewLayer;
	/** All that is hidden of this layer afterwards. */
	hidden: Set<number>;
	/** What the agent asked to show or to hide. */
	chosen: number[];
}

/** What a change of the view needs of the application. */
export interface ViewHost {
	view(): ViewState;
	/** Opens a workspace, and waits until what it shows is built. Throws if it cannot. */
	openWorkspace(workspace: ViewWorkspace): Promise<void>;
	setLayers(changes: readonly LayerChange[]): void;
	/** Turns the camera and frames these bodies or components, or everything that shows. False if there is nothing to turn. */
	lookFrom(direction: Point3 | undefined, frame: readonly number[] | undefined): boolean | Promise<boolean>;
}

/** What `show` and `hide` make of the layers, given the items that each has. */
export function layerChanges({ layers }: ViewState, present: Record<ViewLayer, readonly number[]>, show: LayerItems = {}, hide: LayerItems = {}): LayerChange[] {
	return viewLayers.flatMap(layer => {
		const [shown, hiding] = [show[layer], hide[layer]];
		if (!shown && !hiding) return [];
		const ids = present[layer];
		const { group, hidden: before } = layers[layer];
		const listed = [shown, hiding].flatMap(items => Array.isArray(items) ? items : []);
		const unknown = listed.find(id => !ids.includes(id));
		if (unknown !== undefined) throw new AgentError('not_found', `The active part has no ${unknown} among its ${layer}. ${ids.length ? `These are: ${ids.join(', ')}.` : 'It has none.'}`);
		// What is shown of a layer that was off as a whole does not bring the rest of it back.
		const hidden = new Set(shown === 'all' ? [] : hiding === 'all' || !group ? [...before, ...ids] : before);
		if (Array.isArray(shown)) for (const id of shown) hidden.delete(id);
		if (Array.isArray(hiding)) for (const id of hiding) hidden.add(id);
		return [{ layer, hidden, chosen: shown === 'all' || hiding === 'all' ? [...ids] : listed }];
	});
}

/** The workspace, and what of the active part does not show. */
export function viewReport({ workspace, layers }: ViewState, present: Record<ViewLayer, readonly number[]>): Record<string, unknown> {
	const hidden = viewLayers.flatMap(layer => {
		const ids = present[layer].filter(id => !layers[layer].group || layers[layer].hidden.has(id));
		return ids.length ? [[layer, ids] as const] : [];
	});
	return { workspace, hidden: Object.fromEntries(hidden) };
}

export const directionOf = (view: ViewChange['view']): Point3 | undefined => typeof view === 'string' ? viewDirections[view] : view;

/** Of a window that nobody has opened yet: narrow enough for the model to fit in most. */
const usualAspect = 1.2;
const usualDistance = 240;

/** The camera that shows a box from a side, for a document without a 3D view. */
export function cameraFor(box: Box3, direction: Point3): ModelCameraState {
	const target = box.getCenter(new Vector3());
	const camera = new OrthographicCamera(-1, 1, 1, -1, 0.01, 10_000);
	camera.up.set(0, 0, 1);
	const looking = new Vector3(...direction).normalize();
	// Straight down or up, Y points up on the screen.
	if (Math.hypot(looking.x, looking.y) < 1e-6) looking.y = -1e-6;
	camera.position.copy(target).addScaledVector(looking, usualDistance);
	camera.lookAt(target);
	const corners = [box.min, box.max].flatMap(({ x }) => [box.min, box.max].flatMap(({ y }) => [box.min, box.max].flatMap(({ z }) => [x, y, z])));
	const fit = fitCamera(camera, target, usualAspect, [new BufferAttribute(new Float32Array(corners), 3)], box);
	const { left, right, top, bottom, position, zoom, near, far } = camera;
	return {
		position: position.toArray(), target: (fit?.target ?? target).toArray(), zoom, near, far, framingPlaneZ: fit?.planeZ ?? 0,
		projection: 'orthographic', halfHeight: (top - bottom) / 2, center: [(left + right) / 2, (top + bottom) / 2],
	};
}
