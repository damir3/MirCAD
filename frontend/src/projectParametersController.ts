import { ParametersDialog } from './parametersDialog';
import { controlExpression, resolvePartFeature } from './featureParameters';
import { parameterGraph, renameExpression, mapSketchExpressions, sketchParameterResults, type ProjectParameter } from './parameters';
import type { Region, SketchState } from './sketchProtocol';
import { resolveSectionValues } from './section';
import { constructionExpressionError, constructionExpressions, currentConstruction, renamedConstruction } from './construction';
import { featurePointInputs, resolvedRegions } from './project';
import { followsSheetRule } from './sheetRule';
import { dependentSketches, needsProjection } from './sketchReferences';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'confirmDialog' | 'construction' | 'currentSketch' | 'documents' | 'history' | 'modelBuild' | 'nextRequest'
	| 'profiles' | 'show' | 'sketchEditor' | 'sketchFeatureIndex' | 'sketchSession' | 'treeContextMenu'
	| 'updateDraftProjection' | 'updateInspector'
>;

interface ParameterEdit {
	parameters: ProjectParameter[];
	values: Map<string, number>;
	renames: Map<string, string>;
}

type SolvedSketch = { id: number; state: SketchState };

export class ProjectParametersController {
	private parameterSolve: { request: number; resolve: (sketches: SolvedSketch[]) => void; reject: (error: Error) => void } | undefined;

	constructor(private readonly workspace: Workspace) {}

	private readonly dialog = new ParametersDialog((parameters, renames) => this.applyProjectParameters(parameters, renames));

	get isOpen(): boolean { return this.dialog.open; }

	receiveSolved(request: number, sketches: SolvedSketch[]): boolean {
		if (this.parameterSolve?.request !== request) return false;
		this.parameterSolve.resolve(sketches);
		this.parameterSolve = undefined;
		return true;
	}

	receiveError(request: number, message: string): boolean {
		if (this.parameterSolve?.request !== request) return false;
		this.parameterSolve.reject(new Error(message));
		this.parameterSolve = undefined;
		return true;
	}

	showParameters(): void {
		this.workspace.treeContextMenu.close(false);
		if (this.workspace.sketchSession.isReady && !this.workspace.documents.isOpening && !this.workspace.confirmDialog.open) this.dialog.show(this.workspace.documents.project.parameters);
	}

	private async applyProjectParameters(parameters: ProjectParameter[], renames: Map<string, string>): Promise<void> {
		if (this.workspace.documents.isOpening || (JSON.stringify(this.workspace.documents.project.parameters) === JSON.stringify(parameters) && !renames.size)) return;
		const values = parameterGraph(parameters).values;
		const sketches = this.workspace.documents.project.sketches.flatMap(({ id, snapshot }) => {
			if (snapshot === undefined) return [];
			const renamed = mapSketchExpressions(snapshot, expression => renameExpression(expression, renames));
			if (renamed === snapshot
				&& JSON.stringify(sketchParameterResults(snapshot, this.workspace.documents.parameterValues)) === JSON.stringify(sketchParameterResults(renamed, values))) return [];
			return [{ id, snapshot: renamed }];
		});
		const solved = sketches.length ? await new Promise<SolvedSketch[]>((resolve, reject) => {
			const request = this.workspace.nextRequest();
			this.parameterSolve = { request, resolve, reject };
			this.workspace.sketchEditor.send({ type: 'mircad:resolve', request, sketches, parameters: values });
		}) : [];
		this.commitProjectParameters({ parameters, values, renames }, solved);
	}

	private commitProjectParameters({ parameters, values, renames }: ParameterEdit, solved: SolvedSketch[]): void {
		const activeSketch = this.workspace.sketchSession.phase === 'sketch' ? this.workspace.currentSketch() : undefined;
		if (activeSketch) this.workspace.sketchSession.finishEdit();
		const before = this.workspace.checkpoint();
		const { sketches } = this.workspace.documents.project;
		let needsRebuild = solved.some(({ id }) => [id, ...dependentSketches(sketches, id).map(sketch => sketch.id)]
			.some(used => this.workspace.sketchFeatureIndex(used) >= 0));
		const { sheetRule } = this.workspace.documents.project;
		const ruleBefore = { sheetRule: structuredClone(sheetRule) };
		if (sheetRule?.expressions) {
			sheetRule.expressions = Object.fromEntries(Object.entries(sheetRule.expressions)
				.map(([field, expression]) => [field, renameExpression(expression, renames)]));
		}
		for (const feature of this.workspace.documents.project.features) {
			if (!feature.expressions && !(sheetRule?.expressions && followsSheetRule(feature))) continue;
			const previous = resolvePartFeature(ruleBefore, feature, this.workspace.documents.parameterValues);
			if (feature.expressions) {
				feature.expressions = Object.fromEntries(Object.entries(feature.expressions)
					.map(([field, expression]) => [field, renameExpression(expression, renames)]));
			}
			const next = resolvePartFeature({ sheetRule }, feature, values);
			const key = (result: typeof next) => JSON.stringify([result.error, { ...result.feature, expressions: undefined }]);
			if (!feature.suppressed && key(previous) !== key(next)) needsRebuild = true;
		}
		for (const section of this.workspace.documents.project.sections ?? []) {
			if (!section.expressions) continue;
			section.expressions = Object.fromEntries(Object.entries(section.expressions)
				.map(([field, expression]) => [field, renameExpression(expression, renames)]));
			const resolved = resolveSectionValues(section, values);
			if (!resolved.error) {
				section.distance = resolved.distance;
				section.angle1 = resolved.angle1;
				section.angle2 = resolved.angle2;
			}
		}
		const { construction } = this.workspace.documents.project;
		const moved = new Set<number>();
		for (const [index, item] of construction.entries()) {
			if (!constructionExpressions(item).length) continue;
			const [next] = currentConstruction([renamedConstruction(item, renames)], values);
			const key = (entry: typeof item, parameters: ReadonlyMap<string, number>) => {
				const { inputs, values: numbers } = currentConstruction([entry], parameters)[0];
				return JSON.stringify([constructionExpressionError(entry, parameters), numbers, inputs.map(input => ({ ...input, expressions: undefined }))]);
			};
			if (key(item, this.workspace.documents.parameterValues) !== key(next, values)) moved.add(item.id);
			construction[index] = next;
		}
		if (moved.size && this.workspace.documents.project.features.some(feature => !feature.suppressed
			&& featurePointInputs(this.workspace.documents.project, feature).some(input => input.kind === 'construction' && moved.has(input.id)))) needsRebuild = true;
		this.workspace.construction.changeParameters(renames, values);
		if (renames.size) {
			for (const field of Array.from(document.querySelectorAll<HTMLInputElement>('form input[data-numeric-step]'))) {
				const expression = controlExpression(field);
				if (expression) field.value = renameExpression(expression, renames);
			}
		}
		for (const { id, state } of solved) {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === id);
			if (!sketch) continue;
			sketch.snapshot = needsProjection(sketch) ? mapSketchExpressions(sketch.snapshot, expression => renameExpression(expression, renames)) : state.snapshot;
			this.workspace.sketchSession.states.set(id, state);
			if (!needsProjection(sketch)) {
				const seen = new Set<Region>();
				this.workspace.profiles.profileSelection = this.workspace.profiles.profileSelection.flatMap(item => {
					if (item.kind !== 'profile' || item.sketchId !== id) return [item];
					// Each part of a text stands for the whole of it.
					const found = resolvedRegions(state, this.workspace.profiles.regionReference(item)).filter(region => !seen.has(region));
					for (const region of found) seen.add(region);
					return found.map(region => ({ ...item, region, regionIndex: state.regions.indexOf(region) }));
				});
			}
		}
		const valuesChanged = this.workspace.documents.parameterValues.size !== values.size
			|| [...this.workspace.documents.parameterValues].some(([name, value]) => values.get(name) !== value);
		this.workspace.documents.project.parameters = parameters;
		if (valuesChanged) this.workspace.documents.parameterValues = values;
		this.workspace.documents.renameParameters(renames);
		this.workspace.history.record(before);
		if (activeSketch) {
			this.workspace.sketchSession.resumeEdit(activeSketch, valuesChanged || solved.some(({ id }) => id === activeSketch.id));
		}
		this.workspace.show('Parameters updated.');
		this.workspace.updateInspector();
		if (needsRebuild) {
			this.workspace.modelBuild.track();
			if (activeSketch && needsProjection(activeSketch)) void this.workspace.modelBuild.whenPrepared.then(() => this.workspace.sketchSession.showProjection(activeSketch));
		} else {
			if (activeSketch && solved.length && needsProjection(activeSketch)) void this.workspace.sketchSession.showProjection(activeSketch, true);
			void this.workspace.updateDraftProjection();
		}

	}
}
