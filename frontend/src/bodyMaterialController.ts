import { inheritMaterials, partBodyMaterials } from './bodySources';
import { element, input, select } from './dom';
import { getTheme } from '../../vendor/svg-sketcher/src/theme/themeController';
import {
	ANODIZED_COLORS, defaultBodyMaterial, materialAppearance, nextMaterialId, normalizeHexColor, POWDER_FINISHES, POWDER_STYLES,
	powderAppearance, presetMaterial, sameBodyMaterial, type BodyMaterial,
	uniqueMaterialName, type DocumentMaterial, type MaterialPreset,
} from './materials';
import { defaultMaterialValue, materialOption, materialOptions, materialValue, pickedMaterial } from './materialPicker';
import { MaterialsDialog } from './materialsDialog';
import { isFlatPatternBody } from './project';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'checkpoint' | 'confirmDialog' | 'currentUnion' | 'documents' | 'history' | 'measurements' | 'selectedBodyIds' | 'selectedConstructionId'
	| 'sketchSession' | 'tool' | 'treeContextMenu' | 'updateHistoryButtons' | 'view'
>;

/** Bodies that get a material made in the dialog, once it is applied. */
interface PendingAssignment {
	bodies: number[];
	material: number;
}

/** Picks each body's material in the inspector and edits the document's materials in the Materials dialog. */
export class BodyMaterialController {
	private readonly settings = element('body-material-settings');
	private readonly title = element('body-material-title');
	private readonly picker = select('body-material-select');
	private readonly appearance = element('body-material-appearance');
	private readonly color = input('body-material-color');
	private readonly swatch = element('body-material-swatch');
	private readonly palette = element('body-material-palette');
	private readonly finish = select('body-material-finish');
	private readonly finishRow = element('body-material-finish-row');
	private readonly dialog = new MaterialsDialog({
		preview: materials => this.previewMaterials(materials),
		apply: materials => this.applyMaterials(materials),
		cancel: () => {
			this.pending = undefined;
			this.syncViewportBodyMaterials();
		},
	});
	private pending: PendingAssignment | undefined;
	/** The materials as the open dialog has them, until they are applied or dropped. */
	private draft: readonly DocumentMaterial[] | undefined;
	/** What the picker's options were built from, to rebuild them only when it changes. */
	private pickerKey = '';

	constructor(private readonly workspace: Workspace, private readonly previewChanged: () => void) {
		this.picker.onchange = () => this.pick(this.picker.value);
		this.finish.append(...POWDER_FINISHES.map(finish => materialOption(finish.texture, finish.label)));
		this.finish.onchange = () => {
			const finish = POWDER_FINISHES.find(entry => entry.texture === this.finish.value);
			if (finish) this.changeAppearance(material => powderAppearance(finish, material.color));
		};
		this.color.onchange = () => {
			const color = normalizeHexColor('#' + this.color.value.trim().replace(/^#/, ''));
			if (color) this.changeAppearance(() => ({ color }));
			else this.syncBodyMaterialPanel();
		};
		this.color.onkeydown = event => {
			if (event.key === 'Escape') this.syncBodyMaterialPanel();
			if (event.key === 'Enter' || event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				this.color.blur();
			}
		};
	}

	get dialogOpen(): boolean {
		return this.dialog.open;
	}

	/** The document's materials as they show now: the dialog's while it is open. */
	get shownMaterials(): readonly DocumentMaterial[] | undefined {
		return this.draft ?? this.workspace.documents.project.materials;
	}

	syncViewportBodyMaterials(): void {
		const previewed = this.draft !== undefined;
		this.draft = undefined;
		this.showMaterials(this.workspace.documents.project.materials);
		if (previewed) this.previewChanged();
	}

	private previewMaterials(materials: readonly DocumentMaterial[]): void {
		this.draft = materials;
		this.showMaterials(materials);
		this.previewChanged();
	}

	/** Built bodies that came from others take their materials: copies and pieces once, flat patterns for as long as they have none of their own. */
	inherit(bodies: readonly { id: number; sourceBody?: number; flat?: unknown }[]): void {
		const { project } = this.workspace.documents;
		if (inheritMaterials(project, bodies) || bodies.some(({ id, flat }) => flat && project.bodyMaterials?.[id] === undefined)) this.syncViewportBodyMaterials();
	}

	/** Open the Materials dialog, showing `select` first. */
	openDialog(select?: number): void {
		if (!this.canOpenDialog()) return;
		const { documents } = this.workspace;
		this.pending = undefined;
		this.dialog.show(documents.project.materials ?? [], { select, usage: documents.materialUsage(), appearance: defaultBodyMaterial(getTheme()) });
	}

	private canOpenDialog(): boolean {
		const { documents, sketchSession } = this.workspace;
		this.workspace.treeContextMenu.close(false);
		return sketchSession.isReady && !documents.isOpening && sketchSession.phase === 'model' && !this.workspace.confirmDialog.open && !this.dialog.open;
	}

	syncBodyMaterialPanel(): void {
		const ids = this.workspace.selectedBodyIds();
		const visible = this.workspace.tool === 'select' && !this.workspace.documents.isOpening && !this.workspace.currentUnion
			&& this.workspace.selectedConstructionId === undefined && ids.length > 0;
		this.settings.hidden = !visible;
		if (!visible) return;
		this.title.textContent = ids.length === 1 ? `${this.workspace.bodyName(ids[0])} Material` : `Material (${ids.length} bodies)`;
		this.fillPicker(ids.every(id => isFlatPatternBody(this.workspace.documents.project, id)));
		const current = ids.map(id => this.bodyMaterial(id));
		const mixed = current.some(material => material !== current[0]);
		this.picker.value = mixed ? 'mixed'
			: current[0] === undefined ? defaultMaterialValue : materialValue(current[0]);
		const material = mixed ? undefined : this.workspace.documents.project.materials?.find(entry => entry.id === current[0]);
		this.appearance.hidden = !material;
		if (!material) return;
		this.color.value = material.color;
		this.swatch.style.backgroundColor = material.color;
		const finish = POWDER_FINISHES.find(entry => entry.texture === material.texture);
		this.finishRow.hidden = !finish;
		this.finish.value = finish?.texture ?? '';
		const family = finish ? 'powder' : material.texture === 'anodized-aluminum' ? 'anodized' : '';
		this.palette.hidden = !family;
		if (!family) return;
		if (this.palette.dataset.family !== family) {
			this.palette.dataset.family = family;
			const shades = finish ? POWDER_STYLES : ANODIZED_COLORS;
			this.palette.replaceChildren(...shades.map(shade => {
				const button = document.createElement('button');
				button.type = 'button';
				// The speckled preset uses white tint to expose its black and silver texture.
				button.title = 'ral' in shade ? `RAL ${shade.ral} · ${shade.label}`
					: 'finish' in shade && shade.finish === 'Speckled' ? 'White (Black / Silver with Speckled)' : shade.label;
				button.setAttribute('aria-label', button.title);
				button.style.backgroundColor = shade.color;
				button.value = shade.color;
				button.onclick = () => this.changeAppearance(() => ({ color: shade.color }));
				return button;
			}));
		}
		for (const button of Array.from(this.palette.querySelectorAll('button'))) {
			button.setAttribute('aria-pressed', String(button.value === material.color));
		}
	}

	/** An inspector edit affects the selection only. Preserve materials shared with other bodies or sheet rules. */
	private changeAppearance(change: (material: DocumentMaterial) => Partial<BodyMaterial>): void {
		const { documents } = this.workspace;
		const { project } = documents;
		const ids = this.workspace.selectedBodyIds();
		const id = this.selectedMaterial();
		const source = project.materials?.find(entry => entry.id === id);
		if (!source || !project.materials || !ids.length || documents.isOpening) return;
		const next = { ...source, ...change(source) };
		if (sameBodyMaterial(source, next)) {
			this.syncBodyMaterialPanel();
			return;
		}
		const before = this.workspace.checkpoint();
		const shared = (documents.materialUsage().get(source.id) ?? 0) > ids.length
			|| documents.parts.some(part => (part.id === documents.activePartId ? project : part.project).sheetRule?.material === source.id);
		if (shared) {
			next.id = nextMaterialId(project.materials);
			next.name = uniqueMaterialName(project.materials, source.name);
			project.materials = [...project.materials, next];
			for (const body of ids) (project.bodyMaterials ??= {})[body] = next.id;
		} else {
			project.materials = project.materials.map(entry => entry.id === source.id ? next : entry);
		}
		this.record(before);
	}

	private showMaterials(materials: readonly DocumentMaterial[] | undefined): void {
		const { project } = this.workspace.documents;
		const refs = this.pending && materials?.some(material => material.id === this.pending!.material)
			? { ...project.bodyMaterials, ...Object.fromEntries(this.pending.bodies.map(body => [body, this.pending!.material])) }
			: project.bodyMaterials;
		this.workspace.view?.setBodyMaterials(partBodyMaterials({ features: project.features, bodyMaterials: refs, materials: materials && [...materials] }));
	}

	/** The material a body uses, if it is one of the document's. */
	private bodyMaterial(body: number): number | undefined {
		const { project } = this.workspace.documents;
		const id = project.bodyMaterials?.[body];
		return id !== undefined && project.materials?.some(material => material.id === id) ? id : undefined;
	}

	/** The selected bodies' material when they share one. */
	private selectedMaterial(): number | undefined {
		const current = this.workspace.selectedBodyIds().map(id => this.bodyMaterial(id));
		return current.every(material => material === current[0]) ? current[0] : undefined;
	}

	private fillPicker(flat: boolean): void {
		const materials = this.workspace.documents.project.materials ?? [];
		const key = JSON.stringify([flat, materials]);
		if (key === this.pickerKey) return;
		this.pickerKey = key;
		const mixed = materialOption('mixed', 'Mixed');
		mixed.hidden = true;
		this.picker.replaceChildren(...materialOptions(materials, flat ? 'Same as Sheet' : undefined), materialOption('new', 'New Material…'), mixed);
	}

	private pick(value: string): void {
		if (value === 'new') {
			this.syncBodyMaterialPanel();
			this.createMaterial();
			return;
		}
		if (value !== 'mixed') this.assign(pickedMaterial(value));
	}

	/** Give the selected bodies a material of the document, a library material's copy, or the default look. One undo step. */
	private assign(material: number | MaterialPreset | undefined): void {
		const ids = this.workspace.selectedBodyIds();
		const { documents } = this.workspace;
		const { project } = documents;
		if (!ids.length || documents.isOpening) return;
		const before = this.workspace.checkpoint();
		let id: number | undefined;
		if (typeof material === 'object') {
			const materials = [...project.materials ?? []];
			id = presetMaterial(materials, material).id;
			project.materials = materials;
		} else {
			id = material;
		}
		for (const body of ids) {
			if (id === undefined) delete project.bodyMaterials?.[body];
			else (project.bodyMaterials ??= {})[body] = id;
		}
		if (project.bodyMaterials && !Object.keys(project.bodyMaterials).length) delete project.bodyMaterials;
		this.record(before);
	}

	/** Open the dialog on a new material that the selected bodies get once it is applied. */
	private createMaterial(): void {
		const ids = this.workspace.selectedBodyIds();
		const { documents } = this.workspace;
		if (!ids.length || !this.canOpenDialog()) return;
		const materials = documents.project.materials ?? [];
		const shared = this.selectedMaterial();
		const source = materials.find(material => material.id === shared);
		const material: DocumentMaterial = {
			...structuredClone(source ? materialAppearance(source) : defaultBodyMaterial(getTheme())),
			id: nextMaterialId(materials), name: uniqueMaterialName(materials, 'Material'),
			...(source?.density !== undefined ? { density: source.density } : {}),
		};
		const usage = new Map(documents.materialUsage());
		usage.set(material.id, ids.length);
		this.pending = { bodies: ids, material: material.id };
		this.dialog.show([...materials, material], { select: material.id, usage, appearance: defaultBodyMaterial(getTheme()) });
		this.previewMaterials([...materials, material]);
	}

	/** Keep the dialog's materials: bodies of deleted ones, in every part, get the default look. One undo step. */
	private applyMaterials(materials: DocumentMaterial[]): void {
		const { documents } = this.workspace;
		const { project } = documents;
		const pending = this.pending;
		this.pending = undefined;
		if (documents.isOpening) return;
		const before = this.workspace.checkpoint();
		const kept = new Set(materials.map(material => material.id));
		const removed = new Set((project.materials ?? []).map(material => material.id).filter(id => !kept.has(id)));
		if (materials.length) project.materials = materials;
		else delete project.materials;
		for (const [body, material] of Object.entries(project.bodyMaterials ?? {})) {
			if (!kept.has(material)) delete project.bodyMaterials![Number(body)];
		}
		if (project.sheetRule?.material !== undefined && !kept.has(project.sheetRule.material)) delete project.sheetRule.material;
		if (pending && kept.has(pending.material)) {
			for (const body of pending.bodies) (project.bodyMaterials ??= {})[body] = pending.material;
		}
		if (project.bodyMaterials && !Object.keys(project.bodyMaterials).length) delete project.bodyMaterials;
		documents.removeMaterialReferences(removed);
		this.record(before);
	}

	/** Record the step if the materials or the bodies' choice of them changed, then show the result. */
	private record(before: ReturnType<Workspace['checkpoint']>): void {
		const { project } = this.workspace.documents;
		const key = (materials: unknown, refs: unknown) => JSON.stringify([materials ?? [], refs ?? {}]);
		if (key(before.project.materials, before.project.bodyMaterials) !== key(project.materials, project.bodyMaterials)) {
			this.workspace.history.record(before);
			this.workspace.updateHistoryButtons();
		}
		this.syncViewportBodyMaterials();
		this.syncBodyMaterialPanel();
		this.workspace.measurements.refresh();
	}
}
