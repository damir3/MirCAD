import type { Vector3 } from 'three';
import { cycleTheme, getNextTheme, getTheme, onThemeChange } from '../../vendor/svg-sketcher/src/theme/themeController';
import { button } from './dom';
import { mircadIcons } from './icons';
import type { ModelBuildCoordinator } from './modelBuildCoordinator';
import { datumFrame, defaultPlane, sameFace } from './modelInputs';
import type { DisplayRegion, DisplaySketch, FaceProjection, SketchPlane } from './modelProtocol';
import type { Feature, SketchFeature } from './project';
import type { SketchState } from './sketchProtocol';
import type { SketchSession } from './sketchSession';
import type { createViewport, CameraProjection } from './viewport';

const aoStorageKey = 'mircad:ao';

export class WorkspaceViewport {
	private readonly regions = new WeakMap<SketchState, DisplayRegion[]>();
	private readonly projectionButton = button('projection');
	private readonly aoButton = button('ambient-occlusion');
	private readonly themeButton = button('theme');

	constructor(
		private readonly viewport: () => ReturnType<typeof createViewport> | undefined,
		private readonly model: Pick<ModelBuildCoordinator, 'placements' | 'blockedFeatures' | 'kernelBlockedFillets' | 'splitBodiesByFeature' | 'builtSteps'>,
		private readonly sketches: Pick<SketchSession, 'states' | 'syncView'>,
		private readonly getSketches: () => readonly SketchFeature[],
		private readonly selectedFeature: () => Feature | undefined,
		private readonly sendTheme: (themeId: string) => void,
		private readonly refreshMaterials: () => void,
	) {}

	disableWebGLControls(): void {
		this.projectionButton.disabled = true;
		this.aoButton.disabled = true;
	}

	connect(): void {
		const view = this.viewport();
		this.projectionButton.onclick = () => {
			if (!view) return;
			view.setProjection(view.getProjection() === 'orthographic' ? 'perspective' : 'orthographic');
			this.updateProjectionButton();
		};
		this.updateProjectionButton();
		this.aoButton.innerHTML = mircadIcons.ambientOcclusion;
		this.aoButton.setAttribute('aria-label', 'Ambient Occlusion');
		try {
			const savedAo = localStorage.getItem(aoStorageKey);
			if (savedAo === '0' || savedAo === 'false') view?.setAmbientOcclusion(false);
		} catch {
			// Keep default enabled state.
		}
		this.aoButton.onclick = () => {
			if (!view) return;
			const next = !view.getAmbientOcclusion();
			view.setAmbientOcclusion(next);
			try {
				localStorage.setItem(aoStorageKey, next ? '1' : '0');
			} catch {
				// Ignore storage restrictions.
			}
			this.updateAoButton();
		};
		this.updateAoButton();
		this.themeButton.onclick = () => this.sendTheme(cycleTheme().id);
		onThemeChange(() => this.updateTheme());
		this.updateTheme();
	}

	projection(sketch: SketchFeature): FaceProjection | undefined {
		const placement = this.model.placements.get(sketch.id);
		return placement && sameFace(sketch.support, placement.support) ? placement.projection : undefined;
	}

	planeFrame(sketch: SketchFeature): SketchPlane | undefined {
		if (sketch.support) return this.projection(sketch)?.frame;
		const plane = sketch.plane ?? defaultPlane;
		return 'axis' in plane ? datumFrame(plane) : plane;
	}

	private displayRegions(state: SketchState): DisplayRegion[] {
		let cached = this.regions.get(state);
		if (!cached) {
			cached = state.projectionError ? [] : state.regions.map((region, index) => ({
				index, profile: region.profile, area: region.area, signature: region.signature,
				...(region.boundary ? { boundary: region.boundary } : {}),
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

	updateProjectionButton(): void {
		const view = this.viewport();
		const projection: CameraProjection = view?.getProjection() ?? 'orthographic';
		const isOrtho = projection === 'orthographic';
		this.projectionButton.innerHTML = isOrtho ? mircadIcons.projectionPerspective : mircadIcons.projectionOrtho;
		const label = isOrtho
			? 'Switch to Perspective Camera'
			: 'Switch to Orthographic Camera';
		this.projectionButton.title = label;
		this.projectionButton.setAttribute('aria-label', label);
		this.projectionButton.dataset.projection = projection;
	}

	private updateAoButton(): void {
		const view = this.viewport();
		const enabled = view?.getAmbientOcclusion() ?? false;
		this.aoButton.classList.toggle('active', enabled);
		this.aoButton.setAttribute('aria-pressed', String(enabled));
		this.aoButton.title = enabled ? 'Disable Ambient Occlusion' : 'Enable Ambient Occlusion';
	}

	private updateTheme(): void {
		const view = this.viewport();
		const theme = getTheme();
		const next = getNextTheme();
		this.themeButton.innerHTML = next.id === 'dark' ? mircadIcons.themeDark : mircadIcons.themeLight;
		const label = `Switch to ${next.label} Theme`;
		this.themeButton.title = label;
		this.themeButton.setAttribute('aria-label', label);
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
		const results = new Set(feature.kind === 'fillet' || feature.kind === 'chamfer'
			? feature.edges.map(edge => edge.body)
			: feature.kind === 'pull' || feature.kind === 'thread'
				? feature.faces.map(face => face.body)
				: feature.kind === 'move'
					? (feature.object === 'bodies' ? (feature.createCopy ? [feature.id] : feature.bodies) : feature.faces.map(face => face.body))
					: feature.kind === 'scale'
						? feature.bodies
					: feature.kind === 'split_body'
						? feature.bodies
					: feature.kind === 'mirror'
						? (feature.operation === 'new' ? [feature.id] : feature.bodies)
						: feature.kind === 'rectangular_pattern'
							? (feature.object === 'bodies' ? (feature.operation === 'new' ? [feature.id] : feature.bodies) : feature.faces.map(face => face.body))
							: feature.kind === 'circular_pattern' || feature.kind === 'path_pattern'
								? (feature.object === 'bodies' ? (feature.operation === 'new' ? [feature.id] : feature.bodies) : feature.object === 'faces' ? feature.faces.map(face => face.body) : [feature.id])
								: feature.kind === 'cell_grid' ? feature.targets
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
				if (step.kind === 'remove') for (const pick of step.selection) if (pick.kind === 'body') results.delete(pick.body);
			}
		}
		view?.fit([...results], direction);
	}
}
