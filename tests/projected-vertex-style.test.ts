import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OrthographicCamera, PerspectiveCamera, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { ViewportCamera } from '../frontend/src/camera';
import { createConstructionGizmo } from '../frontend/src/constructionGizmo';
import { sketchPoint, type SketchPlane } from '../frontend/src/modelProtocol';
import { createViewportGrid } from '../frontend/src/viewportGrid';
import { projectionGeometry } from '../integration/sketcher-projection.ts';
import type { ProjectedEdge } from '../frontend/src/sketchProtocol.ts';
import { COLORS, SVGRenderer } from '../vendor/svg-sketcher/src/canvas/renderer.ts';
import { HighlightManager } from '../vendor/svg-sketcher/src/canvas/highlightManager.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { Viewport } from '../vendor/svg-sketcher/src/canvas/viewport.ts';
import type { ToolContext } from '../vendor/svg-sketcher/src/canvas/tools/types.ts';

class FakeClassList {
	private readonly set = new Set<string>();
	add(...names: string[]) { for (const name of names) if (name) this.set.add(name); }
	remove(...names: string[]) { for (const name of names) this.set.delete(name); }
	contains(name: string) { return this.set.has(name); }
	toString() { return [...this.set].join(' '); }
}

class FakeSvgElement {
	readonly tagName: string;
	readonly classList = new FakeClassList();
	readonly attributes = new Map<string, string>();
	readonly children: FakeSvgElement[] = [];
	readonly style: Record<string, string> = {};
	readonly clientWidth = 800;
	readonly clientHeight = 600;
	textContent = '';

	constructor(tagName: string) {
		this.tagName = tagName;
	}

	set innerHTML(_value: string) {
		this.children.length = 0;
	}

	setAttribute(name: string, value: string): void {
		const str = String(value);
		this.attributes.set(name, str);
		if (name === 'class') {
			for (const cls of str.split(/\s+/)) this.classList.add(cls);
		}
	}

	getAttribute(name: string): string | null {
		return this.attributes.get(name) ?? null;
	}

	hasAttribute(name: string): boolean {
		return this.attributes.has(name);
	}

	toggleAttribute(name: string, enabled: boolean): void {
		if (enabled) this.attributes.set(name, '');
		else this.attributes.delete(name);
	}

	appendChild(child: FakeSvgElement): FakeSvgElement {
		this.children.push(child);
		return child;
	}

	append(...children: FakeSvgElement[]): void {
		this.children.push(...children);
	}

	replaceChildren(...children: FakeSvgElement[]): void {
		this.children.splice(0, this.children.length, ...children);
	}

	hasChildNodes(): boolean {
		return this.children.length > 0;
	}

	addEventListener(): void {}

	querySelectorAll(selector: string): FakeSvgElement[] {
		const out: FakeSvgElement[] = [];
		const dataIdMatch = /^\[data-id="(.+)"\]$/.exec(selector);
		const targetId = dataIdMatch?.[1].replace(/\\(["\\])/g, '$1');
		const walk = (node: FakeSvgElement) => {
			for (const child of node.children) {
				if (targetId !== undefined) {
					if (child.getAttribute('data-id') === targetId) out.push(child);
				} else if (selector.startsWith('.') && child.classList.contains(selector.slice(1))) {
					out.push(child);
				}
				walk(child);
			}
		};
		walk(this);
		return out;
	}
}

test('shallow orthographic grid spans the viewport beyond both model clipping planes', () => {
	const previousDocument = globalThis.document;
	globalThis.document = {
		createElementNS: (_ns: string, tag: string) => new FakeSvgElement(tag),
		createDocumentFragment: () => new FakeSvgElement('fragment'),
	} as unknown as Document;

	try {
		const host = new FakeSvgElement('div');
		const grid = createViewportGrid(host as unknown as HTMLElement);
		const camera = new OrthographicCamera(-40, 40, 30, -30, 1, 200);
		camera.position.set(0, -100, 10);
		camera.up.set(0, 0, 1);
		const target = new Vector3();
		camera.lookAt(target);
		grid.render(camera, target, host.clientWidth, host.clientHeight);

		const [minor, major] = host.children[0].children;
		for (const path of [minor, major]) {
			assert.match(path.getAttribute('d')!, /M [\d.]+ 600\.0 L [\d.]+ 0\.0/);
		}
		for (const y of [-200, 200]) {
			assert.deepEqual(grid.snapCoordinates([0, y, 0]), [0, y]);
		}
	} finally {
		globalThis.document = previousDocument;
	}
});

test('perspective grid spacing follows each projected axis independently of the far plane', () => {
	const previousDocument = globalThis.document;
	globalThis.document = {
		createElementNS: (_ns: string, tag: string) => new FakeSvgElement(tag),
		createDocumentFragment: () => new FakeSvgElement('fragment'),
	} as unknown as Document;

	try {
		const host = new FakeSvgElement('div');
		const grid = createViewportGrid(host as unknown as HTMLElement);
		const camera = new PerspectiveCamera(35, 4 / 3, 0.1, 10000);
		camera.up.set(0, 0, 1);
		const target = new Vector3();
		for (const far of [10000, 1000000]) {
			camera.far = far;
			camera.updateProjectionMatrix();
			for (const alongY of [true, false]) {
				camera.position.set(alongY ? 0 : -100, alongY ? -100 : 0, 10);
				camera.lookAt(target);
				grid.render(camera, target, host.clientWidth, host.clientHeight);
				const labels = host.querySelectorAll('.grid-label');
				const firstTick = (x: boolean) => Math.min(...labels
					.filter(label => label.hasAttribute('transform') === x)
					.map(label => Math.abs(Number(label.textContent))));
				assert.equal(firstTick(true), alongY ? 10 : 100);
				assert.equal(firstTick(false), alongY ? 100 : 10);
				const [x, y] = alongY ? [2, 20] : [20, 2];
				assert.deepEqual(grid.snapCoordinates([x, y, 0]), [x, y]);
			}
		}
	} finally {
		globalThis.document = previousDocument;
	}
});

test('both perspective grid directions reach the same edge below the horizon', () => {
	const previousDocument = globalThis.document;
	globalThis.document = {
		createElementNS: (_ns: string, tag: string) => new FakeSvgElement(tag),
		createDocumentFragment: () => new FakeSvgElement('fragment'),
	} as unknown as Document;

	try {
		const host = new FakeSvgElement('div');
		const grid = createViewportGrid(host as unknown as HTMLElement);
		const camera = new PerspectiveCamera(35, 4 / 3, 0.1, 10000);
		camera.up.set(0, 0, 1);
		camera.position.set(50, -100, 15);
		const target = new Vector3();
		camera.lookAt(target);
		grid.render(camera, target, host.clientWidth, host.clientHeight);

		const [minor, major] = host.children[0].children;
		const horizon = new Vector3(-50, 100, 0).transformDirection(camera.matrixWorldInverse)
			.applyMatrix4(camera.projectionMatrix);
		const horizonY = (1 - horizon.y) * host.clientHeight / 2;
		const edges = new Set<number>();
		for (const path of [minor, major]) {
			const slopes = new Set<number>();
			for (const match of path.getAttribute('d')!.matchAll(/M (\S+) (\S+) L (\S+) (\S+)/g)) {
				const [x1, y1, x2, y2] = match.slice(1).map(Number);
				const x = y1 < y2 ? x1 : x2;
				if (x <= 0 || x >= host.clientWidth) continue;
				edges.add(Math.min(y1, y2));
				slopes.add(Math.sign((x2 - x1) * (y2 - y1)));
			}
			assert.deepEqual(slopes, new Set([-1, 1]));
		}
		assert.equal(edges.size, 1);
		const [edge] = edges;
		assert.ok(edge > horizonY + 1 && edge < host.clientHeight / 2);

		// The camera has no roll, so the fade runs straight down from that edge.
		const { style } = host.children[0];
		const [, angle, stops] = /^linear-gradient\((\S+)rad, (.+)\)$/.exec(style.maskImage)!;
		assert.ok(Math.abs(Math.abs(Number(angle)) - Math.PI) < 1e-4);
		const fade = [...stops.matchAll(/\/ (\S+)\) (\S+)px/g)].map(match => match.slice(1).map(Number));
		assert.equal(fade[0][0], 0);
		assert.ok(Math.abs(fade[0][1] - edge) < 0.2);
		assert.equal(fade.at(-1)![0], 1);
		assert.ok(fade.at(-1)![1] > edge + 10 && fade.at(-1)![1] < host.clientHeight / 2);

		camera.position.set(0, -0.001, 100);
		camera.lookAt(target);
		grid.render(camera, target, host.clientWidth, host.clientHeight);
		assert.equal(style.maskImage, 'none');
	} finally {
		globalThis.document = previousDocument;
	}
});

test('placement snaps in the active plane coordinates and shows the Sketcher square', () => {
	const previousDocument = globalThis.document;
	globalThis.document = {
		createElementNS: (_ns: string, tag: string) => new FakeSvgElement(tag),
		createDocumentFragment: () => new FakeSvgElement('fragment'),
	} as unknown as Document;

	try {
		const host = new FakeSvgElement('div');
		const viewportHost = host as unknown as HTMLElement;
		const camera = new OrthographicCamera(-40, 40, 30, -30, 1, 200);
		camera.position.z = 100;
		const target = new Vector3();
		const grid = createViewportGrid(viewportHost);
		const gizmo = createConstructionGizmo(viewportHost, () => camera, {} as OrbitControls<ViewportCamera>);
		grid.render(camera, target, host.clientWidth, host.clientHeight);

		const coordinates = grid.snapCoordinates([-1.8, 2.1, 0]);
		assert.deepEqual(coordinates, [-2, 2]);
		assert.equal(grid.snapCoordinates([-1.5, 2, 0]), undefined);
		const point = [-2, 2, 0] as const;
		gizmo.setMarkers([point], point, undefined, true);
		gizmo.sync(() => 80);
		const markers = host.children[1].children[1];
		assert.equal(markers.children.length, 1);
		const [square] = markers.children;
		assert.equal(square.tagName, 'rect');
		assert.equal(square.getAttribute('x'), '375');
		assert.equal(square.getAttribute('y'), '275');
		assert.equal(square.getAttribute('width'), '10');
		assert.equal(square.getAttribute('height'), '10');
		assert.equal(square.getAttribute('rx'), '1');
		assert.equal(square.getAttribute('fill'), COLORS.gridSnapFill);
		assert.equal(square.getAttribute('stroke'), COLORS.gridSnapStroke);

		gizmo.setMarkers([point], point);
		gizmo.sync(() => 80);
		assert.equal(markers.children[0].tagName, 'circle');

		camera.zoom = 2;
		camera.updateProjectionMatrix();
		grid.render(camera, target, host.clientWidth, host.clientHeight);
		assert.deepEqual(grid.snapCoordinates([-1.1, 2.04, 0]), [-1, 2]);

		const x = new Vector3(1, 1, 0).normalize();
		const y = new Vector3(-1, 1, 2).normalize();
		const plane: SketchPlane = { origin: [9, -3, 6], x_dir: x.toArray(), y_dir: y.toArray() };
		target.set(...plane.origin);
		camera.position.copy(target).addScaledVector(new Vector3().crossVectors(x, y), 100);
		camera.up.copy(y);
		camera.lookAt(target);
		grid.render(camera, target, host.clientWidth, host.clientHeight, plane);
		assert.ok(host.children[0].hasAttribute('data-placement-grid'));
		assert.deepEqual(grid.snapCoordinates(sketchPoint(plane, [2.1, -3.9])), [2, -4]);
		assert.equal(grid.snapCoordinates(sketchPoint(plane, [2.4, -3.6])), undefined);

		camera.zoom = 4000;
		camera.updateProjectionMatrix();
		grid.render(camera, target, host.clientWidth, host.clientHeight, plane);
		assert.deepEqual(grid.snapCoordinates(sketchPoint(plane, [0.00147, -0.00103])), [0.0015, -0.001]);

		// Restore the world grid after leaving the placement tool.
		target.set(0, 0, 0);
		camera.position.set(0, 0, 100);
		camera.up.set(0, 1, 0);
		camera.lookAt(target);
		camera.zoom = 1;
		camera.updateProjectionMatrix();
		grid.render(camera, target, host.clientWidth, host.clientHeight);
		assert.equal(host.children[0].hasAttribute('data-placement-grid'), false);
		assert.deepEqual(grid.snapCoordinates([-1.8, 2.1, 0]), [-2, 2]);
	} finally {
		globalThis.document = previousDocument;
	}
});

test('SVGRenderer and HighlightManager render and highlight fixed reference points, lines, and curves natively', () => {
	const previousDocument = globalThis.document;
	globalThis.document = {
		createElementNS: (_ns: string, tag: string) => new FakeSvgElement(tag),
	} as unknown as Document;

	try {
		const svg = new FakeSvgElement('svg');
		const renderer = new SVGRenderer(svg as unknown as SVGSVGElement);
		const sketch = new SketchDocument();
		const edges: ProjectedEdge[] = [{
			key: 'edge-line',
			points: [[0, 0], [10, 0]],
			vertices: [[0, 0], [10, 0]],
			segments: [{ type: 'line', a: [0, 0], b: [10, 0] }],
			line: { a: [0, 0], b: [10, 0], neighbour: { feature: 1, role: 'side:1' } },
		}, {
			key: 'edge-arc',
			points: [[10, 0], [15, 5], [10, 10]],
			vertices: [[10, 0], [10, 10]],
			segments: [{ type: 'arc', center: [10, 5], radius: 5, start: -Math.PI / 2, sweep: Math.PI }],
		}];
		const geometry = projectionGeometry(edges, []);
		assert.ok(geometry.vertices.some(point => point.x === 10 && point.y === 10));
		const vertex = geometry.vertices[0];
		const lineId = geometry.edgeCurves.get('edge-line')![0];
		const arcId = geometry.edgeCurves.get('edge-arc')![0];

		sketch.setFixedReferences(geometry.primitives);
		renderer.externalRegionCurves = geometry.curves;
		renderer.externalReferenceVertices = geometry.vertices;
		renderer.deferRegionSolve = true;

		const viewport = new Viewport(800, 600);
		viewport.zoom = 10;

		// Idle render
		renderer.render(sketch, viewport, { showGrid: false, showConstraints: false });
		const [refGeomLayer] = svg.querySelectorAll('.reference-geometry-layer');
		const [refPointLayer] = svg.querySelectorAll('.reference-point-layer');
		assert.ok(refGeomLayer?.classList.contains('reference-layer'));
		assert.ok(refPointLayer?.classList.contains('reference-layer'));
		assert.ok(svg.children.indexOf(refGeomLayer) < svg.children.indexOf(svg.querySelectorAll('.geometry-layer')[0]));
		assert.ok(svg.children.indexOf(refPointLayer) < svg.children.indexOf(svg.querySelectorAll('.point-layer')[0]));

		const [vertexG] = svg.querySelectorAll(`[data-id="${vertex.id}"]`);
		const [lineG] = svg.querySelectorAll(`[data-id="${lineId}"]`);
		const [centerG] = refPointLayer.querySelectorAll(`[data-id="${arcId}:center"]`);
		assert.equal(centerG.querySelectorAll('.visible-point')[0].getAttribute('stroke'), COLORS.fixed);
		const [arcG] = svg.querySelectorAll(`[data-id="${arcId}"]`);
		assert.ok(vertexG?.classList.contains('sketch-point'));
		assert.ok(lineG?.classList.contains('sketch-line'));
		assert.ok(arcG?.classList.contains('sketch-arc'));
		const vertexCircle = vertexG.querySelectorAll('.visible-point')[0];
		const lineEl = lineG.querySelectorAll('.visible-primitive')[0];
		const arcEl = arcG.querySelectorAll('.visible-primitive')[0];
		assert.equal(vertexCircle.getAttribute('stroke'), COLORS.fixed);
		assert.equal(vertexCircle.getAttribute('r'), '3');
		assert.equal(lineEl.getAttribute('stroke'), COLORS.fixed);
		assert.equal(arcEl.getAttribute('stroke'), COLORS.fixed);

		// HighlightManager applies select-hover natively via [data-id]
		const highlightManager = new HighlightManager(
			svg as unknown as SVGSVGElement,
			() => ({ sketch, viewport, svg } as unknown as ToolContext),
		);
		highlightManager.setExternalTarget({ type: 'point', id: vertex.id });
		assert.equal(vertexG.classList.contains('select-hover'), true);
		highlightManager.setExternalTarget({ type: 'line', id: lineId });
		assert.equal(vertexG.classList.contains('select-hover'), false);
		assert.equal(lineG.classList.contains('select-hover'), true);

		// Selection render mirrors regular primitives
		sketch.selection.pointIds.add(vertex.id);
		sketch.selection.lineIds.add(lineId);
		sketch.selection.arcIds.add(arcId);
		renderer.render(sketch, viewport, { showGrid: false, showConstraints: false });
		highlightManager.refresh(null);

		const [selectedVertexG] = svg.querySelectorAll(`[data-id="${vertex.id}"]`);
		const [selectedLineG] = svg.querySelectorAll(`[data-id="${lineId}"]`);
		const [selectedArcG] = svg.querySelectorAll(`[data-id="${arcId}"]`);
		assert.equal(selectedVertexG.classList.contains('is-selected'), true);
		assert.equal(selectedVertexG.querySelectorAll('.visible-point')[0].getAttribute('stroke'), COLORS.selected);
		assert.equal(selectedVertexG.querySelectorAll('.visible-point')[0].getAttribute('r'), '4');
		assert.equal(selectedLineG.classList.contains('is-selected'), true);
		assert.equal(selectedLineG.classList.contains('select-hover'), true);
		assert.equal(selectedLineG.querySelectorAll('.visible-primitive')[0].getAttribute('stroke'), COLORS.selected);
		assert.equal(selectedArcG.classList.contains('is-selected'), true);
		assert.equal(selectedArcG.querySelectorAll('.visible-primitive')[0].getAttribute('stroke'), COLORS.selected);
	} finally {
		globalThis.document = previousDocument;
	}
});

test('construction gizmo deduplicates coincident markers and keeps hovered and selected states on top', () => {
	const previousDocument = globalThis.document;
	globalThis.document = {
		createElementNS: (_ns: string, tag: string) => new FakeSvgElement(tag),
	} as unknown as Document;

	try {
		const host = new FakeSvgElement('div');
		const camera = new OrthographicCamera(-40, 40, 30, -30, 1, 200);
		camera.position.z = 100;
		const gizmo = createConstructionGizmo(host as unknown as HTMLElement, () => camera, {} as OrbitControls<ViewportCamera>);
		const markerLayer = host.children[0].children[1];

		// Coincident sketch and body snap points must not draw an idle dot over the hovered point.
		const sharedA = [0, 0, 0] as const;
		const sharedB = [0, 0, 0] as const;
		const other = [10, 0, 0] as const;
		gizmo.setMarkers([sharedA, sharedB, other, [10, 0, 0]], sharedA);
		gizmo.sync(() => 80);
		assert.equal(markerLayer.children.length, 2);
		assert.equal(markerLayer.children[0].getAttribute('r'), '3.5');
		assert.equal(markerLayer.children[0].classList.contains('active'), false);
		assert.equal(markerLayer.children[1].getAttribute('r'), '6');
		assert.equal(markerLayer.children[1].classList.contains('active'), true);

		// Selected points render as construction-selected-point and keep an active ring when hovered.
		gizmo.setSelectedPoints([[0, 0, 0], [0, 0, 0], [10, 0, 0]]);
		gizmo.setMarkers([sharedA, other], [10, 0, 0]);
		gizmo.sync(() => 80);
		assert.equal(markerLayer.children.length, 2);
		assert.equal(markerLayer.children[0].getAttribute('r'), '5.5');
		assert.equal(markerLayer.children[0].classList.contains('construction-selected-point'), true);
		assert.equal(markerLayer.children[0].classList.contains('active'), false);
		assert.equal(markerLayer.children[1].getAttribute('r'), '6');
		assert.equal(markerLayer.children[1].classList.contains('construction-selected-point'), true);
		assert.equal(markerLayer.children[1].classList.contains('active'), true);
	} finally {
		globalThis.document = previousDocument;
	}
});

test('svg-sketcher disables pointer events on reference layers so select tool does not capture them', () => {
	const css = readFileSync(resolve(process.cwd(), 'vendor/svg-sketcher/src/style.css'), 'utf8');
	assert.match(css, /#cad-svg\s+\.reference-layer,\s*#cad-svg\s+\.reference-layer\s+\*\s*\{[^}]*pointer-events:\s*none\s*!important/s);
});

test('projected circles expose a shared fixed snap target for coincident centers', () => {
	const edges = [2, 4].map((radius): ProjectedEdge => ({
		key: String(radius), approximate: false, line: null, points: [], vertices: [[3 + radius, 5], [3 + radius, 5]],
		segments: [{ type: 'arc', center: [3, 5], radius, start: 0, sweep: 2 * Math.PI }],
	}));
	const geometry = projectionGeometry(edges, ['2']);
	assert.deepEqual(geometry.vertices.map(point => [point.x, point.y]), [[3, 5]]);
	const centers = geometry.vertices;
	assert.ok(centers[0].fixed);
	const sketch = new SketchDocument();
	sketch.setFixedReferences(geometry.primitives);
	assert.equal(sketch.points.get(centers[0].id), centers[0]);
	for (const curve of geometry.curves) {
		assert.equal(curve.type, 'circle');
		assert.ok(sketch.points.get(curve.centerId)?.fixed);
	}
});
