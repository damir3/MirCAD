import { setBlocked } from './blocked';
import { button, element, input, segmented, select } from './dom';
import {
	cellGridPresetList, cellGridPresetNamed, cellGridPresetOf, cellGridPresetStorageKey, deleteCellGridPreset, loadCellGridPresets,
	restoreCellGridPresets, saveCellGridPreset, storeCellGridPresets, type CellGridPresetStore,
} from './cellGridPresets';
import { coplanarPlanes, reprojectProfile } from './extrudeGizmo';
import type { PointReference } from './construction';
import {
	cellGridAnchor, cellGridHasCorners, cellGridSettingsError, defaultCellGridSettings, randomCellGridSeed,
	type CellGridCellKey, type CellGridClip, type CellGridDirection, type CellGridKeepOutClip, type CellGridMode, type CellGridPreview, type CellGridSettings,
	type CellGridShape, type CellGridStep, type ModelResult, type Point3, type SketchPlane,
} from './modelProtocol';
import { countProfiles, type ProfileSelectionItem } from './profileSelection';
import { solidIdsBefore, resolvedRegion, type CellGridCellSource, type CellGridFeature, type Feature } from './project';
import type { Profile } from './sketchProtocol';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'addSelectedProfileFaces' | 'addSketchProfiles' | 'bodyOptions' | 'checkpoint' | 'confirmDialog' | 'currentUnion' | 'documents' | 'featureIndexById' | 'fieldNumber'
	| 'history' | 'insertFeature' | 'loadProfileSelection' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'nextRequest' | 'number'
	| 'profileRequestSeq' | 'profileSelection' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection'
	| 'constructionResolver' | 'roundCoord'
	| 'selectedFeatureId' | 'selectedProfileFaces' | 'selectedProfileSources' | 'selectedRegions' | 'selectedSketch' | 'show' | 'sketchSession'
	| 'timelineActiveCount' | 'tool' | 'updateInspector' | 'view'
>;

interface Preview {
	key: string;
	request: number;
	step: CellGridStep;
	result?: CellGridPreview;
	failure?: string;
}

type SketchProfile = Extract<ProfileSelectionItem, { kind: 'profile' }>;
type ProfileFace = Extract<ProfileSelectionItem, { kind: 'face' }>;

export const cellGridPrompt = 'Select a closed sketch profile or a planar face: its outline is the field, its holes are keep-out zones.';
const prompt = cellGridPrompt;
const restorePresets = '__restore';
/** Whether Snap clipping can move a field's edges onto this shape's grid lines. */
export const cellGridSnaps = (shape: CellGridShape) => shape !== 'voronoi' && shape !== 'sketch';
const cellPrompt = 'Click a closed sketch profile, drawn with lines and arcs: every cell repeats it.';
/**
 * About how long cutting `count` cells takes in the browser: measured at about 70 s for 1000
 * plain hexagons or Voronoi cells, growing as the count to the power 2.1 (5.5–7 min at 2000).
 * `cost` weighs harder cells (rounded ones count four), and the time grows with it.
 */
export function cellGridBuildSeconds(count: number, cost = count): number {
	return count > 0 ? 70 * Math.pow(count / 1000, 2.1) * (cost / count) : 0;
}

/** The large-grid warning, with the build time in seconds under 90 s, else minutes. */
export function largeGridWarning(count: number, cost = count): string {
	const seconds = cellGridBuildSeconds(count, cost);
	const time = seconds < 10 ? 'a few seconds'
		: seconds < 90 ? `about ${Math.round(seconds / 5) * 5} s`
			: `about ${Math.round(seconds / 60)} min`;
	return `Large grid: ${time} to build.`;
}

/** The Cell Grid tool: lays a grid of cells over sketch profiles and cuts them out of bodies, or
 * raises them as material. */
export class CellGridController {
	readonly toolButton = button('cell-grid-tool');
	readonly form = element<HTMLFormElement>('cell-grid-settings');
	readonly applyButton = button('cell-grid-apply');
	/** The feature being edited; undefined while a new grid is drawn. */
	feature: CellGridFeature | undefined;

	private readonly profilesStatus = element('cell-grid-profiles-status');
	private readonly clearProfiles = button('cell-grid-clear-profiles');
	private readonly bodies = select('cell-grid-bodies');
	private readonly mode = segmented<CellGridMode>('cell-grid-mode');
	private readonly preset = select('cell-grid-preset');
	private readonly presetSave = button('cell-grid-preset-save');
	private readonly presetDelete = button('cell-grid-preset-delete');
	private readonly presetNameRow = element('cell-grid-preset-name-row');
	private readonly presetName = input('cell-grid-preset-name');
	private presets: CellGridPresetStore = loadCellGridPresets();
	private readonly shape = segmented<CellGridShape>('cell-grid-shape');
	private readonly sides = input('cell-grid-sides');
	private readonly cornerRadius = input('cell-grid-corner');
	private readonly seed = input('cell-grid-seed');
	private readonly irregularity = input('cell-grid-irregularity');
	private readonly clip = segmented<CellGridClip>('cell-grid-clip');
	private readonly keepOutClip = segmented<CellGridKeepOutClip>('cell-grid-keep-out-clip');
	private readonly snapInset = input('cell-grid-snap-inset');
	private readonly anchorButton = button('cell-grid-anchor');
	private readonly clearAnchor = button('cell-grid-clear-anchor');
	private readonly cellSize = input('cell-grid-size');
	private readonly web = input('cell-grid-web');
	private readonly throughAll = input('cell-grid-through-all');
	private readonly direction = segmented<CellGridDirection>('cell-grid-direction');
	private readonly depth = input('cell-grid-depth');
	private readonly margin = input('cell-grid-margin');
	private readonly angle = input('cell-grid-angle');
	private readonly cellButton = button('cell-grid-cell');
	private readonly pitchX = input('cell-grid-pitch-x');
	private readonly pitchY = input('cell-grid-pitch-y');
	private readonly stagger = input('cell-grid-stagger');
	private readonly cellAngle = input('cell-grid-cell-angle');
	private readonly flip = input('cell-grid-flip');
	private readonly summary = element('cell-grid-summary');
	private readonly status = element('cell-grid-status');
	private active = false;
	private preview: Preview | undefined;
	private inFlight = false;
	private timer: number | undefined;
	/** The last outlines drawn, kept on screen while the next plan is worked out. */
	private shown: CellGridPreview | undefined;
	private suppressed: CellGridCellKey[] = [];
	private anchorPoint: Point3 | undefined;
	private anchorReference: PointReference | undefined;
	/** The viewport picks the anchor point rather than profiles and cells. */
	pickingAnchor = false;
	/** Sketch cells: the profile every cell repeats. */
	private cellSource: CellGridCellSource | undefined;
	/** A click on a sketch profile picks the cell rather than a field. */
	pickingCell = false;

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => void this.begin();
		button('cancel-cell-grid').onclick = () => this.cancel();
		this.form.onsubmit = event => { event.preventDefault(); this.apply(); };
		this.presetOptions();
		// Picking a preset fills its fields before the form's own change handler syncs the grid.
		this.preset.addEventListener('change', () => {
			if (this.preset.value === restorePresets) {
				this.keepPresets(restoreCellGridPresets(this.presets));
				return;
			}
			const preset = cellGridPresetList(this.presets).find(entry => entry.id === this.preset.value);
			if (!preset) return;
			const settings = { ...this.readSettings(), ...preset.values };
			// A Voronoi preset over a grid that snaps its keep-outs: Free, as choosing the shape does.
			if (!cellGridSnaps(settings.shape)) {
				if (settings.clip === 'snap') settings.clip = 'free';
				if (settings.keepOutClip === 'snap') settings.keepOutClip = 'free';
			}
			this.writeSettings(settings);
		});
		this.presetSave.onclick = () => this.namePreset(true);
		this.presetDelete.onclick = () => void this.deletePreset();
		button('cell-grid-preset-name-save').onclick = () => void this.savePreset();
		button('cell-grid-preset-name-cancel').onclick = () => this.namePreset(false);
		this.presetName.addEventListener('keydown', event => {
			// Enter saves the preset and Escape drops its name. Neither is for the OK and Cancel of the tool.
			if (event.key === 'Enter') {
				event.preventDefault();
				void this.savePreset();
			} else if (event.key === 'Escape') {
				event.preventDefault();
				this.namePreset(false);
			}
		});
		// Presets saved or deleted in another tab.
		globalThis.addEventListener?.('storage', (event: StorageEvent) => {
			if (event.key !== cellGridPresetStorageKey) return;
			this.presets = loadCellGridPresets();
			this.presetOptions();
			if (this.workspace.tool === 'cellGrid') this.sync();
		});
		this.form.oninput = event => {
			if (event.target instanceof HTMLInputElement && event.target.type !== 'checkbox') this.sync();
		};
		const refreshSettings = () => this.workspace.updateInspector(false);
		this.form.onchange = refreshSettings;
		this.direction.onchange = refreshSettings;
		this.clip.onchange = refreshSettings;
		this.keepOutClip.onchange = refreshSettings;
		this.mode.onchange = () => {
			// Raised cells need a height: leaving Cut turns Through all off.
			if (this.mode.value === 'raised') this.throughAll.checked = false;
			// On a face, cut cells go into its body and raised ones stand out of it.
			if (this.onFace()) this.direction.value = this.mode.value === 'raised' ? 'along' : 'reverse';
			refreshSettings();
		};
		this.shape.onchange = () => {
			// Voronoi and sketch cells have no grid lines to snap edges to: Snap becomes Free.
			if (!cellGridSnaps(this.shape.value)) {
				if (this.clip.value === 'snap') this.clip.value = 'free';
				if (this.keepOutClip.value === 'snap') this.keepOutClip.value = 'free';
			}
			// A sketch cell still to choose: the next profile clicked is the cell, not more field.
			if (this.shape.value === 'sketch' && !this.cellSource) {
				this.pickingCell = true;
				this.pickingAnchor = false;
				this.workspace.show(cellPrompt);
			}
			this.workspace.updateInspector(false);
		};
		button('cell-grid-shuffle').onclick = () => {
			this.seed.value = String(randomCellGridSeed());
			this.seed.dispatchEvent(new Event('input', { bubbles: true }));
		};
		this.anchorButton.onclick = () => {
			if (this.workspace.tool !== 'cellGrid') return;
			this.pickingAnchor = !this.pickingAnchor;
			this.pickingCell = false;
			this.workspace.updateInspector(false);
		};
		this.cellButton.onclick = () => {
			if (this.workspace.tool !== 'cellGrid') return;
			this.pickingCell = !this.pickingCell;
			this.pickingAnchor = false;
			if (this.pickingCell) this.workspace.show(cellPrompt);
			this.workspace.updateInspector(false);
		};
		this.clearAnchor.onclick = () => {
			if (this.workspace.tool !== 'cellGrid') return;
			this.anchorPoint = this.anchorReference = undefined;
			this.pickingAnchor = false;
			this.workspace.updateInspector(false);
		};
		this.clearProfiles.onclick = () => {
			if (this.workspace.tool !== 'cellGrid') return;
			this.workspace.profileRequestSeq++;
			this.workspace.profileSelection = [];
			this.workspace.updateInspector();
			this.workspace.show(prompt);
		};
	}

	async begin(feature?: CellGridFeature): Promise<void> {
		const { modelBuild } = this.workspace;
		if (!this.workspace.modelTools.canOpen('cellGrid', Boolean(feature))) return;
		if (this.workspace.tool === 'cellGrid' && this.feature === feature) return;
		const sketchId = feature ? undefined : this.workspace.selectedSketch();
		const regions = this.workspace.selectedRegions;
		const preselected = feature ? [] : this.workspace.selectedProfileFaces();
		const seq = ++this.workspace.profileRequestSeq;
		this.workspace.currentUnion = undefined;
		this.workspace.sceneSelection = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.feature = feature;
		this.active = true;
		this.preview = undefined;
		this.shown = undefined;
		this.suppressed = feature?.suppressedCells.map(key => [...key] as CellGridCellKey) ?? [];
		this.anchorPoint = feature?.anchorPoint;
		this.anchorReference = feature?.anchorReference;
		this.pickingAnchor = false;
		this.cellSource = feature?.cellSource ? { ...feature.cellSource } : undefined;
		this.pickingCell = false;
		this.presetNameRow.hidden = true;
		this.workspace.tool = 'cellGrid';
		this.writeSettings(feature ?? defaultCellGridSettings);
		this.workspace.restoreFeatureExpressions(feature);
		const candidates = this.candidateBodies();
		const chosen = feature?.targets.length === 1 ? feature.targets[0] : undefined;
		this.workspace.bodyOptions(this.bodies, candidates, chosen, 'Auto');
		if (sketchId !== undefined && regions !== undefined) this.workspace.addSketchProfiles(sketchId, regions);
		this.workspace.updateInspector();
		this.workspace.show(this.workspace.profileSelection.length ? 'Adjust the cells, then select OK.' : prompt);
		if (!this.workspace.profileSelection.length && preselected.length) void this.workspace.addSelectedProfileFaces(preselected);
		if (!feature) return;
		await modelBuild.whenPrepared;
		if (seq !== this.workspace.profileRequestSeq || this.workspace.tool !== 'cellGrid' || this.feature !== feature) return;
		await this.workspace.loadProfileSelection(feature, seq);
	}

	cancel(): void {
		this.workspace.profileRequestSeq++;
		this.workspace.profileSelection = [];
		this.workspace.tool = 'select';
		this.workspace.updateInspector();
	}

	private candidateBodies(): number[] {
		const index = this.workspace.featureIndexById(this.feature?.id);
		return solidIdsBefore(this.workspace.documents.project, index < 0 ? this.workspace.timelineActiveCount() : index,
			this.workspace.modelBuild);
	}

	private writeSettings(settings: CellGridSettings): void {
		this.mode.value = settings.mode;
		this.shape.value = settings.shape;
		this.sides.value = String(settings.sides);
		this.cornerRadius.value = String(settings.cornerRadius);
		this.seed.value = String(settings.seed);
		this.irregularity.value = String(settings.irregularity);
		this.clip.value = settings.clip;
		this.keepOutClip.value = settings.keepOutClip;
		this.snapInset.value = String(settings.snapInset);
		this.cellSize.value = String(settings.cellSize);
		this.web.value = String(settings.web);
		this.throughAll.checked = settings.throughAll;
		this.direction.value = settings.direction;
		this.depth.value = String(settings.depth);
		this.margin.value = String(settings.margin);
		this.angle.value = String(settings.angle);
		this.pitchX.value = String(settings.pitchX);
		this.pitchY.value = String(settings.pitchY);
		this.stagger.value = String(settings.stagger);
		this.cellAngle.value = String(settings.cellAngle);
		this.flip.checked = settings.flip;
	}

	readSettings(): CellGridSettings {
		const number = (field: HTMLInputElement) => this.workspace.fieldNumber(field);
		const mode = this.mode.value;
		const shape = this.shape.value;
		const throughAll = mode === 'cut' && this.throughAll.checked;
		const clip = this.clip.value;
		const keepOutClip = this.keepOutClip.value;
		const snapping = clip === 'snap' || keepOutClip === 'snap';
		// Hidden fields keep their last values without being read as expressions.
		const hidden = (field: HTMLInputElement, saved: number | undefined, fallback: number) =>
			saved ?? (Number.isFinite(Number(field.value)) && field.value.trim() ? Number(field.value) : fallback);
		return {
			mode,
			shape,
			sides: shape === 'polygon' ? number(this.sides) : hidden(this.sides, this.feature?.sides, defaultCellGridSettings.sides),
			cornerRadius: cellGridHasCorners(shape) ? number(this.cornerRadius) : hidden(this.cornerRadius, this.feature?.cornerRadius, 0),
			seed: shape === 'voronoi' ? number(this.seed) : hidden(this.seed, this.feature?.seed, defaultCellGridSettings.seed),
			irregularity: shape === 'voronoi' ? number(this.irregularity)
				: hidden(this.irregularity, this.feature?.irregularity, defaultCellGridSettings.irregularity),
			cellSize: shape === 'sketch' ? hidden(this.cellSize, this.feature?.cellSize, defaultCellGridSettings.cellSize) : number(this.cellSize),
			pitchX: shape === 'sketch' ? number(this.pitchX) : hidden(this.pitchX, this.feature?.pitchX, defaultCellGridSettings.pitchX),
			pitchY: shape === 'sketch' ? number(this.pitchY) : hidden(this.pitchY, this.feature?.pitchY, defaultCellGridSettings.pitchY),
			stagger: shape === 'sketch' ? number(this.stagger) : hidden(this.stagger, this.feature?.stagger, 0),
			cellAngle: shape === 'sketch' ? number(this.cellAngle) : hidden(this.cellAngle, this.feature?.cellAngle, 0),
			flip: this.flip.checked,
			web: number(this.web),
			margin: number(this.margin),
			angle: number(this.angle),
			clip,
			keepOutClip,
			snapInset: snapping ? number(this.snapInset) : hidden(this.snapInset, this.feature?.snapInset, 0),
			suppressedCells: this.suppressed,
			throughAll,
			// A hidden depth keeps its last value without being read as an expression.
			depth: throughAll ? this.feature?.depth ?? (Number(this.depth.value) || defaultCellGridSettings.depth) : number(this.depth),
			direction: this.direction.value,
		};
	}

	private baseReady(): boolean {
		const { modelBuild, documents, tool } = this.workspace;
		return tool === 'cellGrid' && !documents.isOpening && modelBuild.preparedSequence === modelBuild.buildSequence
			&& modelBuild.rolledBackFeatureId === this.feature?.id
			&& (this.feature ? modelBuild.filletBaseRevision : modelBuild.solidRevision) === modelBuild.revision;
	}

	private profiles(): SketchProfile[] {
		return this.workspace.profileSelection.filter((item): item is SketchProfile => item.kind === 'profile');
	}

	private faces(): ProfileFace[] {
		return this.workspace.profileSelection.filter((item): item is ProfileFace => item.kind === 'face');
	}

	/** Whether the grid's plane is a body face's: the first source picked is a face. */
	private onFace(): boolean {
		return this.workspace.profileSelection[0]?.kind === 'face';
	}

	/** The first source picked is a face: cut cells go into its body, raised ones out of it. */
	facePicked(): void {
		if (this.workspace.tool !== 'cellGrid' || this.feature) return;
		this.direction.value = this.mode.value === 'raised' ? 'along' : 'reverse';
	}

	/** The cell's profile as its sketch has it now. */
	private cellProfile(): Profile | undefined {
		const source = this.cellSource;
		if (!source) return;
		return resolvedRegion(this.workspace.sketchSession.states.get(source.sketch), source.region)?.profile;
	}

	/** The preset list: Custom, the presets, and a way back for deleted built-in ones. */
	private presetOptions(): void {
		const options = [new Option('Custom', ''), ...cellGridPresetList(this.presets).map(preset => new Option(preset.name, preset.id))];
		if (this.presets.hidden.length) {
			const rule = new Option('──────────', '');
			rule.disabled = true;
			options.push(rule, new Option('Restore Default Presets', restorePresets));
		}
		this.preset.replaceChildren(...options);
	}

	private keepPresets(store: CellGridPresetStore): void {
		this.presets = store;
		if (!storeCellGridPresets(store)) this.workspace.show('Could not keep the presets in this browser: they last until the page reloads.', true);
		this.presetOptions();
		this.sync();
	}

	private namePreset(open: boolean): void {
		this.presetNameRow.hidden = !open;
		if (!open) return;
		this.presetName.value = cellGridPresetOf(this.readSettings(), cellGridPresetList(this.presets))?.name ?? '';
		this.presetName.focus();
		this.presetName.select();
	}

	private async savePreset(): Promise<void> {
		const name = this.presetName.value.trim();
		if (!name) {
			this.workspace.show('Name the preset.', true);
			this.presetName.focus();
			return;
		}
		const existing = cellGridPresetNamed(this.presets, name);
		if (existing) {
			const answer = await this.workspace.confirmDialog.ask({
				title: 'Replace preset?',
				message: `A preset named “${existing.name}” exists. Replace it with these cells?`,
				buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'replace', label: 'Replace', tone: 'primary', autofocus: true }],
				cancelValue: 'cancel',
			});
			if (answer !== 'replace') return;
		}
		try {
			const { store, preset } = saveCellGridPreset(this.presets, name, this.readSettings());
			this.namePreset(false);
			this.keepPresets(store);
			this.workspace.show(`Saved the preset “${preset.name}”.`);
		} catch (error) {
			this.workspace.show(error instanceof Error ? error.message : String(error), true);
		}
	}

	private async deletePreset(): Promise<void> {
		const preset = cellGridPresetOf(this.readSettings(), cellGridPresetList(this.presets));
		if (!preset) return;
		const answer = await this.workspace.confirmDialog.ask({
			title: 'Delete preset?',
			message: preset.builtIn
				? `“${preset.name}” leaves the list. Restore Default Presets brings it back.`
				: `“${preset.name}” is deleted from this browser. Grids made with it keep their cells.`,
			buttons: [{ id: 'cancel', label: 'Cancel', autofocus: true }, { id: 'delete', label: 'Delete', tone: 'danger' }],
			cancelValue: 'cancel',
		});
		if (answer !== 'delete') return;
		this.keepPresets(deleteCellGridPreset(this.presets, preset.id));
		this.workspace.show(`Deleted the preset “${preset.name}”.`);
	}

	/** Pick the cell's profile. A new profile sets the pitches to its size plus the web. */
	pickCell(source: CellGridCellSource, profile: Profile): void {
		if (this.workspace.tool !== 'cellGrid') return;
		const same = this.cellSource?.sketch === source.sketch && this.cellSource.region?.signature === source.region?.signature;
		this.cellSource = source;
		this.pickingCell = false;
		if (!same) {
			const [width, height] = cellGridProfileSize(profile);
			const web = Number(this.web.value) || defaultCellGridSettings.web;
			[this.pitchX.value, this.pitchY.value] = cellGridDefaultPitches(width, height, web).map(String);
		}
		this.workspace.show('Adjust the cells and select OK.');
		this.workspace.updateInspector(false);
	}

	private step(settings: CellGridSettings): CellGridStep | undefined {
		const first = this.workspace.profileSelection[0];
		if (!first) return;
		const cellProfile = settings.shape === 'sketch' ? this.cellProfile() : undefined;
		if (settings.shape === 'sketch' && !cellProfile) return;
		const faces = this.faces();
		const anchor = this.anchor();
		return {
			kind: 'cell_grid', id: this.feature?.id ?? this.workspace.newId(), support: null, plane: first.plane,
			profiles: this.profiles().map(item => reprojectProfile(item.region.profile, item.plane, first.plane)),
			...(faces.length ? { faces: faces.map(item => item.face) } : {}),
			...(cellProfile ? { cellProfile } : {}),
			targets: this.bodies.value ? [Number(this.bodies.value)] : [],
			...settings,
			...(anchor ? { anchor: cellGridAnchor(first.plane, anchor) } : {}),
		};
	}

	/** The picked anchor point, where it is now; undefined for the centroid, or when the picked
	 * point is gone. */
	private anchor(): Point3 | undefined {
		if (!this.anchorReference) return this.anchorPoint;
		return this.workspace.constructionResolver().resolvePoint(this.anchorReference)?.point.toArray() as Point3 | undefined;
	}

	pickAnchor(point: Point3, reference?: PointReference): void {
		if (this.workspace.tool !== 'cellGrid') return;
		this.anchorReference = reference;
		this.anchorPoint = [this.workspace.roundCoord(point[0]), this.workspace.roundCoord(point[1]), this.workspace.roundCoord(point[2])];
		this.pickingAnchor = false;
		this.workspace.updateInspector(false);
	}

	/** Suppress the cell, or bring it back. */
	toggleCell(key: CellGridCellKey): void {
		if (this.workspace.tool !== 'cellGrid') return;
		const index = this.suppressed.findIndex(cell => sameCell(cell, key));
		this.suppressed = index < 0 ? [...this.suppressed, key] : this.suppressed.filter((_, i) => i !== index);
		this.workspace.updateInspector(false);
	}

	private dispatch(): void {
		if (this.inFlight || !this.preview || this.preview.result || this.preview.failure !== undefined || !this.baseReady()) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({ type: 'cell-grid-preview', request: this.preview.request, step: this.preview.step, steps: this.workspace.modelBuild.builtSteps });
	}

	private syncPreview(step: CellGridStep | undefined): void {
		const key = step && JSON.stringify([this.workspace.modelBuild.revision, step]);
		if (key === this.preview?.key) return;
		window.clearTimeout(this.timer);
		this.preview = key && step ? { key, step, request: this.workspace.nextRequest() } : undefined;
		if (this.preview) this.timer = window.setTimeout(() => this.dispatch(), 60);
	}

	sync(): void {
		if (this.workspace.tool !== 'cellGrid' || this.workspace.documents.isOpening) {
			if (!this.active) return;
			this.active = false;
			this.feature = undefined;
			this.pickingAnchor = false;
			this.shown = undefined;
			this.syncPreview(undefined);
			this.workspace.view?.setCellGridPreview([], [], undefined);
			this.workspace.view?.setMovePointOverlay();
			return;
		}
		const settings = this.readSettings();
		const raised = settings.mode === 'raised';
		this.depth.disabled = settings.throughAll;
		element('cell-grid-depth-row').hidden = settings.throughAll;
		element('cell-grid-direction-row').hidden = settings.throughAll;
		this.throughAll.disabled = raised;
		element('cell-grid-through-all-row').hidden = raised;
		// Custom as soon as one of a preset's values is changed.
		const preset = cellGridPresetOf(settings, cellGridPresetList(this.presets));
		this.preset.value = preset?.id ?? '';
		setBlocked(this.presetDelete, preset ? undefined : 'Choose a preset to delete.', 'Delete Preset');
		setBlocked(this.presetSave, settings.shape === 'sketch' ? 'Sketch cells cannot be saved as a preset: choose another shape.' : undefined, 'Save as Preset');
		element('cell-grid-sides-row').hidden = settings.shape !== 'polygon';
		element('cell-grid-corner-row').hidden = !cellGridHasCorners(settings.shape);
		const sketchCells = settings.shape === 'sketch';
		for (const row of ['cell', 'pitch-x', 'pitch-y', 'stagger', 'cell-angle', 'flip']) element(`cell-grid-${row}-row`).hidden = !sketchCells;
		element('cell-grid-size-row').hidden = sketchCells;
		if (!sketchCells) this.pickingCell = false;
		const cellProfile = sketchCells ? this.cellProfile() : undefined;
		const cellName = this.workspace.documents.project.sketches.find(sketch => sketch.id === this.cellSource?.sketch)?.name;
		this.cellButton.textContent = this.pickingCell ? 'Select a profile'
			: !this.cellSource ? 'Select' : cellProfile ? cellName ?? 'Sketch' : `${cellName ?? 'Sketch'}: unavailable`;
		this.cellButton.classList.toggle('empty', !this.cellSource);
		this.cellButton.setAttribute('aria-pressed', String(this.pickingCell));
		element('cell-grid-seed-row').hidden = settings.shape !== 'voronoi';
		element('cell-grid-irregularity-row').hidden = settings.shape !== 'voronoi';
		element('cell-grid-snap-inset-row').hidden = settings.clip !== 'snap' && settings.keepOutClip !== 'snap';
		const snaps = cellGridSnaps(settings.shape);
		for (const control of [this.clip, this.keepOutClip]) {
			// Never chosen for these; an older grid that has it still shows it, and its error.
			control.blockOptions(value => value === 'snap' && !snaps ? 'Not available for Voronoi or sketch cells: choose another shape.' : undefined);
		}
		const explicitAnchor = Boolean(this.anchorPoint || this.anchorReference);
		const anchor = this.anchor();
		this.anchorButton.textContent = this.pickingAnchor ? 'Select a point'
			: !explicitAnchor ? 'Centroid'
				: anchor ? anchor.map(value => this.workspace.number.format(value)).join(', ') : 'Point unavailable';
		this.anchorButton.classList.toggle('empty', !explicitAnchor);
		this.anchorButton.setAttribute('aria-pressed', String(this.pickingAnchor));
		this.clearAnchor.hidden = !explicitAnchor;
		const depthLabel = element('cell-grid-depth-row').querySelector('label');
		if (depthLabel) depthLabel.textContent = raised ? 'Height' : 'Depth';
		const invalid = cellGridSettingsError(settings);
		const profiles = this.profiles();
		const sources = countProfiles(this.workspace.profileSelection);
		const ready = this.baseReady();
		this.syncPreview(invalid ? undefined : this.step(settings));
		const result = this.preview?.result;
		const failure = this.preview?.failure;
		if (result) this.shown = result;
		const drawn = invalid || failure !== undefined || !this.preview ? undefined : result ?? this.shown;
		this.profilesStatus.textContent = sources ? cellGridSourcesLabel(profiles.length, sources - profiles.length) : 'Select';
		this.profilesStatus.classList.toggle('empty', !sources);
		this.clearProfiles.hidden = !sources;
		this.workspace.view?.setCellGridPreview(
			profiles.map(({ sketchId, regionIndex }) => ({ kind: 'profile' as const, sketchId, regionIndex })),
			this.faces().flatMap(item => item.pick ? [item.pick] : []),
			drawn,
			// While the cell profile is picked, clicks go to sketch profiles, not cells.
			this.pickingCell ? undefined : key => this.toggleCell(key),
		);
		this.workspace.view?.setMovePointOverlay(drawn?.anchor);
		const targets = this.targets();
		this.summary.textContent = result && !invalid ? cellGridSummary(result, this.workspace.number) : '';
		this.summary.hidden = !this.summary.textContent;
		const anchorGone = explicitAnchor && !anchor ? 'The anchor point is unavailable. Select it again, or reset it to the centroid.' : undefined;
		const cellMissing = sketchCells && !this.pickingCell && !cellProfile
			? (this.cellSource ? 'The cell profile is unavailable: select it again.' : undefined) : undefined;
		const error = invalid ?? anchorGone ?? cellMissing ?? failure ?? (result && !targets.length && !raised ? 'No body lies under the cell grid. Choose a body.'
			: result && raised && targets.length > 1 ? 'The raised cells touch several bodies: choose one under Bodies.' : undefined);
		const done = !raised ? 'Select a cell to leave it uncut, or OK to cut the cells.'
			: targets.length ? 'Select OK to raise the cells on the body.'
				: 'The cells touch no body: select OK to make them a body of their own.';
		const message = error ?? (this.pickingCell ? cellPrompt
			: sketchCells && !this.cellSource ? 'Select Cell Profile, then a closed sketch profile to repeat as the cell.'
			: this.pickingAnchor ? 'Click a vertex, sketch point, construction point or the origin to anchor the grid.'
			: !sources ? prompt
			: !ready ? 'Preparing model…'
				: result ? (result.large ? largeGridWarning(result.count, result.cost) : done)
					: 'Planning cells…');
		this.status.textContent = message;
		this.status.classList.toggle('error', Boolean(error));
		setBlocked(this.applyButton, !ready || !result || error || (!targets.length && !raised) ? message : undefined);
	}

	private targets(): number[] {
		return this.bodies.value ? [Number(this.bodies.value)] : this.preview?.result?.targets ?? [];
	}

	receive(data: Extract<ModelResult, { type: 'cell-grid-preview' }>): void {
		this.inFlight = false;
		const preview = this.preview;
		if (this.baseReady() && preview?.request === data.request) {
			preview.result = data.preview;
			preview.failure = data.preview ? undefined : data.failure ?? 'The cell grid could not be planned.';
			this.sync();
		} else {
			this.dispatch();
		}
	}

	workerFailed(): void {
		this.inFlight = false;
		if (this.preview) this.preview.failure = 'The modelling worker could not plan the Cell Grid.';
		this.sync();
	}

	apply(): void {
		this.sync();
		const result = this.preview?.result;
		if (!result || this.applyButton.disabled) return;
		const previous = this.feature;
		const settings = this.readSettings();
		const updated: CellGridFeature = {
			kind: 'cell_grid', id: previous?.id ?? this.workspace.newId(),
			...(previous?.name ? { name: previous.name } : {}), ...(previous?.suppressed ? { suppressed: true } : {}),
			sources: this.workspace.selectedProfileSources(), targets: this.targets(), ...settings,
			// Suppressed cells the grid no longer has are dropped.
			suppressedCells: settings.suppressedCells.filter(key =>
				result.outlineCells.some((cell, i) => result.outlineSuppressed[i] && sameCell(cell, key))),
			...(this.anchorPoint ? { anchorPoint: this.anchorPoint } : {}),
			...(this.anchorReference ? { anchorReference: this.anchorReference } : {}),
			...(settings.shape === 'sketch' && this.cellSource ? { cellSource: this.cellSource } : {}),
		};
		this.workspace.saveFeatureExpressions(updated);
		const changed = !previous || cellGridKey(previous) !== cellGridKey(updated);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) {
				const index = this.workspace.documents.project.features.indexOf(previous);
				if (index < 0) return;
				this.workspace.documents.project.features[index] = updated;
			} else {
				this.workspace.insertFeature(updated);
			}
			this.workspace.history.record(before);
		}
		const rolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		this.workspace.profileSelection = [];
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (result.large) this.workspace.show(`${settings.mode === 'raised' ? 'Raising' : 'Cutting'} ${result.count} cells…`);
		if (changed && !rolledBack) void this.workspace.modelBuild.rebuild(updated);
	}
}

/** A profile's width and height in its sketch: lines by their ends, arcs sampled. */
/**
 * Whether a sketch profile clicked in Cell Grid is the cell rather than more field. With the
 * Cell Profile picker on it always is. With Sketch cells, a profile off the field's plane
 * cannot add to the field, so it is the cell too: the cell's sketch may lie on any plane.
 */
export function cellGridPicksCell(pickingCell: boolean, shape: CellGridShape, field: SketchPlane | undefined, profile: SketchPlane | undefined): boolean {
	return pickingCell || (shape === 'sketch' && !!field && !!profile && !coplanarPlanes(profile, field));
}

/**
 * The pitches a newly chosen cell starts with: its extent and the web, rounded up to the
 * thousandth shown, so that neighbours are never closer than the web (rounding down would be).
 */
export function cellGridDefaultPitches(width: number, height: number, web: number): [number, number] {
	const up = (value: number) => Math.ceil(value * 1000 - 1e-6) / 1000;
	return [up(width + web), up(height + web)];
}

export function cellGridProfileSize(profile: Profile): [number, number] {
	let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
	const add = (x: number, y: number) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
	for (const seg of profile.outer.segs) {
		if (seg.type === 'line') { add(...seg.a); add(...seg.b); }
		else if (seg.type === 'arc') {
			for (let k = 0; k <= 64; k++) {
				const t = seg.start + seg.sweep * k / 64;
				add(seg.center[0] + seg.radius * Math.cos(t), seg.center[1] + seg.radius * Math.sin(t));
			}
		} else if (seg.type === 'cubic') { add(...seg.p0); add(...seg.p3); }
		else { add(...seg.a); add(...seg.b); }
	}
	return x1 >= x0 ? [x1 - x0, y1 - y0] : [0, 0];
}

/** What the Profiles row says is chosen: "2 profiles", "1 face", "1 profile, 1 face". */
export function cellGridSourcesLabel(profiles: number, faces: number): string {
	const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
	return [profiles ? count(profiles, 'profile') : '', faces ? count(faces, 'face') : ''].filter(Boolean).join(', ');
}

/** Everything that changes the built grid, to tell whether an edit changed anything. */
function cellGridKey(feature: Feature & { kind: 'cell_grid' }): string {
	const {
		sources, targets, mode, shape, sides, cornerRadius, seed, irregularity, cellSize, web, margin, angle, clip, keepOutClip,
		snapInset, suppressedCells, anchorPoint, anchorReference, throughAll, depth, direction, expressions,
		pitchX, pitchY, stagger, cellAngle, flip, cellSource,
	} = feature;
	return JSON.stringify([
		sources, targets, mode, shape, sides, cornerRadius, seed, irregularity, cellSize, web, margin, angle, clip, keepOutClip,
		snapInset, suppressedCells, anchorPoint, anchorReference, throughAll, depth, direction, expressions,
		pitchX, pitchY, stagger, cellAngle, flip, cellSource,
	]);
}

function sameCell(a: CellGridCellKey, b: CellGridCellKey): boolean {
	return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export function cellGridSummary(preview: CellGridPreview, number: Intl.NumberFormat): string {
	const percent = preview.fieldArea > 0 ? preview.openArea / preview.fieldArea * 100 : 0;
	const suppressed = new Set(preview.outlineCells.filter((_, i) => preview.outlineSuppressed[i]).map(key => key.join(','))).size;
	return `${preview.count} cell${preview.count === 1 ? '' : 's'} · ${number.format(Math.round(percent * 10) / 10)}% open`
		+ (suppressed ? ` · ${suppressed} suppressed` : '');
}
