import { Vector3, type Scene } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createArrowGizmo, type ArrowControl, type ArrowHandle } from './arrowGizmo';
import type { ViewportCamera } from './camera';
import { svgEl } from './gizmoSvg';
import { cutterReach, fingerParts, type TabSlotMade, type TabSlotStep } from './modelProtocol';
import { cutsTabCorners, relievesSlots } from './project';

/** What counts for the arrows of one edge: how it lies, and the sizes that the tabs on it share. */
export interface TabSlotGizmoState {
	joint: TabSlotMade['joints'][number];
	step: Pick<TabSlotStep, 'make' | 'layout' | 'ends' | 'count' | 'width' | 'offsets' | 'clearance' | 'tabCorners' | 'slotRelief'>;
}

export type TabSlotGizmoKey = 'width' | 'start' | 'end';

const least = 0.1;
/** Between two slots, as the kernel asks for it. */
const strip = 0.001;
/** The nearest tenth within a limit. */
const below = (limit: number) => Math.floor(limit * 10 + 1e-6) / 10;
const above = (limit: number) => Math.ceil(limit * 10 - 1e-6) / 10;

/** The narrowest tab that has room for its corners, and whose slot is wide enough and has room for the cutter. */
function narrowest(step: TabSlotGizmoState['step']): number {
	const { shape, cutter } = step.slotRelief;
	return above(Math.max(least, strip - 2 * step.clearance, cutsTabCorners(step) ? 2 * step.tabCorners.size : 0, relievesSlots(step) && shape === 'dogbone' ? cutter - 2 * step.clearance : 0));
}

/** Arrows for both offsets, at the ends of the edge, and for the width of tabs, at the side of one. That of fingers follows from their number. */
export function tabSlotArrows({ joint, step }: TabSlotGizmoState): (ArrowHandle & { key: TabSlotGizmoKey })[] {
	const { edge, gap, length, angle } = joint;
	const [before, after] = step.offsets;
	const start = new Vector3(...joint.start), along = new Vector3(...joint.along), out = new Vector3(...joint.out);
	const count = step.count ?? 1, room = edge - before - after;
	// Beside each of several tabs there has to be room for its slot.
	const beside = count > 1 ? 2 * Math.max(0, step.clearance + cutterReach(step.slotRelief)) + strip : 0;
	const min = narrowest(step), fingers = step.layout === 'fingers';
	// A width that is not given is half of the share of a tab at most.
	const needed = fingers ? fingerParts(step.count ?? (step.ends === 'gaps' ? 1 : 2), step.ends) * Math.max(min, beside) : count * (step.width !== null ? step.width + beside : 2 * Math.max(min, beside));

	const width = step.width ?? joint.width;
	const center = before + (Math.floor((joint.count - 1) / 2) + 0.5) * room / joint.count;
	const offset = (key: TabSlotGizmoKey, origin: Vector3, direction: Vector3, value: number, other: number, label: string) => (
		{ key, origin, direction, value, label, anchor: 'tail' as const, min: 0, max: Math.max(0, below(edge - other - needed)) });
	return [
		...fingers ? [] : [{
			key: 'width' as const, origin: start.clone().addScaledVector(along, center).addScaledVector(out, step.make === 'slots' ? gap / Math.sin(angle * Math.PI / 180) : length),
			direction: along, value: width, scale: 0.5, label: 'Width', anchor: 'tail' as const, min, max: Math.max(min, below(room / count - beside)),
		}],
		offset('start', start, along, before, after, 'Start'),
		offset('end', start.clone().addScaledVector(along, edge), along.clone().negate(), after, before, 'End'),
	];
}

/** The arrows of Tab & Slot, at the edge selected last. */
export function createTabSlotGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: {
		onChange: (key: TabSlotGizmoKey, value: number) => void;
		requestRender: () => void;
	},
): ArrowControl<number> & { setState: (next: TabSlotGizmoState | undefined) => void } {
	const svg = svgEl('svg', { class: 'mircad-arrow-gizmo', 'aria-hidden': 'true' });
	host.append(svg);
	let keys: readonly TabSlotGizmoKey[] = [];
	const { update, pill: _pill, ...arrows } = createArrowGizmo(svg, host, scene, getCamera, controls, {
		onChange: (value, _commit, index) => callbacks.onChange(keys[index], value),
		requestRender: callbacks.requestRender,
	});
	return {
		...arrows,
		setState: state => {
			const handles = state ? tabSlotArrows(state) : [];
			keys = handles.map(({ key }) => key);
			update(handles);
		},
	};
}
