import assert from 'node:assert/strict';
import test from 'node:test';
import { makePopupDraggable, type PopupPlace } from '../frontend/src/popupDrag';

/** A popup at 100, 50 with only what dragging needs of a page. */
function setUp() {
	const classes = new Set<string>();
	const popup = Object.assign(new EventTarget(), {
		ownerDocument: new EventTarget(), isConnected: true, clientLeft: 1, clientWidth: 150, captured: undefined as number | undefined,
		getBoundingClientRect: () => ({ left: 100, top: 50 }),
		setPointerCapture: (id: number) => { popup.captured = id; },
		classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name) },
	});
	const places: PopupPlace[] = [];
	makePopupDraggable(popup as unknown as HTMLElement, place => places.push(place));
	const fire = (type: string, x = 0, y = 0, { field = false, ...more }: { field?: boolean; button?: number; buttons?: number; isPrimary?: boolean } = {}) => {
		const event = Object.assign(new Event(type, { cancelable: true }), { clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 7, isPrimary: true, ...more });
		Object.defineProperty(event, 'target', { value: { closest: () => field ? {} : null } });
		// What the pointer does once it is down may be off the popup.
		(['pointermove', 'pointerup'].includes(type) ? popup.ownerDocument : popup).dispatchEvent(event);
		return event;
	};
	return { popup, places, fire, dragging: () => classes.has('mircad-popup-dragging') };
}

test('a popup is dragged by its labels, and is seen through meanwhile', () => {
	const { popup, places, fire, dragging } = setUp();
	fire('pointerdown', 110, 60);
	assert.ok(fire('mousedown', 110, 60).defaultPrevented, 'the field being edited keeps the focus');
	fire('pointermove', 112, 61);
	assert.ok(!dragging() && !places.length, 'a click may shake a little');
	fire('pointermove', 140, 40);
	assert.ok(dragging());
	assert.equal(popup.captured, 7);
	assert.deepEqual(places, [{ left: 130, top: 30 }]);
	fire('pointerup', 140, 40);
	assert.ok(!dragging());
	fire('pointermove', 200, 200);
	assert.equal(places.length, 1);
	// The label it was dragged by does not take the focus to its field, but does with the next click.
	assert.ok(fire('click', 140, 40).defaultPrevented);
	assert.ok(!fire('click', 140, 40).defaultPrevented);
});

test('a popup stays where it is for its fields, its scroll bar and other buttons', () => {
	const { places, fire, dragging } = setUp();
	for (const [x, more] of [[110, { field: true }], [255, {}], [110, { button: 2 }], [110, { isPrimary: false }]] as const) {
		fire('pointerdown', x, 60, more);
		fire('pointermove', x + 50, 60);
	}
	assert.ok(!places.length && !dragging());
	assert.ok(!fire('mousedown', 110, 60, { field: true }).defaultPrevented);
	// The button was let go outside of the window.
	fire('pointerdown', 110, 60);
	fire('pointermove', 150, 60, { buttons: 0 });
	assert.ok(!places.length);
});
