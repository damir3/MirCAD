import { controlExpression, numericFieldValue } from './featureParameters';
import { errorMessage } from './parameters';

type Evaluation = { value: number; error?: undefined } | { value?: undefined; error: string };

export function formatNumber(value: number): string {
	return String(Number(value.toPrecision(8)));
}

function formatWithUnit(value: string, unit?: string): string {
	return unit ? `${value}${unit === '°' ? '' : ' '}${unit}` : value;
}

export function createFeatureValueControls(
	fields: readonly HTMLInputElement[], getValues: () => ReadonlyMap<string, number>,
) {
	const views = new Map<HTMLInputElement, { render: (result: Evaluation) => void; close: () => void }>();

	function evaluate(field: HTMLInputElement): Evaluation {
		try {
			return { value: numericFieldValue(field, getValues()) };
		} catch (error) {
			return { error: errorMessage(error) };
		}
	}

	function number(field: HTMLInputElement): number {
		const result = evaluate(field);
		views.get(field)?.render(result);
		return result.value ?? NaN;
	}

	function add(field: HTMLInputElement): void {
		const group = field.parentElement!;
		const label = group.parentElement!.querySelector<HTMLLabelElement>('label')!;
		const suffix = field.nextElementSibling;
		const unit = suffix?.textContent?.trim();
		field.dataset.numericStep = field.step;
		field.type = 'text';
		field.spellcheck = false;
		field.autocomplete = 'off';
		field.classList.add('pattern-num-input', 'inspector-dim-input');

		const display = document.createElement('button');
		display.type = 'button';
		display.id = `${field.id}-value`;
		display.className = 'inspector-value-display';
		label.id ||= `${field.id}-label`;
		display.setAttribute('aria-labelledby', `${label.id} ${display.id}`);
		const badge = document.createElement('span');
		badge.className = 'inspector-expr-badge';
		badge.textContent = 'fx';
		const summary = document.createElement('strong');
		display.append(badge, summary);

		const editor = document.createElement('span');
		editor.className = 'inspector-inline-editor';
		editor.hidden = true;
		const wrapper = document.createElement('span');
		wrapper.className = 'pattern-input-suffix-wrapper inspector-dim-input-wrap';
		wrapper.append(field);
		if (suffix) {
			suffix.classList.add('pattern-input-suffix');
			wrapper.append(suffix);
		}
		const preview = document.createElement('output');
		preview.id = `${field.id}-preview`;
		preview.className = 'dim-eval-preview inspector-dim-preview';
		preview.setAttribute('aria-live', 'polite');
		preview.hidden = true;
		field.setAttribute('aria-describedby', preview.id);
		editor.append(wrapper, preview);
		group.classList.add('mircad-value-control');
		group.append(display, editor);

		let original: string | undefined;
		function render(result: Evaluation): void {
			const expression = controlExpression(field);
			display.disabled = field.disabled;
			const hint = field.disabled ? field.title || 'It cannot be changed here.' : 'Click to edit';
			// A field left empty on purpose, such as one with several values, shows its placeholder.
			const empty = !field.value.trim() && Boolean(field.placeholder);
			if (empty) {
				badge.hidden = true;
				summary.textContent = field.placeholder;
				display.title = hint;
				display.classList.remove('mircad-value-error');
				field.removeAttribute('aria-invalid');
				wrapper.classList.remove('error');
				preview.classList.remove('error');
				preview.hidden = true;
				return;
			}
			const { value, error } = result;
			badge.hidden = !expression;
			summary.textContent = value === undefined ? 'Invalid' : formatWithUnit(formatNumber(value), unit);
			display.title = [expression ? `fx: ${expression}` : '', error ?? '', hint].filter(Boolean).join('\n');
			display.classList.toggle('mircad-value-error', Boolean(error));
			if (error) field.setAttribute('aria-invalid', 'true');
			else field.removeAttribute('aria-invalid');
			wrapper.classList.toggle('error', Boolean(error));
			preview.classList.toggle('error', Boolean(error));
			preview.hidden = !error && !expression;
			const formatted = value === undefined ? '' : Number.isInteger(value) ? value.toFixed(1) : formatNumber(value);
			preview.textContent = error ? `! ${error}` : `= ${formatWithUnit(formatted, unit)}`;
		}

		function close(restore: boolean, focus: boolean): void {
			const previous = original;
			if (previous === undefined) return;
			original = undefined;
			editor.hidden = true;
			display.hidden = false;
			if (restore && field.value !== previous) {
				field.value = previous;
				field.dispatchEvent(new Event('input', { bubbles: true }));
			}
			render(evaluate(field));
			if (focus) display.focus();
		}

		function open(): void {
			if (field.disabled || original !== undefined) return;
			original = field.value;
			display.hidden = true;
			editor.hidden = false;
			render(evaluate(field));
			field.focus();
			field.select();
		}

		display.onclick = open;
		label.addEventListener('click', event => {
			event.preventDefault();
			open();
		});
		field.addEventListener('input', () => render(evaluate(field)));
		field.addEventListener('blur', () => close(evaluate(field).value === undefined, false));
		field.addEventListener('keydown', event => {
			if (event.isComposing || original === undefined) return;
			if (event.key !== 'Enter' && event.key !== 'Escape') return;
			// These keys end the typing of one number, not the work of the tool. The next one is for OK or Cancel.
			event.preventDefault();
			const result = evaluate(field);
			if (event.key === 'Escape') close(true, true);
			else if (result.value === undefined) render(result);
			else close(false, true);
		});
		views.set(field, { render, close: () => close(false, false) });
		render(evaluate(field));
	}
	for (const field of fields) add(field);

	return {
		number,
		/** Makes such a control of a field that is put in the document later. It goes with the field. */
		add,
		refresh() {
			for (const [field, view] of views) {
				if (!field.isConnected) views.delete(field);
				else if (field.closest('[hidden]:not(.inspector-inline-editor)')) view.close();
				else view.render(evaluate(field));
			}
		},
	};
}
