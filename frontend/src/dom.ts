import { setBlocked } from './blocked';

export function element<T extends HTMLElement>(id: string): T {
	return document.getElementById(id) as T;
}

export const button = (id: string) => element<HTMLButtonElement>(id);
export const input = (id: string) => element<HTMLInputElement>(id);
export const select = (id: string) => element<HTMLSelectElement>(id);

export interface SegmentedControl<T extends string = string> {
	readonly element: HTMLElement;
	value: T;
	/** Why none of the options can be chosen now. */
	blocked: string | undefined;
	/** Disable the options that have a reason, and tell it in their tooltips. */
	blockOptions(reason: (value: T) => string | undefined): void;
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
	const names = new Map(buttons.map(btn => [btn, btn.title]));
	let blocked: string | undefined;
	const optionBlocked = new Map<T, string | undefined>();
	const sync = () => {
		for (const btn of buttons) {
			const active = btn.dataset.value === current;
			btn.classList.toggle('active', active);
			btn.setAttribute('aria-pressed', String(active));
		}
	};
	sync();
	const syncBlocked = () => {
		for (const btn of buttons) setBlocked(btn, blocked ?? optionBlocked.get(btn.dataset.value as T), names.get(btn));
	};
	const control: SegmentedControl<T> = {
		element: container,
		get value(): T { return current; },
		set value(next: T) {
			if (!buttons.some(btn => btn.dataset.value === next)) return;
			current = next;
			sync();
		},
		get blocked(): string | undefined { return blocked; },
		set blocked(next: string | undefined) {
			blocked = next;
			syncBlocked();
		},
		blockOptions(reason: (value: T) => string | undefined) {
			for (const btn of buttons) {
				const value = btn.dataset.value as T;
				optionBlocked.set(value, reason(value));
			}
			syncBlocked();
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
