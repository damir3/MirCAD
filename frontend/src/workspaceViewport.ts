import type { Vector3 } from 'three';
import { cycleTheme, getNextTheme, getTheme, onThemeChange } from '../../vendor/svg-sketcher/src/theme/themeController';
import { needsWebGL } from './blocked';
import type { ContextMenuEntry } from './contextMenu';
import { ICONS } from '../../vendor/svg-sketcher/src/ui/icons';
import { mircadIcons } from './icons';
import type { ModelBuildCoordinator } from './modelBuildCoordinator';
import { isPlacedBy, staticPlane } from './sketchReferences';
import type { DisplayRegion, DisplaySketch, FaceProjection, SketchPlane } from './modelProtocol';
import { isSheetFeature, sheetResults, tabSlotBodies } from './project';
import type { Feature, SketchFeature } from './project';
import type { SketchState } from './sketchProtocol';
import type { SketchSession } from './sketchSession';
import type { createViewport } from './viewport';
import type { ViewToggle } from './workspaceKeyboard';

const gridStorageKey = 'mircad:grid';
const aoStorageKey = 'mircad:ao';
const navigationCubeStorageKey = 'mircad:navigationCube';
const perspectiveStorageKey = 'mircad:perspectiveCamera';

function loadViewSetting(key: string, fallback = true): boolean {
	try {
		const value = localStorage.getItem(key);
		if (value === '1' || value === 'true') return true;
		if (value === '0' || value === 'false') return false;
	} catch {
		// Use the default when storage is unavailable.
	}
	return fallback;
}

function saveViewSetting(key: string, enabled: boolean): void {
	try {
		localStorage.setItem(key, enabled ? '1' : '0');
	} catch {
		// Keep the setting for this session when storage is unavailable.
	}
}

export class WorkspaceViewport {
	private gridVisible = loadViewSetting(gridStorageKey);
	private readonly regions = new WeakMap<SketchState, DisplayRegion[]>();
	constructor(
		private readonly viewport: () => ReturnType<typeof createViewport> | undefined,
		private readonly model: Pick<ModelBuildCoordinator, 'placements' | 'blockedFeatures' | 'kernelBlockedFillets' | 'splitBodiesByFeature' | 'builtSteps'>,
		private readonly sketches: Pick<SketchSession, 'states' | 'syncView'>,
		private readonly getSketches: () => readonly SketchFeature[],
		private readonly selectedFeature: () => Feature | undefined,
		private readonly sendTheme: (themeId: string) => void,
		private readonly sendGrid: (visible: boolean) => void,
		private readonly refreshMaterials: () => void,
	) {}

	connect(): void {
		const view = this.viewport();
		if (!this.gridVisible) view?.setGridVisible(false);
		if (!loadViewSetting(navigationCubeStorageKey)) view?.setNavigationCubeVisible(false);
		if (!loadViewSetting(aoStorageKey)) view?.setAmbientOcclusion(false);
		if (loadViewSetting(perspectiveStorageKey, false)) view?.setProjection('perspective');
		onThemeChange(() => this.updateTheme());
		this.updateTheme();
	}

	projection(sketch: SketchFeature): FaceProjection | undefined {
		const placement = this.model.placements.get(sketch.id);
		return placement && isPlacedBy(sketch, placement.support) ? placement.projection : undefined;
	}

	planeFrame(sketch: SketchFeature): SketchPlane | undefined {
		return sketch.support ? this.projection(sketch)?.frame : staticPlane(sketch);
	}

	private displayRegions(state: SketchState): DisplayRegion[] {
		let cached = this.regions.get(state);
		if (!cached) {
			cached = state.projectionError ? [] : state.regions.map((region, index) => ({
				index, profile: region.profile, area: region.area, signature: region.signature,
				...(region.boundary ? { boundary: region.boundary } : {}),
				...(region.text ? { text: region.text } : {}),
			}));
			this.regions.set(state, cached);
		}
		return cached;
	}

	refreshSketches(): void {
		const view = this.viewport();
		if (!view) return;
		this.sketches.syncView();
		const drawings = this.getSketches().flatMap((sketch): DisplaySketch[] => {
			const state = this.sketches.states.get(sketch.id);
			const projection = this.projection(sketch);
			const plane = this.planeFrame(sketch);
			return state && plane ? [{
				id: sketch.id, plane, drawing: state.drawing, projectionError: state.projectionError,
				regions: this.displayRegions(state), projection, constructionEdges: sketch.constructionEdges,
			}] : [];
		});
		view.updateSketches(drawings);
	}

	isGridVisible(): boolean {
		return this.gridVisible;
	}

	setGridVisible(visible: boolean): void {
		this.gridVisible = visible;
		this.viewport()?.setGridVisible(visible);
		saveViewSetting(gridStorageKey, visible);
	}

	/** The View settings that have shortcuts. */
	readonly toggles: Record<ViewToggle, () => void> = {
		grid: () => {
			this.setGridVisible(!this.gridVisible);
			this.sendGrid(this.gridVisible);
		},
		navigationCube: () => {
			const view = this.viewport();
			if (!view) return;
			const visible = !view.isNavigationCubeVisible();
			view.setNavigationCubeVisible(visible);
			saveViewSetting(navigationCubeStorageKey, visible);
		},
		projection: () => {
			const view = this.viewport();
			if (!view) return;
			const next = view.getProjection() === 'orthographic' ? 'perspective' : 'orthographic';
			view.setProjection(next);
			if (view.getProjection() === next) saveViewSetting(perspectiveStorageKey, next === 'perspective');
		},
	};

	/** `shiftKey` writes a shortcut with Shift as the platform does. */
	viewItems(shiftKey: (key: string) => string): ContextMenuEntry[] {
		const view = this.viewport();
		const next = getNextTheme();
		return [
			{ kind: 'action', id: 'home-view', label: 'Home View', icon: mircadIcons.home, blocked: !view && needsWebGL, onSelect: () => view?.homeView() },
			{ kind: 'action', id: 'fit-view', label: 'Fit to View', shortcut: 'Z', icon: ICONS.fitView, blocked: !view && needsWebGL, onSelect: () => this.fit() },
			{ kind: 'separator' },
			{
				kind: 'action', id: 'navigation-cube-toggle', label: 'Navigation Cube', shortcut: shiftKey('N'), blocked: !view && needsWebGL,
				checked: () => view?.isNavigationCubeVisible() ?? false,
				onSelect: this.toggles.navigationCube,
			},
			{
				kind: 'action', id: 'grid-toggle', label: 'Grid', shortcut: shiftKey('G'), checked: () => this.gridVisible,
				onSelect: this.toggles.grid,
			},
			{
				kind: 'action', id: 'ambient-occlusion', label: 'Ambient Occlusion', blocked: !view && needsWebGL,
				checked: () => view?.getAmbientOcclusion() ?? false,
				onSelect: () => {
					if (!view) return;
					const enabled = !view.getAmbientOcclusion();
					view.setAmbientOcclusion(enabled);
					saveViewSetting(aoStorageKey, enabled);
				},
			},
			{
				kind: 'action', id: 'projection', label: 'Perspective Camera', shortcut: shiftKey('P'), blocked: !view && needsWebGL,
				checked: () => view?.getProjection() === 'perspective',
				onSelect: this.toggles.projection,
			},
			{ kind: 'separator' },
			{
				kind: 'action', id: 'theme', label: `${next.label} Theme`,
				icon: next.id === 'dark' ? mircadIcons.themeDark : mircadIcons.themeLight,
				onSelect: () => this.sendTheme(cycleTheme().id),
			},
		];
	}

	private updateTheme(): void {
		const view = this.viewport();
		const theme = getTheme();
		view?.setTheme(theme);
		this.refreshMaterials();
		document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme.ui['bg-surface']);
	}

	fit(direction?: Vector3): void {
		const view = this.viewport();
		const feature = this.selectedFeature();
		if (!feature || feature.suppressed || this.model.blockedFeatures.has(feature.id) || this.model.kernelBlockedFillets.includes(feature.id)) {
			view?.fit([], direction);
			return;
		}
		const results = new Set(feature.kind === 'fillet' || feature.kind === 'chamfer' || feature.kind === 'flange' || feature.kind === 'hem'
			? feature.edges.map(edge => edge.body)
			: feature.kind === 'tab_slot' ? tabSlotBodies(feature)
			: feature.kind === 'flat_pattern' ? [feature.id]
			: feature.kind === 'unfold' ? [feature.face.body]
			: feature.kind === 'bend' || feature.kind === 'refold' ? [feature.body]
			: feature.kind === 'pull' || feature.kind === 'thread'
				? feature.faces.map(face => face.body)
				: feature.kind === 'move'
					? (feature.object === 'bodies' ? (feature.createCopy ? [feature.id] : feature.bodies) : feature.faces.map(face => face.body))
					: feature.kind === 'align'
						? (feature.createCopy ? [feature.id] : feature.bodies)
					: feature.kind === 'scale' || feature.kind === 'cross_slot'
						? feature.bodies
					: feature.kind === 'split_body'
						? feature.bodies
					: feature.kind === 'mirror' || feature.kind === 'rectangular_pattern'
							|| feature.kind === 'circular_pattern' || feature.kind === 'path_pattern'
								? (feature.object === 'bodies' ? (feature.operation === 'new' ? [feature.id] : feature.bodies) : feature.object === 'faces' ? feature.faces.map(face => face.body) : [feature.id])
								: feature.kind === 'cell_grid' ? feature.targets
								: isSheetFeature(feature) ? sheetResults(feature)
								: feature.kind === 'remove' ? feature.selection.filter(pick => pick.kind === 'face').map(pick => pick.body)
					: ['target' in feature ? feature.target ?? feature.id : feature.id]);
		for (const id of this.model.splitBodiesByFeature.get(feature.id) ?? []) results.add(id);
		const stepIndex = this.model.builtSteps.findIndex(step => step.id === feature.id);
		if (stepIndex >= 0) {
			for (const step of this.model.builtSteps.slice(stepIndex + 1)) {
				if (step.kind === 'union' && results.delete(step.source)) results.add(step.target);
				if (step.kind === 'combine' && !step.keepTools) {
					for (const id of step.tools) if (results.delete(id)) results.add(step.target);
				}
				if (step.kind === 'combine' && results.has(step.target)) {
					for (const id of this.model.splitBodiesByFeature.get(step.id) ?? []) results.add(id);
				}
				if (step.kind === 'stitch' && step.bodies.some(id => results.has(id))) {
					for (const id of this.model.splitBodiesByFeature.get(step.id) ?? []) results.add(id);
				}
				if (step.kind === 'remove') for (const pick of step.selection) if (pick.kind === 'body') results.delete(pick.body);
			}
		}
		view?.fit([...results], direction);
	}
}
