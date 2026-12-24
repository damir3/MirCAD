import assert from 'node:assert/strict';
import test from 'node:test';
import { splitBodyId } from '../frontend/src/modelProtocol';
import { stepDocument, stepImportFeature } from '../frontend/src/stepDocument';

const record = (value: number) => new Uint8Array([value]);

test('a STEP file of one part opens as one part with every body, in one STEP Import', () => {
	const document = stepDocument({
		bodies: [{ name: ' Plate ', record: record(1) }, { name: '', record: record(2) }, { name: 'Bolt', record: record(3) }],
	});
	assert.equal(document.parts.length, 1);
	assert.equal(document.nameFromFile, true);
	assert.equal(document.assembly, undefined);
	const project = document.parts[0].project;
	assert.deepEqual(project.features, [{ kind: 'step_import', id: 1, records: [record(1), record(2), record(3)] }]);
	assert.deepEqual(project.bodyNames, { 1: 'Plate', [splitBodyId(1, 2)]: 'Bolt' });
});

test('an imported STEP file names the bodies its feature makes', () => {
	const { feature, bodyNames } = stepImportFeature(7, [{ name: 'Rod', record: record(1) }, { name: 'Cap', record: record(2) }]);
	assert.deepEqual(feature, { kind: 'step_import', id: 7, records: [record(1), record(2)] });
	assert.deepEqual(bodyNames, { 7: 'Rod', [splitBodyId(7, 1)]: 'Cap' });
	assert.equal(splitBodyId(7, 1), 2 ** 32 + 7 * 2 ** 20);
});

test('a STEP assembly opens as its parts placed by components, in Assembly', () => {
	const turned = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1];
	const document = stepDocument({
		bodies: [{ name: 'Shell', record: record(1) }, { name: 'Rod', record: record(2) }, { name: 'Cap', record: record(3) }],
		assembly: {
			parts: [{ name: 'Pin', bodies: [1, 2] }, { name: 'Pin', bodies: [0] }, { name: ' ', bodies: [0] }],
			components: [
				{ part: 1, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
				{ part: 0, matrix: turned },
				{ part: 0, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 20, 0, 0, 1] },
			],
		},
	});
	assert.equal(document.mode, 'assembly');
	assert.equal(document.nameFromFile, undefined);
	assert.deepEqual(document.parts.map(part => [part.id, part.name]), [[1, 'Pin'], [2, 'Pin (2)'], [3, 'Part 3']]);
	assert.deepEqual(document.parts[0].project.bodyNames, { 1: 'Rod', [splitBodyId(1, 1)]: 'Cap' });
	assert.deepEqual(document.parts[0].project.features, [{ kind: 'step_import', id: 1, name: 'Pin', records: [record(2), record(3)] }]);
	const occurrences = document.assembly!.occurrences;
	assert.deepEqual(occurrences.map(entry => [entry.part, entry.index, entry.grounded ?? false]), [[2, 1, true], [1, 1, false], [1, 2, false]]);
	assert.deepEqual(occurrences[1].pose.position, [5, 6, 7]);
	const [x, y, z, w] = occurrences[1].pose.rotation;
	assert.ok(Math.abs(x) < 1e-12 && Math.abs(y) < 1e-12 && Math.abs(z - Math.SQRT1_2) < 1e-12 && Math.abs(w - Math.SQRT1_2) < 1e-12, `${occurrences[1].pose.rotation}`);
	assert.equal(document.assembly!.nextId, 4);
});
