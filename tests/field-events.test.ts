import assert from 'node:assert/strict';
import test from 'node:test';
import { keepFieldEventsInside } from '../frontend/src/fieldEvents';

test('edits of fields stay below the document, where password managers listen', () => {
	const body = new EventTarget();
	keepFieldEventsInside(body as HTMLElement);
	const passesOn = (type: string) => {
		const event = new Event(type, { bubbles: true });
		body.dispatchEvent(event);
		return !event.cancelBubble;
	};
	assert.equal(passesOn('input'), false);
	assert.equal(passesOn('focusin'), false);
	assert.equal(passesOn('keydown'), true, 'Shortcuts listen on the window');
	assert.equal(passesOn('change'), true);
});
