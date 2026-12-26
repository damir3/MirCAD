export function element<T extends HTMLElement>(id: string): T {
	return document.getElementById(id) as T;
}

export const button = (id: string) => element<HTMLButtonElement>(id);
export const input = (id: string) => element<HTMLInputElement>(id);
export const select = (id: string) => element<HTMLSelectElement>(id);

export interface SegmentedControl<T extends string = string> {
	readonly element: HTMLElement;
	value: T;
	disabled: boolean;
	setDisabledOptions(predicate: (value: T) => boolean): void;
	onchange: (() => void) | null;
}

export function iconOptions<T extends string>(target: string | HTMLElement, labels: Record<T, string>, icons: Record<T, string>) {
	const group = typeof target === 'string' ? element(target) : target;
	group.replaceChildren(...(Object.keys(labels) as T[]).map(value => {
		const control = document.createElement('button');
		control.type = 'button';
		control.className = 'mircad-seg-btn';
		control.dataset.value = value;
		control.title = labels[value];
		control.setAttribute('aria-label', labels[value]);
		const graphic = document.createElement('span');
		graphic.className = 'mircad-icon';
		graphic.innerHTML = icons[value];
		control.append(graphic);
		return control;
	}));
	return segmented<T>(group);
}

export function segmented<T extends string = string>(target: string | HTMLElement): SegmentedControl<T> {
	const container = typeof target === 'string' ? element(target) : target;
	const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.mircad-seg-btn'));
	let current = (buttons.find(btn => btn.classList.contains('active')) ?? buttons[0])?.dataset.value as T;
	let isDisabled = false;
	const optionDisabled = new Map<T, boolean>();
	const sync = () => {
		for (const btn of buttons) {
			const active = btn.dataset.value === current;
			btn.classList.toggle('active', active);
			btn.setAttribute('aria-pressed', String(active));
		}
	};
	sync();
	const syncDisabled = () => {
		for (const btn of buttons) {
			const value = btn.dataset.value as T;
			btn.disabled = isDisabled || Boolean(optionDisabled.get(value));
		}
	};
	const control: SegmentedControl<T> = {
		element: container,
		get value(): T { return current; },
		set value(next: T) {
			if (!buttons.some(btn => btn.dataset.value === next)) return;
			current = next;
			sync();
		},
		get disabled(): boolean { return isDisabled; },
		set disabled(next: boolean) {
			isDisabled = next;
			syncDisabled();
		},
		setDisabledOptions(predicate: (value: T) => boolean) {
			for (const btn of buttons) {
				const value = btn.dataset.value as T;
				optionDisabled.set(value, predicate(value));
			}
			syncDisabled();
		},
		onchange: null,
	};
	for (const btn of buttons) {
		btn.onclick = () => {
			if (btn.disabled) return;
			const next = btn.dataset.value as T | undefined;
			if (!next || next === current) return;
			current = next;
			sync();
			control.onchange?.();
		};
	}
	return control;
}
