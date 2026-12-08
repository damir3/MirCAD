import { button, input, select, element } from './dom';
import { getTheme } from '../../vendor/svg-sketcher/src/theme/themeController';
import { bodyTextureInfo, clampIor, clampOpacity, clampTextureScale, clampUnit, DEFAULT_IOR, DEFAULT_SPECULAR_INTENSITY, DEFAULT_TEXTURE_SCALE, defaultBodyMaterial, isBodyTextureId, matchingMaterialPreset, materialPresetById, normalizeHexColor, sameBodyMaterial, type BodyMaterial, type BodyTextureId } from './materials';
import { type HistoryEntry } from './projectHistory';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'checkpoint' | 'currentUnion' | 'documents' | 'history' | 'selectedBodyIds' | 'selectedConstructionId'
	| 'tool' | 'updateHistoryButtons' | 'view'
>;

export class BodyMaterialController {
	private readonly bodyMaterialSettings = element('body-material-settings');
	private readonly bodyMaterialTitle = element('body-material-title');
	private readonly bodyMaterialPreset = select('body-material-preset');
	private readonly bodyMaterialTexture = select('body-material-texture');
	private readonly bodyMaterialScaleRow = element('body-material-scale-row');
	private readonly bodyMaterialScale = input('body-material-scale');
	private readonly bodyMaterialScaleValue = element<HTMLOutputElement>('body-material-scale-value');
	private readonly bodyMaterialColor = input('body-material-color');
	private readonly bodyMaterialColorValue = element<HTMLOutputElement>('body-material-color-value');
	private readonly bodyMaterialOpacity = input('body-material-opacity');
	private readonly bodyMaterialOpacityValue = element<HTMLOutputElement>('body-material-opacity-value');
	private readonly bodyMaterialMetalness = input('body-material-metalness');
	private readonly bodyMaterialMetalnessValue = element<HTMLOutputElement>('body-material-metalness-value');
	private readonly bodyMaterialRoughness = input('body-material-roughness');
	private readonly bodyMaterialRoughnessValue = element<HTMLOutputElement>('body-material-roughness-value');
	private readonly bodyMaterialSpecular = input('body-material-specular');
	private readonly bodyMaterialSpecularValue = element<HTMLOutputElement>('body-material-specular-value');
	private readonly bodyMaterialIor = input('body-material-ior');
	private readonly bodyMaterialIorValue = element<HTMLOutputElement>('body-material-ior-value');
	private readonly bodyMaterialReset = button('body-material-reset');
	materialEditBefore: HistoryEntry | undefined;

	constructor(private readonly workspace: Workspace) {
		this.bodyMaterialPreset.onchange = () => {
			const value = this.bodyMaterialPreset.value;
			if (value === 'default') {
				this.resetSelectedBodyMaterials();
				return;
			}
			const preset = materialPresetById(value);
			if (!preset) return;
			this.applyBodyMaterialPreset(preset.material);
		};
		this.bodyMaterialTexture.onchange = () => {
			const value = this.bodyMaterialTexture.value;
			if (value === '') {
				this.applyBodyMaterialTexture(undefined);
			} else if (isBodyTextureId(value)) {
				this.applyBodyMaterialTexture(value);
			}
		};
		this.bodyMaterialScale.oninput = () => this.applyBodyMaterialPatch({ textureScale: this.bodyMaterialScale.valueAsNumber }, false);
		this.bodyMaterialScale.onchange = () => this.commitMaterialHistory();
		this.bodyMaterialColor.oninput = () => this.applyBodyMaterialPatch({ color: this.bodyMaterialColor.value }, false);
		this.bodyMaterialColor.onchange = () => this.commitMaterialHistory();
		this.bodyMaterialOpacity.oninput = () => this.applyBodyMaterialPatch({ opacity: this.bodyMaterialOpacity.valueAsNumber }, false);
		this.bodyMaterialOpacity.onchange = () => this.commitMaterialHistory();
		this.bodyMaterialMetalness.oninput = () => this.applyBodyMaterialPatch({ metalness: this.bodyMaterialMetalness.valueAsNumber }, false);
		this.bodyMaterialMetalness.onchange = () => this.commitMaterialHistory();
		this.bodyMaterialRoughness.oninput = () => this.applyBodyMaterialPatch({ roughness: this.bodyMaterialRoughness.valueAsNumber }, false);
		this.bodyMaterialRoughness.onchange = () => this.commitMaterialHistory();
		this.bodyMaterialSpecular.oninput = () => this.applyBodyMaterialPatch({ specularIntensity: this.bodyMaterialSpecular.valueAsNumber }, false);
		this.bodyMaterialSpecular.onchange = () => this.commitMaterialHistory();
		this.bodyMaterialIor.oninput = () => this.applyBodyMaterialPatch({ ior: this.bodyMaterialIor.valueAsNumber }, false);
		this.bodyMaterialIor.onchange = () => this.commitMaterialHistory();
		this.bodyMaterialReset.onclick = () => this.resetSelectedBodyMaterials();
	}

	syncViewportBodyMaterials(): void {
		this.workspace.view?.setBodyMaterials(this.workspace.documents.project.bodyMaterials);
	}

	inheritSplitMaterials(bodies: readonly { id: number; sourceBody?: number }[]): void {
		const materials = this.workspace.documents.project.bodyMaterials;
		if (!materials) return;
		let changed = false;
		for (const body of bodies) {
			if (body.sourceBody === undefined || body.sourceBody === body.id) continue;
			if (materials[body.id]) continue;
			const source = materials[body.sourceBody];
			if (source) {
				materials[body.id] = { ...source };
				changed = true;
			}
		}
		if (changed) this.syncViewportBodyMaterials();
	}

	commitMaterialHistory(): void {
		if (!this.materialEditBefore) return;
		const before = this.materialEditBefore;
		this.materialEditBefore = undefined;
		if (JSON.stringify(before.project.bodyMaterials ?? null) !== JSON.stringify(this.workspace.documents.project.bodyMaterials ?? null)) {
			this.workspace.history.record(before);
			this.workspace.updateHistoryButtons();
		}
	}

	private formatMaterialPercent(value: number): string {
		return `${Math.round(value * 100)}%`;
	}

	private formatMaterialScale(value: number): string {
		return `${value.toFixed(2).replace(/0$/, '')}×`;
	}

	syncBodyMaterialPanel(): void {
		const ids = this.workspace.selectedBodyIds();
		const visible = this.workspace.tool === 'select' && !this.workspace.documents.isOpening && !this.workspace.currentUnion && this.workspace.selectedConstructionId === undefined && ids.length > 0;
		this.bodyMaterialSettings.hidden = !visible;
		if (!visible) {
			this.commitMaterialHistory();
			return;
		}
		this.bodyMaterialTitle.textContent = ids.length === 1 ? `${this.workspace.bodyName(ids[0])} Material` : `Material (${ids.length} bodies)`;
		const fallback = defaultBodyMaterial(getTheme());
		const firstRaw = this.workspace.documents.project.bodyMaterials?.[ids[0]];
		const allSameRaw = ids.every(id => sameBodyMaterial(this.workspace.documents.project.bodyMaterials?.[id], firstRaw));
		const hasCustom = ids.some(id => Boolean(this.workspace.documents.project.bodyMaterials?.[id]));
		this.bodyMaterialPreset.value = allSameRaw ? matchingMaterialPreset(firstRaw) : 'mixed';
		const firstTexture = firstRaw?.texture;
		const allSameTexture = ids.every(id => this.workspace.documents.project.bodyMaterials?.[id]?.texture === firstTexture);
		const hasAnyTexture = ids.some(id => Boolean(this.workspace.documents.project.bodyMaterials?.[id]?.texture));
		this.bodyMaterialTexture.value = allSameTexture ? (firstTexture ?? '') : 'mixed';
		const primaryId = ids[ids.length - 1];
		const active = this.workspace.documents.project.bodyMaterials?.[primaryId] ?? fallback;
		const scale = active.textureScale ?? DEFAULT_TEXTURE_SCALE;
		this.bodyMaterialScaleRow.hidden = !hasAnyTexture;
		this.bodyMaterialScale.value = String(scale);
		this.bodyMaterialScaleValue.textContent = this.formatMaterialScale(scale);
		this.bodyMaterialColor.value = active.color;
		this.bodyMaterialColorValue.textContent = active.color;
		this.bodyMaterialOpacity.value = String(active.opacity);
		this.bodyMaterialOpacityValue.textContent = this.formatMaterialPercent(active.opacity);
		this.bodyMaterialMetalness.value = String(active.metalness);
		this.bodyMaterialMetalnessValue.textContent = this.formatMaterialPercent(active.metalness);
		this.bodyMaterialRoughness.value = String(active.roughness);
		this.bodyMaterialRoughnessValue.textContent = this.formatMaterialPercent(active.roughness);
		const specular = active.specularIntensity ?? DEFAULT_SPECULAR_INTENSITY;
		this.bodyMaterialSpecular.value = String(specular);
		this.bodyMaterialSpecularValue.textContent = this.formatMaterialPercent(specular);
		const ior = active.ior ?? DEFAULT_IOR;
		this.bodyMaterialIor.value = String(ior);
		this.bodyMaterialIorValue.textContent = ior.toFixed(2);
		this.bodyMaterialReset.disabled = !hasCustom;
	}

	private applyBodyMaterialPreset(preset: BodyMaterial): void {
		const ids = this.workspace.selectedBodyIds();
		if (!ids.length || this.workspace.documents.isOpening) return;
		this.commitMaterialHistory();
		const before = this.workspace.checkpoint();
		for (const id of ids) {
			(this.workspace.documents.project.bodyMaterials ??= {})[id] = { ...preset };
		}
		this.workspace.history.record(before);
		this.workspace.updateHistoryButtons();
		this.syncViewportBodyMaterials();
		this.syncBodyMaterialPanel();
	}

	private applyBodyMaterialTexture(texture: BodyTextureId | undefined): void {
		const ids = this.workspace.selectedBodyIds();
		if (!ids.length || this.workspace.documents.isOpening) return;
		this.commitMaterialHistory();
		const before = this.workspace.checkpoint();
		const fallback = defaultBodyMaterial(getTheme());
		for (const id of ids) {
			const existing = this.workspace.documents.project.bodyMaterials?.[id];
			if (texture) {
				if (!existing) {
					(this.workspace.documents.project.bodyMaterials ??= {})[id] = { ...bodyTextureInfo(texture).defaultMaterial };
				} else {
					this.workspace.documents.project.bodyMaterials![id] = {
						...existing,
						texture,
						textureScale: clampTextureScale(existing.textureScale ?? DEFAULT_TEXTURE_SCALE),
					};
				}
			} else if (existing) {
				const next: BodyMaterial = {
					color: existing.color,
					opacity: existing.opacity,
					metalness: existing.metalness,
					roughness: existing.roughness,
					...(existing.specularIntensity !== undefined ? { specularIntensity: existing.specularIntensity } : {}),
					...(existing.ior !== undefined ? { ior: existing.ior } : {}),
				};
				this.workspace.documents.project.bodyMaterials![id] = next;
			} else {
				(this.workspace.documents.project.bodyMaterials ??= {})[id] = { ...fallback };
			}
		}
		if (JSON.stringify(before.project.bodyMaterials ?? null) !== JSON.stringify(this.workspace.documents.project.bodyMaterials ?? null)) {
			this.workspace.history.record(before);
			this.workspace.updateHistoryButtons();
		}
		this.syncViewportBodyMaterials();
		this.syncBodyMaterialPanel();
	}

	private applyBodyMaterialPatch(patch: Partial<BodyMaterial>, commitImmediately: boolean): void {
		const ids = this.workspace.selectedBodyIds();
		if (!ids.length || this.workspace.documents.isOpening) return;
		if (!this.materialEditBefore) this.materialEditBefore = this.workspace.checkpoint();
		const fallback = defaultBodyMaterial(getTheme());
		for (const id of ids) {
			const base = this.workspace.documents.project.bodyMaterials?.[id] ?? fallback;
			const texture = base.texture;
			const next: BodyMaterial = {
				color: normalizeHexColor(patch.color ?? base.color) ?? base.color,
				opacity: clampOpacity(patch.opacity ?? base.opacity),
				metalness: clampUnit(patch.metalness ?? base.metalness),
				roughness: clampUnit(patch.roughness ?? base.roughness),
				specularIntensity: clampUnit(patch.specularIntensity ?? base.specularIntensity ?? DEFAULT_SPECULAR_INTENSITY),
				ior: clampIor(patch.ior ?? base.ior ?? DEFAULT_IOR),
				...(texture ? { texture, textureScale: clampTextureScale(patch.textureScale ?? base.textureScale ?? DEFAULT_TEXTURE_SCALE) } : {}),
			};
			(this.workspace.documents.project.bodyMaterials ??= {})[id] = next;
		}
		this.syncViewportBodyMaterials();
		this.syncBodyMaterialPanel();
		if (commitImmediately) this.commitMaterialHistory();
	}

	private resetSelectedBodyMaterials(): void {
		const ids = this.workspace.selectedBodyIds();
		if (!ids.length || this.workspace.documents.isOpening || !this.workspace.documents.project.bodyMaterials) return;
		if (!ids.some(id => Boolean(this.workspace.documents.project.bodyMaterials?.[id]))) return;
		this.commitMaterialHistory();
		const before = this.workspace.checkpoint();
		for (const id of ids) delete this.workspace.documents.project.bodyMaterials[id];
		if (!Object.keys(this.workspace.documents.project.bodyMaterials).length) delete this.workspace.documents.project.bodyMaterials;
		this.workspace.history.record(before);
		this.workspace.updateHistoryButtons();
		this.syncViewportBodyMaterials();
		this.syncBodyMaterialPanel();
	}
}
