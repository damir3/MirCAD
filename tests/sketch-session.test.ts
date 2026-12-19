import assert from 'node:assert/strict';
import test from 'node:test';
import { SketchSession } from '../frontend/src/sketchSession';
import type { SketchState } from '../frontend/src/sketchProtocol';

test('sketch edits update the draft and rebuild dependent features once on exit', () => {
	const sketch = { id: 7, name: 'Sketch', snapshot: { size: 1 } };
	const calls: string[] = [];
	const noop = () => {};
	const classList = { add: noop, remove: noop };
	const session = new SketchSession(...[
		{ send: noop }, {},
		{ rebuild: () => calls.push(`rebuild ${session.phase} ${sketch.snapshot.size}`) },
		{ project: { sketches: [sketch] }, history: { record: () => calls.push('history') } },
		{
			frame: { classList, setAttribute: noop, removeAttribute: noop, before: noop, focus: noop },
			modelShell: {}, viewportHost: { classList, style: {} }, modelCanvas: { prepend: noop },
		},
		() => ({ setSketchView: noop }), () => 42,
		{
			currentSketch: () => sketch, checkpoint: () => ({ project: { sketches: [structuredClone(sketch)] } }),
			finishRename: noop, historyChanged: noop, planeFrame: noop, sketchFeatureIndex: () => 0,
			refresh: () => calls.push('inspector'), refreshSketches: () => calls.push('viewport'),
			selectSketch: () => calls.push('select'),
		},
	] as unknown as ConstructorParameters<typeof SketchSession>);
	session.ready(true);
	session.editSelected();
	const publish = (size: number, replaced = false) => session.receiveState({
		type: 'sketcher:state', session: 1, replaced, edited: !replaced,
		state: { snapshot: { size }, regions: [] } as unknown as SketchState,
	});
	publish(1, true);
	session.fitted({ type: 'sketcher:fitted', session: 1, request: 42,
		viewport: { session: 1, rect: { x: 0, y: 0, width: 100, height: 100 }, viewBox: { x: 0, y: 0, width: 100, height: 100 } } });
	assert.equal(session.phase, 'sketch');
	publish(2);
	publish(3);
	assert.deepEqual(session.states.get(7)?.snapshot, { size: 3 });
	assert.deepEqual(calls, []);
	session.showModel();
	assert.deepEqual(calls, ['history', 'select', 'rebuild model 3']);
});
