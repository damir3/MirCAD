import assert from 'node:assert/strict';
import test from 'node:test';
import { Mesh, OrthographicCamera, Scene, Vector2, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createChamferGizmo } from '../frontend/src/chamferGizmo';
import { createCoilGizmo, type CoilGizmoState } from '../frontend/src/coilGizmo';
import { createFilletGizmo } from '../frontend/src/filletGizmo';
import { VIEWPORT_STYLES } from '../frontend/src/styles';
import type { ChamferFrame, ChamferParameters, FilletParameters } from '../frontend/src/modelProtocol';
import { createPullGizmo } from '../frontend/src/pullGizmo';
import { createTabSlotGizmo, type TabSlotGizmoKey, type TabSlotGizmoState } from '../frontend/src/tabSlotGizmo';
import { createTransformGizmo, type TransformGizmoState } from '../frontend/src/transformGizmo';

type Point = [number, number, number];

class FakeElement {
	readonly attributes = new Map<string, string>();
	readonly children: FakeElement[] = [];
	readonly style: Record<string, string> = {};
	readonly classList = { toggle() {}, add() {}, remove() {} };
	textContent = '';
	setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
	append(...nodes: FakeElement[]): void { this.children.push(...nodes); }
	prepend(...nodes: FakeElement[]): void { this.children.unshift(...nodes); }
	readonly listeners: [string, (event: Record<string, unknown>) => void][] = [];
	addEventListener(type: string, listener: (event: Record<string, unknown>) => void): void { this.listeners.push([type, listener]); }
	setPointerCapture(): void {}
	hasPointerCapture(): boolean { return false; }
	fire(type: string, x: number, z: number): void {
		const event = { ...pointer(x, z), isPrimary: true, button: 0, preventDefault() {}, stopPropagation() {} };
		for (const [name, listener] of this.listeners) if (name === type) listener(event);
	}
	all(name: string): FakeElement[] {
		return [...this.attributes.get('class') === name ? [this] : [], ...this.children.flatMap(child => child.all(name))];
	}
}

/** The front view (X to the right, Z up) in an 800 × 600 window, ten pixels for each millimeter. */
function setUp(t: { after: (restore: () => void) => void }) {
	const previous = globalThis.document;
	t.after(() => { globalThis.document = previous; });
	globalThis.document = { createElementNS: () => new FakeElement() } as unknown as Document;
	const camera = new OrthographicCamera(-40, 40, 30, -30, 1, 2000);
	camera.up.set(0, 0, 1);
	camera.position.set(0, -1000, 0);
	camera.lookAt(0, 0, 0);
	camera.updateMatrixWorld();
	const overlay = new FakeElement();
	const host = Object.assign(overlay, {
		clientWidth: 800, clientHeight: 600, getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
	}) as unknown as HTMLElement;
	const scene = new Scene();
	const controls = { enabled: true } as OrbitControls;
	return { host, overlay, scene, controls, getCamera: () => camera };
}

/** The pointer over a point of the view, in millimeters. */
const over = (x: number, z: number) => new Vector2(x / 40, z / 30);
const pointer = (x: number, z: number, shiftKey = false, pointerId = 1) =>
	({ pointerId, shiftKey, clientX: 400 + 10 * x, clientY: 300 - 10 * z }) as PointerEvent;

interface Draggable {
	beginDrag(event: PointerEvent, ndc: Vector2): boolean;
	moveDrag(event: PointerEvent, ndc: Vector2): boolean;
	endDrag(event: PointerEvent): boolean;
	isDragging(): boolean;
}

/** Presses at the first point, goes through the others and lets go. */
function drag(gizmo: Draggable, [from, ...path]: [number, number][], shift = false): void {
	assert.ok(gizmo.beginDrag(pointer(...from), over(...from)), `nothing to hold at ${from}`);
	assert.ok(gizmo.isDragging());
	for (const point of path) gizmo.moveDrag(pointer(...point, shift), over(...point));
	assert.ok(gizmo.endDrag(pointer(...path.at(-1)!)));
	assert.ok(!gizmo.isDragging());
}

/** Where the visible arrow heads stand and point: only they are drawn at the order of cones. */
function heads(scene: Scene): { at: Vector3; dir: Vector3 }[] {
	const found: { at: Vector3; dir: Vector3 }[] = [];
	scene.traverseVisible(object => {
		if (object instanceof Mesh && object.renderOrder === VIEWPORT_STYLES.renderOrder.gizmoCone) {
			found.push({ at: object.position.clone(), dir: new Vector3(0, 1, 0).applyQuaternion(object.quaternion).round() });
		}
	});
	return found;
}

const noRender = { requestRender() {} };
/** A square edge along Y, with material to the left of it and below. */
const edge: ChamferFrame = {
	origin: [0, 0, 0], dir1: [-1, 0, 0], dir2: [0, 0, -1], wedge: Math.PI / 2, startPoint: [-20, 0, 0], endPoint: [20, 0, 0],
} as ChamferFrame;
const half = Math.SQRT1_2;

function pull(t: Parameters<typeof setUp>[0], distance: number, limits?: { min: number; max: number }) {
	const view = setUp(t);
	const changes: [number, boolean][] = [];
	const gizmo = createPullGizmo(view.host, view.scene, view.getCamera, view.controls, {
		...noRender, onChange: (value, commit) => changes.push([value, commit]),
	}, limits);
	gizmo.setState({ frame: { origin: [0, 0, 0], normal: [0, 0, 1] }, distance });
	return { ...view, gizmo, changes };
}

test('the Pull arrow goes in whole millimeters, and in tenths with Shift', t => {
	const { gizmo, changes, controls } = pull(t, 0);
	drag(gizmo, [[0, 2], [0, 5.3], [0, 9.4]]);
	assert.deepEqual(changes, [[3, false], [7, false], [7, true]]);
	assert.ok(controls.enabled);
	changes.length = 0;
	drag(gizmo, [[0, 9], [0, 9.26]], true);
	assert.deepEqual(changes, [[7.3, false], [7.3, true]]);
});

test('the Pull arrow points where the face goes', t => {
	const { gizmo, scene, changes } = pull(t, 0);
	assert.deepEqual(heads(scene)[0].dir.toArray(), [0, 0, 1]);
	drag(gizmo, [[0, 2], [0, -6]]);
	assert.deepEqual(changes.at(-1), [-8, true]);
	assert.deepEqual(heads(scene)[0].dir.toArray(), [0, 0, -1]);
	assert.ok(heads(scene)[0].at.z < -8);
	assert.equal(gizmo.hitTarget(over(0, -6)), undefined);
	assert.notEqual(gizmo.hitTarget(over(0, -10)), undefined);
});

test('a Shell arrow keeps to its limits and moves in halves', t => {
	const view = setUp(t);
	const values: number[] = [];
	const gizmo = createPullGizmo(view.host, view.scene, view.getCamera, view.controls, {
		...noRender, onChange: value => values.push(value),
	}, { min: 0.1, max: 10, step: 0.5 });
	// The arrow stands at the frame, which has moved by the thickness already.
	gizmo.setState({ frame: { origin: [0, 0, 2], normal: [0, 0, 1] }, distance: 2, frameDistance: 2 });
	drag(gizmo, [[0, 4], [0, 5.4], [0, -9], [0, 25]]);
	assert.deepEqual(values, [3.5, 0.1, 10, 10]);
	values.length = 0;
	drag(gizmo, [[0, 12], [0, 8.03]], true);
	assert.deepEqual(values, [6.05, 6.05]);
});

test('the Chamfer arrows set equal, two and angled distances', t => {
	const view = setUp(t);
	const changes: ChamferParameters[] = [];
	const gizmo = createChamferGizmo(view.host, view.scene, view.getCamera, view.controls, {
		...noRender, onChange: parameters => changes.push(parameters),
	});
	const set = (parameters: ChamferParameters) => {
		changes.length = 0;
		gizmo.setState({ frame: edge, parameters });
	};
	set({ type: 'equal_distance', distance: 0 });
	// The arrow leans between the faces, and its tip is at the chamfer: cos 45° of the distance away.
	drag(gizmo, [[half, half], [half - 3 * 0.5, half - 3 * 0.5]]);
	assert.deepEqual(changes.at(-1), { type: 'equal_distance', distance: 3 });

	set({ type: 'two_distances', distance1: 4, distance2: 6 });
	assert.equal(heads(view.scene).length, 2);
	drag(gizmo, [[-3, 0], [-5.2, 0]]);
	assert.deepEqual(changes.at(-1), { type: 'two_distances', distance1: 6, distance2: 6 });
	drag(gizmo, [[0, -5], [0, 30]]);
	assert.deepEqual(changes.at(-1), { type: 'two_distances', distance1: 6, distance2: 0.1 });

	set({ type: 'distance_angle', distance: 4, angle: 30, flip: true });
	assert.equal(heads(view.scene).length, 1);
	drag(gizmo, [[0, -3], [0, -4.5]]);
	assert.deepEqual(changes.at(-1), { type: 'distance_angle', distance: 5.5, angle: 30, flip: true });
});

test('the Fillet arrows set radii, a chord and two offsets', t => {
	const view = setUp(t);
	const changes: FilletParameters[] = [];
	const gizmo = createFilletGizmo(view.host, view.scene, view.getCamera, view.controls, {
		...noRender, onChange: parameters => changes.push(parameters),
	});
	const set = (parameters: FilletParameters) => {
		changes.length = 0;
		gizmo.setState({ frame: edge, parameters });
	};
	set({ type: 'constant', radius: 0 });
	const radiusScale = Math.SQRT2 - 1;
	drag(gizmo, [[half, half], [half - 5 * radiusScale * half, half - 5 * radiusScale * half]]);
	assert.deepEqual(changes.at(-1), { type: 'constant', radius: 5 });

	set({ type: 'chord', length: 0 });
	const chordScale = radiusScale / Math.SQRT2;
	drag(gizmo, [[half, half], [half - 4 * chordScale * half, half - 4 * chordScale * half]]);
	assert.deepEqual(changes.at(-1), { type: 'chord', length: 4 });

	set({ type: 'asymmetric', offset1: 4, offset2: 6, flip: true });
	drag(gizmo, [[0, -3], [0, -4.5]]);
	assert.deepEqual(changes.at(-1), { type: 'asymmetric', offset1: 5.5, offset2: 6, flip: true });

	// One end can go down to nothing, as long as the other does not.
	set({ type: 'variable', startRadius: 5, endRadius: 5 });
	const back = 5 * radiusScale * half;
	drag(gizmo, [[20 - back + half, -back + half], [20 + 10, 10]]);
	assert.deepEqual(changes.at(-1), { type: 'variable', startRadius: 5, endRadius: 0 });
	drag(gizmo, [[-20 - back + half, -back + half], [-10, 10]]);
	assert.deepEqual(changes.at(-1), { type: 'variable', startRadius: 0.1, endRadius: 0 });
});

function coil(t: Parameters<typeof setUp>[0], state: Partial<CoilGizmoState> = {}) {
	const view = setUp(t);
	const changes: [string, number][] = [];
	const gizmo = createCoilGizmo(view.host, view.scene, view.getCamera, view.controls, {
		...noRender, onChange: (key, value) => changes.push([key, value]),
	});
	const set = (next: Partial<CoilGizmoState>) => gizmo.setState({
		origin: [0, 0, 0], x: [1, 0, 0], y: [0, 1, 0], reverse: false,
		diameter: 10, rise: 15, angle: 0, reach: 1.5, ...next,
	});
	set(state);
	/** Turns the dial from one point to others: its middle is at the end of the height, 10 mm from its ring. */
	const turn = ([from, ...path]: [number, number][]) => {
		const [hit] = view.overlay.all('mircad-gizmo-handle-hit');
		hit.fire('pointerdown', ...from);
		assert.ok(gizmo.isDragging());
		for (const point of path) hit.fire('pointermove', ...point);
		hit.fire('pointerup', ...path.at(-1)!);
		assert.ok(!gizmo.isDragging());
	};
	return { ...view, gizmo, changes, set, turn };
}

test('the Coil arrows set its diameter and height', t => {
	const { gizmo, changes, scene, set } = coil(t);
	const [across, up] = heads(scene);
	assert.deepEqual([across.dir.toArray(), up.dir.toArray()], [[-1, 0, 0], [0, 0, 1]]);
	assert.ok(across.at.x < -5 && up.at.z > 15);
	// The arrow stands at the side, so the diameter grows twice as fast.
	drag(gizmo, [[-7, 0], [-10, 0]]);
	assert.deepEqual(changes, [['diameter', 16]]);
	changes.length = 0;
	drag(gizmo, [[0, 17], [0, 22.2], [0, -30]]);
	assert.deepEqual(changes, [['height', 20], ['height', 0.1]]);
	set({ reverse: true });
	assert.deepEqual(heads(scene)[1].dir.toArray(), [0, 0, -1]);
	drag(gizmo, [[0, -17], [0, -20]]);
	assert.deepEqual(changes.at(-1), ['height', 18]);
});

test('the Coil dial leans its side out and in, but not up to the axis', t => {
	const { changes, set, turn } = coil(t);
	const at = (degrees: number): [number, number] => [10 * Math.sin(degrees * Math.PI / 180), 15 + 10 * Math.cos(degrees * Math.PI / 180)];
	turn([at(0), at(20)]);
	assert.deepEqual(changes.at(-1), ['coilAngle', 20]);
	set({});
	// 3.5 mm are left between the section and the axis, over 15 mm of height: 13.1°.
	turn([at(0), at(-40)]);
	assert.deepEqual(changes.at(-1), ['coilAngle', -13]);
	set({ reverse: true });
	const down = (degrees: number): [number, number] => [at(degrees)[0], -at(degrees)[1]];
	turn([down(0), down(33)]);
	assert.deepEqual(changes.at(-1), ['coilAngle', 33]);
});

test('a Coil that narrows keeps its diameter and height clear of the axis', t => {
	const { gizmo, changes, set } = coil(t, { angle: -10 });
	drag(gizmo, [[-7, 0], [-1, 0]]);
	// 2 × (1.5 + 15 tan 10°) = 8.29
	assert.deepEqual(changes.at(-1), ['diameter', 8.3]);
	set({ angle: -10 });
	drag(gizmo, [[0, 17], [0, 40]]);
	// 3.5 / tan 10° = 19.85
	assert.deepEqual(changes.at(-1), ['height', 19.8]);
});

test('the value of a Coil arrow or dial is active only under the pointer or in a drag', t => {
	const { gizmo, overlay } = coil(t);
	const active = () => overlay.all('mircad-gizmo-pill active').filter(pill => pill.style.display !== 'none').map(pill => pill.children[1].textContent);
	assert.deepEqual(active(), []);
	const height = gizmo.hitTarget(over(0, 17));
	assert.notEqual(height, undefined);
	gizmo.setHoveredTarget(height);
	assert.deepEqual(active(), ['Height 15 mm']);
	gizmo.setHoveredTarget(undefined);
	assert.deepEqual(active(), []);
	assert.ok(gizmo.beginDrag(pointer(0, 17), over(0, 17)));
	gizmo.moveDrag(pointer(0, 22), over(0, 22));
	assert.deepEqual(active(), ['Height 20 mm']);
	gizmo.endDrag(pointer(0, 22));
	assert.deepEqual(active(), []);
	const [knob] = overlay.all('mircad-gizmo-handle-hit').filter(hit => hit.style.display !== 'none');
	knob.fire('pointerenter', 0, 30);
	assert.deepEqual(active(), ['0°']);
	knob.fire('pointerleave', 0, 30);
	assert.deepEqual(active(), []);
});

test('the Coil shows only what its type has', t => {
	const { gizmo, scene, overlay, set } = coil(t);
	assert.equal(heads(scene).length, 2);
	assert.equal(overlay.all('mircad-gizmo-handle-hit').length, 1);
	set({ rise: undefined });
	assert.equal(heads(scene).length, 1);
	assert.ok(!gizmo.isActive());
	gizmo.setState(undefined);
	assert.equal(heads(scene).length, 0);
});

function transform(t: Parameters<typeof setUp>[0], state: Partial<TransformGizmoState>) {
	const view = setUp(t);
	const changes: [Point, boolean][] = [];
	const gizmo = createTransformGizmo(view.host, view.scene, view.getCamera, view.controls, {
		...noRender, onChange: ({ translation }, commit) => changes.push([translation, commit]),
	});
	const set = (next: Partial<TransformGizmoState>) => gizmo.setState({
		origin: [0, 0, 0], translation: [0, 0, 0], rotation: [0, 0, 0], rotateAxes: [], ...next,
	});
	set(state);
	return { ...view, gizmo, changes, set };
}

test('Move arrows go along their axes, and a square in its plane', t => {
	const { gizmo, changes, scene } = transform(t, {});
	// The Y arrow looks at the viewer from the middle, so only X and Z are to the side.
	assert.equal(heads(scene).length, 3);
	drag(gizmo, [[8, 0], [11.4, 7]]);
	assert.deepEqual(changes, [[[3, 0, 0], false], [[3, 0, 0], true]]);
	changes.length = 0;
	drag(gizmo, [[2.5, 2.5], [4.6, -1.4]]);
	assert.deepEqual(changes.at(-1), [[5, 0, -4], true]);
});

test('an arrow held by its tail turns over at negative distances, when asked to', t => {
	const distance = { translateAxes: ['z'], translatePlanes: [], arrowAnchor: 'tail' } as const;
	const { gizmo, changes, scene, set } = transform(t, { ...distance, flipNegativeAxes: true });
	drag(gizmo, [[0, 2], [0, -4.2]]);
	assert.deepEqual(changes.at(-1), [[0, 0, -6], true]);
	assert.deepEqual(heads(scene)[0].dir.toArray(), [0, 0, -1]);
	set({ ...distance, translation: [0, 0, -6] });
	assert.deepEqual(heads(scene)[0].dir.toArray(), [0, 0, 1]);
});

test('arrows take steps of their own, or none', t => {
	const { gizmo, changes, set } = transform(t, { steps: [1, 1, 0.1], translatePlanes: [] });
	drag(gizmo, [[0, 8], [0, 9.23]]);
	assert.deepEqual(changes.at(-1)![0], [0, 0, 1.2]);
	set({ steps: [1, 1, 0.1], translatePlanes: [] });
	drag(gizmo, [[0, 8], [0, 9.23]], true);
	assert.deepEqual(changes.at(-1)![0], [0, 0, 1.23]);
	set({ stepless: true, translatePlanes: [] });
	drag(gizmo, [[0, 8], [0, 9.2345]]);
	assert.ok(Math.abs(changes.at(-1)![0][2] - 1.2345) < 1e-9);
});

test('a drag belongs to its pointer, and ends with its tool', t => {
	const { gizmo, changes, controls } = pull(t, 0);
	assert.ok(!gizmo.beginDrag(pointer(5, 5), over(5, 5)));
	assert.ok(gizmo.beginDrag(pointer(0, 2), over(0, 2)));
	assert.ok(!controls.enabled);
	assert.ok(!gizmo.moveDrag(pointer(0, 9, false, 2), over(0, 9)));
	assert.ok(!gizmo.endDrag(pointer(0, 9, false, 2)));
	assert.deepEqual(changes, []);
	gizmo.setState(undefined);
	assert.ok(!gizmo.isDragging() && !gizmo.isActive() && controls.enabled);
	assert.equal(gizmo.hitTarget(over(0, 2)), undefined);
});

test('Tab & Slot arrows set the width on both sides of a tab, and each offset from its own end', t => {
	const view = setUp(t);
	const changes: [TabSlotGizmoKey, number][] = [];
	const gizmo = createTabSlotGizmo(view.host, view.scene, view.getCamera, view.controls, {
		...noRender, onChange: (key, value) => {
			changes.push([key, value]);
			// The panel takes the value and gives it back.
			const [start, end] = given.offsets;
			given = { ...given, ...(key === 'width' ? { width: value } : { offsets: key === 'start' ? [value, end] : [start, value] }) };
			gizmo.setState({ joint, step: given });
		},
	});
	// An edge 30 mm long with one tab, 10 mm wide and 4 mm long, in its middle.
	const joint = {
		joint: 0, wall: { body: 1, face: { feature: 1, role: 'end' } }, start: [-15, 0, 0], edge: 30, along: [1, 0, 0], out: [0, 0, 1],
		count: 1, width: 10, length: 4, slot: [10.2, 2.2], gap: 0,
	} as TabSlotGizmoState['joint'];
	const step: TabSlotGizmoState['step'] = {
		make: 'both', layout: 'tabs', ends: 'gaps', count: null, width: null, offsets: [0, 0], clearance: 0.1, tabCorners: { shape: 'none', size: 1 }, slotRelief: { shape: 'none', cutter: 2 },
	};
	let given = step;
	const reset = () => gizmo.setState({ joint, step: given = step });
	reset();
	assert.deepEqual(heads(view.scene).map(({ dir }) => dir.x), [1, 1, -1]);
	drag(gizmo, [[7, 4], [9, 4]]);
	assert.deepEqual(changes.at(-1), ['width', 14]);
	reset();
	drag(gizmo, [[7, 4], [40, 4]]);
	assert.deepEqual(changes.at(-1), ['width', 30], 'as wide as the edge');
	reset();
	drag(gizmo, [[-13, 0], [-10, 0]]);
	assert.deepEqual(changes.at(-1), ['start', 3]);
	drag(gizmo, [[13, 0], [8, 0]]);
	assert.deepEqual(changes.at(-1), ['end', 5]);
	drag(gizmo, [[8, 0], [20, 0]]);
	assert.deepEqual(changes.at(-1), ['end', 0]);

	// On a short edge, no value covers another.
	gizmo.setState({ joint: { ...joint, start: [-3, 0, 0], edge: 6, width: 2, length: 1 }, step });
	const pills = view.overlay.all('mircad-gizmo-pill').filter(pill => pill.style.display !== 'none').map(pill => {
		const [x, y, w, h] = ['x', 'y', 'width', 'height'].map(name => Number(pill.children[0].attributes.get(name)));
		return { x, y, w, h };
	});
	assert.equal(pills.length, 3);
	pills.forEach((a, i) => pills.slice(0, i).forEach(b => assert.ok(a.x >= b.x + b.w || b.x >= a.x + a.w || a.y >= b.y + b.h || b.y >= a.y + a.h, JSON.stringify([a, b]))));
	gizmo.setState(undefined);
	assert.equal(heads(view.scene).length, 0);
});
