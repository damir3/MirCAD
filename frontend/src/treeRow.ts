/** A row of a browser or of a list that looks like one: an icon, a name and, at the end, a detail. */
export function treeRow(label: string, icon: string, selected: boolean, meta?: string): { row: HTMLDivElement; main: HTMLButtonElement } {
	const row = document.createElement('div');
	row.className = 'mircad-tree-row';
	const item = document.createElement('div');
	item.className = 'tree-item';
	item.classList.toggle('selected', selected);
	const main = document.createElement('button');
	main.type = 'button';
	main.className = 'tree-item-button';
	const info = document.createElement('span');
	info.className = 'tree-item-info';
	const graphic = document.createElement('span');
	graphic.className = 'tree-icon';
	graphic.innerHTML = icon;
	const name = document.createElement('span');
	name.className = 'tree-name';
	name.textContent = label;
	info.append(graphic, name);
	main.append(info);
	if (meta) {
		const detail = document.createElement('span');
		detail.className = 'tree-meta';
		detail.textContent = meta;
		main.append(detail);
	}
	item.append(main);
	row.append(item);
	return { row, main };
}
