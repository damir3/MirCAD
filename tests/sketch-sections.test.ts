import assert from 'node:assert/strict';
import test from 'node:test';
import { Matrix4 } from 'three';
import { createMeshOperations } from '../frontend/src/meshOperations';
import { identityPose, movedReference, type MeshPlacement } from '../frontend/src/meshReference';
import type { SketchPlane } from '../frontend/src/modelProtocol';
import { isCurrent, sectionFrame, sectionPoints, type MeshCurveSource } from '../frontend/src/sectionCurves';
import { isPlacedBy, needsProjection, projectionSupport, referenceDependencies, sectionedSketches, sketchReferences } from '../frontend/src/sketchReferences';
import { SketchSections, type SectionMesh, type SectionView } from '../frontend/src/sketchSections';
import { circleOutline, extrude, meshOf } from './meshFixtures';

const plate = () => meshOf(extrude([[-10, -10], [30, -10], [30, 10], [-10, 10]], 0, 5,
	[circleOutline(3, 24, [0, 0], true), circleOutline(2, 24, [20, 0], true)]));
const plane: SketchPlane = { origin: [0, 0, 5], x_dir: [1, 0, 0], y_dir: [0, 1, 0] };

async function open(placement: MeshPlacement = { pose: identityPose(), scale: 1 }) {
	const mesh = createMeshOperations();
	await mesh.prepare('plate', plate());
	const item: SectionMesh = { id: 7, mesh: 'plate', visible: true, ...placement };
	const shown: { curves: readonly SectionView[]; slice: boolean }[] = [];
	const errors: string[] = [];
	const sections = new SketchSections(mesh, () => [item], () => ({ setSketchSection: (curves, slice) => shown.push({ curves: [...curves], slice }) }), message => errors.push(message));
	return { item, sections, errors, curves: () => shown.at(-1)?.curves ?? [], sliced: () => shown.at(-1)?.slice };
}

const circles = (curves: readonly { source: MeshCurveSource }[]) => curves.flatMap(({ source }) => source.segments[0].type === 'arc' ? [source.segments[0]] : []);
const taken = (curves: readonly SectionView[]) => curves.map(({ source }, index) => ({ id: `Ref-${index + 1}`, source }));

test('the plane of a sketch shows its section, and an outline can be taken whole', async () => {
	const { sections, curves, errors, sliced } = await open();
	assert.ok(sections.available);
	await sections.show(plane);
	assert.deepEqual(errors, []);
	assert.equal(curves().length, 6);
	assert.deepEqual(circles(curves()).map(({ radius }) => Math.round(radius * 1e4) / 1e4).sort(), [2, 3]);
	const line = curves().find(({ source }) => source.segments[0].type === 'line')!;
	assert.equal(line.points.length, 2);
	assert.equal(sections.outline(line.loop).length, 4);
	assert.equal(sliced(), false);
	sections.slice = true;
	assert.equal(sliced(), true);
	sections.clear();
	assert.deepEqual([curves().length, sliced()], [0, false]);
});

test('a curve keeps its place until the mesh or the sketch moves by itself', async () => {
	const { item, sections, curves } = await open();
	await sections.show(plane);
	const references = taken(curves());
	assert.deepEqual(sections.outdated(references, plane), []);
	// Both go the same way: the section is the same.
	const together = new Matrix4().makeRotationX(0.4).setPosition(3, 4, 5);
	Object.assign(item, movedReference(item, together));
	const e = together.elements;
	const turned: SketchPlane = { origin: [e[8] * 5 + 3, e[9] * 5 + 4, e[10] * 5 + 5], x_dir: [e[0], e[1], e[2]], y_dir: [e[4], e[5], e[6]] };
	assert.deepEqual(sections.outdated(references, turned), []);
	assert.equal(sections.outdated(references, plane).length, 6);
	const [{ source }] = references;
	assert.ok(isCurrent(source, 'plate', sectionFrame(turned, item)));
	assert.ok(!isCurrent(source, 'another', sectionFrame(turned, item)));
});

test('an update finds the same curves where the mesh is now', async () => {
	const { item, sections, curves } = await open();
	await sections.show(plane);
	const references = taken(curves());
	// The big hole goes to where the small one was: they are told apart by the mesh, not by the sketch.
	Object.assign(item, movedReference(item, new Matrix4().setPosition(20, 0, 1)));
	const outdated = sections.outdated(references, plane);
	const found = await sections.recut(outdated, plane);
	assert.equal(found.size, 6);
	for (const { id, source } of references) {
		const next = found.get(id)!;
		assert.equal(next.segments[0].type, source.segments[0].type);
		const [a, b] = [source.segments[0], next.segments[0]];
		if (a.type !== 'arc' || b.type !== 'arc') continue;
		assert.ok(Math.abs(a.radius - b.radius) < 1e-6);
		assert.ok(Math.abs(b.center[0] - a.center[0] - 20) < 1e-6);
	}
	assert.deepEqual(sections.outdated([...found].map(([id, source]) => ({ id, source })), plane), []);
});

test('curves that a new section lacks are left as they are, and can be kept', async () => {
	const { item, sections, curves } = await open();
	await sections.show(plane);
	const references = taken(curves());
	Object.assign(item, movedReference(item, new Matrix4().setPosition(0, 0, 40)));
	const outdated = sections.outdated(references, plane);
	assert.equal((await sections.recut(outdated, plane)).size, 0);
	const kept = sections.kept(outdated, plane);
	assert.deepEqual(kept.get('Ref-1')!.segments, references[0].source.segments);
	assert.deepEqual(sections.outdated([...kept].map(([id, source]) => ({ id, source })), plane), []);
});

test('a scaled mesh is cut in millimeters', async () => {
	const { sections, curves } = await open({ pose: identityPose(), scale: 25.4 });
	await sections.show({ ...plane, origin: [0, 0, 60] });
	assert.deepEqual(circles(curves()).map(({ radius }) => Math.round(radius * 1e3) / 1e3).sort(), [50.8, 76.2]);
	assert.ok(sectionPoints(curves()[0].source.segments).length >= 2);
});

test('the sketch holds the curves itself: they need no mesh and nothing in the timeline', async () => {
	const { sections, curves } = await open();
	await sections.show(plane);
	const externalReferences = JSON.parse(JSON.stringify(taken(curves()))) as unknown[];
	const sketch = { id: 3, support: null, plane, snapshot: { externalReferences } } as unknown as Parameters<typeof projectionSupport>[0] & { id: number };
	assert.equal(sketchReferences(sketch).length, 6);
	assert.ok(needsProjection(sketch));
	assert.deepEqual(referenceDependencies(sketch), []);
	const support = projectionSupport(sketch, () => undefined)!;
	assert.deepEqual(support.references?.map(({ kind }) => kind), Array(6).fill('local'));
	assert.ok(isPlacedBy(sketch, support));
	assert.deepEqual(sectionedSketches([sketch], 7), [sketch]);
	assert.deepEqual(sectionedSketches([sketch], 8), []);
	// A file with broken numbers does not make a curve.
	const [first] = externalReferences as { id: string; source: MeshCurveSource }[];
	assert.equal(sketchReferences({ snapshot: { externalReferences: [{ ...first, source: { ...first.source, segments: [] } }] } }).length, 0);
	assert.equal(sketchReferences({ snapshot: { externalReferences: [{ ...first, source: { ...first.source, stamp: { mesh: 'plate' } } }] } }).length, 0);
});
