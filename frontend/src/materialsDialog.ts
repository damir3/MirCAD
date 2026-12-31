import { setBlocked } from './blocked';
import { draggableDialog } from './dialogDrag';
import { mircadIcons } from './icons';
import {
	ANODIZED_COLORS, BODY_TEXTURES, clampIor, clampOpacity, clampTextureAngle, clampTextureScale, clampUnit, DEFAULT_IOR, DEFAULT_SPECULAR_INTENSITY, DEFAULT_TEXTURE_ANGLE, DEFAULT_TEXTURE_SCALE,
	isBodyTextureId, MATERIAL_PRESETS, materialNameLimit, materialPresetById, MAX_IOR, MAX_TEXTURE_ANGLE, MAX_TEXTURE_SCALE,
	MAX_DENSITY, MIN_BODY_OPACITY, MIN_IOR, MIN_TEXTURE_SCALE, nextMaterialId, normalizeDensity, normalizeHexColor, uniqueMaterialName,
	POWDER_FINISHES, POWDER_STYLES, powderAppearance, powderStyle, type BodyMaterial, type DocumentMaterial,
} from './materials';

export interface MaterialsDialogHandlers {
	/** Show the bodies with the materials as they are being edited. */
	preview(materials: readonly DocumentMaterial[]): void;
	/** Keep the edited materials. */
	apply(materials: DocumentMaterial[]): void;
	/** Leave the materials as they were. */
	cancel(): void;
}

export interface MaterialsDialogOptions {
	/** The material to show first. */
	select?: number;
	/** How many bodies use each material. */
	usage: ReadonlyMap<number, number>;
	/** How a new material looks. */
	appearance: BodyMaterial;
}

type RangeKey = 'opacity' | 'metalness' | 'roughness' | 'specularIntensity' | 'ior';

interface RangeSpec {
	key: RangeKey;
	label: string;
	min: number;
	max: number;
	fallback: number;
	clamp(value: number): number;
	format(value: number): string;
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

const RANGES: readonly RangeSpec[] = [
	{ key: 'opacity', label: 'Opacity', min: MIN_BODY_OPACITY, max: 1, fallback: 1, clamp: clampOpacity, format: percent },
	{ key: 'metalness', label: 'Metalness', min: 0, max: 1, fallback: 0, clamp: clampUnit, format: percent },
	{ key: 'roughness', label: 'Roughness', min: 0, max: 1, fallback: 0.5, clamp: clampUnit, format: percent },
	{ key: 'specularIntensity', label: 'Specular', min: 0, max: 1, fallback: DEFAULT_SPECULAR_INTENSITY, clamp: clampUnit, format: percent },
	{ key: 'ior', label: 'IOR', min: MIN_IOR, max: MAX_IOR, fallback: DEFAULT_IOR, clamp: clampIor, format: value => value.toFixed(2) },
];

const formatScale = (value: number) => `${value.toFixed(2).replace(/0$/, '')}×`;

function option(value: string, label: string): HTMLOptionElement {
	const entry = document.createElement('option');
	entry.value = value;
	entry.textContent = label;
	return entry;
}

function optionGroup(label: string, options: HTMLOptionElement[]): HTMLOptGroupElement {
	const group = document.createElement('optgroup');
	group.label = label;
	group.append(...options);
	return group;
}

/** Paint a swatch with a material's colour, striped when a texture covers it. */
export function paintSwatch(swatch: HTMLElement, material: BodyMaterial | undefined): void {
	swatch.style.backgroundColor = material?.color ?? '';
	swatch.toggleAttribute('data-default', !material);
	swatch.toggleAttribute('data-textured', Boolean(material?.texture));
}

/** The document's materials, edited as a draft: Apply keeps the changes, Cancel drops them. */
export class MaterialsDialog {
	private readonly dialog = document.createElement('dialog');
	private readonly list: HTMLElement;
	private readonly editor: HTMLElement;
	private readonly empty: HTMLElement;
	private readonly name: HTMLInputElement;
	private readonly density: HTMLInputElement;
	private readonly preset: HTMLSelectElement;
	private readonly texture: HTMLSelectElement;
	private readonly anodized: HTMLSelectElement;
	private readonly coating: HTMLElement;
	private readonly style: HTMLSelectElement;
	private readonly finish: HTMLSelectElement;
	private readonly scaleRow: HTMLElement;
	private readonly scale: HTMLInputElement;
	private readonly scaleValue: HTMLOutputElement;
	private readonly angleRow: HTMLElement;
	private readonly angle: HTMLInputElement;
	private readonly angleValue: HTMLOutputElement;
	private readonly color: HTMLInputElement;
	private readonly colorValue: HTMLOutputElement;
	private readonly ranges = new Map<RangeKey, { input: HTMLInputElement; output: HTMLOutputElement; spec: RangeSpec }>();
	private readonly usageText: HTMLElement;
	private readonly duplicateButton: HTMLButtonElement;
	private readonly deleteButton: HTMLButtonElement;
	private draft: DocumentMaterial[] = [];
	private selected: number | undefined;
	private usage: ReadonlyMap<number, number> = new Map();
	private appearance: BodyMaterial | undefined;
	private applied = false;

	constructor(private readonly handlers: MaterialsDialogHandlers) {
		this.dialog.className = 'param-modal-dialog mircad-materials-dialog';
		this.dialog.setAttribute('aria-labelledby', 'materials-dialog-title');
		this.dialog.innerHTML = `
			<form novalidate>
				<header class="param-modal-header">
					<div class="param-modal-title-wrap">
						<span class="param-modal-icon">${mircadIcons.body}</span>
						<h2 class="param-modal-title" id="materials-dialog-title">Materials</h2>
					</div>
					<button class="btn-modal-close" type="button" data-cancel aria-label="Close">×</button>
				</header>
				<div class="param-modal-body mircad-materials-body">
					<div class="mircad-materials-list" role="listbox" aria-label="Materials" tabindex="0"></div>
					<div class="mircad-materials-editor">
						<p class="mircad-hint" data-empty>The document has no materials. Add one with New, or pick a library material for a body.</p>
						<div data-fields>
							<label class="inspector-param-row">
								<span class="inspector-param-label">Name</span>
								<input class="mircad-field" data-name type="text" maxlength="${materialNameLimit}" autocomplete="off" spellcheck="false" required>
							</label>
							<label class="inspector-param-row">
								<span class="inspector-param-label">Density</span>
								<span class="inspector-value-group mircad-unit-input">
									<input class="mircad-field" data-density type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="Not set">
									<span>g/cm³</span>
								</span>
							</label>
							<label class="inspector-param-row">
								<span class="inspector-param-label">Start From</span>
								<select class="mircad-field" data-preset></select>
							</label>
							<label class="inspector-param-row">
								<span class="inspector-param-label">Texture</span>
								<select class="mircad-field" data-texture></select>
							</label>
							<div data-anodized-row hidden>
								<label class="inspector-param-row">
									<span class="inspector-param-label">Anodizing</span>
									<select class="mircad-field" data-anodized></select>
								</label>
							</div>
							<div data-coating hidden>
								<label class="inspector-param-row">
									<span class="inspector-param-label">Coating</span>
									<select class="mircad-field" data-style></select>
								</label>
								<label class="inspector-param-row">
									<span class="inspector-param-label">Finish</span>
									<select class="mircad-field" data-finish></select>
								</label>
							</div>
							<label class="inspector-param-row" data-scale-row>
								<span class="inspector-param-label">Scale</span>
								<span class="mircad-range-control">
									<input class="mircad-range" data-scale type="range" min="${MIN_TEXTURE_SCALE}" max="${MAX_TEXTURE_SCALE}" step="0.05">
									<output class="mircad-range-value"></output>
								</span>
							</label>
							<label class="inspector-param-row" data-angle-row>
								<span class="inspector-param-label">Angle</span>
								<span class="mircad-range-control">
									<input class="mircad-range" data-angle type="range" min="${-MAX_TEXTURE_ANGLE}" max="${MAX_TEXTURE_ANGLE}" step="1">
									<output class="mircad-range-value"></output>
								</span>
							</label>
							<label class="inspector-param-row">
								<span class="inspector-param-label">Color</span>
								<span class="mircad-color-control">
									<input class="mircad-color-input" data-color type="color">
									<output class="mircad-color-hex"></output>
								</span>
							</label>
							<div data-ranges></div>
							<p class="mircad-hint" data-usage></p>
						</div>
					</div>
				</div>
				<footer class="param-modal-footer">
					<div class="param-modal-actions">
						<button class="btn-param-action" type="button" data-new>New</button>
						<button class="btn-param-action" type="button" data-duplicate>Duplicate</button>
						<button class="btn-param-action" type="button" data-delete>Delete</button>
					</div>
					<div class="param-modal-actions">
						<button class="btn-param-action" type="button" data-cancel>Cancel</button>
						<button class="btn-param-action primary" type="submit">Apply</button>
					</div>
				</footer>
			</form>
		`;
		const find = <T extends Element>(selector: string) => this.dialog.querySelector<T & HTMLElement>(selector)!;
		this.list = find('.mircad-materials-list');
		this.editor = find('[data-fields]');
		this.empty = find('[data-empty]');
		this.name = find<HTMLInputElement>('[data-name]');
		this.density = find<HTMLInputElement>('[data-density]');
		this.preset = find<HTMLSelectElement>('[data-preset]');
		this.texture = find<HTMLSelectElement>('[data-texture]');
		this.anodized = find<HTMLSelectElement>('[data-anodized]');
		this.coating = find('[data-coating]');
		this.style = find<HTMLSelectElement>('[data-style]');
		this.finish = find<HTMLSelectElement>('[data-finish]');
		this.scaleRow = find('[data-scale-row]');
		this.scale = find<HTMLInputElement>('[data-scale]');
		this.scaleValue = this.scale.nextElementSibling as HTMLOutputElement;
		this.angleRow = find('[data-angle-row]');
		this.angle = find<HTMLInputElement>('[data-angle]');
		this.angleValue = this.angle.nextElementSibling as HTMLOutputElement;
		this.color = find<HTMLInputElement>('[data-color]');
		this.colorValue = this.color.nextElementSibling as HTMLOutputElement;
		this.usageText = find('[data-usage]');
		this.duplicateButton = find<HTMLButtonElement>('[data-duplicate]');
		this.deleteButton = find<HTMLButtonElement>('[data-delete]');

		this.preset.append(
			option('', 'Choose a library material…'),
			optionGroup('Solid', MATERIAL_PRESETS.filter(preset => preset.category === 'solid').map(preset => option(preset.id, preset.label))),
			optionGroup('Textured', MATERIAL_PRESETS.filter(preset => preset.category === 'textured').map(preset => option(preset.id, preset.label))),
		);
		const powder = materialPresetById('powder-coated-steel')!;
		this.texture.append(option('', 'None'), option(powder.id, powder.label), ...BODY_TEXTURES.map(texture => option(texture.id, texture.label)));
		const custom = option('', 'Custom');
		custom.disabled = true;
		this.anodized.append(custom.cloneNode(true), ...ANODIZED_COLORS.map(entry => option(entry.color, entry.label)));
		this.anodized.onchange = () => {
			const color = normalizeHexColor(this.anodized.value);
			if (color) this.patch({ color });
		};
		this.style.append(custom, ...POWDER_STYLES.map(style =>
			option(style.color, 'ral' in style ? `RAL ${style.ral} · ${style.label}` : style.label)));
		this.finish.append(...POWDER_FINISHES.map(finish => option(finish.texture, finish.label)));
		this.style.onchange = () => {
			const style = POWDER_STYLES.find(entry => entry.color === this.style.value);
			if (style) this.patch(powderStyle(style));
		};
		this.finish.onchange = () => {
			const finish = POWDER_FINISHES.find(entry => entry.texture === this.finish.value);
			const material = this.current();
			if (finish && material) this.patch(powderAppearance(finish, material.color));
		};
		const ranges = find('[data-ranges]');
		for (const spec of RANGES) {
			const row = document.createElement('label');
			row.className = 'inspector-param-row';
			row.innerHTML = `
				<span class="inspector-param-label"></span>
				<span class="mircad-range-control">
					<input class="mircad-range" type="range" min="${spec.min}" max="${spec.max}" step="0.01">
					<output class="mircad-range-value"></output>
				</span>`;
			row.querySelector('.inspector-param-label')!.textContent = spec.label;
			const input = row.querySelector('input')!;
			input.oninput = () => this.patch({ [spec.key]: spec.clamp(input.valueAsNumber) });
			this.ranges.set(spec.key, { input, output: row.querySelector('output')!, spec });
			ranges.append(row);
		}

		this.name.oninput = () => {
			const material = this.current();
			if (!material) return;
			material.name = this.name.value;
			this.name.setCustomValidity('');
			this.renderList();
		};
		this.density.oninput = () => {
			const material = this.current();
			if (!material) return;
			// A text field: feature value controls take over every number field in a form.
			const density = this.density.value.trim() === '' ? undefined : normalizeDensity(Number(this.density.value.replace(',', '.')));
			const valid = density !== undefined || this.density.value.trim() === '';
			this.density.setCustomValidity(valid ? '' : `Enter a density above 0 and up to ${MAX_DENSITY} g/cm³, or leave it empty.`);
			if (!valid) return;
			if (density === undefined) delete material.density;
			else material.density = density;
		};
		this.preset.onchange = () => {
			const preset = materialPresetById(this.preset.value);
			this.preset.value = '';
			const material = this.current();
			if (!preset || !material) return;
			this.replace(material, { ...structuredClone(preset.material), id: material.id, name: material.name, density: preset.density });
		};
		this.texture.onchange = () => {
			const material = this.current();
			if (!material) return;
			const { texture: _texture, textureScale: _scale, textureAngle, ...rest } = material;
			const texture = this.texture.value;
			if (texture === powder.id) {
				this.patch({ ...powderAppearance(POWDER_FINISHES[0], material.color), textureScale: material.textureScale ?? DEFAULT_TEXTURE_SCALE });
				return;
			}
			this.replace(material, isBodyTextureId(texture)
				? { ...rest, texture, textureScale: clampTextureScale(material.textureScale ?? DEFAULT_TEXTURE_SCALE), ...(textureAngle ? { textureAngle } : {}) }
				: rest);
		};
		this.scale.oninput = () => this.patch({ textureScale: clampTextureScale(this.scale.valueAsNumber) });
		this.angle.oninput = () => this.patch({ textureAngle: clampTextureAngle(this.angle.valueAsNumber) });
		this.color.oninput = () => {
			const color = normalizeHexColor(this.color.value);
			if (color) this.patch({ color });
		};

		find<HTMLButtonElement>('[data-new]').onclick = () => this.add({
			...structuredClone(this.appearance ?? { color: '#c5ccd4', opacity: 1, metalness: 0, roughness: 0.5 }),
			id: nextMaterialId(this.draft), name: uniqueMaterialName(this.draft, 'Material'),
		});
		this.duplicateButton.onclick = () => {
			const material = this.current();
			if (material) this.add({ ...structuredClone(material), id: nextMaterialId(this.draft), name: uniqueMaterialName(this.draft, material.name.trim()) });
		};
		this.deleteButton.onclick = () => {
			const index = this.draft.findIndex(material => material.id === this.selected);
			if (index < 0) return;
			this.draft.splice(index, 1);
			this.selected = this.draft[Math.min(index, this.draft.length - 1)]?.id;
			this.render();
			this.handlers.preview(this.draft);
		};
		this.list.addEventListener('keydown', event => {
			if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
			event.preventDefault();
			const index = this.draft.findIndex(material => material.id === this.selected);
			const next = this.draft[Math.max(0, Math.min(this.draft.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
			if (next) this.select(next.id);
		});

		for (const button of Array.from(this.dialog.querySelectorAll<HTMLButtonElement>('[data-cancel]'))) {
			button.onclick = () => this.dialog.close();
		}
		find<HTMLFormElement>('form').addEventListener('submit', event => {
			event.preventDefault();
			const materials = this.read();
			if (!materials) return;
			this.applied = true;
			this.dialog.close();
			this.handlers.apply(materials);
		});
		this.dialog.addEventListener('close', () => {
			if (!this.applied) this.handlers.cancel();
		});
		document.body.append(this.dialog);
		draggableDialog(this.dialog);
	}

	get open(): boolean {
		return this.dialog.open;
	}

	show(materials: readonly DocumentMaterial[], options: MaterialsDialogOptions): void {
		if (this.open) return;
		this.draft = structuredClone([...materials]);
		this.usage = options.usage;
		this.appearance = options.appearance;
		this.applied = false;
		this.selected = this.draft.some(material => material.id === options.select) ? options.select : this.draft[0]?.id;
		this.render();
		this.dialog.showModal();
		if (this.selected !== undefined && options.select === this.selected) this.name.focus();
	}

	private current(): DocumentMaterial | undefined {
		return this.draft.find(material => material.id === this.selected);
	}

	private add(material: DocumentMaterial): void {
		this.draft.push(material);
		this.selected = material.id;
		this.render();
		this.handlers.preview(this.draft);
		this.name.focus();
		this.name.select();
	}

	private replace(material: DocumentMaterial, next: DocumentMaterial): void {
		this.draft[this.draft.indexOf(material)] = next;
		this.render();
		this.handlers.preview(this.draft);
	}

	private patch(change: Partial<BodyMaterial>): void {
		const material = this.current();
		if (!material) return;
		Object.assign(material, change);
		this.renderList();
		this.renderValues(material);
		this.handlers.preview(this.draft);
	}

	private select(id: number): void {
		this.selected = id;
		this.render();
	}

	/** The draft as the document keeps it, or nothing when a name is missing or taken or a density is invalid. */
	private read(): DocumentMaterial[] | undefined {
		if (!this.density.checkValidity()) {
			this.density.reportValidity();
			return;
		}
		const names = new Set<string>();
		for (const material of this.draft) {
			const name = material.name.trim();
			const error = !name ? 'Enter a name.' : names.has(name) ? `Another material is named ‘${name}’.` : '';
			names.add(name);
			if (!error) continue;
			this.select(material.id);
			this.name.setCustomValidity(error);
			this.name.reportValidity();
			return;
		}
		return this.draft.map(material => ({ ...material, name: material.name.trim() }));
	}

	private render(): void {
		this.renderList();
		const material = this.current();
		this.empty.hidden = Boolean(this.draft.length);
		this.editor.hidden = !material;
		const blocked = material ? undefined : 'Select a material first.';
		setBlocked(this.duplicateButton, blocked);
		setBlocked(this.deleteButton, blocked);
		if (!material) return;
		this.name.value = material.name;
		this.name.setCustomValidity('');
		this.density.value = material.density === undefined ? '' : String(material.density);
		this.density.setCustomValidity('');
		this.renderValues(material);
		const used = this.usage.get(material.id) ?? 0;
		this.usageText.textContent = used ? `Used by ${used} ${used === 1 ? 'body' : 'bodies'}. Deleting it gives them the default look.` : 'No body uses this material.';
	}

	private renderList(): void {
		this.list.replaceChildren(...this.draft.map(material => {
			const item = document.createElement('button');
			item.type = 'button';
			item.className = 'mircad-materials-item';
			item.setAttribute('role', 'option');
			item.setAttribute('aria-selected', String(material.id === this.selected));
			item.tabIndex = -1;
			const swatch = document.createElement('span');
			swatch.className = 'mircad-material-swatch';
			swatch.setAttribute('aria-hidden', 'true');
			paintSwatch(swatch, material);
			const name = document.createElement('span');
			name.className = 'mircad-materials-item-name';
			name.textContent = material.name.trim() || 'Unnamed';
			const usage = document.createElement('span');
			usage.className = 'mircad-materials-item-usage';
			const used = this.usage.get(material.id) ?? 0;
			usage.textContent = used ? String(used) : '';
			usage.title = used ? `Used by ${used} ${used === 1 ? 'body' : 'bodies'}` : '';
			item.append(swatch, name, usage);
			item.onclick = () => this.select(material.id);
			return item;
		}));
	}

	private renderValues(material: DocumentMaterial): void {
		const finish = POWDER_FINISHES.find(entry => entry.texture === material.texture);
		this.texture.value = finish ? 'powder-coated-steel' : material.texture ?? '';
		const anodized = material.texture === 'anodized-aluminum';
		this.anodized.closest<HTMLElement>('[data-anodized-row]')!.hidden = !anodized;
		if (anodized) this.anodized.value = ANODIZED_COLORS.find(entry => entry.color === material.color)?.color ?? '';
		this.coating.hidden = !finish;
		if (finish) {
			this.finish.value = finish.texture;
			const matching = material.roughness === finish.roughness && material.metalness === finish.metalness
				&& material.specularIntensity === finish.specularIntensity;
			this.style.value = matching ? POWDER_STYLES.find(style => style.color === material.color && style.finish === finish.label)?.color ?? '' : '';
		}
		this.scaleRow.hidden = !material.texture;
		const scale = material.textureScale ?? DEFAULT_TEXTURE_SCALE;
		this.scale.value = String(scale);
		this.scaleValue.textContent = formatScale(scale);
		this.angleRow.hidden = !material.texture;
		const angle = material.textureAngle ?? DEFAULT_TEXTURE_ANGLE;
		this.angle.value = String(angle);
		this.angleValue.textContent = `${angle}°`;
		this.color.value = material.color;
		this.colorValue.textContent = material.color;
		for (const { input, output, spec } of this.ranges.values()) {
			const value = material[spec.key] ?? spec.fallback;
			input.value = String(value);
			output.textContent = spec.format(value);
		}
	}
}
