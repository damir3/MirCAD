import assert from 'node:assert/strict';
import test from 'node:test';
import {
	Box3, BoxGeometry, EqualStencilFunc, type Material, Mesh, NotEqualStencilFunc, PerspectiveCamera,
	ReplaceStencilOp, type Scene, Vector3, type WebGLRenderer,
} from 'three';
import { sectionClipPlane, sectionViewClipPlane, type ResolvedSection } from '../frontend/src/section';
import { SectionRenderer } from '../frontend/src/sectionRenderer';
import { getTheme } from '../vendor/svg-sketcher/src/theme/themeController';

const section: ResolvedSection = {
	id: 1, name: 'XY', pivot: [0, 0, 0], origin: [0, 0, 0],
	xDir: [1, 0, 0], yDir: [0, 1, 0], yawNormal: [0, -1, 0], normal: [0, 0, -1], cutNormal: [0, 0, -1],
	angle1: 0, angle2: 0, distance: 0, flip: false, showHatch: true, showPlane: true,
};

test('coplanar faces survive clip rounding without moving the geometric section', () => {
	const face = new Vector3(2, 3, 0);
	assert.equal(sectionClipPlane(section).distanceToPoint(face), 0);
	const clip = sectionViewClipPlane(section);
	assert.ok(clip.distanceToPoint(face) > 0);
	assert.ok(clip.distanceToPoint(new Vector3(2, 3, 0.001)) < 0);
});

test('plane fill and border exclude visible cuts across opaque and transparent bodies', t => {
	const sections = new SectionRenderer();
	t.after(() => sections.dispose());
	const camera = new PerspectiveCamera();
	camera.position.z = 10;
	const bodies = [1, 0.4].map((opacity, id) => ({
		id, mesh: new Mesh(new BoxGeometry(2, 2, 2)),
		material: { color: '#999999', metalness: 0, roughness: 0.5, opacity },
	}));
	const draws: Material[][] = [];
	const clears: number[] = [];
	let mask = 0xff;
	const renderer = {
		autoClear: true, getPixelRatio: () => 1,
		clearStencil() { clears.push(0xff); },
		state: { buffers: { stencil: { setMask(value: number) { mask = value; } } } },
		getContext: () => ({ clear() { clears.push(mask); } }),
		render(scene: Scene) { draws.push(scene.children.map(object => (object as Mesh).material as Material)); },
	};
	sections.render(renderer as unknown as WebGLRenderer, camera, [section], bodies,
		new Box3().setFromObject(bodies[0].mesh), getTheme(), 800, 600);

	const plane = draws.pop()!;
	assert.equal(plane.length, 2);
	const cutMask = plane[0].stencilFuncMask;
	assert.ok(cutMask);
	for (const mat of plane) {
		assert.ok(mat.stencilWrite);
		assert.equal(mat.stencilFunc, EqualStencilFunc);
		assert.equal(mat.stencilFuncMask, cutMask);
		assert.equal(mat.stencilRef, 0);
	}
	assert.equal(draws.length, 8);
	for (const [mat] of draws) {
		assert.ok(mat.stencilWrite);
		if (!mat.colorWrite) {
			assert.equal(mat.stencilWriteMask & cutMask, 0);
			assert.equal(mat.clippingPlanes![0].constant, sectionViewClipPlane(section).constant);
		} else {
			assert.equal(mat.stencilZPass, ReplaceStencilOp);
			assert.equal(mat.stencilRef & mat.stencilWriteMask, cutMask);
			if (mat.stencilFunc === NotEqualStencilFunc) assert.equal(mat.stencilFuncMask & cutMask, 0);
		}
	}
	assert.equal(clears.length, 3);
	assert.equal(clears[1] & cutMask, 0);
});
