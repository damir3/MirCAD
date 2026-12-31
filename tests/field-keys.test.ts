import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createFeatureValueControls } from '../frontend/src/featureValueControls';
import { handleToolKey, trackFieldEntries } from '../frontend/src/workspaceKeyboard';

/** An element with only what the keys of fields need of a page. Its events go up to the root. */
class FakeElement extends EventTarget {
	[key: string]: unknown;
	hidden = false;
	disabled = false;
	dataset = {};
	validity = { badInput: false };
	textContent = '';
	classList = { add() {}, remove() {}, toggle() {} };
	parentElement: FakeElement | null = null;
	nextElementSibling = null;
	card: FakeElement | null = null;
	label: FakeElement | undefined;
	constructor(readonly page: Page) { super(); }
	append(...nodes: FakeElement[]) { for (const node of nodes) node.parentElement = this; }
	setAttribute() {}
	removeAttribute() {}
	querySelector() { return this.label; }
	closest(selector: string) { return selector === '.inspector-card' || selector.startsWith('input') ? this.card : null; }
	contains(node: FakeElement) { return node === this || node.card === this; }
	select() {}
	focus() {
		if (this.page.active === this) return;
		this.page.active?.dispatchEvent(new Event('blur'));
		this.page.active = this;
		this.page.root.fire('focusin', this);
	}
	blur() {
		if (this.page.active !== this) return;
		this.page.active = undefined;
		this.dispatchEvent(new Event('blur'));
	}
	click() { this.page.clicks.push(String(this.id)); }
}
class FakeInput extends FakeElement {
	type = 'number';
	value = '';
	min = '';
	max = '';
	step = 'any';
}
class Root extends EventTarget {
	fire(type: string, target: unknown) {
		const event = new Event(type);
		Object.defineProperty(event, 'target', { value: target });
		this.dispatchEvent(event);
	}
}
interface Page { root: Root; active?: FakeElement; clicks: string[] }

function setUp(t: TestContext) {
	const page: Page = { root: new Root(), clicks: [] };
	const card = new FakeElement(page);
	const button = (id: string) => Object.assign(new FakeElement(page), { id, card });
	const ok = button('ok'), cancel = button('cancel');
	const fakes = {
		Element: FakeElement, HTMLInputElement: FakeInput,
		document: {
			createElement: () => Object.assign(new FakeElement(page), { card }),
			querySelector: (selector: string) => selector.includes('data-tool-cancel') ? cancel : ok,
		},
	};
	for (const [name, value] of Object.entries(fakes)) {
		const previous = Object.getOwnPropertyDescriptor(globalThis, name);
		Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
		t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : Reflect.deleteProperty(globalThis, name));
	}
	trackFieldEntries(page.root);
	const field = Object.assign(new FakeInput(page), { id: 'size', card, value: '10' });
	const events: string[] = [];
	for (const type of ['input', 'change']) field.addEventListener(type, () => { events.push(`${type} ${field.value}`); });
	/** Presses a key where the focus is: the field gets it first, and then the workspace. */
	const press = (key: string) => {
		const target = page.active ?? new FakeElement(page);
		const event = Object.assign(new Event('keydown', { cancelable: true }), { key });
		target.dispatchEvent(event);
		const passed = Object.assign(new Event('keydown', { cancelable: true }), { key });
		Object.defineProperty(passed, 'target', { value: target });
		if (event.defaultPrevented) passed.preventDefault();
		handleToolKey(passed as unknown as KeyboardEvent, 'model');
	};
	return { page, field, events, press, clicks: page.clicks };
}

test('Enter and Escape in a plain field end the typing, and the next ones press OK and Cancel', t => {
	const { page, field, events, press, clicks } = setUp(t);
	field.focus();
	field.value = '12';
	press('Enter');
	assert.equal(page.active, undefined);
	assert.equal(field.value, '12');
	assert.deepEqual(clicks, []);
	press('Enter');
	assert.deepEqual(clicks, ['ok']);

	field.focus();
	field.value = '99';
	press('Escape');
	assert.equal(field.value, '12');
	assert.deepEqual(events, ['input 12', 'change 12'], 'the tool takes the value back too');
	assert.deepEqual(clicks, ['ok']);
	press('Escape');
	assert.deepEqual(clicks, ['ok', 'cancel']);
});

test('Enter and Escape in a value of the inspector end the typing, and the next ones press OK and Cancel', t => {
	const { page, field, press, clicks } = setUp(t);
	const row = new FakeElement(page), group = new FakeElement(page);
	const label = row.label = new FakeElement(page);
	row.append(group);
	group.append(field);
	createFeatureValueControls([field as unknown as HTMLInputElement], () => new Map());
	const open = () => label.dispatchEvent(new Event('click'));

	open();
	assert.equal(page.active, field);
	field.value = '12';
	press('Enter');
	assert.notEqual(page.active, field);
	assert.equal(field.value, '12');
	assert.deepEqual(clicks, []);
	press('Enter');
	assert.deepEqual(clicks, ['ok']);

	open();
	field.value = '12 +';
	press('Enter');
	assert.equal(page.active, field, 'a wrong value stays open');
	press('Escape');
	assert.equal(field.value, '12');
	assert.deepEqual(clicks, ['ok']);
	press('Escape');
	assert.deepEqual(clicks, ['ok', 'cancel']);
});
