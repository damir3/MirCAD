export function createDimensionPopup<K extends string>(
	fields: readonly { id: K; label: string; unit: string }[],
	getParameterValuesMap: () => ReadonlyMap<string, number>,
): {
	container: HTMLElement;
	onChange?: (id: K) => void;
	onCancel?: () => void;
	onCommit?: () => void;
	getInputElement(id: K): HTMLInputElement;
	setValue(id: K, value: string): void;
	isOpen(): boolean;
	show(): void;
	hide(): void;
};
