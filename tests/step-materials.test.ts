import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Color } from 'three';
import init, { import_step_document, import_step_native, rebuild_part } from '../web/pkg/mircad_kernel.js';
import { bodyGeometry, useStepColors } from '../frontend/src/bodyGeometry';
import { splitBodyId, type BodySummary, type ImportedStepBody } from '../frontend/src/modelProtocol';
import { readDocumentFile, writeDocumentFile } from '../frontend/src/projectFile';
import { readMesh } from '../frontend/src/readMesh';
import { takeStep } from '../frontend/src/readStepBody';
import { importIntoProject, stepDocument } from '../frontend/src/stepDocument';
import { emptyProject } from '../frontend/src/project';

const source = readFileSync('tests/assets/painted-cap.step', 'utf8');
const kernel = init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });

test('STEP physical properties and face colours survive saving, reopening and rebuilding', async () => {
	await kernel;
	const document = stepDocument(takeStep(import_step_document(source)), 'Cap');
	const saved = await readDocumentFile(await writeDocumentFile(document));
	const material = saved.materials![0];
	assert.equal(material.name, 'Steel #008000');
	assert.equal(material.color.toLowerCase(), '#008000');
	assert.equal(material.density, 7.85);
	const project = saved.parts[0].project;
	assert.equal(project.bodyMaterials![1], material.id);
	const feature = project.features[0];
	assert.ok(feature.kind === 'step_import');
	const part = rebuild_part('[{"kind":"native_import","id":1,"count":1}]', feature.records);
	try {
		assert.equal(part.failure(), undefined);
		const [body] = JSON.parse(part.bodies()) as BodySummary[];
		const mesh = readMesh(part, 1, []);
		const surface = bodyGeometry(mesh, body.stepPaint);
		assert.ok(useStepColors(surface, material));
		assert.ok(!useStepColors(surface, { ...material, color: '#ffffff' }));
		const colors = surface.getAttribute('color');
		const palette = new Set<string>();
		for (let i = 0; i < mesh.faces.length; i++) {
			const face = mesh.faces[i];
			const color = new Color().fromBufferAttribute(colors, i * 3).getHexString();
			palette.add(color);
			// Only the spherical face is gold, both planes are green.
			assert.equal(color, body.faces[face] ? '008000' : 'ffcc00');
		}
		assert.equal(palette.size, 2);
		surface.dispose();
	} finally {
		part.free();
	}
});

test('flat import reads valid density units and only corrects the Autodesk density convention', async () => {
	await kernel;
	const other = source.replace('Autodesk Translation Framework v9', 'Other');
	function read(text: string) {
		return takeStep(import_step_native(text)).bodies[0].material;
	}
	assert.equal(read(other)?.density, undefined);
	assert.equal(read(other.replace('#58,3.', '#58,-3.'))?.density, 7.85);
	assert.equal(read(source)?.density, 7.85);
	assert.equal(read(readFileSync('tests/assets/half-cap.step', 'utf8')), undefined);
});

test('body materials are shared across assembly parts and repeated imports without losing existing assignments', () => {
	const body: ImportedStepBody = { name: 'PCB', record: new Uint8Array([1]), material: { color: [26, 89, 36] } };
	const document = stepDocument({ bodies: [body, body], assembly: {
		parts: [{ name: 'A', bodies: [0] }, { name: 'B', bodies: [1] }], components: [],
	} });
	assert.equal(document.materials!.length, 1);
	assert.equal(document.materials![0].density, undefined);
	assert.deepEqual(document.parts.map(part => part.project.bodyMaterials![1]), [1, 1]);
	const project = emptyProject();
	project.materials = [{ ...document.materials![0], id: 9, name: 'Existing' }];
	project.bodyMaterials = { 1: 9 };
	importIntoProject(project, 2, [body, body], 'board.step');
	importIntoProject(project, 3, [body], 'board.step');
	assert.equal(project.materials.length, 2);
	assert.deepEqual(project.bodyMaterials, { 1: 9, 2: 10, [splitBodyId(2, 1)]: 10, 3: 10 });
});
