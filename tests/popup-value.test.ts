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

test('Enter and Escape in a popup field first end the typing', t => {
	const { field, view, fire, shown } = setUp(t, 'width / 2', { width: 20 });
	assert.equal(view.accept(), false, 'nothing was typed, so the key is for the tool');
	assert.equal(view.revert(), false);
	const type = (text: string) => {
		fire('beforeinput');
		field.value = text;
		fire('input');
	};
	type('width');
	type('width * 2');
	assert.equal(view.accept(), true);
	assert.equal(shown(), '40');
	assert.equal(view.accept(), false);

	type('7');
	let inputs = 0;
	field.addEventListener('input', () => { inputs++; });
	assert.equal(view.revert(), true);
	assert.equal(field.value, 'width * 2');
	assert.equal(inputs, 1, 'the sidebar takes the value back too');
	assert.equal(shown(), '40');
	assert.equal(view.revert(), false);
});

test('a popup field keeps a wrong value on Enter and takes it back on Escape', t => {
	const { field, view, fire } = setUp(t, '5');
	fire('beforeinput');
	field.value = '5 +';
	fire('input');
	assert.equal(view.accept(), true);
	assert.equal(view.accept(), true, 'the tool gets no Enter while the value is wrong');
	assert.equal(field.value, '5 +');
	assert.equal(view.revert(), true);
	assert.equal(field.value, '5');
});

test('a popup field has nothing to take back once it is left or gets a value from the gizmo', t => {
	const { field, view, fire } = setUp(t, '5');
	for (const end of [() => fire('blur'), view.replaced]) {
		fire('beforeinput');
		field.value = '6';
		end();
		assert.equal(view.revert(), false);
		assert.equal(field.value, '6');
	}
});
