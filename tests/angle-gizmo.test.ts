import assert from 'node:assert/strict';
import test from 'node:test';
import { OrthographicCamera, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createAngleGizmo, snapAngle, type AngleDial } from '../frontend/src/angleGizmo';

type Listener = (event: Record<string, unknown>) => void;

class FakeElement {
	readonly attributes = new Map<string, string>();
	readonly children: FakeElement[] = [];
	readonly listeners = new Map<string, Listener[]>();
	readonly style: Record<string, string> = {};
	textContent = '';
	setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
	append(...nodes: FakeElement[]): void { this.children.push(...nodes); }
	prepend(...nodes: FakeElement[]): void { this.children.unshift(...nodes); }
	addEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
	}
	setPointerCapture(): void {}
	hasPointerCapture(): boolean { return false; }
	find(name: string): FakeElement {
		return this.all(name)[0] ?? assert.fail(`No ${name}`);
	}
	all(name: string): FakeElement[] {
		return [...this.attributes.get('class') === name ? [this] : [], ...this.children.flatMap(child => child.all(name))];
	}
	fire(type: string, x = 0, y = 0, keys: Record<string, unknown> = {}): void {
		const event = { isPrimary: true, button: 0, pointerId: 1, clientX: x, clientY: y, shiftKey: false,
			preventDefault() {}, stopPropagation() {}, ...keys };
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
}

/** A dial seen from above in the middle of an 800 × 600 view, one pixel for each unit. */
function setUp(t: { after: (restore: () => void) => void }, options: Partial<AngleDial> = {}) {
	const previous = globalThis.document;
	t.after(() => { globalThis.document = previous; });
	globalThis.document = { createElementNS: () => new FakeElement() } as unknown as Document;
	const camera = new OrthographicCamera(-400, 400, 300, -300, 1, 2000);
	camera.position.set(0, 0, 1000);
	camera.updateMatrixWorld();
	const host = { clientWidth: 800, clientHeight: 600, getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }) };
	const parent = new FakeElement();
	const changes: [number, boolean, number][] = [];
	let dial: AngleDial = { center: new Vector3(), zero: new Vector3(1, 0, 0), quarter: new Vector3(0, 1, 0), handles: [{ value: 0 }], ...options };
	const controls = { enabled: true };
	const gizmo = createAngleGizmo(parent as unknown as SVGElement, host as unknown as HTMLElement, () => camera, controls as OrbitControls, {
		onChange: (value, commit, index) => {
			changes.push([value, commit, index]);
			dial = { ...dial, handles: dial.handles.map((handle, i) => i === index ? { ...handle, value } : handle) };
			gizmo.update(dial);
		},
		onStateChange: () => gizmo.update(dial),
	});
	gizmo.update(dial);
	const at = (degrees: number, radius = 100): [number, number] =>
		[400 + radius * Math.cos(degrees * Math.PI / 180), 300 - radius * Math.sin(degrees * Math.PI / 180)];
	return { gizmo, parent, changes, controls, at, handles: () => parent.all('mircad-gizmo-handle-hit'), values: () => changes.map(([value]) => value) };
}

test('angles go in whole degrees and stop at each 15°', () => {
	assert.equal(snapAngle(37.4), 37);
	assert.equal(snapAngle(13), 15);
	assert.equal(snapAngle(-47.2), -45);
	assert.equal(snapAngle(12.4), 12);
	assert.equal(snapAngle(13.2, {}, true), 13);
	assert.ok(Object.is(snapAngle(-0.4), 0));
	assert.equal(snapAngle(88.2, { min: -89.9, max: 89.9 }), 88);
	assert.equal(snapAngle(200, { min: -89.9, max: 89.9 }), 89);
	assert.equal(snapAngle(-200, { min: -89.9, max: 89.9 }), -89);
	assert.equal(snapAngle(-0.6, { nonZero: true }), -1);
	assert.equal(snapAngle(1, { nonZero: true }), 1);
});

test('a dragged handle turns past a whole circle, and is committed once', t => {
	const { handles, changes, controls, at, values } = setUp(t, { handles: [{ value: 0, min: -360, max: 360 }] });
	const [handle] = handles();
	handle.fire('pointerdown', ...at(0));
	assert.equal(controls.enabled, false);
	assert.deepEqual(changes, []);
	for (const degrees of [8, 100, 190, 280, 368]) handle.fire('pointermove', ...at(degrees));
	assert.deepEqual(values(), [8, 100, 190, 280, 360]);
	// The handle waits at its limit until the pointer comes back to it.
	handle.fire('pointermove', ...at(364));
	handle.fire('pointermove', ...at(350));
	handle.fire('pointerup', ...at(350));
	handle.fire('lostpointercapture');
	assert.deepEqual(changes.slice(5), [[350, false, 0], [350, true, 0]]);
	assert.equal(controls.enabled, true);
});

test('pressing a handle keeps a value that was typed between steps', t => {
	const { handles, changes, at } = setUp(t, { handles: [{ value: 22.5 }] });
	handles()[0].fire('pointerdown', ...at(22.5));
	handles()[0].fire('pointerup', ...at(22.5));
	assert.deepEqual(changes, [[22.5, true, 0]]);
});

test('Shift leaves whole degrees without stops', t => {
	const { handles, at, values } = setUp(t);
	handles()[0].fire('pointerdown', ...at(0));
	handles()[0].fire('pointermove', ...at(44));
	handles()[0].fire('pointermove', ...at(43.8), { shiftKey: true });
	assert.deepEqual(values(), [45, 44]);
});

test('a pressed ring brings the nearest handle, each turning its own way', t => {
	const limits = { min: 0, max: 180 };
	const { parent, changes, at } = setUp(t, { handles: [{ value: 90, ...limits }, { value: 90, ...limits, turn: -1 }] });
	parent.find('angle-track-hit').fire('pointerdown', ...at(-50));
	parent.find('angle-track-hit').fire('pointermove', ...at(-70));
	assert.deepEqual(changes, [[50, false, 1], [70, false, 1]]);
});

test('a handle that shows half of the angle changes it twice as fast', t => {
	const { handles, at, values } = setUp(t, { handles: [{ value: 90, turn: 0.5 }] });
	handles()[0].fire('pointerdown', ...at(45));
	handles()[0].fire('pointermove', ...at(55));
	assert.deepEqual(values(), [110]);
});

test('a dial that rests as a short arc opens under the pointer and turns from there', t => {
	const { parent, handles, at, values } = setUp(t, { restSpan: 28 });
	assert.equal(parent.find('angle-zero').style.display, 'none');
	const track = parent.find('angle-track-hit');
	const short = track.attributes.get('d')!.length;
	track.fire('pointerenter', ...at(20));
	assert.ok(track.attributes.get('d')!.length > 3 * short);
	assert.equal(parent.find('angle-zero').style.display, '');
	track.fire('pointerdown', ...at(20));
	track.fire('pointermove', ...at(50));
	assert.deepEqual(values(), [30]);
	track.fire('pointerup', ...at(50));
	track.fire('pointerleave');
	assert.equal(track.attributes.get('d')!.length < 2 * short, true);
	assert.equal(handles().length, 1);
});

test('ticks stand at each 15° of the arc, and those at 15° and 90° are short', t => {
	const { parent } = setUp(t, { range: [-90, 90] });
	const lengths = (name: string) => [...parent.find(name).attributes.get('d')!.matchAll(/M([\d.]+) ([\d.]+)L([\d.]+) ([\d.]+)/g)]
		.map(([, ...ends]) => ends.map(Number)).map(([a, b, c, d]) => Math.hypot(a - c, b - d));
	for (const [name, count, length] of [['angle-tick', 8, 4], ['angle-tick medium', 2, 5.5], ['angle-tick major', 3, 7]] as const) {
		const found = lengths(name);
		assert.equal(found.length, count, name);
		for (const value of found) assert.ok(Math.abs(value - length) < 0.2, `${name}: ${value}`);
	}
});

test('a drag ends when its tool closes', t => {
	const { gizmo, handles, controls, changes, at } = setUp(t);
	handles()[0].fire('pointerdown', ...at(0));
	gizmo.update(undefined);
	assert.equal(gizmo.isDragging(), false);
	assert.equal(controls.enabled, true);
	assert.deepEqual(changes, []);
});
