import assert from 'node:assert/strict';
import test from 'node:test';
import { OrthographicCamera, PerspectiveCamera, Vector3 } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { anchorCameraOrbit } from '../frontend/src/camera';

for (const camera of [new OrthographicCamera(-10, 10, 8, -8), new PerspectiveCamera(50, 1.25)]) {
	test(`${camera.type} keeps an off-center surface point fixed during orbit`, () => {
		camera.up.set(0, 0, 1);
		camera.position.set(10, -12, 8);
		const controls = new OrbitControls(camera);
		controls.target.set(2, 1, 3);
		controls.update();
		camera.updateMatrixWorld();
		const point = new Vector3(5, 2, 4);
		const screen = point.clone().project(camera);
		const start = camera.position.clone();
		const radius = start.distanceTo(point);
		controls.addEventListener('change', anchorCameraOrbit(camera, controls.target, point));
		assert.ok(camera.position.equals(start));
		for (const angle of [0.6, -0.3, 1.5]) {
			controls.rotateLeft(angle);
			controls.rotateUp(angle / 3);
			assert.ok(point.clone().project(camera).distanceTo(screen) < 1e-10);
			assert.ok(Math.abs(camera.position.distanceTo(point) - radius) < 1e-10);
			assert.ok(camera.position.distanceTo(start) > 1);
		}
	});
}
