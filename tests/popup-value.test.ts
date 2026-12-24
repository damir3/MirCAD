import assert from 'node:assert/strict';
import test from 'node:test';
import { createPopupValue } from '../frontend/src/popupValue';

/** A popup field beside the sidebar's one, with only what the value needs of a page. */
function setUp(t: { after: (restore: () => void) => void }, text: string, parameters: Record<string, number> = {}) {
	const previous = globalThis.document;
	t.after(() => { globalThis.document = previous; });
	globalThis.document = { createElement: () => ({ className: '', textContent: '' }) } as unknown as Document;
	const added: { textContent: string }[] = [];
	const field = Object.assign(new EventTarget(), {
		value: text, title: '', selected: false, parentElement: { offsetWidth: 140, style: { minWidth: '' } },
		before: (...nodes: typeof added) => { added.push(...nodes); },
		focus: () => { field.dispatchEvent(new Event('focus')); },
		select: () => { field.selected = true; },
	});
	let computed = false;
	const row = { classList: { toggle: (_: string, on: boolean) => { computed = on; } } };
	const source = { get value() { return field.value; }, min: '', max: '', dataset: {} };
	const view = createPopupValue(field as unknown as HTMLInputElement, row as unknown as HTMLElement, source as unknown as HTMLInputElement,
		() => new Map(Object.entries(parameters)));
	view.rest();
	const fire = (type: string, more: object = {}) => {
		const event = Object.assign(new Event(type, { cancelable: true }), more);
		field.dispatchEvent(event);
		return event;
	};
	/** The result that stands for the expression, if it does. */
	const shown = () => computed ? added[1].textContent : undefined;
	return { field, view, fire, shown };
}

test('a popup field shows the result of an expression until it is edited', t => {
	const { field, fire, shown } = setUp(t, 'width / 3', { width: 20 });
	assert.equal(shown(), '6.6666667');
	assert.equal(field.title, 'fx: width / 3');
	assert.ok(fire('mousedown', { button: 0 }).defaultPrevented);
	assert.equal(shown(), undefined);
	assert.ok(field.selected);
	assert.equal(field.parentElement.style.minWidth, '140px', 'the popup keeps its size');
	field.value = 'width * 2';
	fire('input');
	assert.equal(shown(), undefined);
	fire('blur');
	assert.equal(shown(), '40');
	assert.equal(field.parentElement.style.minWidth, '');
	field.focus();
	assert.equal(shown(), undefined);
});

test('a popup field that opens with the focus waits for a key that edits it', t => {
	const { fire, shown } = setUp(t, '2 * 4');
	for (const key of ['Shift', 'Enter', 'Escape', 'Tab']) {
		fire('keydown', { key });
		assert.equal(shown(), '8');
	}
	fire('keydown', { key: 'ArrowRight' });
	assert.equal(shown(), undefined);
});

test('a popup field shows numbers and faulty expressions as they are', t => {
	const { field, view, fire, shown } = setUp(t, '12.5');
	assert.equal(shown(), undefined);
	assert.ok(!fire('mousedown', { button: 0 }).defaultPrevented);
	fire('blur');
	field.value = 'nothing + 1';
	view.render();
	assert.equal(shown(), undefined);
	assert.match(field.title, /nothing/);
	field.value = '1 + 1';
	view.render();
	assert.equal(shown(), '2');
});
