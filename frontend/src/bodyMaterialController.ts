import { element, select } from './dom';
import { getTheme } from '../../vendor/svg-sketcher/src/theme/themeController';
import {
	defaultBodyMaterial, MATERIAL_PRESETS, materialAppearance, materialPresetById, nextMaterialId, presetCopy, presetMaterial,
	resolveBodyMaterials, uniqueMaterialName, type DocumentMaterial, type MaterialPreset,
} from './materials';
import { MaterialsDialog } from './materialsDialog';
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

const materialValue = (id: number) => `material:${id}`;
const presetValue = (id: string) => `preset:${id}`;

/** Picks each body's material in the inspector and edits the document's materials in the Materials dialog. */
export class BodyMaterialController {
	private readonly settings = element('body-material-settings');
	private readonly title = element('body-material-title');
	private readonly picker = select('body-material-select');
	private readonly dialog = new MaterialsDialog({
		preview: materials => this.showMaterials(materials),
		apply: materials => this.applyMaterials(materials),
		cancel: () => {
			this.pending = undefined;
			this.syncViewportBodyMaterials();
		},
	});
	private pending: PendingAssignment | undefined;
	/** What the picker's options were built from, to rebuild them only when it changes. */
	private pickerKey = '';

	constructor(private readonly workspace: Workspace) {
		this.picker.onchange = () => this.pick(this.picker.value);
	}

	get dialogOpen(): boolean {
		return this.dialog.open;
	}

	syncViewportBodyMaterials(): void {
		this.showMaterials(this.workspace.documents.project.materials);
	}

	/** Bodies a split makes take the material of the body they came from. */
	inheritSplitMaterials(bodies: readonly { id: number; sourceBody?: number }[]): void {
		const refs = this.workspace.documents.project.bodyMaterials;
		if (!refs) return;
		let changed = false;
		for (const body of bodies) {
			if (body.sourceBody === undefined || body.sourceBody === body.id || refs[body.id] !== undefined) continue;
			const source = refs[body.sourceBody];
			if (source !== undefined) {
				refs[body.id] = source;
				changed = true;
			}
		}
		if (changed) this.syncViewportBodyMaterials();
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
		this.fillPicker();
		const current = ids.map(id => this.bodyMaterial(id));
		this.picker.value = current.some(material => material !== current[0]) ? 'mixed'
			: current[0] === undefined ? 'default' : materialValue(current[0]);
	}

	private showMaterials(materials: readonly DocumentMaterial[] | undefined): void {
		const { project } = this.workspace.documents;
		const refs = this.pending && materials?.some(material => material.id === this.pending!.material)
			? { ...project.bodyMaterials, ...Object.fromEntries(this.pending.bodies.map(body => [body, this.pending!.material])) }
			: project.bodyMaterials;
		this.workspace.view?.setBodyMaterials(resolveBodyMaterials(refs, materials));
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

	/** The document's materials, then the library's that the document has no copy of. */
	private fillPicker(): void {
		const materials = this.workspace.documents.project.materials ?? [];
		const presets = MATERIAL_PRESETS.filter(preset => !presetCopy(materials, preset));
		const key = JSON.stringify([materials.map(material => [material.id, material.name]), presets.map(preset => preset.id)]);
		if (key === this.pickerKey) return;
		this.pickerKey = key;
		const option = (value: string, label: string, hidden = false) => {
			const entry = document.createElement('option');
			entry.value = value;
			entry.textContent = label;
			entry.hidden = hidden;
			return entry;
		};
		const group = (label: string, options: HTMLOptionElement[]) => {
			const entry = document.createElement('optgroup');
			entry.label = label;
			entry.append(...options);
			return entry;
		};
		const library = (category: 'solid' | 'textured') => presets.filter(preset => preset.category === category).map(preset => option(presetValue(preset.id), preset.label));
		const solid = library('solid');
		const textured = library('textured');
		this.picker.replaceChildren(
			option('default', 'Default (Theme)'),
			...materials.length ? [group('In This Document', materials.map(material => option(materialValue(material.id), material.name)))] : [],
			...solid.length ? [group('Library: Solid', solid)] : [],
			...textured.length ? [group('Library: Textured', textured)] : [],
			option('new', 'New Material…'),
			option('mixed', 'Mixed', true),
		);
	}

	private pick(value: string): void {
		if (value === 'new') {
			this.syncBodyMaterialPanel();
			this.createMaterial();
			return;
		}
		if (value === 'default') this.assign(undefined);
		else if (value.startsWith('material:')) this.assign(Number(value.slice('material:'.length)));
		else if (value.startsWith('preset:')) {
			const preset = materialPresetById(value.slice('preset:'.length));
			if (preset) this.assign(preset);
		}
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
		this.showMaterials([...materials, material]);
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
