import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

	appendChild(child: FakeSvgElement): FakeSvgElement {
		this.children.push(child);
		return child;
	}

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

test('svg-sketcher disables pointer events on reference layers so select tool does not capture them', () => {
	const css = readFileSync(resolve(process.cwd(), 'vendor/svg-sketcher/src/style.css'), 'utf8');
	assert.match(css, /#cad-svg\s+\.reference-layer,\s*#cad-svg\s+\.reference-layer\s+\*\s*\{[^}]*pointer-events:\s*none\s*!important/s);
});
