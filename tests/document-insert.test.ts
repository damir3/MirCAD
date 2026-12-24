import assert from 'node:assert/strict';
import test from 'node:test';
import { addOccurrence, emptyAssembly, type Assembly, type Joint } from '../frontend/src/assembly';
import { DocumentController } from '../frontend/src/documentController';
import { insertDocument, moveComponents, renameDocumentParameters } from '../frontend/src/documentInsert';
import { emptyDocument, partRecord, type MircadDocument } from '../frontend/src/mircadDocument';
import { stepDocument } from '../frontend/src/stepDocument';
import { emptyProject, type Feature, type Project } from '../frontend/src/project';
import { writeDocumentFile } from '../frontend/src/projectFile';
import type { EditorRequest } from '../frontend/src/sketchProtocol';

const noop = () => {};

function box(id: number, expression?: string): Feature {
	return {
		kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0], operation: 'new', target: null,
		shape: { type: 'box', length: 2, width: 2, height: 2 }, ...expression ? { expressions: { length: expression } } : {},
	};
}

function project(features: Feature[], sketchExpression?: string): Project {
	return {
		...emptyProject(), features,
		sketches: sketchExpression ? [{ id: 9, plane: 'XY', snapshot: { constraints: [{ type: 'distance', expression: sketchExpression }] } } as unknown as Project['sketches'][number]] : [],
	};
}

const joint = (id: number, index: number, child: number, parent: number, fields: Partial<Joint> = {}): Joint => ({
	id, index, type: 'revolute', axis: 'z', offset: [0, 0, 0], angle: 0, values: {},
	child: { occurrence: child, snap: { kind: 'origin' }, frame: { origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, 1] } },
	parent: { occurrence: parent, snap: { kind: 'origin' }, frame: { origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, 1] } },
	...fields,
});

test('a file brings its parameters in, sharing equal ones and renaming those whose names are taken', () => {
	const target = { parameters: [{ name: 'a', expression: '10' }, { name: 'b', expression: 'a * 2' }], parts: emptyDocument().parts };
	const source: MircadDocument = {
		parameters: [
			{ name: 'a', expression: '10' },
			{ name: 'b', expression: 'a * 3', comment: 'Wall' },
			{ name: 'c', expression: 'b + 1' },
			{ name: 'd', expression: '5' },
		],
		parts: [partRecord(1, 'Lid', project([box(1, 'b + c'), box(2, 'd')], 'b / 2'))],
		activePart: 1,
	};
	const insertion = insertDocument(target, source);
	assert.deepEqual(insertion.parameters, [
		{ name: 'a', expression: '10' },
		{ name: 'b', expression: 'a * 2' },
		{ name: 'b_2', expression: 'a * 3', comment: 'Wall' },
		{ name: 'c', expression: 'b_2 + 1' },
		{ name: 'd', expression: '5' },
	]);
	assert.deepEqual(insertion.renamed, [['b', 'b_2']]);
	assert.deepEqual(insertion.added, ['b_2', 'c', 'd']);
	const lid = insertion.parts.find(part => part.id === insertion.newParts[0])!;
	assert.equal(lid.name, 'Lid');
	assert.deepEqual(lid.project.features.map(feature => feature.expressions), [{ length: 'b_2 + c' }, { length: 'd' }]);
	assert.deepEqual((lid.project.sketches[0].snapshot as { constraints: { expression: string }[] }).constraints[0].expression, 'b_2 / 2');
	assert.deepEqual(lid.project.parameters, [], 'The document owns the parameters');
	// The file's own copy is untouched.
	assert.deepEqual(source.parts[0].project.features[0].expressions, { length: 'b + c' });
});

test('a file brings its materials in, sharing equal ones and renumbering its bodies’ references', () => {
	const steel = { id: 1, name: 'Steel', color: '#9aa3ad', opacity: 1, metalness: 0.95, roughness: 0.35 };
	const paint = { id: 2, name: 'Paint', color: '#ff0000', opacity: 1, metalness: 0, roughness: 0.5 };
	const lid = { ...project([box(1), box(2), box(3)]), bodyMaterials: { 1: 7, 2: 8, 3: 9 } };
	const insertion = insertDocument(
		{ parameters: [], materials: [steel, paint], parts: [partRecord(1, 'Base', project([box(1)]))] },
		{
			parameters: [], activePart: 3, parts: [partRecord(3, 'Lid', lid)],
			materials: [{ ...steel, id: 7 }, { ...paint, id: 8, color: '#00ff00' }, { ...paint, id: 9, name: 'Rubber', color: '#222222' }, { ...steel, id: 10, density: 7.9 }],
		},
	);
	assert.deepEqual(insertion.materials, [
		steel, paint,
		{ ...paint, id: 3, name: 'Paint (2)', color: '#00ff00' },
		{ ...paint, id: 4, name: 'Rubber', color: '#222222' },
		{ ...steel, id: 5, name: 'Steel (2)', density: 7.9 },
	]);
	assert.deepEqual(insertion.parts[1].project.bodyMaterials, { 1: 1, 2: 3, 3: 4 });
	assert.equal('materials' in insertion.parts[1].project, false);
});

test('a parameter that uses a renamed one is no longer the same and is renamed too', () => {
	const target = { parameters: [{ name: 'a', expression: '10' }, { name: 'b', expression: 'a * 2' }], parts: emptyDocument().parts };
	const source: MircadDocument = {
		parameters: [{ name: 'b', expression: 'a * 2' }, { name: 'a', expression: '20' }],
		parts: [partRecord(1, 'Part', project([box(1, 'b')]))],
		activePart: 1,
	};
	const insertion = insertDocument(target, source);
	assert.deepEqual(new Map(insertion.renamed), new Map([['a', 'a_2'], ['b', 'b_2']]));
	assert.deepEqual(insertion.parameters.slice(2), [{ name: 'b_2', expression: 'a_2 * 2' }, { name: 'a_2', expression: '20' }]);
	assert.deepEqual(insertion.parts[1].project.features[0].expressions, { length: 'b_2' });
});

test('a file’s assembly joins this one with new ids, and comes in free beside grounded components', () => {
	const target = emptyAssembly();
	addOccurrence(target, 1);
	target.joints.push(joint(target.nextId++, 1, 1, 1));
	const source = emptyAssembly();
	const base = addOccurrence(source, 1);
	const left = addOccurrence(source, 2);
	const right = addOccurrence(source, 2, { position: [5, 0, 0], rotation: [0, 0, 0, 1] });
	const hinge = joint(source.nextId++, 1, left.id, base.id, { expressions: { rz: 'b * 2' } });
	const follow = joint(source.nextId++, 2, right.id, base.id);
	source.joints.push(hinge, follow);
	source.rigidGroups.push({ id: source.nextId++, index: 1, members: [{ occurrence: base.id, pose: base.pose }, { occurrence: left.id, pose: left.pose }] });
	source.motionLinks.push({ id: source.nextId++, index: 1, driver: { joint: hinge.id, dof: 'rz' }, driven: { joint: follow.id, dof: 'rz' }, ratio: -1, offset: 0 });
	source.explode = { steps: [{ id: source.nextId++, index: 1, moves: [{ occurrence: left.id, translation: [0, 0, 5] }] }], active: true, factor: 1 };

	const insertion = insertDocument(
		{ parameters: [{ name: 'b', expression: '1' }], parts: emptyDocument().parts, assembly: target },
		{ parameters: [{ name: 'b', expression: '2' }], parts: [partRecord(1, 'Part 1', project([box(1)])), partRecord(2, 'Hinge', project([box(1)]))], activePart: 1, assembly: source },
	);
	assert.deepEqual(insertion.parts.map(part => [part.id, part.name]), [[1, 'Part 1'], [2, 'Part 1 (2)'], [3, 'Hinge']]);
	assert.deepEqual(insertion.newParts, [2, 3]);
	const assembly: Assembly = insertion.assembly;
	const ids = [...assembly.occurrences, ...assembly.joints, ...assembly.rigidGroups, ...assembly.motionLinks].map(entry => entry.id);
	assert.equal(new Set(ids).size, ids.length, 'Every id is new');
	assert.ok(ids.every(id => id < assembly.nextId));
	const added = assembly.occurrences.filter(entry => insertion.components.includes(entry.id));
	assert.deepEqual(added.map(entry => [entry.part, entry.index, entry.grounded ?? false]), [[2, 1, false], [3, 1, false], [3, 2, false]]);
	assert.equal(assembly.occurrences[0].grounded, true, 'What was here stays grounded');
	const [newHinge, newFollow] = assembly.joints.slice(1);
	assert.deepEqual([newHinge.index, newFollow.index], [2, 3], 'Joint numbers continue after the ones here');
	assert.deepEqual([newHinge.child.occurrence, newHinge.parent.occurrence], [added[1].id, added[0].id]);
	assert.deepEqual(newHinge.expressions, { rz: 'b_2 * 2' });
	assert.deepEqual(assembly.rigidGroups[0].members.map(member => member.occurrence), [added[0].id, added[1].id]);
	assert.deepEqual([assembly.motionLinks[0].driver.joint, assembly.motionLinks[0].driven.joint], [newHinge.id, newFollow.id]);
	assert.equal(assembly.explode, undefined, 'Exploded views stay in their file');
	assert.deepEqual(target.occurrences.length, 1, 'The assembly here is not changed in place');

	moveComponents(assembly, insertion.components, [100, 0, 0]);
	assert.deepEqual(added.map(entry => entry.pose.position[0]), [100, 100, 105]);
	assert.equal(assembly.occurrences[0].pose.position[0], 0);
});

test('a file with no assembly places each part once; into an empty assembly the first is grounded', () => {
	const single = insertDocument(
		{ parameters: [], parts: emptyDocument().parts },
		{ parameters: [], parts: [partRecord(1, 'Part 1', project([box(1)]))], activePart: 1 },
		{ name: 'Bracket' },
	);
	assert.deepEqual(single.parts.map(part => part.name), ['Part 1', 'Bracket']);
	assert.deepEqual(single.assembly.occurrences.map(entry => [entry.part, entry.grounded ?? false]), [[2, true]]);

	const several = insertDocument(
		{ parameters: [], parts: single.parts, assembly: single.assembly },
		{ parameters: [], parts: [partRecord(4, 'Body', project([box(1)])), partRecord(7, 'Cover', project([box(1)]))], activePart: 4 },
	);
	assert.deepEqual(several.newParts, [3, 4]);
	assert.deepEqual(several.components.map(id => several.assembly.occurrences.find(entry => entry.id === id)!.part), [3, 4]);
	assert.ok(several.components.every(id => !several.assembly.occurrences.find(entry => entry.id === id)!.grounded));
});

const screw = (name = 'Screw', byte = 1) => stepDocument({ bodies: [{ name: 'Body', record: new Uint8Array([byte, 2, 3]) }] }, name);
const insertScrew = (target: Parameters<typeof insertDocument>[0], name = 'Screw', byte = 1) => insertDocument(target, screw(name, byte), { name, imported: true });
const placed = ({ assembly }: { assembly: Assembly }) => assembly.occurrences.map(({ part, index }) => [part, index]);

test('a STEP file inserted again places another component of the part it brought before', () => {
	const first = insertScrew({ parameters: [], parts: emptyDocument().parts });
	assert.deepEqual([first.newParts, first.reused], [[2], []]);
	const second = insertScrew(first);
	assert.deepEqual([second.newParts, second.reused.map(({ id }) => id)], [[], [2]]);
	assert.deepEqual(second.parts.map(part => part.name), ['Part 1', 'Screw']);
	assert.deepEqual(placed(second), [[2, 1], [2, 2]]);
	assert.deepEqual(second.components, [second.assembly.occurrences[1].id]);
	// A browser numbers a file that is downloaded again.
	assert.deepEqual(placed(insertScrew(second, 'Screw (1)')), [[2, 1], [2, 2], [2, 3]]);
	// Its name and its look are not its shape.
	const renamed = { ...second, parts: second.parts.map(part => part.id === 2 ? { ...part, name: 'M6 x 20', project: { ...part.project, bodyMaterials: { 1: 1 } } } : part) };
	assert.deepEqual(insertScrew(renamed).parts.map(part => part.name), ['Part 1', 'M6 x 20']);
	// A MirCAD file brings its own parts, as before.
	assert.deepEqual(insertDocument(first, screw(), { name: 'Screw' }).newParts, [3]);
});

test('a STEP file comes in as a new part when the one here is another shape, another product or was changed', () => {
	const first = insertScrew({ parameters: [], parts: emptyDocument().parts });
	assert.deepEqual(insertScrew(first, 'Screw', 9).parts.map(part => part.name), ['Part 1', 'Screw', 'Screw (2)']);
	assert.deepEqual(insertScrew(first, 'Pin').parts.map(part => part.name), ['Part 1', 'Screw', 'Pin']);
	const change = (edit: (project: Project) => void) => {
		const project = structuredClone(first.parts[1].project);
		edit(project);
		return project;
	};
	const cut = change(project => { project.features.push(box(2)); });
	const suppressed = change(project => { project.features[0].suppressed = true; });
	const withPart = (project: Project, scene = first.parts[1].scene) => ({ ...first, parts: [first.parts[0], partRecord(2, 'Screw', project, scene)] });
	assert.deepEqual(insertScrew(withPart(cut)).newParts, [3]);
	assert.deepEqual(insertScrew(withPart(suppressed)).newParts, [3]);
	const scene = { bodies: { group: true, hidden: [] }, sketches: { group: true, hidden: [] }, sketchVisibilityOverrides: [], timelineMarkerAfterId: null };
	assert.deepEqual(insertScrew(withPart(first.parts[1].project, scene)).newParts, [3], 'Rolled back to before the import');
	// The record of the part being edited is from before the edit.
	assert.deepEqual(insertScrew({ ...first, active: { id: 2, project: cut, marker: undefined } }).newParts, [3]);
	const stale = withPart(emptyProject());
	const current = insertScrew({ ...stale, active: { id: 2, project: first.parts[1].project, marker: undefined } });
	assert.deepEqual([current.newParts, current.reused.map(({ id }) => id)], [[], [2]]);
});

test('a STEP assembly inserted again uses its parts again, each for its own components', () => {
	const at = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
	const file = () => stepDocument({
		bodies: [{ name: 'A', record: new Uint8Array([1]) }, { name: 'B', record: new Uint8Array([2]) }],
		assembly: { parts: [{ name: 'Pin', bodies: [0] }, { name: 'Pin', bodies: [1] }], components: [{ part: 0, matrix: at(0) }, { part: 1, matrix: at(5) }, { part: 1, matrix: at(9) }] },
	});
	const first = insertDocument({ parameters: [], parts: emptyDocument().parts }, file(), { imported: true });
	const second = insertDocument(first, file(), { imported: true });
	assert.deepEqual(second.parts.map(part => part.name), ['Part 1', 'Pin', 'Pin (2)']);
	assert.deepEqual(placed(second), [[2, 1], [3, 1], [3, 2], [2, 2], [3, 3], [3, 4]]);
});

test('inserting is one undoable step that takes the parameters, parts and assembly back', () => {
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const documents = new DocumentController({ pickProjectFile: async () => null, download: noop }, {
		editorReady: () => true, inModelMode: () => true, canSave: () => true, canRestore: () => true,
		closeInteractions: noop, setName: noop, beginSave: () => noop,
		confirmReplace: async () => 'discard', captureScene: () => ({ bodies: { group: true, hidden: [] }, sketches: { group: true, hidden: [] }, sketchVisibilityOverrides: [] }),
		selectedSketch: () => undefined, changed: noop, opened: noop, created: noop, show: noop,
	}, () => requests.length + 1, request => requests.push(request), async () => assert.fail(), async () => assert.fail());
	const insertion = insertDocument(
		{ parameters: documents.project.parameters, parts: documents.parts, assembly: documents.assembly },
		{ parameters: [{ name: 'w', expression: '4' }], parts: [partRecord(1, 'Lid', project([box(1, 'w')]))], activePart: 1 },
	);
	assert.ok(documents.insertDocument(insertion.parameters, insertion.materials, insertion.parts, insertion.assembly));
	assert.deepEqual(documents.project.parameters, [{ name: 'w', expression: '4' }]);
	assert.equal(documents.parameterValues.get('w'), 4);
	assert.deepEqual(documents.parts.map(part => part.name), ['Part 1', 'Lid']);
	assert.equal(documents.assembly?.occurrences.length, 1);

	documents.restore('undo', undefined);
	if (documents.isOpening) documents.completeOpen(requests.at(-1)!.request, []);
	assert.deepEqual(documents.project.parameters, []);
	assert.deepEqual(documents.parts.map(part => part.name), ['Part 1']);
	assert.equal(documents.assembly, undefined);
});

test('opening a file without an assembly leaves none of the one before', async () => {
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const documents = new DocumentController({ pickProjectFile: async () => null, download: noop }, {
		editorReady: () => true, inModelMode: () => true, canSave: () => true, canRestore: () => true,
		closeInteractions: noop, setName: noop, beginSave: () => noop,
		confirmReplace: async () => 'discard', captureScene: () => ({ bodies: { group: true, hidden: [] }, sketches: { group: true, hidden: [] }, sketchVisibilityOverrides: [] }),
		selectedSketch: () => undefined, changed: noop, opened: noop, created: noop, show: noop,
	}, () => requests.length + 1, request => requests.push(request), async () => assert.fail(), async () => assert.fail());
	documents.editAssembly(assembly => { addOccurrence(assembly, 1); });
	assert.equal(documents.assembly?.occurrences.length, 1);
	const bytes = await writeDocumentFile({ parameters: [], parts: [partRecord(1, 'Plate', project([box(1)]))], activePart: 1 });
	await documents.open(new File([bytes], 'plate.mircad'));
	documents.completeOpen(requests.at(-1)!.request, []);
	assert.deepEqual(documents.parts.map(part => part.name), ['Plate']);
	assert.equal(documents.assembly, undefined);
});

test('renaming a parameter reaches every part and the assembly’s joints, as one undo step', () => {
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const documents = new DocumentController({ pickProjectFile: async () => null, download: noop }, {
		editorReady: () => true, inModelMode: () => true, canSave: () => true, canRestore: () => true,
		closeInteractions: noop, setName: noop, beginSave: () => noop,
		confirmReplace: async () => 'discard', captureScene: () => ({ bodies: { group: true, hidden: [] }, sketches: { group: true, hidden: [] }, sketchVisibilityOverrides: [] }),
		selectedSketch: () => undefined, changed: noop, opened: noop, created: noop, show: noop,
	}, () => requests.length + 1, request => requests.push(request), async () => assert.fail(), async () => assert.fail());
	const source = emptyAssembly();
	const lid = addOccurrence(source, 1);
	const plain = addOccurrence(source, 2);
	source.joints.push(joint(source.nextId++, 1, plain.id, lid.id, { expressions: { rz: 'w * 10', ox: 'width' } }));
	const insertion = insertDocument(
		{ parameters: documents.project.parameters, parts: documents.parts, assembly: documents.assembly },
		{
			parameters: [{ name: 'w', expression: '4' }, { name: 'width', expression: '7' }],
			parts: [partRecord(1, 'Lid', project([box(1, 'w + width')], 'w * 2')), partRecord(2, 'Plain', project([box(1, 'width')]))],
			activePart: 1, assembly: source,
		},
	);
	assert.ok(documents.insertDocument(insertion.parameters, insertion.materials, insertion.parts, insertion.assembly));
	const plainBefore = documents.parts.find(part => part.name === 'Plain')!;

	const before = documents.checkpoint(undefined);
	documents.project.parameters = [{ name: 'wide', expression: '4' }, { name: 'width', expression: '7' }];
	documents.renameParameters(new Map([['w', 'wide']]));
	documents.history.record(before);
	const lidPart = documents.parts.find(part => part.name === 'Lid')!;
	assert.deepEqual(lidPart.project.features[0].expressions, { length: 'wide + width' }, 'A whole name is renamed, not part of a longer one');
	assert.deepEqual((lidPart.project.sketches[0].snapshot as { constraints: { expression: string }[] }).constraints[0].expression, 'wide * 2');
	assert.equal(documents.parts.find(part => part.name === 'Plain'), plainBefore, 'A part that does not use the parameter is kept as it is');
	assert.deepEqual(documents.assembly?.joints[0].expressions, { rz: 'wide * 10', ox: 'width' });

	documents.restore('undo', undefined);
	if (documents.isOpening) documents.completeOpen(requests.at(-1)!.request, []);
	assert.deepEqual(documents.parts.find(part => part.name === 'Lid')!.project.features[0].expressions, { length: 'w + width' });
	assert.deepEqual(documents.assembly?.joints[0].expressions, { rz: 'w * 10', ox: 'width' });

	const untouched = renameDocumentParameters(documents.parts, documents.assembly, new Map([['other', 'else']]));
	assert.ok(untouched.parts.every((part, index) => part === documents.parts[index]));
	assert.equal(untouched.assembly, documents.assembly, 'Nothing changes when no expression uses the parameter');
});
