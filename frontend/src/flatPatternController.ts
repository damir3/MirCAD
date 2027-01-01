import { flatFileName, bendRows, bendTableCsv, flatSize } from './bendTable';
import { setBlocked, waitFor } from './blocked';
import { download } from './browserFiles';
import { cutPattern, dxfStarted } from './cutPath';
import { button, element, input } from './dom';
import { flatPatternDxf } from './flatDxf';
import { mircadIcons } from './icons';
import { faceIndex, flatPatternStep } from './modelInputs';
import { sameFace } from './modelProtocol';
import type { BodyPick, FacePick, FlatPattern, FlatPatternStep, ModelResult } from './modelProtocol';
import { errorMessage } from './parameters';
import type { Feature, FlatPatternFeature } from './project';
import { RuleField } from './ruleField';
import { ensureSheetRule, resolveSheetRule, validKFactor, withSheetRule } from './sheetRule';
import { missingSheetFace } from './sheetToolController';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'featureValueControls' | 'fieldNumber' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'nextRequest' | 'previewHold'
	| 'profileRequestSeq' | 'profileSelection' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection'
	| 'selectedEdges' | 'selectedFaceRefs' | 'selectedFeatureId' | 'show' | 'tool' | 'updateInspector' | 'view'
>;

const prompt = 'Select the flat face that stays as it is.';
const shown = (value: number, digits = 2) => String(Number(value.toFixed(digits)));

/** Flat Pattern: a bent sheet laid flat beside the model, to be cut out. */
export class FlatPatternController {
	readonly toolButton = button('flat-pattern-tool');
	readonly form = element<HTMLFormElement>('flat-pattern-settings');
	private readonly ok = button('flat-pattern-ok');
	private readonly status = element('flat-pattern-face-status');
	private readonly clear = button('flat-pattern-clear-face');
	private readonly kFactorField = input('flat-pattern-k-factor');
	private readonly kFactor = new RuleField(this.kFactorField, () => this.ruleKFactor(), () => {
		this.sync();
		this.workspace.featureValueControls.refresh();
	});
	private readonly offsets = [input('flat-pattern-offset-x'), input('flat-pattern-offset-y')] as const;
	private readonly result = element('flat-pattern-result');
	private readonly table = element<HTMLTableElement>('flat-pattern-bends');
	private readonly warnings = element('flat-pattern-warnings');
	private readonly files = { dxf: button('flat-pattern-dxf'), csv: button('flat-pattern-csv') };
	private editing = false;
	/** The saved operation being edited. */
	feature: FlatPatternFeature | undefined;
	private face: FacePick | undefined;
	private preview: { key: string; request: number; flat?: FlatPattern; failure?: string } | undefined;
	private inFlight = false;
	/** The pattern the table shows. */
	private listed: FlatPattern | undefined;
	/** Whether faces of the part are marked: those of the bend under the pointer, or those that stop the pattern. */
	private marking = false;

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => this.begin();
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => this.workspace.chooseSketch(this.workspace.currentId);
		this.clear.onclick = () => {
			this.face = undefined;
			this.workspace.updateInspector(false);
		};
		for (const field of [this.kFactorField, ...this.offsets]) field.oninput = () => this.sync();
		this.files.dxf.onclick = () => this.listed && this.save('dxf', this.listed);
		this.files.csv.onclick = () => this.listed && this.save('csv', this.listed);
		this.table.onpointerleave = () => this.markBend();
		this.form.onsubmit = event => {
			event.preventDefault();
			this.apply();
		};
	}

	private ruleKFactor(): number {
		const { project, parameterValues } = this.workspace.documents;
		return resolveSheetRule(project.sheetRule, parameterValues).rule.kFactor;
	}

	begin(feature?: FlatPatternFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen('flatPattern', Boolean(feature)) || (workspace.tool === 'flatPattern' && this.feature === feature)) return;
		const picked = feature?.face ?? workspace.selectedFaceRefs()[0];
		const flat = workspace.modelBuild.bodies.some(body => body.id === picked?.body && (body.flat || body.kind === 'surface'));
		this.close();
		workspace.profileRequestSeq++;
		workspace.currentUnion = undefined;
		workspace.currentId = undefined;
		workspace.selectedFeatureId = feature?.id;
		workspace.profileSelection = [];
		workspace.sceneSelection = [];
		workspace.selectedEdges = [];
		workspace.tool = 'flatPattern';
		this.editing = true;
		this.feature = feature;
		this.face = flat && !feature ? undefined : picked;
		this.form.reset();
		this.offsets.forEach((field, axis) => { field.value = String(feature?.offset[axis] ?? 0); });
		this.kFactor.load(feature?.kFactor ?? null);
		workspace.restoreFeatureExpressions(feature);
		workspace.updateInspector();
	}

	private ready(): boolean {
		const { documents, modelBuild } = this.workspace;
		return !documents.isOpening && modelBuild.filletBaseRevision === modelBuild.revision && modelBuild.rolledBackFeatureId === this.feature?.id;
	}

	pickFace(pick: BodyPick): void {
		if (!this.editing || !this.ready() || pick.face === undefined) return;
		const face = this.workspace.modelBuild.bodies.find(body => body.id === pick.body)?.faceKeys[pick.face];
		if (!face) return;
		this.face = this.face?.body === pick.body && sameFace(this.face.face, face) ? undefined : { body: pick.body, face };
		this.workspace.updateInspector(false);
	}

	/** The chosen face in the model now. */
	private faceIndex(): number {
		const { face } = this;
		const body = face && this.workspace.modelBuild.bodies.find(body => body.id === face.body);
		return body ? faceIndex(body, face.face) : -1;
	}

	/** The operation as the panel describes it, or what it lacks. */
	private draft(): FlatPatternFeature | string {
		const { workspace, feature, face } = this;
		if (!face) return prompt;
		const kFactor = this.kFactor.following ? null : workspace.fieldNumber(this.kFactorField);
		const offset: [number, number] = [workspace.fieldNumber(this.offsets[0]), workspace.fieldNumber(this.offsets[1])];
		if (kFactor !== null && !validKFactor(kFactor)) return 'Enter a K factor from 0 to 1.';
		if (!offset.every(Number.isFinite)) return 'Enter valid offsets.';
		return { kind: 'flat_pattern', id: feature?.id ?? workspace.newId(), ...(feature?.name ? { name: feature.name } : {}), face, kFactor, offset, suppressed: feature?.suppressed };
	}

	private close(): void {
		if (!this.editing) return;
		this.editing = false;
		this.mark();
		this.feature = undefined;
		this.face = undefined;
		this.preview = undefined;
		this.list(undefined);
		this.workspace.view?.setFaceToolSelection('flatPattern', []);
		if (!this.workspace.previewHold) this.workspace.view?.setFlatPreview();
	}

	sync(): void {
		if (!this.editing) return;
		const { workspace } = this;
		if (workspace.tool !== 'flatPattern' || workspace.documents.isOpening) return this.close();
		const ready = this.ready();
		this.kFactor.refresh();
		const index = ready ? this.faceIndex() : -1;
		const missing = ready && this.face !== undefined && index < 0;
		workspace.view?.setFaceToolSelection('flatPattern', index < 0 ? [] : [{ body: this.face!.body, face: index }]);
		this.status.textContent = !this.face ? 'Select in 3D' : missing ? 'Missing' : workspace.bodyName(this.face.body);
		this.status.classList.toggle('empty', !this.face || missing);
		this.clear.hidden = !this.face;

		const draft = this.draft();
		const { project, parameterValues } = workspace.documents;
		const ruled = typeof draft === 'string' ? undefined : withSheetRule(draft, project.sheetRule, parameterValues);
		const problem = missing ? missingSheetFace : typeof draft === 'string' ? draft : ruled?.error;
		this.syncPreview(ready && ruled && !problem ? flatPatternStep(ruled.feature as FlatPatternFeature) : undefined);

		const { preview } = this;
		const waiting = !ready ? waitFor.model : problem ?? (preview?.flat ? undefined : preview?.failure ?? waitFor.preview);
		setBlocked(this.ok, waiting);
		setBlocked(this.files.dxf, waiting);
		setBlocked(this.files.csv, waiting ?? (preview?.flat?.bends.length ? undefined : 'The sheet has no bends.'));
		if (!ready) return;
		if (problem) workspace.show(problem, this.face !== undefined);
		else if (preview?.failure) workspace.show(preview.failure, true);
		else if (preview?.flat) workspace.show('Save the DXF, or select OK to keep the flat pattern beside the model.');
	}

	private syncPreview(step: FlatPatternStep | undefined): void {
		const { modelBuild, modelWorker, nextRequest, previewHold, view } = this.workspace;
		if (!step) {
			this.preview = undefined;
			this.mark();
			this.list(undefined);
			if (!previewHold) view?.setFlatPreview();
			return;
		}
		const key = JSON.stringify([modelBuild.revision, step]);
		if (this.preview?.key !== key) this.preview = { key, request: nextRequest() };
		// The last preview stays until the next one is ready. Values passed over in between are not built.
		if (this.inFlight || this.preview.flat || this.preview.failure !== undefined) return;
		this.inFlight = true;
		modelWorker.send({ type: 'flat-pattern-preview', request: this.preview.request, steps: modelBuild.builtSteps, step });
	}

	receivePreview(data: Extract<ModelResult, { type: 'flat-pattern-preview' }>): void {
		this.inFlight = false;
		if (this.editing && this.preview?.request === data.request) {
			this.preview.flat = data.flat;
			this.preview.failure = data.flat ? undefined : data.failure ?? 'Nothing was made.';
			this.workspace.view?.setFlatPreview(data.mesh, data.flat);
			this.list(data.flat);
			// Shows what stands in the way.
			this.mark(data.flat ? undefined : data.faces);
		}
		this.sync();
	}

	workerFailed(): void {
		this.inFlight = false;
		this.preview = undefined;
	}

	/** Mark faces of the part, or none. */
	private mark(faces: readonly number[] = []): void {
		const { view } = this.workspace;
		if (!faces.length && !this.marking) return;
		this.marking = faces.length > 0;
		const body = this.face?.body;
		view?.setExternalHover(faces.length && body !== undefined ? { kind: 'feature', faces: faces.map(face => ({ body, face })), bodies: [] } : undefined);
	}

	/** Mark a bend both on the part and on its flat pattern, or none. */
	private markBend(index?: number): void {
		this.mark(index === undefined ? undefined : this.listed?.bends[index]?.faces);
		this.workspace.view?.markBend(index);
	}

	/** Tell the sizes and the bends of a pattern. */
	private list(flat: FlatPattern | undefined): void {
		if (flat === this.listed) return;
		this.listed = flat;
		this.result.hidden = !flat;
		if (!flat) return;
		const [width, height] = flatSize(flat);
		element('flat-pattern-size').textContent = `${shown(width)} × ${shown(height)} mm`;
		element('flat-pattern-thickness').textContent = `${shown(flat.thickness, 3)} mm`;
		this.warnings.textContent = flat.warnings.join(' ');
		this.warnings.hidden = !flat.warnings.length;
		this.table.hidden = element('flat-pattern-side-note').hidden = !flat.bends.length;
		this.table.tBodies[0].replaceChildren(...bendRows(flat).map((row, index) => {
			const line = document.createElement('tr');
			line.insertCell().textContent = String(row.number);
			const side = line.insertCell();
			side.innerHTML = row.direction === 'Up' ? mircadIcons.bendDirectionDefault : mircadIcons.bendDirectionFlipped;
			side.append(row.direction);
			for (const text of [`${shown(row.angle)}°`, shown(row.radius), shown(row.length), shown(row.allowance, 3)]) line.insertCell().textContent = text;
			line.onpointerenter = () => this.markBend(index);
			return line;
		}));
	}

	/** Why the files of a body cannot be saved, or undefined when they can. */
	fileBlocked(body: number): string | undefined {
		const { modelBuild } = this.workspace;
		return modelBuild.solidRevision === undefined || modelBuild.solidRevision !== modelBuild.revision ? waitFor.model
			: modelBuild.bodies.some(({ id, flat }) => id === body && flat) ? undefined : 'This is not a flat pattern.';
	}

	/** Save a file of a flat pattern the part has. */
	saveBody(kind: 'dxf' | 'csv' | 'step', body: number): void {
		const { modelBuild } = this.workspace;
		const flat = modelBuild.bodies.find(({ id }) => id === body)?.flat;
		if (!flat || this.fileBlocked(body)) return;
		if (kind === 'step') modelBuild.exportModel('step', undefined, { body, fileName: this.fileName(flat) });
		else this.save(kind, flat);
	}

	private save(kind: 'dxf' | 'csv', flat: FlatPattern): void {
		const name = this.fileName(flat);
		const { documents: { project, parameterValues } } = this.workspace;
		if (kind === 'csv') {
			download(bendTableCsv(flat), `${name} bends.csv`, 'text/csv');
			return this.workspace.show('Bend table download started.');
		}
		const { kerf } = resolveSheetRule(project.sheetRule, parameterValues).rule;
		try {
			download(flatPatternDxf(cutPattern(flat, kerf)), `${name}.dxf`, 'image/vnd.dxf');
			this.workspace.show(dxfStarted(kerf));
		} catch (error) {
			this.workspace.show(errorMessage(error), true);
		}
	}

	/** After the part; also after the body, when the part has patterns of several. */
	private fileName(flat: FlatPattern): string {
		const { documents, bodyName } = this.workspace;
		const { activePartId, activePartName, assembly, project } = documents;
		const sources = new Set(project.features.flatMap(feature => feature.kind === 'flat_pattern' ? [feature.face.body] : []));
		sources.add(flat.source);
		const quantity = assembly?.occurrences.filter(({ part, suppressed }) => part === activePartId && !suppressed).length || 1;
		return flatFileName(sources.size > 1 ? `${activePartName} ${bodyName(flat.source)}` : activePartName, flat, quantity);
	}

	private apply(): void {
		const { workspace } = this;
		if (!this.editing || workspace.tool !== 'flatPattern' || this.ok.disabled || !this.preview?.flat) return;
		const updated = this.draft() as Feature & FlatPatternFeature | string;
		if (typeof updated === 'string') return;
		workspace.saveFeatureExpressions(updated);
		const { feature } = this;
		const changed = JSON.stringify(updated) !== JSON.stringify(feature);
		if (changed) {
			const before = workspace.checkpoint();
			const { features } = workspace.documents.project;
			if (feature) features[features.indexOf(feature)] = updated;
			else workspace.insertFeature(updated);
			ensureSheetRule(workspace.documents.project);
			workspace.history.record(before);
		}
		const wasRolledBack = workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) workspace.holdToolPreview('flatPattern');
		workspace.tool = 'select';
		workspace.selectedFeatureId = updated.id;
		workspace.updateInspector();
		if (changed && !wasRolledBack) void workspace.modelBuild.rebuild(feature ? undefined : updated);
	}
}
