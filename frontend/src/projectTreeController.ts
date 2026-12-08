import { createTimelineMarker } from './timelineMarkerView';
import type { ProjectItem } from './project';
import type { VisibilityGroup } from './visibility';
import { defaultPlane } from './modelInputs';
import { constructionModes, type ConstructionKind } from './construction';
import { resolveFeature } from './featureParameters';
import { holeDiameter } from './holeParameters';
import { mircadIcons } from './icons';
import { planDeletion, revolutionAngles } from './project';
import type { Feature } from './project';
import { type PrimitiveTool } from './primitives';
import { type ContextMenuEntry } from './contextMenu';
import { button, element } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'parametersOpen' | 'sketchVisibilityOverrides' | 'applyRename' | 'beginNewSketch' | 'bodyMaterials' | 'bodyName' | 'chooseSketch' | 'combine' | 'confirmDialog'
	| 'construction' | 'currentId' | 'currentUnion' | 'deleteProjectItems' | 'documents' | 'draftToolController'
	| 'edgeTools' | 'editFeature' | 'editingFeatureIndex' | 'extrusion' | 'featureIndexById' | 'featureName' | 'holeToolController'
	| 'isFeatureRolledBackByMarker' | 'isTimelineRolledBack' | 'lofting' | 'mirrorToolController' | 'modelBuild' | 'modelShell' | 'splitBodyToolController'
	| 'circularPatternToolController' | 'moveToolController' | 'normalizeTimelineMarker' | 'number' | 'pathPatternToolController' | 'patternToolController' | 'primitives' | 'pullToolController'
	| 'removeToolController' | 'revolution' | 'rollTimelineMarkerAfter' | 'scaleToolController' | 'sceneSelection' | 'sections' | 'selectTreeTarget'
	| 'selectedBody' | 'selectedFeatureId' | 'selectedSketch' | 'setTimelineMarkerCount' | 'shellToolController'
	| 'sidebarTreePane' | 'sketchSession' | 'sweeping' | 'timelineActiveCount' | 'toggleFeatureSuppression'
	| 'tool' | 'treeContextMenu' | 'updateUnion' | 'updateVisibility' | 'view' | 'visibility'
>;

interface ActiveRename {
	target: ProjectItem;
	itemEl: HTMLElement;
	mainBtn: HTMLButtonElement;
	renameRow: HTMLDivElement;
	input: HTMLInputElement;
	settled: boolean;
}

export class ProjectTreeController {
	private readonly tree = element('tree');
	private readonly bodyTree = element('body-tree');
	private readonly bodyTreeSection = element('body-tree-section');
	private readonly sketchTree = element('sketch-tree');
	private readonly sketchTreeSection = element('sketch-tree-section');
	private readonly bodyVisibility = button('body-visibility');
	private readonly sketchVisibility = button('sketch-visibility');
	private readonly constructionVisibility = button('construction-visibility');
	private readonly analysisVisibility = button('analysis-visibility');
	private readonly timelineRollEnd = button('timeline-roll-end');
	private readonly constructionTree = element('construction-tree');
	private readonly constructionTreeSection = element('construction-tree-section');
	private readonly analysisTree = element('analysis-tree');
	private readonly analysisTreeSection = element('analysis-tree-section');
	private readonly treeVisibilityGroups = { body: 'bodies', sketch: 'sketches', construction: 'construction', section: 'sections', feature: undefined } as const;
	private activeRename: ActiveRename | undefined;
	private updatingTree = false;

	constructor(private readonly workspace: Workspace) {
		this.bodyVisibility.onclick = () => {
			this.workspace.visibility.bodies.group = !this.workspace.visibility.bodies.group;
			this.workspace.updateVisibility();
		};
		this.sketchVisibility.onclick = () => {
			this.workspace.visibility.sketches.group = !this.workspace.visibility.sketches.group;
			this.workspace.updateVisibility();
		};
		this.constructionVisibility.onclick = () => {
			this.workspace.visibility.construction.group = !this.workspace.visibility.construction.group;
			this.workspace.updateVisibility();
		};
		this.analysisVisibility.onclick = () => {
			this.workspace.visibility.sections.group = !this.workspace.visibility.sections.group;
			this.workspace.updateVisibility();
		};
		this.timelineRollEnd.onclick = () => this.workspace.setTimelineMarkerCount(this.workspace.documents.project.features.length);
		this.workspace.sidebarTreePane.addEventListener('click', event => {
			const target = event.target instanceof Element ? event.target : null;
			const itemButton = target?.closest<HTMLButtonElement>('.tree-item-button');
			if (itemButton && !itemButton.disabled && !itemButton.hidden && document.activeElement !== itemButton) {
				itemButton.focus({ preventScroll: true });
			}
		}, true);
		this.workspace.sidebarTreePane.addEventListener('contextmenu', event => {
			event.preventDefault();
			const targetEl = event.target instanceof Element
				? event.target
				: event.target instanceof Node ? event.target.parentElement : null;
			if (!targetEl || targetEl.closest('.tree-rename-row, .mircad-timeline-marker')) return;
			const row = targetEl.closest<HTMLElement>('.mircad-tree-row');
			const target = this.treeTargetFromElement(row);
			if (!row || !target) return;
			this.openTreeContextMenu(target, event.clientX, event.clientY, {
				anchorEl: row.querySelector<HTMLButtonElement>('.tree-item-button'),
				highlightEl: row,
			});
		});
		this.workspace.modelShell.addEventListener('contextmenu', event => {
			const targetEl = event.target instanceof Element
				? event.target
				: event.target instanceof Node ? event.target.parentElement : null;
			if (targetEl?.closest('input, textarea, [contenteditable]')) return;
			event.preventDefault();
		});
		this.constructionTree.ondblclick = event => {
			const item = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-construction]') : null;
			if (!item) return;
			this.editTreeTarget({ kind: 'construction', id: Number(item.dataset.construction) });
		};
		this.analysisTree.ondblclick = event => {
			const item = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-section]') : null;
			if (!item) return;
			this.editTreeTarget({ kind: 'section', id: Number(item.dataset.section) });
		};
		this.sketchTree.ondblclick = event => {
			const item = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-sketch]') : null;
			if (!item) return;
			const sketchId = Number(item.dataset.sketch);
			if (this.workspace.currentId !== sketchId) this.workspace.chooseSketch(sketchId, 'all');
			this.workspace.sketchSession.editSelected();
		};
		this.tree.ondblclick = event => {
			const item = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-feature]') : null;
			if (!item) return;
			const featureId = Number(item.dataset.feature);
			const feature = this.workspace.documents.project.features.find(entry => entry.id === featureId);
			if (feature) this.workspace.editFeature(feature);
		};
	}

	private treeItem(
		label: string,
		icon: 'body' | 'extrude' | 'revolve' | 'loft' | 'sweep' | 'sketch' | 'fillet' | 'chamfer' | 'pull' | 'shell' | 'hole' | 'draft' | 'mirror' | 'splitBody' | 'rectangularPattern' | 'circularPattern' | 'pathPattern' | 'move' | 'scale' | 'section' | 'remove' | 'combine' | ConstructionKind | PrimitiveTool,
		active: boolean,
		meta?: string,
	): { item: HTMLDivElement; main: HTMLButtonElement } {
		const item = document.createElement('div');
		item.className = 'tree-item';
		item.classList.toggle('selected', active);
		const main = document.createElement('button');
		main.type = 'button';
		main.className = 'tree-item-button';
		const info = document.createElement('span');
		info.className = 'tree-item-info';
		const graphic = document.createElement('span');
		graphic.className = 'tree-icon';
		graphic.innerHTML = mircadIcons[icon];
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
		item.onclick = event => {
			if (event.target === item && !main.hidden) main.click();
		};
		return { item, main };
	}

	private setEye(control: HTMLButtonElement, name: string, visible: boolean): void {
		const state = String(visible);
		if (control.getAttribute('aria-pressed') !== state || !control.firstElementChild) {
			control.innerHTML = visible ? mircadIcons.eye : mircadIcons.eyeOff;
		}
		control.setAttribute('aria-label', `Show ${name}`);
		control.setAttribute('aria-pressed', state);
		control.title = `${visible ? 'Hide' : 'Show'} ${name}`;
	}

	private toggleVisibilityItem(kind: VisibilityGroup, id: number): void {
		const layer = this.workspace.visibility[kind];
		if (layer.hidden.has(id)) layer.hidden.delete(id);
		else layer.hidden.add(id);
		if (kind === 'sketches') this.workspace.sketchVisibilityOverrides.add(id);
		this.workspace.updateVisibility();
	}

	private visibleTreeRow(row: HTMLElement, kind: VisibilityGroup, id: number, name: string): HTMLElement {
		const layer = this.workspace.visibility[kind];
		const wrapper = document.createElement('div');
		wrapper.className = 'mircad-tree-row';
		wrapper.toggleAttribute('data-hidden', !layer.group || layer.hidden.has(id));
		const eye = document.createElement('button');
		eye.type = 'button';
		eye.className = 'tree-eye';
		eye.id = `${kind}-visibility-${id}`;
		this.setEye(eye, name, !layer.hidden.has(id));
		eye.onclick = () => this.toggleVisibilityItem(kind, id);
		wrapper.append(row, eye);
		return wrapper;
	}

	private featureTreeRow(row: HTMLElement, feature: Feature, rolledBack = false): HTMLElement {
		const wrapper = document.createElement('div');
		wrapper.className = 'mircad-tree-row';
		wrapper.toggleAttribute('data-suppressed', feature.suppressed === true);
		wrapper.toggleAttribute('data-rolled-back', rolledBack);
		wrapper.toggleAttribute('data-blocked', this.workspace.modelBuild.blockedFeatures.has(feature.id) || this.workspace.modelBuild.kernelBlockedFillets.includes(feature.id));
		wrapper.append(row);
		return wrapper;
	}

	private featureSelected(feature: Feature): boolean {
		if (this.workspace.tool === 'circularPattern' && this.workspace.circularPatternToolController.selectedFeatureIds().includes(feature.id)) return true;
		if (this.workspace.tool === 'pathPattern' && this.workspace.pathPatternToolController.selectedFeatureIds().includes(feature.id)) return true;
		if (feature.kind === 'union') return this.workspace.currentUnion === feature;
		if (feature.kind === 'revolution' && this.workspace.tool === 'revolve') return this.workspace.revolution.revolveFeatureId === feature.id;
		if (feature.kind === 'loft' && this.workspace.tool === 'loft') return this.workspace.lofting.loftFeatureId === feature.id;
		if (feature.kind === 'sweep' && this.workspace.tool === 'sweep') return this.workspace.sweeping.sweepFeatureId === feature.id;
		if (feature.kind === 'extrusion' && this.workspace.tool === 'extrude') return this.workspace.extrusion.extrudeFeatureId === feature.id;
		return this.workspace.selectedFeatureId === feature.id;
	}

	private updateConstructionTree(): void {
		const resolver = this.workspace.construction.constructionResolver();
		this.constructionTreeSection.hidden = !this.workspace.documents.project.construction.length;
		this.setEye(this.constructionVisibility, 'construction', this.workspace.visibility.construction.group);
		this.constructionTree.replaceChildren(...this.workspace.documents.project.construction.map(entry => {
			const spec = constructionModes[entry.mode];
			const target: ProjectItem = { kind: 'construction', id: entry.id };
			const { item, main } = this.treeItem(entry.name, spec.kind, this.workspace.construction.selectedConstructionId === entry.id,
				resolver.item(entry.id) ? undefined : 'Missing reference');
			main.id = `construction-item-${entry.id}`;
			main.dataset.construction = String(entry.id);
			main.title = entry.name;
			main.onclick = () => this.workspace.selectTreeTarget(target);
			return this.visibleTreeRow(item, 'construction', entry.id, entry.name);
		}));
	}

	private updateAnalysisTree(): void {
		const sections = this.workspace.documents.project.sections ?? [];
		this.analysisTreeSection.hidden = !sections.length;
		this.setEye(this.analysisVisibility, 'analysis', this.workspace.visibility.sections.group);
		this.analysisTree.replaceChildren(...sections.map(entry => {
			const target: ProjectItem = { kind: 'section', id: entry.id };
			const resolved = this.workspace.sections.resolveSectionItem(entry);
			const meta = !resolved ? 'Missing reference' : resolved.error ? 'Expression error' : undefined;
			const { item, main } = this.treeItem(entry.name, 'section', this.workspace.sections.selectedSectionId === entry.id, meta);
			main.id = `section-item-${entry.id}`;
			main.dataset.section = String(entry.id);
			main.title = resolved?.error ? `${entry.name}: ${resolved.error}` : entry.name;
			main.onclick = () => this.workspace.selectTreeTarget(target);
			return this.visibleTreeRow(item, 'sections', entry.id, entry.name);
		}));
	}

	private targetCurrentName(target: ProjectItem): string | undefined {
		if (target.kind === 'section') return this.workspace.sections.sectionEntry(target.id)?.name;
		if (target.kind === 'construction') return this.workspace.construction.constructionEntry(target.id)?.name;
		if (target.kind === 'body') return this.workspace.modelBuild.bodies.some(body => body.id === target.id) ? this.workspace.bodyName(target.id) : undefined;
		if (target.kind === 'sketch') return this.workspace.documents.project.sketches.find(sketch => sketch.id === target.id)?.name;
		const index = this.workspace.documents.project.features.findIndex(feature => feature.id === target.id);
		return index >= 0 ? this.workspace.featureName(this.workspace.documents.project.features[index], index) : undefined;
	}

	private findTargetButton(target: ProjectItem): HTMLButtonElement | null {
		if (target.kind === 'section') return this.analysisTree.querySelector<HTMLButtonElement>(`[data-section="${target.id}"]`);
		if (target.kind === 'construction') return this.constructionTree.querySelector<HTMLButtonElement>(`[data-construction="${target.id}"]`);
		if (target.kind === 'body') return this.bodyTree.querySelector<HTMLButtonElement>(`[data-body="${target.id}"]`);
		if (target.kind === 'sketch') return this.sketchTree.querySelector<HTMLButtonElement>(`[data-sketch="${target.id}"]`);
		return this.tree.querySelector<HTMLButtonElement>(`[data-feature="${target.id}"]`);
	}

	private targetSelected(target: ProjectItem): boolean {
		if (target.kind === 'section') return this.workspace.sections.selectedSectionId === target.id;
		if (target.kind === 'construction') return this.workspace.construction.selectedConstructionId === target.id;
		if (target.kind === 'body') return this.workspace.sceneSelection.some(pick => pick.body === target.id);
		if (target.kind === 'sketch') return this.workspace.selectedSketch() === target.id;
		const feature = this.workspace.documents.project.features.find(entry => entry.id === target.id);
		return Boolean(feature && this.featureSelected(feature));
	}

	refreshBodyLabels(bodyId: number): void {
		if (this.workspace.tool === 'extrude') {
			const target = this.workspace.extrusion.extrusionTarget.value ? Number(this.workspace.extrusion.extrusionTarget.value) : this.workspace.extrusion.currentExtrusion()?.target;
			this.workspace.extrusion.setExtrusionTargets(this.workspace.extrusion.extrusionTargets(), target);
		}
		if (this.workspace.tool === 'revolve') {
			this.workspace.revolution.setRevolveTargets(this.workspace.revolution.revolveTarget.value ? Number(this.workspace.revolution.revolveTarget.value) : undefined);
		}
		if (this.workspace.tool === 'mirror') this.workspace.mirrorToolController.syncMirror();
		if (this.workspace.tool === 'splitBody') this.workspace.splitBodyToolController.syncSplitBody();
		if (this.workspace.tool === 'scale') this.workspace.scaleToolController.syncScale();
		if (this.workspace.tool === 'pattern') this.workspace.patternToolController.syncPattern(false);
		if (this.workspace.tool === 'circularPattern') this.workspace.circularPatternToolController.syncCircularPattern(false);
		if (this.workspace.tool === 'pathPattern') this.workspace.pathPatternToolController.syncPathPattern(false);
		this.workspace.updateUnion();
		this.workspace.combine.sync();
		this.workspace.bodyMaterials.syncBodyMaterialPanel();
		for (const body of this.workspace.modelBuild.bodies) {
			const label = this.bodyTree.querySelector<HTMLElement>(`[data-body="${body.id}"] .tree-name`);
			if (label) label.textContent = this.workspace.bodyName(body.id);
		}
		this.workspace.documents.project.features.forEach(feature => {
			if ((feature.kind !== 'union' && feature.kind !== 'combine') || feature.target !== bodyId) return;
			if (feature.suppressed || this.workspace.modelBuild.blockedFeatures.has(feature.id)) return;
			const meta = this.tree.querySelector<HTMLElement>(`[data-feature="${feature.id}"] .tree-meta`);
			if (meta) meta.textContent = this.workspace.bodyName(bodyId);
		});
	}

	private attachRenameSession(session: ActiveRename, mainBtn: HTMLButtonElement): void {
		const itemEl = mainBtn.closest<HTMLElement>('.tree-item');
		if (!itemEl) return;
		const iconClone = mainBtn.querySelector('.tree-icon')?.cloneNode(true);
		session.renameRow.replaceChildren(...(iconClone ? [iconClone, session.input] : [session.input]));
		session.itemEl = itemEl;
		session.mainBtn = mainBtn;
		mainBtn.hidden = true;
		itemEl.classList.add('is-renaming');
		itemEl.append(session.renameRow);
	}

	finishInlineRename(commit: boolean, restoreFocus: boolean): void {
		if (!this.activeRename || this.activeRename.settled) return;
		const session = this.activeRename;
		session.settled = true;
		this.activeRename = undefined;
		if (commit) this.workspace.applyRename(session.target, session.input.value);
		const label = this.targetCurrentName(session.target);
		if (session.itemEl.isConnected && label !== undefined) {
			session.renameRow.remove();
			session.itemEl.classList.remove('is-renaming');
			const nameEl = session.mainBtn.querySelector<HTMLElement>('.tree-name');
			if (nameEl) nameEl.textContent = label;
			session.mainBtn.hidden = false;
			const group = this.treeVisibilityGroups[session.target.kind];
			if (group) {
				const eye = document.getElementById(`${group}-visibility-${session.target.id}`) as HTMLButtonElement | null;
				if (eye) this.setEye(eye, label, !this.workspace.visibility[group].hidden.has(session.target.id));
			}
		}
		if (restoreFocus) {
			this.findTargetButton(session.target)?.focus({ preventScroll: true });
		}
	}

	private treeItemButtons(): HTMLButtonElement[] {
		return Array.from(this.workspace.sidebarTreePane.querySelectorAll<HTMLButtonElement>('.tree-item-button'))
			.filter(control => !control.disabled && !control.hidden && !control.closest('[hidden]'));
	}

	private treeTargetFromElement(el: Element | null): ProjectItem | undefined {
		const row = el?.closest('.mircad-tree-row');
		if (!row) return undefined;
		const sectionEl = row.querySelector<HTMLElement>('[data-section]');
		if (sectionEl) return { kind: 'section', id: Number(sectionEl.dataset.section) };
		const constructionEl = row.querySelector<HTMLElement>('[data-construction]');
		if (constructionEl) return { kind: 'construction', id: Number(constructionEl.dataset.construction) };
		const bodyEl = row.querySelector<HTMLElement>('[data-body]');
		if (bodyEl) return { kind: 'body', id: Number(bodyEl.dataset.body) };
		const sketchEl = row.querySelector<HTMLElement>('[data-sketch]');
		if (sketchEl) return { kind: 'sketch', id: Number(sketchEl.dataset.sketch) };
		const featureEl = row.querySelector<HTMLElement>('[data-feature]');
		if (featureEl) return { kind: 'feature', id: Number(featureEl.dataset.feature) };
		return undefined;
	}

	private selectedTreeTarget(): ProjectItem | undefined {
		if (this.workspace.sections.selectedSectionId !== undefined) return { kind: 'section', id: this.workspace.sections.selectedSectionId };
		if (this.workspace.construction.selectedConstructionId !== undefined) return { kind: 'construction', id: this.workspace.construction.selectedConstructionId };
		const feature = this.workspace.documents.project.features.find(this.featureSelected.bind(this));
		if (feature) return { kind: 'feature', id: feature.id };
		const body = this.workspace.selectedBody();
		if (body) return { kind: 'body', id: body.id };
		const sketchId = this.workspace.selectedSketch();
		if (sketchId !== undefined) return { kind: 'sketch', id: sketchId };
		return undefined;
	}

	private resolveRenameTarget(): ProjectItem | undefined {
		const activeTarget = document.activeElement instanceof Element ? this.treeTargetFromElement(document.activeElement) : undefined;
		return activeTarget ?? this.selectedTreeTarget();
	}

	requestDeletion(target: ProjectItem): boolean {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model' || this.workspace.confirmDialog.open) return false;
		const name = this.targetCurrentName(target);
		const deletion = planDeletion(this.workspace.documents.project, target, this.workspace.modelBuild.splitBodiesByFeature);
		if (name === undefined || !deletion) return false;

		const dependents = [
			...(this.workspace.documents.project.sections ?? []).flatMap(entry => deletion.sections.has(entry.id) && (target.kind !== 'section' || target.id !== entry.id)
				? [`Section “${entry.name}”`] : []),
			...this.workspace.documents.project.construction.flatMap(entry => deletion.construction.has(entry.id) && (target.kind !== 'construction' || target.id !== entry.id)
				? [`Construction “${entry.name}”`] : []),
			...this.workspace.modelBuild.bodies.flatMap(({ id }) => deletion.bodies.has(id) && (target.kind !== 'body' || id !== target.id)
				? [`Body “${this.workspace.bodyName(id)}”`] : []),
			...this.workspace.documents.project.sketches.flatMap(({ id, name }) => deletion.sketches.has(id) && (target.kind !== 'sketch' || id !== target.id)
				? [`Sketch “${name}”`] : []),
			...this.workspace.documents.project.features.flatMap((feature, index) => deletion.features.has(feature.id) && (target.kind !== 'feature' || feature.id !== target.id)
				? [`Feature “${this.workspace.featureName(feature, index)}”`] : []),
		];

		const activeProject = this.workspace.documents.project;
		void this.workspace.confirmDialog.ask({
			title: `Delete ${target.kind}?`,
			message: `“${name}” will be removed from the model.`,
			details: dependents.length ? {
				heading: 'These dependent items will also be deleted.',
				items: dependents,
			} : undefined,
			buttons: [
				{ id: 'cancel', label: 'Cancel', autofocus: true },
				{ id: 'delete', label: 'Delete', tone: 'danger' },
			],
			cancelValue: 'cancel',
		}).then(choice => {
			if (choice === 'delete' && !this.workspace.documents.isOpening && this.workspace.documents.project === activeProject) {
				this.workspace.deleteProjectItems(deletion, name);
			}
		});
		return true;
	}

	private toggleTreeTargetVisibility(target: ProjectItem): boolean {
		const group = this.treeVisibilityGroups[target.kind];
		if (!group) return false;
		this.toggleVisibilityItem(group, target.id);
		return true;
	}

	private editTreeTarget(target: ProjectItem): boolean {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return false;
		if (target.kind === 'section') {
			const entry = this.workspace.sections.sectionEntry(target.id);
			if (!entry) return false;
			this.workspace.sections.editSection(entry);
			return true;
		}
		if (target.kind === 'construction') {
			const entry = this.workspace.construction.constructionEntry(target.id);
			if (!entry) return false;
			this.workspace.construction.beginConstruction(constructionModes[entry.mode].kind, entry);
			return true;
		}
		if (target.kind === 'sketch') {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === target.id);
			if (!sketch || sketch.snapshot === undefined) return false;
			if (this.workspace.selectedSketch() !== sketch.id) this.workspace.chooseSketch(sketch.id, 'all');
			this.workspace.sketchSession.editSelected();
			return true;
		}
		if (target.kind === 'feature') {
			const feature = this.workspace.documents.project.features.find(entry => entry.id === target.id);
			if (!feature) return false;
			this.workspace.editFeature(feature);
			return true;
		}
		return false;
	}

	private moveTreeSelection(direction: 'up' | 'down' | 'first' | 'last'): boolean {
		if (this.workspace.documents.isOpening || this.activeRename) return false;
		const items = this.treeItemButtons();
		if (!items.length) return false;
		const activeRowButton = document.activeElement instanceof Element
			? document.activeElement.closest('.mircad-tree-row')?.querySelector<HTMLButtonElement>('.tree-item-button') ?? null
			: null;
		const currentIndex = activeRowButton
			? items.indexOf(activeRowButton)
			: items.findIndex(control => control.closest('.tree-item')?.classList.contains('selected'));
		let nextIndex: number;
		if (direction === 'first') nextIndex = 0;
		else if (direction === 'last') nextIndex = items.length - 1;
		else if (currentIndex < 0) nextIndex = direction === 'down' ? 0 : items.length - 1;
		else nextIndex = Math.max(0, Math.min(items.length - 1, currentIndex + (direction === 'down' ? 1 : -1)));
		const nextButton = items[nextIndex];
		const nextTarget = this.treeTargetFromElement(nextButton);
		if (!nextTarget) return false;
		const nextId = nextButton.id;
		const alreadySelected = this.targetSelected(nextTarget);
		nextButton.focus({ preventScroll: true });
		if (!alreadySelected && this.workspace.tool !== 'combine') this.workspace.selectTreeTarget(nextTarget);
		const liveButton = document.getElementById(nextId);
		if (liveButton) {
			liveButton.focus({ preventScroll: true });
			liveButton.closest('.mircad-tree-row')?.scrollIntoView({ block: 'nearest' });
		}
		return true;
	}

	private openTreeContextMenu(
		target: ProjectItem,
		x: number,
		y: number,
		options?: { anchorEl?: HTMLElement | null; highlightEl?: HTMLElement | null; focusFirst?: boolean },
	): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model' || this.workspace.confirmDialog.open || this.workspace.parametersOpen()) return;
		this.finishInlineRename(true, false);
		const name = this.targetCurrentName(target);
		if (name === undefined) return;
		const items: ContextMenuEntry[] = [];
		if (target.kind === 'feature') {
			const feature = this.workspace.documents.project.features.find(entry => entry.id === target.id);
			if (!feature) return;
			const index = this.workspace.featureIndexById(feature.id);
			const rolledBack = this.workspace.isFeatureRolledBackByMarker(feature.id);
			const alreadyAtMarker = index + 1 === this.workspace.timelineActiveCount();
			items.push(
				{
					kind: 'action',
					id: 'edit',
					label: 'Edit',
					icon: mircadIcons.edit,
					shortcut: 'Enter',
					disabled: rolledBack,
					title: rolledBack ? 'Roll timeline marker past this feature to edit' : undefined,
					onSelect: () => this.editTreeTarget(target),
				},
				{
					kind: 'action',
					id: 'rename',
					label: 'Rename',
					icon: mircadIcons.rename,
					shortcut: 'F2',
					onSelect: () => this.startInlineRename(target),
				},
				{
					kind: 'action',
					id: 'suppress',
					label: feature.suppressed ? 'Unsuppress' : 'Suppress',
					icon: feature.suppressed ? mircadIcons.resume : mircadIcons.pause,
					onSelect: () => this.workspace.toggleFeatureSuppression(feature),
				},
				{
					kind: 'action',
					id: 'roll-timeline-marker',
					label: 'Roll timeline marker here',
					icon: mircadIcons.timelineMarker,
					disabled: alreadyAtMarker,
					title: alreadyAtMarker ? 'Timeline marker is already here' : undefined,
					onSelect: () => this.workspace.rollTimelineMarkerAfter(feature.id),
				},
				{ kind: 'separator' },
				{
					kind: 'action',
					id: 'delete',
					label: 'Delete',
					icon: mircadIcons.remove,
					shortcut: 'Del',
					tone: 'danger',
					onSelect: () => this.requestDeletion(target),
				},
			);
		} else if (target.kind === 'sketch') {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === target.id);
			if (!sketch) return;
			items.push(
				{
					kind: 'action',
					id: 'edit',
					label: 'Edit',
					icon: mircadIcons.edit,
					shortcut: 'Enter',
					disabled: sketch.snapshot === undefined,
					onSelect: () => this.editTreeTarget(target),
				},
				{
					kind: 'action',
					id: 'change-sketch-plane',
					label: 'Change Sketch Plane',
					icon: mircadIcons.plane,
					disabled: sketch.snapshot === undefined || !this.workspace.view,
					onSelect: () => this.workspace.beginNewSketch(sketch),
				},
				{
					kind: 'action',
					id: 'rename',
					label: 'Rename',
					icon: mircadIcons.rename,
					shortcut: 'F2',
					onSelect: () => this.startInlineRename(target),
				},
				{ kind: 'separator' },
				{
					kind: 'action',
					id: 'delete',
					label: 'Delete',
					icon: mircadIcons.remove,
					shortcut: 'Del',
					tone: 'danger',
					onSelect: () => this.requestDeletion(target),
				},
			);
		} else if (target.kind === 'construction' || target.kind === 'section') {
			items.push(
				{
					kind: 'action',
					id: 'edit',
					label: 'Edit',
					icon: mircadIcons.edit,
					shortcut: 'Enter',
					onSelect: () => this.editTreeTarget(target),
				},
				{
					kind: 'action',
					id: 'rename',
					label: 'Rename',
					icon: mircadIcons.rename,
					shortcut: 'F2',
					onSelect: () => this.startInlineRename(target),
				},
				{ kind: 'separator' },
				{
					kind: 'action',
					id: 'delete',
					label: 'Delete',
					icon: mircadIcons.remove,
					shortcut: 'Del',
					tone: 'danger',
					onSelect: () => this.requestDeletion(target),
				},
			);
		} else {
			items.push(
				{
					kind: 'action',
					id: 'rename',
					label: 'Rename',
					icon: mircadIcons.rename,
					shortcut: 'F2',
					onSelect: () => this.startInlineRename(target),
				},
				{ kind: 'separator' },
				{
					kind: 'action',
					id: 'delete',
					label: 'Delete',
					icon: mircadIcons.remove,
					shortcut: 'Del',
					tone: 'danger',
					onSelect: () => this.requestDeletion(target),
				},
			);
		}
		const anchorEl = options?.anchorEl ?? this.findTargetButton(target);
		const highlightEl = options?.highlightEl ?? anchorEl?.closest<HTMLElement>('.mircad-tree-row') ?? null;
		this.workspace.treeContextMenu.open({
			x,
			y,
			items,
			label: `${name} actions`,
			anchorEl,
			highlightEl,
			focusFirst: options?.focusFirst,
		});
	}

	handleTreeKeydown(event: KeyboardEvent): boolean {
		if (this.workspace.documents.isOpening || this.activeRename) return false;
		const targetEl = event.target instanceof Element ? event.target : null;
		if (targetEl?.closest('.mircad-timeline-marker')) return false;
		const inTreePane = Boolean(targetEl && this.workspace.sidebarTreePane.contains(targetEl));
		const onTreeRowButton = Boolean(targetEl?.closest('.tree-item-button'));
		const onTreeAuxButton = inTreePane && Boolean(targetEl?.closest('.tree-eye, .tree-timeline-reset'));
		const onInteractiveOutside = !inTreePane && Boolean(targetEl?.closest('button, a, [role="separator"]'));

		if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
			const target = (inTreePane ? this.treeTargetFromElement(targetEl) : undefined) ?? (inTreePane ? this.selectedTreeTarget() : undefined);
			if (!target) return false;
			const anchor = this.findTargetButton(target);
			const rect = anchor?.getBoundingClientRect();
			if (!rect) return false;
			event.preventDefault();
			this.openTreeContextMenu(target, rect.left + Math.min(rect.width - 12, 24), rect.bottom + 4, {
				anchorEl: anchor,
				highlightEl: anchor?.closest<HTMLElement>('.mircad-tree-row') ?? null,
				focusFirst: true,
			});
			return true;
		}

		if (event.key === 'Delete' || event.key === 'Backspace') {
			if (event.repeat || event.isComposing || (!inTreePane && (onInteractiveOutside || this.workspace.tool !== 'select'))) return false;
			const target = (inTreePane ? this.treeTargetFromElement(targetEl) : undefined) ?? this.selectedTreeTarget();
			if (!target || !this.requestDeletion(target)) return false;
			event.preventDefault();
			return true;
		}

		if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
			if (!inTreePane && (onInteractiveOutside || this.workspace.tool !== 'select')) return false;
			const direction = event.key === 'ArrowDown' ? 'down'
				: event.key === 'ArrowUp' ? 'up'
				: event.key === 'Home' ? 'first' : 'last';
			if (this.moveTreeSelection(direction)) {
				event.preventDefault();
				return true;
			}
			return false;
		}

		if (event.key === ' ' || event.code === 'Space') {
			if (onTreeAuxButton) return false;
			if (!inTreePane && (onInteractiveOutside || this.workspace.tool !== 'select')) return false;
			const target = onTreeRowButton ? this.treeTargetFromElement(targetEl) : this.selectedTreeTarget();
			if (onTreeRowButton || inTreePane) {
				event.preventDefault();
				if (!event.repeat && target) this.toggleTreeTargetVisibility(target);
				return true;
			}
			if (target && this.treeVisibilityGroups[target.kind]) {
				event.preventDefault();
				if (!event.repeat) this.toggleTreeTargetVisibility(target);
				return true;
			}
			return false;
		}

		if (event.key === 'Enter') {
			if (onTreeAuxButton) return false;
			if (!inTreePane && (onInteractiveOutside || this.workspace.tool !== 'select')) return false;
			const target = onTreeRowButton ? this.treeTargetFromElement(targetEl) : this.selectedTreeTarget();
			if (onTreeRowButton) {
				event.preventDefault();
				if (!event.repeat && target) {
					if (this.workspace.tool === 'combine' && target.kind === 'body') this.workspace.combine.pickBody(target.id);
					else this.editTreeTarget(target);
				}
				return true;
			}
			if (target && (target.kind === 'sketch' || target.kind === 'feature' || target.kind === 'construction')) {
				event.preventDefault();
				if (!event.repeat) this.editTreeTarget(target);
				return true;
			}
			return false;
		}

		return false;
	}

	startInlineRename(target = this.resolveRenameTarget()): void {
		if (this.workspace.documents.isOpening || this.activeRename || !target) return;
		this.workspace.treeContextMenu.close(false);
		const current = this.targetCurrentName(target);
		const mainBtn = this.findTargetButton(target);
		const itemEl = mainBtn?.closest<HTMLElement>('.tree-item');
		if (current === undefined || !mainBtn || !itemEl) return;
		const renameRow = document.createElement('div');
		renameRow.className = 'tree-rename-row';
		renameRow.onclick = event => event.stopPropagation();
		renameRow.ondblclick = event => event.stopPropagation();
		const field = document.createElement('input');
		field.type = 'text';
		field.className = 'tree-rename-input';
		field.value = current;
		field.maxLength = 120;
		field.spellcheck = false;
		field.autocomplete = 'off';
		field.setAttribute('aria-label', `Rename ${current}`);
		const session: ActiveRename = {
			target,
			itemEl,
			mainBtn,
			renameRow,
			input: field,
			settled: false,
		};
		field.addEventListener('keydown', event => {
			if (event.key === 'Enter') {
				event.preventDefault();
				event.stopPropagation();
				this.finishInlineRename(true, true);
			} else if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				this.finishInlineRename(false, true);
			} else if (event.key === 'F2') {
				event.preventDefault();
				event.stopPropagation();
			}
		});
		field.addEventListener('blur', () => {
			if (this.updatingTree) return;
			this.finishInlineRename(true, false);
		});
		this.activeRename = session;
		this.attachRenameSession(session, mainBtn);
		itemEl.scrollIntoView({ block: 'nearest' });
		field.focus({ preventScroll: true });
		field.select();
	}

	updateTree(rebuildFeatures = true): void {
		const focus = document.activeElement?.id;
		const selectionStart = this.activeRename?.input.selectionStart ?? null;
		const selectionEnd = this.activeRename?.input.selectionEnd ?? null;
		this.updatingTree = true;
		try {
			this.bodyTreeSection.hidden = !this.workspace.modelBuild.bodies.length;
			this.sketchTreeSection.hidden = !this.workspace.documents.project.sketches.length;
			this.setEye(this.bodyVisibility, 'bodies', this.workspace.visibility.bodies.group);
			this.setEye(this.sketchVisibility, 'sketches', this.workspace.visibility.sketches.group);
			this.bodyTree.replaceChildren(...this.workspace.modelBuild.bodies.map(body => {
				const name = this.workspace.bodyName(body.id);
				const toolBody = this.workspace.combine.selection?.tools.includes(body.id) ?? false;
				const target = this.workspace.tool === 'shell' ? this.workspace.shellToolController.shellTarget : this.workspace.combine.selection?.target;
				const selected = body.id === target || toolBody
					|| (this.workspace.tool === 'scale' && Boolean(this.workspace.scaleToolController.scaleEdit?.bodies.includes(body.id)))
					|| (this.workspace.tool === 'splitBody' && Boolean(this.workspace.splitBodyToolController.splitEdit?.bodies.includes(body.id)))
					|| (this.workspace.removeToolController.removeEdit?.selection ?? this.workspace.sceneSelection).some(pick => pick.body === body.id);
				const { item, main } = this.treeItem(name, 'body', selected);
				main.setAttribute('aria-pressed', String(selected));
				if (toolBody) item.dataset.combineTool = this.workspace.combine.operation;
				main.id = `body-item-${body.id}`;
				main.dataset.body = String(body.id);
				main.onclick = () => this.workspace.selectTreeTarget({ kind: 'body', id: body.id });
				return this.visibleTreeRow(item, 'bodies', body.id, name);
			}));
			const canReuseSketches = !rebuildFeatures && this.sketchTree.children.length === this.workspace.documents.project.sketches.length
				&& this.workspace.documents.project.sketches.every(sketch => this.sketchTree.querySelector(`[data-sketch="${sketch.id}"]`) !== null);
			if (canReuseSketches) {
				const selectedId = this.workspace.selectedSketch();
				for (const sketch of this.workspace.documents.project.sketches) {
					const item = this.sketchTree.querySelector<HTMLElement>(`[data-sketch="${sketch.id}"]`)?.closest<HTMLElement>('.tree-item');
					item?.classList.toggle('selected', sketch.id === selectedId);
				}
			} else {
				this.sketchTree.replaceChildren(...this.workspace.documents.project.sketches.map(sketch => {
					const plane = sketch.plane ?? defaultPlane;
					const placement = sketch.support ? 'Face' : 'axis' in plane
						? plane.offset ? `${plane.axis} · ${this.workspace.number.format(plane.offset)} mm` : plane.axis
						: 'Plane';
					const selected = sketch.id === this.workspace.selectedSketch();
					const { item, main } = this.treeItem(sketch.name, 'sketch', selected, placement);
					main.id = `sketch-item-${sketch.id}`;
					main.dataset.sketch = String(sketch.id);
					main.onclick = () => this.workspace.selectTreeTarget({ kind: 'sketch', id: sketch.id });
					return this.visibleTreeRow(item, 'sketches', sketch.id, sketch.name);
				}));
			}
			const canReuseConstruction = !rebuildFeatures && this.constructionTree.children.length === this.workspace.documents.project.construction.length
				&& this.workspace.documents.project.construction.every(entry => this.constructionTree.querySelector(`[data-construction="${entry.id}"]`) !== null);
			if (canReuseConstruction) {
				this.constructionTreeSection.hidden = !this.workspace.documents.project.construction.length;
				this.setEye(this.constructionVisibility, 'construction', this.workspace.visibility.construction.group);
				for (const entry of this.workspace.documents.project.construction) {
					const item = this.constructionTree.querySelector<HTMLElement>(`[data-construction="${entry.id}"]`)?.closest<HTMLElement>('.tree-item');
					item?.classList.toggle('selected', this.workspace.construction.selectedConstructionId === entry.id);
				}
			} else {
				this.updateConstructionTree();
			}
			const sectionsList = this.workspace.documents.project.sections ?? [];
			const canReuseSections = !rebuildFeatures && this.analysisTree.children.length === sectionsList.length
				&& sectionsList.every(entry => this.analysisTree.querySelector(`[data-section="${entry.id}"]`) !== null);
			if (canReuseSections) {
				this.analysisTreeSection.hidden = !sectionsList.length;
				this.setEye(this.analysisVisibility, 'analysis', this.workspace.visibility.sections.group);
				for (const entry of sectionsList) {
					const row = this.analysisTree.querySelector<HTMLElement>(`[data-section="${entry.id}"]`)?.closest<HTMLElement>('.mircad-tree-row');
					const item = row?.querySelector<HTMLElement>('.tree-item');
					item?.classList.toggle('selected', this.workspace.sections.selectedSectionId === entry.id);
					if (row) {
						row.toggleAttribute('data-hidden', !this.workspace.visibility.sections.group || this.workspace.visibility.sections.hidden.has(entry.id));
						const eye = row.querySelector<HTMLButtonElement>('.tree-eye');
						if (eye) this.setEye(eye, entry.name, !this.workspace.visibility.sections.hidden.has(entry.id));
					}
				}
			} else {
				this.updateAnalysisTree();
			}
			if (rebuildFeatures) {
				this.updateFeatureTree();
			} else {
				for (const feature of this.workspace.documents.project.features) {
					const item = this.tree.querySelector<HTMLElement>(`[data-feature="${feature.id}"]`)?.closest<HTMLElement>('.tree-item');
					const selected = this.featureSelected(feature);
					item?.classList.toggle('selected', selected);
				}
			}
			if (this.activeRename && !this.activeRename.settled) {
				const mainBtn = this.findTargetButton(this.activeRename.target);
				if (mainBtn && this.targetCurrentName(this.activeRename.target) !== undefined) {
					if (!this.activeRename.renameRow.isConnected) this.attachRenameSession(this.activeRename, mainBtn);
					this.activeRename.input.focus({ preventScroll: true });
					if (selectionStart !== null && selectionEnd !== null) {
						this.activeRename.input.setSelectionRange(selectionStart, selectionEnd);
					}
				} else {
					this.activeRename.settled = true;
					this.activeRename = undefined;
				}
			} else if (focus && /^(bodies-visibility-|sketches-visibility-|construction-visibility-|sections-visibility-|body-item-|sketch-item-|feature-item-|construction-item-|section-item-|timeline-marker$|timeline-roll-end$)/.test(focus)) {
				const target = document.getElementById(focus) as HTMLElement | null;
				if (target && !target.hidden) target.focus({ preventScroll: true });
			}
		} finally {
			this.updatingTree = false;
		}
	}

	private updateFeatureTree(): void {
		this.workspace.normalizeTimelineMarker();
		this.tree.classList.remove('is-dragging-timeline');
		const rows: HTMLElement[] = [];
		const editIndex = this.workspace.editingFeatureIndex();
		const markerCount = this.workspace.timelineActiveCount();
		const total = this.workspace.documents.project.features.length;
		const rolledBackByMarker = markerCount < total;
		this.timelineRollEnd.hidden = !rolledBackByMarker;
		this.timelineRollEnd.disabled = !this.workspace.sketchSession.isReady || Boolean(this.workspace.documents.isOpening);
		this.workspace.documents.project.features.forEach((saved, index) => {
			const feature = resolveFeature(saved, this.workspace.documents.parameterValues).feature;
			const label = this.workspace.featureName(saved, index);
			const selected = this.featureSelected(saved);
			const blocked = this.workspace.modelBuild.blockedFeatures.get(feature.id)
				?? (this.workspace.modelBuild.kernelBlockedFillets.includes(feature.id)
					? (feature.kind === 'chamfer' ? this.workspace.edgeTools.missingChamferEdge : feature.kind === 'pull' ? this.workspace.pullToolController.missingPullFace : feature.kind === 'shell' ? this.workspace.shellToolController.missingShellFace : feature.kind === 'hole' ? this.workspace.holeToolController.missingReference : feature.kind === 'draft' ? this.workspace.draftToolController.missingDraftFace : feature.kind === 'mirror' ? this.workspace.mirrorToolController.missingMirrorPlane : feature.kind === 'split_body' ? this.workspace.splitBodyToolController.missingTool : feature.kind === 'rectangular_pattern' ? this.workspace.patternToolController.missingPatternReference : feature.kind === 'circular_pattern' ? this.workspace.circularPatternToolController.missingReference : feature.kind === 'path_pattern' ? this.workspace.pathPatternToolController.missingReference : feature.kind === 'move' ? this.workspace.moveToolController.missingMoveFace : this.workspace.edgeTools.missingFilletEdge)
					: undefined);
			const status = feature.suppressed ? 'Suppressed' : blocked ? 'Blocked' : undefined;
			let entry: { item: HTMLDivElement; main: HTMLButtonElement };
			if (feature.kind === 'union' || feature.kind === 'combine') {
				entry = this.treeItem(label, 'combine', selected, status ?? this.workspace.bodyName(feature.target));
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'split_body') {
				const toolLabel = feature.tool.kind === 'datum' ? feature.tool.axis
					: feature.tool.kind === 'construction' ? (this.workspace.construction.constructionEntry(feature.tool.id)?.name ?? feature.tool.name ?? 'Plane')
					: feature.tool.kind === 'frame' ? (feature.tool.name ?? 'Plane')
					: feature.tool.kind === 'sketch' ? 'Sketch curve'
					: 'Face';
				entry = this.treeItem(label, 'splitBody', selected, status ?? toolLabel);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'fillet') {
				entry = this.treeItem(label, 'fillet', selected, status ?? this.workspace.edgeTools.filletDetail(feature.parameters));
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'chamfer') {
				entry = this.treeItem(label, 'chamfer', selected, status ?? this.workspace.edgeTools.chamferDetail(feature.parameters));
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'draft') {
				entry = this.treeItem(label, 'draft', selected, status ?? `${this.workspace.number.format(feature.angle)}°`);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'mirror') {
				const planeLabel = feature.plane.kind === 'datum' ? feature.plane.axis : feature.plane.kind === 'frame' ? (feature.plane.name ?? 'Plane') : 'Face';
				const opLabel = feature.operation === 'join' ? 'Join'
					: feature.operation === 'cut' ? 'Cut'
					: feature.operation === 'intersect' ? 'Intersect'
					: 'New Body';
				const detail = `${planeLabel} · ${opLabel}`;
				entry = this.treeItem(label, 'mirror', selected, status ?? detail);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'rectangular_pattern') {
				const q1 = Math.abs(feature.spacing1) < 1e-9 ? 1 : feature.quantity1;
				const q2 = Math.abs(feature.spacing2) < 1e-9 ? 1 : feature.quantity2;
				const detail = q2 > 1 ? `${q1}×${q2}` : `${q1}`;
				entry = this.treeItem(label, 'rectangularPattern', selected, status ?? detail);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'circular_pattern') {
				const dist = feature.distribution === 'full' ? '360°'
					: `${this.workspace.number.format(feature.totalAngle)}°`;
				const detail = `${feature.quantity}× · ${dist}`;
				entry = this.treeItem(label, 'circularPattern', selected, status ?? detail);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'path_pattern') {
				const detail = `${feature.quantity}× · ${this.workspace.number.format(feature.spacing)} mm`;
				entry = this.treeItem(label, 'pathPattern', selected, status ?? detail);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'move') {
				const dist = Math.hypot(...feature.translation);
				const maxRot = Math.max(...feature.rotation.map(Math.abs));
				const parts: string[] = [];
				if (dist >= 1e-6) parts.push(`${this.workspace.number.format(dist)} mm`);
				if (maxRot >= 1e-6) parts.push(`${this.workspace.number.format(maxRot)}°`);
				if (feature.createCopy) parts.push('Copy');
				entry = this.treeItem(label, 'move', selected, status ?? (parts.join(' · ') || undefined));
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'scale') {
				const detail = feature.scaleType === 'per_axis'
					? `${this.workspace.number.format(feature.xScale)} × ${this.workspace.number.format(feature.yScale)} × ${this.workspace.number.format(feature.zScale)}`
					: `${this.workspace.number.format(feature.scaleFactor)}×`;
				entry = this.treeItem(label, 'scale', selected, status ?? detail);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'remove') {
				entry = this.treeItem(label, 'remove', selected, status ?? this.workspace.removeToolController.removeSelectionLabel(feature.selection));
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'shell') {
				const thickness = (feature.direction === 'outside' ? 0 : feature.insideThickness)
					+ (feature.direction === 'inside' ? 0 : feature.outsideThickness);
				entry = this.treeItem(label, 'shell', selected, status ?? `${this.workspace.number.format(thickness)} mm`);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'hole') {
				const { tapType, size, pitch } = feature.settings;
				const diameter = this.workspace.number.format(holeDiameter(feature.settings));
				const detail = tapType === 'tapped' ? `M${size} × ${pitch}` : `Ø${diameter} mm`;
				entry = this.treeItem(label, 'hole', selected, status ?? detail);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'pull') {
				entry = this.treeItem(label, 'pull', selected, status ?? `${this.workspace.number.format(feature.distance)} mm`);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'revolution') {
				const sweep = revolutionAngles(feature.extent, feature.direction, feature.angle, feature.angle2)?.sweepAngle;
				entry = this.treeItem(label, 'revolve', selected, status ?? (sweep === undefined ? undefined : `${this.workspace.number.format(sweep)}°`));
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'loft') {
				const detail = `${feature.sources.length} profiles`;
				entry = this.treeItem(label, 'loft', selected, status ?? detail);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'primitive' || feature.kind === 'pipe') {
				entry = this.treeItem(label, this.workspace.primitives.primitiveKind(feature), selected, status);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else if (feature.kind === 'sweep') {
				entry = this.treeItem(label, 'sweep', selected, status);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			} else {
				const detail = feature.taperAngle ? `${this.workspace.number.format(feature.depth)} mm · ${this.workspace.number.format(feature.taperAngle)}°` : `${this.workspace.number.format(feature.depth)} mm`;
				entry = this.treeItem(label, 'extrude', selected, status ?? detail);
				entry.main.onclick = () => this.workspace.selectTreeTarget({ kind: 'feature', id: feature.id });
			}
			entry.main.id = `feature-item-${feature.id}`;
			entry.main.dataset.feature = String(feature.id);
			if (blocked) entry.main.title = blocked;
			const rowRolledBack = (editIndex >= 0 && index > editIndex) || index >= markerCount;
			rows.push(this.featureTreeRow(entry.item, saved, rowRolledBack));
		});
		if (total > 0) {
			rows.splice(markerCount, 0, createTimelineMarker(this.tree, markerCount, total, {
				editingFeatureIndex: () => this.workspace.editingFeatureIndex(),
				setCount: count => this.workspace.setTimelineMarkerCount(count),
				isRolledBack: () => this.workspace.isTimelineRolledBack(),
				featureCount: () => this.workspace.documents.project.features.length,
				editorReady: () => this.workspace.sketchSession.isReady,
				isOpening: () => this.workspace.documents.isOpening,
				refresh: () => this.updateFeatureTree(),
				menu: this.workspace.treeContextMenu,
			}));
		}
		this.tree.replaceChildren(...rows);
	}
}
