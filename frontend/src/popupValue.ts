import { controlExpression, numericFieldValue } from './featureParameters';
import { formatNumber } from './featureValueControls';
import { errorMessage } from './parameters';

/** Keys that move between fields or close the popup, and do not start an edit. */
const PASSING_KEYS = new Set(['Tab', 'Enter', 'Escape', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

/** Shows the result of an expression with an fx badge in a popup field, as the sidebar does, and the
 * expression itself only while it is edited. `source` is the sidebar's field with the same value. */
export function createPopupValue(field: HTMLInputElement, row: HTMLElement, source: HTMLInputElement, parameters: () => ReadonlyMap<string, number>) {
	const badge = document.createElement('span');
	badge.className = 'inspector-expr-badge';
	badge.textContent = 'fx';
	const summary = document.createElement('strong');
	summary.className = 'mircad-popup-value';
	const box = field.parentElement!;
	field.before(badge, summary);
	let editing = false;
	let resting = false;

	function render(): void {
		const expression = controlExpression(field);
		let value: number | undefined, error = '';
		if (expression && !editing) {
			try {
				value = numericFieldValue(source, parameters());
			} catch (reason) {
				// A faulty expression stays in sight.
				error = errorMessage(reason);
			}
		}
		resting = value !== undefined;
		row.classList.toggle('mircad-computed', resting);
		summary.textContent = value === undefined ? '' : formatNumber(value);
		field.title = resting ? `fx: ${expression}` : error;
	}

	function edit(): void {
		editing = true;
		if (!resting) return;
		// The popup keeps its size while the expression takes the place of its result.
		box.style.minWidth = `${box.offsetWidth}px`;
		render();
	}

	/** Goes back to the result, even if the field has the focus. */
	function rest(): void {
		editing = false;
		box.style.minWidth = '';
		render();
	}

	field.addEventListener('focus', edit);
	field.addEventListener('blur', rest);
	field.addEventListener('mousedown', event => {
		if (!resting || event.button !== 0) return;
		// The caret would land at a random place of an expression that was not seen yet.
		event.preventDefault();
		edit();
		field.focus();
		field.select();
	});
	// A click on the label reaches a field that has the focus already.
	field.addEventListener('click', edit);
	field.addEventListener('keydown', event => {
		if (!PASSING_KEYS.has(event.key)) edit();
	});
	field.addEventListener('input', edit);

	return { render, rest };
}
