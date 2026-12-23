import assert from 'node:assert/strict';
import test from 'node:test';
import { Box3, Matrix4, Vector3 } from 'three';
import { SectionController } from '../frontend/src/sectionController';
import { sectionFacePlane } from '../frontend/src/assemblyView';

test('One section editor picks, replaces and clears planes across Assembly and Model', t => {
	const previous = globalThis.document;
	t.after(() => { globalThis.document = previous; });
	const fields = new Map<string, HTMLElement>();
	function field(id: string) {
		if (!fields.has(id)) fields.set(id, {
			classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, addEventListener() {},
		} as unknown as HTMLElement);
		return fields.get(id)!;
	}
	globalThis.document = { getElementById: field } as unknown as Document;
	const click = (name: string) => field('section-' + name).onclick!({} as MouseEvent);
	const bounds = () => new Box3(new Vector3(10, 20, 30), new Vector3(20, 30, 40));
	const workspace = {
		tool: 'select', sceneSelection: [], sketchSession: { isReady: true },
		modelTools: { canOpen: () => true },
		documents: { isOpening: false, project: { sections: [] as unknown[] } },
		visibility: { sections: { group: false, hidden: new Set() } },
		checkpoint() {}, newId: () => 1, history: { record() {} }, updateHistoryButtons() {}, show() {},
		view: { visibleBodyBounds: bounds, setSections() {}, setTransformGizmo() {} },
		fieldNumber: (input: HTMLInputElement) => Number(input.value),
		featureValueControls: { refresh() {} }, finishInlineRename() {}, updateInspector() {},
	};
	const tool = new SectionController(workspace as unknown as ConstructorParameters<typeof SectionController>[0]);
	tool.beginAssembly({ bounds, changed() {}, close: () => tool.endAssembly() });
	assert.ok(tool.pickingPlane);
	assert.equal(tool.preview(), undefined);
	assert.equal(tool.gizmo(), undefined);
	tool.setPlane({ kind: 'datum', axis: 'XY' });
	const assembly = tool.preview()!;
	assert.deepEqual(assembly.origin, [15, 25, 0]);
	assert.ok(tool.gizmo());
	click('plane-status');
	assert.ok(tool.pickingPlane);
	assert.equal(tool.gizmo(), undefined);

	const matrix = new Matrix4().makeRotationY(Math.PI / 2).setPosition(10, 20, 30);
	tool.setPlane(sectionFacePlane({
		key: { feature: 1, role: 'top' }, origin: [0, 0, 5], direction: [0, 0, 1], planar: true, boundary: [],
	}, [2, 3, 5], matrix));
	const section = tool.preview()!;
	assert.ok(new Vector3(...section.origin).distanceTo(new Vector3(15, 23, 28)) < 1e-9);
	assert.ok(Math.abs(section.normal[0]) > 0.999999);
	assert.ok(tool.gizmo());
	click('plane-clear');
	assert.equal(tool.preview(), undefined);
	assert.ok(tool.pickingPlane);
	tool.sectionSettings.onsubmit!({ preventDefault() {} } as SubmitEvent);
	assert.ok(!tool.assemblyActive && !tool.sectionDraft);
	assert.equal(workspace.documents.project.sections.length, 0);

	tool.beginSection();
	assert.equal(tool.sectionApply.textContent, 'OK');
	assert.ok(tool.pickingPlane);
	tool.pickPlane({ kind: 'plane', axis: 'XY' });
	assert.deepEqual(tool.preview(), assembly);
	assert.ok(tool.gizmo());
	tool.sectionSettings.onsubmit!({ preventDefault() {} } as SubmitEvent);
	assert.equal(workspace.documents.project.sections.length, 1);
	assert.deepEqual(tool.sectionEntry(1)?.plane, { kind: 'datum', axis: 'XY' });
	assert.equal(workspace.tool, 'select');
});
