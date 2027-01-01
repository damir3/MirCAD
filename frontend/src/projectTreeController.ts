import { needsWebGL } from './blocked';
import type { ProjectItem } from './project';
import type { VisibilityGroup } from './visibility';
import { defaultPlane } from './modelInputs';
import { constructionModes, type ConstructionKind } from './construction';
import { mircadIcons } from './icons';
import { toothedFace } from './primitives';
import { planDeletion, type SketchFeature } from './project';
import { type ContextMenuEntry } from './contextMenu';
import { button, element } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';
import { alignSnapLabel, fixedSnapFrame, originSnaps } from './align';
import {
	ancestorKeys, folder, folderKey, itemFromKey, itemKey, leaf, mergeDeletionPlans, rangeKeys, selectInBrowser,
	groupedNodes, selectGroupInBrowser, type BrowserFolder, type FolderState, type BrowserNode, type SelectModifiers,
} from './browserTree';
import { groupItems, groupKey, groupNameLimit, nextGroupId, type ItemGroup } from './itemGroups';
import { selectionMenu, selectionNoun } from './browserSelectionMenu';
import { BrowserTreeView } from './browserTreeView';
import { resolveSheetRule, sheetRuleSummary } from './sheetRule';

type Workspace = Pick<WorkspaceBindings,
	| 'modalOpen' | 'sketchVisibilityOverrides' | 'applyRename' | 'beginNewSketch' | 'sketchOnFace' | 'bodyMaterials' | 'bodyName'
	| 'chooseSketch' | 'combine' | 'confirmDialog' | 'construction' | 'currentId' | 'deleteProjectItems' | 'documents'
	| 'featureName' | 'mirrorToolController' | 'modelBuild' | 'modelShell' | 'splitBodyToolController'
	| 'circularPatternToolController' | 'number' | 'pathPatternToolController' | 'patternToolController'
	| 'removeToolController' | 'scaleToolController' | 'alignToolController' | 'sceneSelection' | 'references' | 'sections' | 'selectTreeTarget'
	| 'selectedBody' | 'selectedSketch' | 'sheetRules' | 'sheetTools' | 'crossSlots' | 'boundaryFill' | 'trimTool' | 'shellToolController' | 'show' | 'sidebarTreePane' | 'sketchSession'
	| 'timeline' | 'timelineBar' | 'tool' | 'treeContextMenu' | 'updateUnion' | 'updateVisibility' | 'view' | 'visibility'
	| 'extrusion' | 'revolution' | 'flatPatterns' | 'nests' | 'bodyPartCommands' | 'selectedBodyIds' | 'selectScenePicks'
	| 'checkpoint' | 'history' | 'updateHistoryButtons'
>;

const sameItem = (a: ProjectItem, b: ProjectItem) => a.kind === b.kind && a.id === b.id;

/** The browser's sections, as folders of the tree. */
const browserFolders = {
	origin: folderKey('origin'),
	bodies: folderKey('bodies'),
	sketches: folderKey('sketches'),
	construction: folderKey('construction'),
	references: folderKey('references'),
	analysis: folderKey('analysis'),
} as const;

/** What the browser renames in place: a project item, or one of the browser's groups. */
type RenameTarget = ProjectItem | { kind: 'group'; id: number };

interface ActiveRename {
	target: RenameTarget;
	itemEl: HTMLElement;
	mainBtn: HTMLButtonElement;
	renameRow: HTMLDivElement;
	input: HTMLInputElement;
	settled: boolean;
}

export class ProjectTreeController {
	private readonly bodyTree = element('body-tree');
	private readonly bodyTreeSection = element('body-tree-section');
	private readonly sketchTree = element('sketch-tree');
	private readonly sketchTreeSection = element('sketch-tree-section');
	private readonly bodyVisibility = button('body-visibility');
	private readonly sketchVisibility = button('sketch-visibility');
	private readonly constructionVisibility = button('construction-visibility');
	private readonly analysisVisibility = button('analysis-visibility');
	private readonly referenceVisibility = button('reference-visibility');
	private readonly originTree = element('origin-tree');
	private readonly originTreeSection = element('origin-tree-section');
	private readonly constructionTree = element('construction-tree');
	private readonly constructionTreeSection = element('construction-tree-section');
	private readonly analysisTree = element('analysis-tree');
	private readonly analysisTreeSection = element('analysis-tree-section');
	private readonly referenceTree = element('reference-tree');
	private readonly referenceTreeSection = element('reference-tree-section');
	private readonly sheetRuleTree = element('sheet-rule-tree');
	private readonly sheetRuleTreeSection = element('sheet-rule-tree-section');
	private readonly modelTree = element('model-tree');
	private readonly treeVisibilityGroups = { body: 'bodies', sketch: 'sketches', construction: 'construction', section: 'sections', reference: 'references', feature: undefined } as const;
	/** The tree's folders, keyboard and tab stop. */
	private readonly tree = new BrowserTreeView(this.modelTree);
	private activeRename: ActiveRename | undefined;
	/** What the rows of the references show. */
	private referenceShape = '';
	private updatingTree = false;
	/** The folders each part's user opened or closed, kept while the document is open. */
	private readonly partFolders = new Map<number, string[]>();
	private folderPart: number | undefined;
	/** Which folders are closed. */
	private get collapsed(): FolderState {
		return this.tree.collapsed;
	}
	/**
	 * Selected items the workspace selection cannot hold: it keeps either several bodies or one
	 * sketch, construction item or section, so the rest of a mixed browser selection lives here.
	 */
	private extraSelection: ProjectItem[] = [];
	/** Where a Shift range starts. */
	private selectionAnchor: string | undefined;
	/** The workspace selection the extra items were chosen with: when it changes elsewhere they go. */
	private selectionBasis = '';
	private applyingSelection = false;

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
		this.referenceVisibility.onclick = () => {
			this.workspace.visibility.references.group = !this.workspace.visibility.references.group;
			this.workspace.updateVisibility();
		};
		this.workspace.sidebarTreePane.addEventListener('click', event => {
			const target = event.target instanceof Element ? event.target : null;
			const itemButton = target?.closest<HTMLButtonElement>('.tree-item-button, .tree-folder');
			if (itemButton && !itemButton.disabled && !itemButton.hidden && document.activeElement !== itemButton) {
				itemButton.focus({ preventScroll: true });
			}
		}, true);
		this.workspace.sidebarTreePane.addEventListener('contextmenu', event => {
			event.preventDefault();
			const targetEl = event.target instanceof Element
				? event.target
				: event.target instanceof Node ? event.target.parentElement : null;
			if (!targetEl || targetEl.closest('.tree-rename-row')) return;
			const row = targetEl.closest<HTMLElement>('.mircad-tree-row');
			const groupButton = row?.querySelector<HTMLButtonElement>('[data-group]');
			if (row && groupButton) {
				this.openGroupMenu(groupButton, event.clientX, event.clientY);
				return;
			}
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
		this.referenceTree.ondblclick = event => {
			const item = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-reference]') : null;
			if (!item) return;
			this.editTreeTarget({ kind: 'reference', id: Number(item.dataset.reference) });
		};
		this.sketchTree.ondblclick = event => {
			const item = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-sketch]') : null;
			if (!item) return;
			this.editTreeTarget({ kind: 'sketch', id: Number(item.dataset.sketch) });
		};
	}

	private treeItem(
		label: string,
		icon: 'sheetRule' | 'body' | 'surface' | 'flatPattern' | 'sketch' | 'nest' | 'section' | 'reference' | 'folder' | ConstructionKind,
		active: boolean,
		meta?: string,
	): { item: HTMLDivElement; main: HTMLButtonElement } {
		const item = document.createElement('div');
		item.className = 'tree-item';
		item.setAttribute('role', 'none');
		item.classList.toggle('selected', active);
		const main = document.createElement('button');
		main.type = 'button';
		main.className = 'tree-item-button';
		main.tabIndex = -1;
		main.setAttribute('role', 'treeitem');
		main.setAttribute('aria-level', '2');
		main.setAttribute('aria-selected', String(active));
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

	/** Where a sketch lies, or what is wrong with it. */
	private sketchNote(sketch: SketchFeature): string {
		if (this.workspace.timeline.isItemRolledBackByMarker(sketch.id)) return 'Rolled back';
		if (this.workspace.nests.outdated(sketch)) return 'Out of date';
		const plane = sketch.plane ?? defaultPlane;
		return sketch.support ? 'Face'
			: 'axis' in plane
				? plane.offset ? `${plane.axis} · ${this.workspace.number.format(plane.offset)} mm` : plane.axis
				: 'Plane';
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

	private visibleTreeRow(row: HTMLElement, kind: VisibilityGroup, id: number, name: string, rolledBack = false): HTMLElement {
		const layer = this.workspace.visibility[kind];
		const wrapper = document.createElement('div');
		wrapper.className = 'mircad-tree-row';
		wrapper.setAttribute('role', 'none');
		wrapper.toggleAttribute('data-hidden', !layer.group || layer.hidden.has(id));
		wrapper.toggleAttribute('data-rolled-back', rolledBack);
		const eye = document.createElement('button');
		eye.type = 'button';
		eye.className = 'tree-eye';
		// Space shows and hides the focused rows: the tree keeps one tab stop.
		eye.tabIndex = -1;
		eye.id = `${kind}-visibility-${id}`;
		this.setEye(eye, name, !layer.hidden.has(id));
		eye.onclick = () => this.toggleVisibilityItem(kind, id);
		wrapper.append(row, eye);
		return wrapper;
	}

	/**
	 * The origin, its axes and planes, offered while Align picks From or To. They stay out of the
	 * viewport, where they would cover the model, as other CADs keep them in their browser tree.
	 */
	private updateOriginTree(): void {
		const edit = this.workspace.tool === 'align' ? this.workspace.alignToolController.alignEdit : undefined;
		const slot = edit?.pickSlot === 'from' || edit?.pickSlot === 'to' ? edit.pickSlot : undefined;
		this.originTreeSection.hidden = !slot;
		if (!slot) {
			this.originTree.replaceChildren();
			return;
		}
		const picked = JSON.stringify(edit?.[slot]?.snap);
		this.originTree.replaceChildren(...originSnaps.map(({ snap, icon }) => {
			const label = alignSnapLabel(snap);
			const frame = fixedSnapFrame(snap)!;
			const { item, main } = this.treeItem(label, icon, JSON.stringify(snap) === picked);
			main.dataset.origin = label;
			main.title = label;
			main.onclick = () => {
				// The tree is drawn again, so the row never sees the pointer leave.
				this.workspace.view?.showAlignHover(undefined);
				this.workspace.alignToolController.pickSnap({ snap, frame });
			};
			main.onmouseenter = () => this.workspace.view?.showAlignHover({ snap, frame });
			main.onmouseleave = () => this.workspace.view?.showAlignHover(undefined);
			return item;
		}));
	}

	/** The sheet metal rule, a row of its own: it is not hidden, and a click opens it for editing. */
	private updateSheetRule(): void {
		const { project, parameterValues } = this.workspace.documents;
		this.sheetRuleTreeSection.hidden = !project.sheetRule;
		const { rule, error } = resolveSheetRule(project.sheetRule, parameterValues);
		const summary = sheetRuleSummary(rule);
		const material = project.materials?.find(({ id }) => id === rule.material)?.name;
		const title = `${error ?? (material ? `${material} · ${summary}` : summary)}\nClick to edit the rule.`;
		const shown = this.sheetRuleTree.querySelector<HTMLElement>('#sheet-rule-item');
		if (shown?.dataset.summary === summary && shown.title === title) return;
		const { item, main } = this.treeItem('Sheet Metal Rule', 'sheetRule', false, summary);
		main.id = 'sheet-rule-item';
		main.setAttribute('aria-level', '1');
		main.dataset.summary = summary;
		main.title = title;
		main.onclick = () => this.workspace.sheetRules.begin();
		main.onkeydown = event => {
			if (event.key !== 'Enter' && event.key !== ' ') return;
			event.preventDefault();
			event.stopPropagation();
			this.workspace.sheetRules.begin();
		};
		this.sheetRuleTree.replaceChildren(item);
	}

	private updateConstructionTree(): void {
		const resolver = this.workspace.construction.constructionResolver();
		const { awaitingBodies } = this.workspace.modelBuild;
		this.constructionTreeSection.hidden = !this.workspace.documents.project.construction.length;
		this.setEye(this.constructionVisibility, 'construction', this.workspace.visibility.construction.group);
		this.constructionTree.replaceChildren(...this.workspace.documents.project.construction.map(entry => {
			const spec = constructionModes[entry.mode];
			const target: ProjectItem = { kind: 'construction', id: entry.id };
			const rolledBack = this.workspace.timeline.isItemRolledBackByMarker(entry.id);
			const meta = rolledBack ? 'Rolled back' : awaitingBodies || resolver.item(entry.id) ? undefined : 'Missing reference';
			const { item, main } = this.treeItem(entry.name, spec.kind, this.itemSelected(target), meta);
			main.id = `construction-item-${entry.id}`;
			main.dataset.construction = String(entry.id);
			main.title = entry.name;
			main.onclick = event => this.clickItem(target, event);
			return this.visibleTreeRow(item, 'construction', entry.id, entry.name, rolledBack);
		}));
	}

	private updateAnalysisTree(): void {
		const sections = this.workspace.documents.project.sections ?? [];
		this.analysisTreeSection.hidden = !sections.length;
		this.setEye(this.analysisVisibility, 'analysis', this.workspace.visibility.sections.group);
		this.analysisTree.replaceChildren(...sections.map(entry => {
			const target: ProjectItem = { kind: 'section', id: entry.id };
			const resolved = this.workspace.sections.resolveSectionItem(entry);
			const meta = !resolved ? this.workspace.modelBuild.awaitingBodies ? undefined : 'Missing reference' : resolved.error ? 'Expression error' : undefined;
			const { item, main } = this.treeItem(entry.name, 'section', this.itemSelected(target), meta);
			main.id = `section-item-${entry.id}`;
			main.dataset.section = String(entry.id);
			main.title = resolved?.error ? `${entry.name}: ${resolved.error}` : entry.name;
			main.onclick = event => this.clickItem(target, event);
			return this.visibleTreeRow(item, 'sections', entry.id, entry.name);
		}));
	}

	private updateReferenceTree(rebuild: boolean): void {
		const references = this.workspace.documents.project.references ?? [];
		this.referenceTreeSection.hidden = !references.length;
		this.setEye(this.referenceVisibility, 'references', this.workspace.visibility.references.group);
		const row = ({ id }: ProjectItem, level: number) => {
			const target: ProjectItem = { kind: 'reference', id };
			const name = this.workspace.references.entry(id)?.name ?? '';
			const { item, main } = this.treeItem(name, 'reference', this.itemSelected(target));
			main.id = `reference-item-${id}`;
			main.dataset.reference = String(id);
			main.title = name;
			main.setAttribute('aria-level', String(level));
			main.onclick = event => this.clickItem(target, event);
			return this.visibleTreeRow(item, 'references', id, name);
		};
		const { children } = this.treeNodes().find(node => node.type === 'folder' && node.key === browserFolders.references) as BrowserFolder;
		// Rows stay when nothing in them changed, so that the browser can dispatch a double click on them.
		const shape = JSON.stringify([children, this.workspace.visibility.references.group, [...this.workspace.visibility.references.hidden], references.map(entry => entry.name)]);
		if (!rebuild && shape === this.referenceShape) return;
		this.referenceShape = shape;
		this.referenceTree.replaceChildren(...children.map(node => node.type === 'item' ? row(node.item, 2) : this.groupElement(node, row)));
	}

	private targetCurrentName(target: RenameTarget): string | undefined {
		if (target.kind === 'group') return this.groupEntry(target.id)?.name;
		if (target.kind === 'section') return this.workspace.sections.sectionEntry(target.id)?.name;
		if (target.kind === 'reference') return this.workspace.references.entry(target.id)?.name;
		if (target.kind === 'construction') return this.workspace.construction.constructionEntry(target.id)?.name;
		if (target.kind === 'body') return this.workspace.modelBuild.bodies.some(body => body.id === target.id) ? this.workspace.bodyName(target.id) : undefined;
		if (target.kind === 'sketch') return this.workspace.documents.project.sketches.find(sketch => sketch.id === target.id)?.name;
		const index = this.workspace.documents.project.features.findIndex(feature => feature.id === target.id);
		return index >= 0 ? this.workspace.featureName(this.workspace.documents.project.features[index], index) : undefined;
	}

	private findTargetButton(target: RenameTarget): HTMLButtonElement | null {
		if (target.kind === 'group') return this.modelTree.querySelector<HTMLButtonElement>(`[data-group="${target.id}"]`);
		if (target.kind === 'reference') return this.referenceTree.querySelector<HTMLButtonElement>(`[data-reference="${target.id}"]`);
		if (target.kind === 'section') return this.analysisTree.querySelector<HTMLButtonElement>(`[data-section="${target.id}"]`);
		if (target.kind === 'construction') return this.constructionTree.querySelector<HTMLButtonElement>(`[data-construction="${target.id}"]`);
		if (target.kind === 'body') return this.bodyTree.querySelector<HTMLButtonElement>(`[data-body="${target.id}"]`);
		if (target.kind === 'sketch') return this.sketchTree.querySelector<HTMLButtonElement>(`[data-sketch="${target.id}"]`);
		return null;
	}

	private targetSelected(target: ProjectItem): boolean {
		if (target.kind === 'section') return this.workspace.sections.selectedSectionId === target.id;
		if (target.kind === 'reference') return this.workspace.references.selectedReferenceId === target.id;
		if (target.kind === 'construction') return this.workspace.construction.selectedConstructionId === target.id;
		if (target.kind === 'body') return this.workspace.sceneSelection.some(pick => pick.body === target.id);
		if (target.kind === 'sketch') return this.workspace.selectedSketch() === target.id;
		return false;
	}

	/** The browser as a tree of folders and items, in the order it shows them. */
	treeNodes(): BrowserNode[] {
		const project = this.workspace.documents.project;
		return [
			folder(browserFolders.bodies, groupedNodes(this.workspace.modelBuild.bodies.map(body => ({ kind: 'body', id: body.id })), project.groups)),
			folder(browserFolders.sketches, project.sketches.map(sketch => leaf({ kind: 'sketch', id: sketch.id }))),
			folder(browserFolders.construction, project.construction.map(entry => leaf({ kind: 'construction', id: entry.id }))),
			folder(browserFolders.references, groupedNodes((project.references ?? []).map(entry => ({ kind: 'reference', id: entry.id })), project.groups)),
			folder(browserFolders.analysis, (project.sections ?? []).map(entry => leaf({ kind: 'section', id: entry.id }))),
		];
	}

	/** What the workspace selection holds, as browser items. Other tools pick rather than select. */
	private workspaceSelection(): ProjectItem[] {
		if (this.workspace.tool !== 'select') return [];
		const items: ProjectItem[] = this.workspace.selectedBodyIds().map(id => ({ kind: 'body', id }));
		const sketch = this.workspace.selectedSketch();
		if (sketch !== undefined) items.push({ kind: 'sketch', id: sketch });
		const construction = this.workspace.construction.selectedConstructionId;
		if (construction !== undefined) items.push({ kind: 'construction', id: construction });
		const section = this.workspace.sections.selectedSectionId;
		if (section !== undefined) items.push({ kind: 'section', id: section });
		const reference = this.workspace.references.selectedReferenceId;
		if (reference !== undefined) items.push({ kind: 'reference', id: reference });
		return items;
	}

	private selectionKey(): string {
		return `${this.workspace.tool}|${this.workspaceSelection().map(itemKey).join(',')}`;
	}

	private selectionProject: unknown;

	/** Drop the extra items once the workspace selection changed elsewhere, or once they are gone. */
	private reconcileSelection(): void {
		if (this.applyingSelection) return;
		const basis = this.selectionKey();
		if (basis !== this.selectionBasis || this.selectionProject !== this.workspace.documents.project) {
			this.selectionBasis = basis;
			this.selectionProject = this.workspace.documents.project;
			this.extraSelection = [];
			const last = this.workspaceSelection().at(-1);
			this.selectionAnchor = last && itemKey(last);
		}
		if (this.extraSelection.length) this.extraSelection = this.extraSelection.filter(item => this.targetCurrentName(item) !== undefined);
	}

	/** Every selected browser item, the one chosen last at the end. */
	selectedItems(): ProjectItem[] {
		this.reconcileSelection();
		const items = [...this.extraSelection];
		for (const item of this.workspaceSelection()) if (!items.some(other => sameItem(other, item))) items.push(item);
		return items;
	}

	/** A body is marked when it is selected, or when the active tool picked it. */
	private bodyHighlighted(id: number): boolean {
		const combine = this.workspace.combine.selection;
		const target = this.workspace.tool === 'shell' ? this.workspace.shellToolController.shellTarget : combine?.target;
		return id === target || (combine?.tools.includes(id) ?? false)
			|| (this.workspace.tool === 'scale' && Boolean(this.workspace.scaleToolController.scaleEdit?.bodies.includes(id)))
			|| (this.workspace.tool === 'align' && Boolean(this.workspace.alignToolController.alignEdit?.bodies.includes(id)))
			|| this.workspace.sheetTools.hasBody(id) || this.workspace.trimTool.hasBody(id)
			|| this.workspace.boundaryFill.hasBody(id) || this.workspace.crossSlots.bodies.includes(id)
			|| this.workspace.splitBodyToolController.selection().some(pick => pick.body === id)
			|| (this.workspace.removeToolController.removeEdit?.selection ?? this.workspace.sceneSelection).some(pick => pick.body === id);
	}

	private itemSelected(item: ProjectItem): boolean {
		if (this.extraSelection.some(other => sameItem(other, item))) return true;
		return item.kind === 'body' ? this.bodyHighlighted(item.id) : this.targetSelected(item);
	}

	/**
	 * A click selects the item alone. In the Select tool, Ctrl or Cmd adds or removes it and Shift
	 * takes the run of items from the last one clicked, within its section; other tools pick it.
	 */
	private clickItem(target: ProjectItem, event: MouseEvent): void {
		const toggle = event.ctrlKey || event.metaKey;
		const range = event.shiftKey;
		if (this.workspace.tool !== 'select' || (!toggle && !range)) {
			this.extraSelection = [];
			this.selectionAnchor = itemKey(target);
			this.workspace.selectTreeTarget(target);
			this.syncSelectionMarks();
			return;
		}
		this.selectWith(target, { toggle, range });
	}

	private selectWith(target: ProjectItem, modifiers: SelectModifiers): void {
		const next = selectInBrowser({ keys: this.selectedItems().map(itemKey), anchor: this.selectionAnchor }, itemKey(target), modifiers, this.treeNodes(), this.collapsed);
		this.selectionAnchor = next.anchor;
		this.applySelection(next.keys.flatMap(key => itemFromKey(key) ?? []), target);
	}

	/**
	 * Make a browser selection the workspace's: bodies go to the viewport selection, which holds
	 * several; with no body, the item clicked last becomes the selected sketch, construction item
	 * or section. What the workspace cannot hold stays selected in the browser alone.
	 */
	private applySelection(items: readonly ProjectItem[], clicked: ProjectItem): void {
		const bodies = items.filter(item => item.kind === 'body');
		const others = items.filter(item => item.kind !== 'body');
		this.applyingSelection = true;
		try {
			if (bodies.length) {
				this.extraSelection = others;
				this.workspace.selectScenePicks(bodies.map(item => ({ body: item.id })));
			} else if (others.length) {
				const lead = others.find(item => sameItem(item, clicked)) ?? others.at(-1)!;
				this.extraSelection = others.filter(item => !sameItem(item, lead));
				const current = this.workspaceSelection();
				if (current.length !== 1 || !sameItem(current[0], lead)) this.workspace.selectTreeTarget(lead);
			} else {
				this.extraSelection = [];
				this.workspace.currentId = undefined;
				this.workspace.selectScenePicks([]);
			}
		} finally {
			this.applyingSelection = false;
		}
		this.selectionBasis = this.selectionKey();
		this.selectionProject = this.workspace.documents.project;
		this.syncSelectionMarks();
	}

	private syncSelectionMarks(): void {
		this.reconcileSelection();
		const rule = this.sheetRuleTree.querySelector<HTMLButtonElement>('#sheet-rule-item');
		const editingRule = this.workspace.tool === 'sheetRule';
		rule?.closest('.tree-item')?.classList.toggle('selected', editingRule);
		rule?.setAttribute('aria-selected', String(editingRule));
		for (const main of Array.from(this.modelTree.querySelectorAll<HTMLButtonElement>('.tree-item-button'))) {
			const item = this.treeTargetFromElement(main);
			if (!item) continue;
			const selected = this.itemSelected(item);
			main.closest('.tree-item')?.classList.toggle('selected', selected);
			main.setAttribute('aria-selected', String(selected));
		}
		// A group is marked when all it shows is selected.
		for (const main of Array.from(this.modelTree.querySelectorAll<HTMLButtonElement>('[data-group]'))) {
			const members = this.groupMembers(main);
			const selected = members.length > 0 && members.every(item => this.itemSelected(item));
			main.closest('.tree-item')?.classList.toggle('selected', selected);
			main.setAttribute('aria-selected', String(selected));
		}
		this.syncTabStops();
	}

	private navigation(includeFolders: boolean): HTMLButtonElement[] {
		return this.tree.navigation(includeFolders);
	}

	private syncTabStops(): void {
		this.tree.syncTabStops();
	}

	private folderParts(key: string) {
		return this.tree.folderParts(key);
	}

	private setFolderExpanded(key: string, expanded: boolean): void {
		this.tree.setExpanded(key, expanded);
	}

	private syncFolders(): void {
		this.tree.sync();
	}

	/**
	 * Show a part's folders as the user left them while the document is open; they are not saved.
	 * A new document starts every part with sections open and groups closed.
	 */
	showPartFolders(part: number, newDocument: boolean): void {
		if (newDocument) this.partFolders.clear();
		else if (this.folderPart !== undefined) this.partFolders.set(this.folderPart, [...this.tree.toggled]);
		this.folderPart = part;
		this.tree.restore(this.partFolders.get(part));
	}

	private revealItem(item: RenameTarget): void {
		const key = item.kind === 'group' ? groupKey(item.id) : itemKey(item);
		for (const folderKey of ancestorKeys(this.treeNodes(), key)) this.setFolderExpanded(folderKey, true);
	}

	private itemHidden(item: ProjectItem): boolean | undefined {
		const group = this.treeVisibilityGroups[item.kind];
		return group ? this.workspace.visibility[group].hidden.has(item.id) : undefined;
	}

	private setItemsHidden(items: readonly ProjectItem[], hidden: boolean): void {
		for (const item of items) {
			const group = this.treeVisibilityGroups[item.kind];
			if (!group) continue;
			const layer = this.workspace.visibility[group];
			if (hidden) layer.hidden.add(item.id);
			else layer.hidden.delete(item.id);
			if (group === 'sketches') this.workspace.sketchVisibilityOverrides.add(item.id);
		}
		this.workspace.updateVisibility();
	}

	/**
	 * Whether every selected item that has an eye is hidden, or undefined when none of the selected
	 * items can be hidden. Edit ▸ Hide/Show and H use it.
	 */
	selectionHidden(): boolean | undefined {
		const states = this.selectedItems().map(item => this.itemHidden(item)).filter((state): state is boolean => state !== undefined);
		return states.length ? states.every(Boolean) : undefined;
	}

	/** Hides the selected items, or shows them when all are hidden. False when none can be hidden. */
	toggleSelectionHidden(): boolean {
		const hidden = this.selectionHidden();
		if (hidden === undefined || this.workspace.documents.isOpening) return false;
		this.setItemsHidden(this.selectedItems(), !hidden);
		return true;
	}

	/** The items an action on `target` works on: the whole selection when it holds the target. */
	private actionItems(target: ProjectItem): ProjectItem[] {
		const selected = this.selectedItems();
		return selected.length > 1 && selected.some(item => sameItem(item, target)) ? selected : [target];
	}

	refreshBodyLabels(_bodyId?: number): void {
		if (this.workspace.tool === 'extrude') {
			const target = this.workspace.extrusion.extrusionTarget.value ? Number(this.workspace.extrusion.extrusionTarget.value) : this.workspace.extrusion.currentExtrusion()?.target;
			this.workspace.extrusion.setExtrusionTargets(this.workspace.extrusion.extrusionTargets(), target);
		}
		if (this.workspace.tool === 'revolve') {
			this.workspace.revolution.setRevolveTargets(this.workspace.revolution.revolveTarget.value ? Number(this.workspace.revolution.revolveTarget.value) : undefined);
		}
		if (this.workspace.tool === 'mirror') this.workspace.mirrorToolController.syncMirror();
		if (this.workspace.tool === 'splitBody') this.workspace.splitBodyToolController.syncSplitBody();
		if (this.workspace.tool === 'trim') this.workspace.trimTool.sync();
		if (this.workspace.tool === 'boundaryFill') this.workspace.boundaryFill.sync();
		if (this.workspace.tool === 'scale') this.workspace.scaleToolController.syncScale();
		if (this.workspace.tool === 'align') this.workspace.alignToolController.syncAlign();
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
		if (commit) {
			if (session.target.kind === 'group') this.renameGroup(session.target.id, session.input.value);
			else this.workspace.applyRename(session.target, session.input.value);
		}
		const label = this.targetCurrentName(session.target);
		if (session.itemEl.isConnected && label !== undefined) {
			session.renameRow.remove();
			session.itemEl.classList.remove('is-renaming');
			const nameEl = session.mainBtn.querySelector<HTMLElement>('.tree-name');
			if (nameEl) nameEl.textContent = label;
			session.mainBtn.hidden = false;
			const group = session.target.kind === 'group' ? undefined : this.treeVisibilityGroups[session.target.kind];
			if (group) {
				const eye = document.getElementById(`${group}-visibility-${session.target.id}`) as HTMLButtonElement | null;
				if (eye) this.setEye(eye, label, !this.workspace.visibility[group].hidden.has(session.target.id));
			}
		}
		if (restoreFocus) {
			this.findTargetButton(session.target)?.focus({ preventScroll: true });
		}
	}

	private treeTargetFromElement(el: Element | null): ProjectItem | undefined {
		const row = el?.closest('.mircad-tree-row');
		if (!row) return undefined;
		const referenceEl = row.querySelector<HTMLElement>('[data-reference]');
		if (referenceEl) return { kind: 'reference', id: Number(referenceEl.dataset.reference) };
		const sectionEl = row.querySelector<HTMLElement>('[data-section]');
		if (sectionEl) return { kind: 'section', id: Number(sectionEl.dataset.section) };
		const constructionEl = row.querySelector<HTMLElement>('[data-construction]');
		if (constructionEl) return { kind: 'construction', id: Number(constructionEl.dataset.construction) };
		const bodyEl = row.querySelector<HTMLElement>('[data-body]');
		if (bodyEl) return { kind: 'body', id: Number(bodyEl.dataset.body) };
		const sketchEl = row.querySelector<HTMLElement>('[data-sketch]');
		if (sketchEl) return { kind: 'sketch', id: Number(sketchEl.dataset.sketch) };
		return undefined;
	}

	private selectedTreeTarget(): ProjectItem | undefined {
		if (this.workspace.references.selectedReferenceId !== undefined) return { kind: 'reference', id: this.workspace.references.selectedReferenceId };
		if (this.workspace.sections.selectedSectionId !== undefined) return { kind: 'section', id: this.workspace.sections.selectedSectionId };
		if (this.workspace.construction.selectedConstructionId !== undefined) return { kind: 'construction', id: this.workspace.construction.selectedConstructionId };
		const body = this.workspace.selectedBody();
		if (body) return { kind: 'body', id: body.id };
		const sketchId = this.workspace.selectedSketch();
		if (sketchId !== undefined) return { kind: 'sketch', id: sketchId };
		return undefined;
	}

	private resolveRenameTarget(): RenameTarget | undefined {
		const groupButton = document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('[data-group]') : null;
		if (groupButton) return { kind: 'group', id: Number(groupButton.dataset.group) };
		const activeTarget = document.activeElement instanceof Element ? this.treeTargetFromElement(document.activeElement) : undefined;
		return activeTarget ?? this.selectedTreeTarget();
	}

	/** Ask to delete one item or several, with whatever depends on them. */
	requestDeletion(targets: ProjectItem | readonly ProjectItem[]): boolean {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model' || this.workspace.confirmDialog.open) return false;
		const named = ('kind' in targets ? [targets] : targets).flatMap(target => {
			const name = this.targetCurrentName(target);
			return name === undefined ? [] : [{ target, name }];
		});
		const project = this.workspace.documents.project;
		const deletion = mergeDeletionPlans(named.map(({ target }) => planDeletion(project, target, this.workspace.modelBuild.splitBodiesByFeature)));
		if (!named.length || !deletion) return false;
		const chosen = (kind: ProjectItem['kind'], id: number) => named.some(({ target }) => target.kind === kind && target.id === id);

		const dependents = [
			...(project.sections ?? []).flatMap(entry => deletion.sections.has(entry.id) && !chosen('section', entry.id)
				? [`Section “${entry.name}”`] : []),
			...project.construction.flatMap(entry => deletion.construction.has(entry.id) && !chosen('construction', entry.id)
				? [`Construction “${entry.name}”`] : []),
			...this.workspace.modelBuild.bodies.flatMap(({ id }) => deletion.bodies.has(id) && !chosen('body', id)
				? [`Body “${this.workspace.bodyName(id)}”`] : []),
			...project.sketches.flatMap(({ id, name }) => deletion.sketches.has(id) && !chosen('sketch', id)
				? [`Sketch “${name}”`] : []),
			...project.features.flatMap((feature, index) => deletion.features.has(feature.id) && !chosen('feature', feature.id)
				? [`Feature “${this.workspace.featureName(feature, index)}”`] : []),
		];

		const one = named.length === 1 ? named[0] : undefined;
		const noun = selectionNoun(named.map(({ target }) => target)).toLowerCase();
		const quoted = named.map(({ name }) => `“${name}”`);
		const listed = quoted.length <= 4 ? `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`
			: `${quoted.slice(0, 3).join(', ')} and ${quoted.length - 3} more`;
		void this.workspace.confirmDialog.ask({
			title: one ? `Delete ${one.target.kind}?` : `Delete ${noun}?`,
			message: one ? `“${one.name}” will be removed from the model.` : `${listed} will be removed from the model.`,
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
			if (choice === 'delete' && !this.workspace.documents.isOpening && this.workspace.documents.project === project) {
				this.workspace.deleteProjectItems(deletion, one?.name ?? noun);
			}
		});
		return true;
	}

	/** Space shows or hides the item, or every selected item when it is one of them. */
	private toggleTreeTargetVisibility(target: ProjectItem): boolean {
		const items = this.actionItems(target);
		if (items.length > 1) {
			this.setItemsHidden(items, items.some(item => this.itemHidden(item) === false));
			return true;
		}
		const group = this.treeVisibilityGroups[target.kind];
		if (!group) return false;
		this.toggleVisibilityItem(group, target.id);
		return true;
	}

	/** With `drawing`, a sketch that Nest made opens in the sketch editor. */
	private editTreeTarget(target: ProjectItem, drawing = false): boolean {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return false;
		if (target.kind === 'section') {
			const entry = this.workspace.sections.sectionEntry(target.id);
			if (!entry) return false;
			this.workspace.sections.editSection(entry);
			return true;
		}
		if (target.kind === 'reference') {
			this.workspace.references.begin('move', target.id);
			return true;
		}
		if (target.kind === 'construction') {
			const entry = this.workspace.construction.constructionEntry(target.id);
			if (!entry) return false;
			this.workspace.construction.beginConstruction(constructionModes[entry.mode].kind, entry);
			return true;
		}
		if (target.kind === 'sketch') {
			if (this.workspace.timeline.isItemRolledBackByMarker(target.id)) {
				this.workspace.show('Roll the timeline marker past this sketch to edit it.');
				return false;
			}
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === target.id);
			if (!sketch || sketch.snapshot === undefined) return false;
			this.workspace.timeline.stopPlayback();
			// It cannot be drawn on without its face: choose one first.
			if (this.workspace.modelBuild.sketchesWithoutFace.has(sketch.id)) {
				this.workspace.beginNewSketch(sketch);
				return true;
			}
			if (sketch.nest && !drawing) {
				this.workspace.nests.begin(sketch);
				return true;
			}
			if (this.workspace.selectedSketch() !== sketch.id) this.workspace.chooseSketch(sketch.id, 'all');
			this.workspace.sketchSession.editSelected();
			return true;
		}
		return false;
	}

	/**
	 * Arrow keys, Home and End move through the shown rows and select the row they reach; within
	 * the tree they stop on folders too. With Shift they extend the selection within a section.
	 */
	private moveTreeSelection(direction: 'up' | 'down' | 'first' | 'last', extend = false): boolean {
		if (this.workspace.documents.isOpening || this.activeRename) return false;
		const active = document.activeElement instanceof Element && this.modelTree.contains(document.activeElement) ? document.activeElement : null;
		if (extend && (!active || this.workspace.tool !== 'select')) return false;
		const activeButton = active?.closest('.mircad-tree-row')?.querySelector<HTMLButtonElement>('.tree-item-button')
			?? active?.closest<HTMLButtonElement>('.tree-folder') ?? null;
		// A range stays within the section it starts in.
		const section = extend ? activeButton?.closest('.tree-group') : undefined;
		const items = this.navigation(Boolean(active) && !extend)
			.filter(control => !section || (section.contains(control) && control.dataset.folderKey === undefined));
		if (!items.length) return false;
		const currentIndex = activeButton
			? items.indexOf(activeButton)
			: items.findIndex(control => control.closest('.tree-item')?.classList.contains('selected'));
		let nextIndex: number;
		if (direction === 'first') nextIndex = 0;
		else if (direction === 'last') nextIndex = items.length - 1;
		else if (currentIndex < 0) nextIndex = direction === 'down' ? 0 : items.length - 1;
		else nextIndex = Math.max(0, Math.min(items.length - 1, currentIndex + (direction === 'down' ? 1 : -1)));
		const nextButton = items[nextIndex];
		const nextTarget = this.treeTargetFromElement(nextButton);
		const nextId = nextButton.id;
		if (extend) {
			const from = activeButton && this.treeTargetFromElement(activeButton);
			const anchor = this.selectionAnchor ?? (from && itemKey(from));
			if (!nextTarget || !anchor || !rangeKeys(this.treeNodes(), this.collapsed, anchor, itemKey(nextTarget))) return true;
			this.selectionAnchor = anchor;
			nextButton.focus({ preventScroll: true });
			this.selectWith(nextTarget, { range: true });
		} else if (nextTarget) {
			const selected = this.selectedItems();
			const alreadySelected = this.workspace.tool === 'select'
				? selected.length === 1 && sameItem(selected[0], nextTarget)
				: this.targetSelected(nextTarget);
			nextButton.focus({ preventScroll: true });
			this.extraSelection = [];
			this.selectionAnchor = itemKey(nextTarget);
			if (!alreadySelected && this.workspace.tool !== 'combine') this.workspace.selectTreeTarget(nextTarget);
			this.syncSelectionMarks();
		} else {
			// A folder, or an origin row that Align picks on click.
			nextButton.focus({ preventScroll: true });
		}
		const liveButton = document.getElementById(nextId);
		if (liveButton) {
			liveButton.focus({ preventScroll: true });
			(liveButton.closest('.mircad-tree-row') ?? liveButton).scrollIntoView({ block: 'nearest' });
		}
		return true;
	}

	/** The project's group a group row shows. */
	private groupEntry(id: number): ItemGroup | undefined {
		return this.workspace.documents.project.groups?.find(group => group.id === id);
	}

	/** The items a group row holds, as the browser shows them. */
	private groupMembers(button: HTMLElement): ProjectItem[] {
		const list = this.folderParts(button.dataset.folderKey!)?.list;
		return list ? Array.from(list.querySelectorAll<HTMLButtonElement>('.tree-item-button'))
			.flatMap(main => this.treeTargetFromElement(main) ?? []) : [];
	}

	/**
	 * A click on a group selects what it holds; Ctrl or Cmd adds it, or removes it when all is
	 * selected. A double click renames the group.
	 */
	private clickGroup(button: HTMLButtonElement, event: MouseEvent): void {
		if (event.target instanceof Element && event.target.closest('.tree-chevron')) {
			const key = button.dataset.folderKey!;
			this.setFolderExpanded(key, this.collapsed.has(key));
			return;
		}
		// The first click draws the rows again, so a double click is read from the second click's count.
		if (event.detail === 2 && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
			this.startInlineRename({ kind: 'group', id: Number(button.dataset.group) });
			return;
		}
		const members = this.groupMembers(button);
		if (this.workspace.tool !== 'select' || !members.length) return;
		const next = selectGroupInBrowser({ keys: this.selectedItems().map(itemKey), anchor: this.selectionAnchor }, members.map(itemKey), event.ctrlKey || event.metaKey);
		this.selectionAnchor = next.anchor;
		this.applySelection(next.keys.flatMap(key => itemFromKey(key) ?? []), members.at(-1)!);
	}

	/** Group the selected bodies in a new folder. */
	private groupSelection(items: readonly ProjectItem[]): void {
		const project = this.workspace.documents.project;
		if (this.workspace.documents.isOpening || !items.length || items.some(item => item.kind !== items[0].kind)) return;
		const before = this.workspace.checkpoint();
		const id = nextGroupId(project.groups);
		project.groups = groupItems(project.groups, items[0].kind as ItemGroup['kind'], items.map(item => item.id), `Group ${id}`);
		this.workspace.history.record(before);
		this.workspace.updateHistoryButtons();
		this.updateTree(true);
	}

	/** Rename a group, as typed in its row; an empty name keeps the old one. */
	private renameGroup(id: number, rawName: string): void {
		const group = this.groupEntry(id);
		const name = rawName.trim().slice(0, groupNameLimit).trimEnd();
		if (this.workspace.documents.isOpening || !group || !name || name === group.name) return;
		const before = this.workspace.checkpoint();
		group.name = name;
		this.workspace.history.record(before);
		this.workspace.updateHistoryButtons();
		this.updateTree(true);
	}

	private ungroup(id: number): void {
		const project = this.workspace.documents.project;
		if (this.workspace.documents.isOpening || !this.groupEntry(id)) return;
		const before = this.workspace.checkpoint();
		const groups = project.groups!.filter(group => group.id !== id);
		if (groups.length) project.groups = groups;
		else delete project.groups;
		this.tree.toggled.delete(groupKey(id));
		this.workspace.history.record(before);
		this.workspace.updateHistoryButtons();
		this.updateTree(true);
	}

	private openGroupMenu(button: HTMLButtonElement, x: number, y: number, focusFirst = false): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model' || this.workspace.confirmDialog.open || this.workspace.modalOpen()) return;
		const group = this.groupEntry(Number(button.dataset.group));
		const members = this.groupMembers(button);
		if (!group || !members.length) return;
		this.finishInlineRename(true, false);
		this.workspace.treeContextMenu.open({
			x,
			y,
			items: selectionMenu(members, this.menuHost(), {
				ungroup: () => this.ungroup(group.id),
				rename: () => this.startInlineRename({ kind: 'group', id: group.id }),
			}),
			label: `${group.name} actions`,
			anchorEl: button,
			highlightEl: button.closest<HTMLElement>('.mircad-tree-row'),
			focusFirst,
		});
	}

	private menuHost() {
		return {
			hidden: (item: ProjectItem) => this.itemHidden(item),
			setHidden: (items: readonly ProjectItem[], hidden: boolean) => this.setItemsHidden(items, hidden),
			canCopyBodies: (ids: readonly number[]) => this.workspace.bodyPartCommands.canCopy(ids),
			copyBodiesToNewParts: (ids: readonly number[], move: boolean) => void this.workspace.bodyPartCommands.copyToNewParts(ids, move),
			deleteItems: (items: readonly ProjectItem[]) => { this.requestDeletion(items); },
		};
	}

	/** A group's row, with its eye, and the rows of what it holds below it. */
	private groupElement(node: BrowserFolder, row: (item: ProjectItem, level: number) => HTMLElement): HTMLElement {
		const id = Number(node.key.slice(node.key.indexOf(':') + 1));
		const group = this.groupEntry(id);
		const members = node.children.flatMap(child => child.type === 'item' ? [child.item] : []);
		const wrapper = document.createElement('div');
		wrapper.className = 'tree-subgroup';
		wrapper.setAttribute('role', 'none');
		const name = group?.name ?? 'Group';
		const { item, main } = this.treeItem(name, 'folder', false, String(members.length));
		const chevron = document.createElement('span');
		chevron.className = 'tree-chevron';
		chevron.setAttribute('aria-hidden', 'true');
		chevron.innerHTML = mircadIcons.chevronDown;
		main.querySelector('.tree-item-info')?.prepend(chevron);
		main.id = `group-item-${id}`;
		main.title = name;
		main.dataset.group = String(id);
		main.dataset.folderKey = node.key;
		main.setAttribute('aria-owns', `group-${id}-items`);
		main.onclick = event => this.clickGroup(main, event);

		const rowEl = document.createElement('div');
		rowEl.className = 'mircad-tree-row';
		rowEl.setAttribute('role', 'none');
		const shown = members.filter(member => this.itemHidden(member) === false);
		const layerOn = members.every(member => {
			const kind = this.treeVisibilityGroups[member.kind];
			return !kind || this.workspace.visibility[kind].group;
		});
		rowEl.toggleAttribute('data-hidden', !layerOn || !shown.length);
		const eye = document.createElement('button');
		eye.type = 'button';
		eye.className = 'tree-eye';
		eye.tabIndex = -1;
		eye.id = `group-visibility-${id}`;
		this.setEye(eye, name, shown.length > 0);
		eye.onclick = () => this.setItemsHidden(members, shown.length > 0);
		rowEl.append(item, eye);
		const list = document.createElement('div');
		list.className = 'tree-list tree-sublist';
		list.id = `group-${id}-items`;
		list.setAttribute('role', 'group');
		list.setAttribute('aria-labelledby', main.id);
		list.dataset.folderList = node.key;
		list.append(...members.map(member => row(member, 3)));
		wrapper.append(rowEl, list);
		return wrapper;
	}

	private openTreeContextMenu(
		target: ProjectItem,
		x: number,
		y: number,
		options?: { anchorEl?: HTMLElement | null; highlightEl?: HTMLElement | null; focusFirst?: boolean },
	): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model' || this.workspace.confirmDialog.open || this.workspace.modalOpen()) return;
		this.finishInlineRename(true, false);
		this.workspace.timelineBar.finishRename(true, false);
		const name = this.targetCurrentName(target);
		if (name === undefined) return;
		const selection = this.actionItems(target);
		if (selection.length > 1) {
			const anchorEl = options?.anchorEl ?? this.findTargetButton(target);
			this.workspace.treeContextMenu.open({
				x,
				y,
				items: selectionMenu(selection, this.menuHost(), {
					group: selection.every(item => item.kind === 'body') || selection.every(item => item.kind === 'reference') ? () => this.groupSelection(selection) : undefined,
				}),
				label: `${selectionNoun(selection)} actions`,
				anchorEl,
				highlightEl: options?.highlightEl ?? anchorEl?.closest<HTMLElement>('.mircad-tree-row') ?? null,
				focusFirst: options?.focusFirst,
			});
			return;
		}
		const items: ContextMenuEntry[] = [];
		if (target.kind === 'sketch') {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === target.id);
			if (!sketch) return;
			const rolledBack = this.workspace.timeline.isItemRolledBackByMarker(sketch.id);
			items.push(
				{
					kind: 'action',
					id: 'edit',
					label: 'Edit',
					icon: mircadIcons.edit,
					shortcut: 'Enter',
					blocked: rolledBack ? 'Roll timeline marker past this sketch to edit' : sketch.snapshot === undefined && 'Wait until the sketch is loaded.',
					onSelect: () => this.editTreeTarget(target),
				},
				...sketch.nest ? [{
					kind: 'action' as const,
					id: 'edit-sketch',
					label: 'Edit Sketch',
					icon: mircadIcons.sketch,
					blocked: rolledBack ? 'Roll timeline marker past this sketch to edit' : sketch.snapshot === undefined && 'Wait until the sketch is loaded.',
					title: 'Draw on the sheet. Laying the parts out again replaces the drawing',
					onSelect: () => this.editTreeTarget(target, true),
				}] : [],
				{
					kind: 'action',
					id: 'change-sketch-plane',
					label: 'Change Sketch Plane',
					icon: mircadIcons.plane,
					blocked: rolledBack ? 'Roll timeline marker past this sketch to change its plane' : sketch.snapshot === undefined ? 'Wait until the sketch is loaded.' : !this.workspace.view && needsWebGL,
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
		} else if (target.kind === 'construction' || target.kind === 'section' || target.kind === 'reference') {
			const rolledBack = target.kind === 'construction' && this.workspace.timeline.isItemRolledBackByMarker(target.id);
			items.push(
				{
					kind: 'action',
					id: 'edit',
					label: target.kind === 'reference' ? 'Move' : 'Edit',
					icon: mircadIcons.edit,
					shortcut: 'Enter',
					blocked: rolledBack && 'Roll timeline marker past this construction item to edit',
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
			const gear = target.kind === 'feature' ? this.workspace.documents.project.features.find(feature => feature.id === target.id) : undefined;
			if (gear?.kind === 'primitive' && gear.shape.type === 'gear') {
				const rolledBack = this.workspace.timeline.isItemRolledBackByMarker(gear.id);
				const toothed = toothedFace(gear.shape);
				const face = { feature: gear.id, role: toothed ?? 'start' };
				items.push({
					kind: 'action',
					id: 'sketch-on-gear',
					label: 'Sketch on Gear Face',
					icon: mircadIcons.new,
					blocked: rolledBack ? 'Roll timeline marker past this gear to sketch on it' : gear.suppressed && 'Unsuppress this gear to sketch on it',
					title: `A sketch on the gear's ${face.role} face, with its outline projected`,
					onSelect: () => this.workspace.sketchOnFace(face),
				});
				items.push({
					kind: 'action',
					id: 'copy-gear-profile',
					label: 'Copy Gear Profile to Sketch',
					icon: mircadIcons.new,
					blocked: rolledBack ? 'Roll timeline marker past this gear to sketch on it' : gear.suppressed ? 'Unsuppress this gear to sketch on it' : !toothed && 'Flanges cover the teeth at both ends of this pulley',
					title: 'A sketch with a fixed copy of the gear\'s outline, which does not follow later changes to the gear',
					onSelect: () => this.workspace.sketchOnFace(face, true),
				});
			}
			const flat = target.kind === 'body' && this.workspace.modelBuild.bodies.some(body => body.id === target.id && body.flat);
			if (flat) {
				const { flatPatterns } = this.workspace;
				const blocked = flatPatterns.fileBlocked(target.id);
				const icons = { dxf: mircadIcons.flatPatternDxf, csv: mircadIcons.flatPatternTable, step: mircadIcons.export };
				const save = (kind: 'dxf' | 'csv' | 'step', label: string, title: string) => ({
					kind: 'action' as const, id: `save-flat-${kind}`, label, title, icon: icons[kind], blocked, onSelect: () => flatPatterns.saveBody(kind, target.id),
				});
				items.push(
					save('dxf', 'Export DXF', 'The outline and the bend lines, to cut the part from a sheet'),
					save('csv', 'Export Bend Table', 'The angles, radii and lengths of the bends as CSV'),
					save('step', 'Export STEP', 'The flat sheet alone. The export of the part leaves it out'),
					{ kind: 'separator' },
				);
			} else if (target.kind === 'body') {
				// A body in a multi-body selection copies the whole selection.
				const selected = this.workspace.sceneSelection.some(pick => pick.body === target.id);
				const ids = selected ? this.workspace.selectedBodyIds() : [target.id];
				const enabled = this.workspace.bodyPartCommands.canCopy(ids);
				const several = ids.length > 1;
				items.push(
					{
						kind: 'action',
						id: 'copy-to-new-part',
						label: several ? `Copy ${ids.length} Bodies to New Parts` : 'Copy to New Part',
						icon: mircadIcons.duplicate,
						blocked: !enabled && 'Available once the part is built and no operation is being edited',
						title: 'A new part that starts from a fixed copy of the body',
						onSelect: () => void this.workspace.bodyPartCommands.copyToNewParts(ids, false),
					},
					{
						kind: 'action',
						id: 'move-to-new-part',
						label: several ? `Move ${ids.length} Bodies to New Parts` : 'Move to New Part',
						icon: mircadIcons.body,
						blocked: !enabled && 'Available once the part is built and no operation is being edited',
						title: 'Copy the body into a new part and remove it from this one',
						onSelect: () => void this.workspace.bodyPartCommands.copyToNewParts(ids, true),
					},
					{ kind: 'separator' },
				);
			}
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
		if (targetEl && this.workspace.timelineBar.contains(targetEl)) return false;
		const inTreePane = Boolean(targetEl && this.workspace.sidebarTreePane.contains(targetEl));
		const onTreeRowButton = Boolean(targetEl?.closest('.tree-item-button'));
		const onTreeAuxButton = inTreePane && Boolean(targetEl?.closest('.tree-eye'));
		// A folder's own button opens and closes it with Enter and Space.
		const onFolder = inTreePane && Boolean(targetEl?.closest('.tree-folder'));
		const groupButton = inTreePane ? targetEl?.closest<HTMLButtonElement>('[data-group]') : null;
		if (groupButton && !event.repeat && this.handleGroupKey(event, groupButton)) {
			event.preventDefault();
			return true;
		}
		const onInteractiveOutside = !inTreePane && Boolean(targetEl?.closest('button, a, [role="separator"]'));

		if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
			if (onFolder) return false;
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
			if (onFolder || event.repeat || event.isComposing || (!inTreePane && (onInteractiveOutside || this.workspace.tool !== 'select'))) return false;
			const target = (inTreePane ? this.treeTargetFromElement(targetEl) : undefined) ?? this.selectedTreeTarget();
			if (!target || !this.requestDeletion(this.actionItems(target))) return false;
			event.preventDefault();
			return true;
		}

		if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
			if (!inTreePane && (onInteractiveOutside || this.workspace.tool !== 'select')) return false;
			const direction = event.key === 'ArrowDown' ? 'down'
				: event.key === 'ArrowUp' ? 'up'
				: event.key === 'Home' ? 'first' : 'last';
			if (this.moveTreeSelection(direction, event.shiftKey)) {
				event.preventDefault();
				return true;
			}
			return false;
		}

		if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && !event.shiftKey) {
			if (!inTreePane || !targetEl || onTreeAuxButton || !this.tree.moveAcrossLevels(event.key === 'ArrowRight' ? 'in' : 'out', targetEl)) return false;
			event.preventDefault();
			return true;
		}

		if (event.key === ' ' || event.code === 'Space') {
			if (onTreeAuxButton || onFolder) return false;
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
			if (onTreeAuxButton || onFolder) return false;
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
			if (target && (target.kind === 'sketch' || target.kind === 'construction' || target.kind === 'reference')) {
				event.preventDefault();
				if (!event.repeat) this.editTreeTarget(target);
				return true;
			}
			return false;
		}

		return false;
	}

	/**
	 * Keys on a group's row: Space shows or hides what it holds, Enter opens or closes it, Delete
	 * deletes its items and the context menu key opens its menu.
	 */
	private handleGroupKey(event: KeyboardEvent, button: HTMLButtonElement): boolean {
		const members = this.groupMembers(button);
		if (event.key === ' ' || event.code === 'Space') {
			if (members.length) this.setItemsHidden(members, members.some(item => this.itemHidden(item) === false));
			return true;
		}
		if (event.key === 'Enter') {
			const key = button.dataset.folderKey!;
			this.setFolderExpanded(key, this.collapsed.has(key));
			return true;
		}
		if (event.key === 'Delete' || event.key === 'Backspace') {
			if (members.length) this.requestDeletion(members);
			return true;
		}
		if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
			const rect = button.getBoundingClientRect();
			this.openGroupMenu(button, rect.left + Math.min(rect.width - 12, 24), rect.bottom + 4, true);
			return true;
		}
		return false;
	}

	startInlineRename(target: RenameTarget | undefined = this.resolveRenameTarget()): void {
		if (this.workspace.documents.isOpening || this.activeRename || !target) return;
		if (target.kind === 'feature') {
			this.workspace.timelineBar.startRename({ kind: 'feature', id: target.id });
			return;
		}
		this.workspace.treeContextMenu.close(false);
		this.workspace.timelineBar.finishRename(true, false);
		this.revealItem(target);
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
		field.maxLength = groupNameLimit;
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
			this.reconcileSelection();
			this.updateOriginTree();
			this.updateSheetRule();
			this.bodyTreeSection.hidden = !this.workspace.modelBuild.bodies.length;
			this.sketchTreeSection.hidden = !this.workspace.documents.project.sketches.length;
			this.setEye(this.bodyVisibility, 'bodies', this.workspace.visibility.bodies.group);
			this.setEye(this.sketchVisibility, 'sketches', this.workspace.visibility.sketches.group);
			const surfaces = new Set(this.workspace.modelBuild.bodies.flatMap(body => body.kind === 'surface' ? [body.id] : []));
			const flats = new Set(this.workspace.modelBuild.bodies.flatMap(body => body.flat ? [body.id] : []));
			const bodyRow = ({ id }: ProjectItem, level: number) => {
				const name = this.workspace.bodyName(id);
				const toolBody = this.workspace.combine.selection?.tools.includes(id) ?? false;
				const { item, main } = this.treeItem(name, surfaces.has(id) ? 'surface' : flats.has(id) ? 'flatPattern' : 'body', this.itemSelected({ kind: 'body', id }));
				if (toolBody) item.dataset.combineTool = this.workspace.combine.operation;
				main.id = `body-item-${id}`;
				main.dataset.body = String(id);
				main.setAttribute('aria-level', String(level));
				main.onclick = event => this.clickItem({ kind: 'body', id }, event);
				return this.visibleTreeRow(item, 'bodies', id, name);
			};
			const bodyNodes = (this.treeNodes()[0] as BrowserFolder).children;
			this.bodyTree.replaceChildren(...bodyNodes.map(node => node.type === 'item' ? bodyRow(node.item, 2) : this.groupElement(node, bodyRow)));
			const canReuseSketches = !rebuildFeatures && this.sketchTree.children.length === this.workspace.documents.project.sketches.length
				&& this.workspace.documents.project.sketches.every(sketch => this.sketchTree.querySelector(`[data-sketch="${sketch.id}"]`) !== null);
			if (canReuseSketches) {
				for (const sketch of this.workspace.documents.project.sketches) {
					const row = this.sketchTree.querySelector<HTMLElement>(`[data-sketch="${sketch.id}"]`)?.closest<HTMLElement>('.mircad-tree-row');
					row?.toggleAttribute('data-rolled-back', this.workspace.timeline.isItemRolledBackByMarker(sketch.id));
					// A build can change this alone.
					const note = row?.querySelector('.tree-meta');
					if (sketch.nest && note) note.textContent = this.sketchNote(sketch);
				}
			} else {
				this.sketchTree.replaceChildren(...this.workspace.documents.project.sketches.map(sketch => {
					const rolledBack = this.workspace.timeline.isItemRolledBackByMarker(sketch.id);
					const { item, main } = this.treeItem(sketch.name, sketch.nest ? 'nest' : 'sketch', this.itemSelected({ kind: 'sketch', id: sketch.id }), this.sketchNote(sketch));
					main.id = `sketch-item-${sketch.id}`;
					main.dataset.sketch = String(sketch.id);
					main.onclick = event => this.clickItem({ kind: 'sketch', id: sketch.id }, event);
					return this.visibleTreeRow(item, 'sketches', sketch.id, sketch.name, rolledBack);
				}));
			}
			const canReuseConstruction = !rebuildFeatures && this.constructionTree.children.length === this.workspace.documents.project.construction.length
				&& this.workspace.documents.project.construction.every(entry => this.constructionTree.querySelector(`[data-construction="${entry.id}"]`) !== null);
			if (canReuseConstruction) {
				this.constructionTreeSection.hidden = !this.workspace.documents.project.construction.length;
				this.setEye(this.constructionVisibility, 'construction', this.workspace.visibility.construction.group);
				for (const entry of this.workspace.documents.project.construction) {
					const row = this.constructionTree.querySelector<HTMLElement>(`[data-construction="${entry.id}"]`)?.closest<HTMLElement>('.mircad-tree-row');
					row?.toggleAttribute('data-rolled-back', this.workspace.timeline.isItemRolledBackByMarker(entry.id));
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
					if (row) {
						row.toggleAttribute('data-hidden', !this.workspace.visibility.sections.group || this.workspace.visibility.sections.hidden.has(entry.id));
						const eye = row.querySelector<HTMLButtonElement>('.tree-eye');
						if (eye) this.setEye(eye, entry.name, !this.workspace.visibility.sections.hidden.has(entry.id));
					}
				}
			} else {
				this.updateAnalysisTree();
			}
			this.updateReferenceTree(rebuildFeatures);
			this.syncFolders();
			this.syncSelectionMarks();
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
			} else if (focus && /^(group-item-|group-visibility-|bodies-visibility-|sketches-visibility-|construction-visibility-|sections-visibility-|body-item-|sketch-item-|construction-item-|section-item-|references-visibility-|reference-item-)/.test(focus)) {
				const target = document.getElementById(focus) as HTMLElement | null;
				if (target && !target.hidden) target.focus({ preventScroll: true });
			}
		} finally {
			this.updatingTree = false;
		}
	}
}
