import { Vector3 } from 'three';
import { setBlocked, waitFor } from './blocked';
import { button, element, input, segmented } from './dom';
import { formatNumber } from './featureValueControls';
import { maxMeshFileSize } from './meshImport';
import type { MeshOperations, ReadMesh } from './meshProtocol';
import { referenceAccuracy } from './meshRecognition';
import {
	defaultReferenceOpacity, maxReferenceTolerance, meshPoint, minReferenceTolerance, placedPoint, placedSize, samePlacement, scaledReference, movedReference,
	type MeshPlacement, type MeshReference,
} from './meshReference';
import { loadMesh, type LoadedMesh } from './meshShape';
import type { MeshConversion } from './meshConverter';
import { simplifyAbove } from './meshSimplify';
import type { MeshSimplifyDialog } from './meshSimplifyDialog';
import type { MeshUnitsDialog } from './meshUnitsDialog';
import { singlePartDocument, usedMeshes } from './mircadDocument';
import type { DatumAxis, Point3 } from './modelProtocol';
import type { ReadDocument } from './documentController';
import { emptyProject, usesMeshes } from './project';
import { ReferenceConversion } from './referenceConversion';
import { placementChange, placeReference, turnsOnPlane, type PlacePicks } from './referencePlacement';
import { addFileReferences, filePlacement, fileReferences, meshFileBase, simplifyTolerance } from './referenceFile';
import type { ReferenceRegion } from './referenceLayer';
import type { ReferenceTarget } from './viewport';
import { sectionedSketches } from './sketchReferences';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = ConstructorParameters<typeof ReferenceConversion>[0] & Pick<WorkspaceBindings,
	| 'checkpoint' | 'confirmDialog' | 'documents' | 'fieldNumber' | 'featureValueControls' | 'finishInlineRename' | 'history' | 'modelBuild' | 'modelTools' | 'newId' | 'selectTreeTarget' | 'show'
	| 'sketchSession' | 'tool' | 'updateHistoryButtons' | 'updateInspector' | 'view' | 'visibility'
>;

type Mode = 'move' | 'place' | 'scale';
type PlaceSlot = 'surface' | 'direction' | 'origin';

interface Draft {
	id: number;
	mode: Mode;
	start: MeshPlacement;
	placement: MeshPlacement;
	/** Where a move turns about: the middle of the mesh as it was. */
	pivot: Point3;
	picks: PlacePicks;
	regions: Partial<Record<PlaceSlot, ReferenceRegion['region']>>;
	/** Two points of the mesh whose distance is known. */
	points: Point3[];
	slot?: PlaceSlot | 'points';
}

const millimeters = new Intl.NumberFormat('en', { maximumFractionDigits: 3, useGrouping: false });
interface FileMeshes {
	meshes: ReadMesh[];
	placement: MeshPlacement;
	/** What was done to the meshes, for the user. */
	note?: string;
}

const titles: Record<Mode, string> = { move: 'Move Reference', place: 'Place Reference', scale: 'Scale Reference' };

/** Meshes from STL and 3MF files that the part is drawn after: opening, showing and placing them. */
export class ReferenceController {
	selectedReferenceId: number | undefined;
	private readonly loaded = new Map<string, LoadedMesh>();
	private readonly loading = new Map<string, Promise<void>>();
	private readonly failed = new Set<string>();
	private draft: Draft | undefined;
	private reading = false;
	private readonly conversion: ReferenceConversion;

	private readonly info = element('reference-info');
	private readonly infoTitle = element('reference-title');
	private readonly size = element('reference-size');
	private readonly triangles = element('reference-triangles');
	private readonly state = element('reference-state');
	private readonly noiseRow = element('reference-noise-row');
	private readonly noise = element('reference-noise');
	private readonly tolerance = input('reference-tolerance');
	private readonly opacity = input('reference-opacity');
	private readonly opacityValue = element('reference-opacity-value');
	private readonly modeButtons: Record<Mode, HTMLButtonElement> = {
		move: button('reference-move'), place: button('reference-place'), scale: button('reference-scale'),
	};
	private readonly form = element<HTMLFormElement>('reference-settings');
	private readonly formTitle = element('reference-settings-title');
	private readonly hint = element('reference-hint');
	private readonly modeFields: Record<Mode, HTMLElement> = {
		move: element('reference-move-fields'), place: element('reference-place-fields'), scale: element('reference-scale-fields'),
	};
	private readonly shift = ['x', 'y', 'z'].map(axis => input(`reference-d${axis}`));
	private readonly turn = ['x', 'y', 'z'].map(axis => input(`reference-r${axis}`));
	private readonly plane = segmented<DatumAxis>('reference-plane');
	private readonly flip = input('reference-flip');
	private readonly angle = input('reference-angle');
	private readonly slots = Object.fromEntries((['surface', 'direction', 'origin'] as const).map(slot => [slot, {
		pick: button(`reference-pick-${slot}`), clear: button(`reference-clear-${slot}`),
	}])) as Record<PlaceSlot, { pick: HTMLButtonElement; clear: HTMLButtonElement }>;
	private readonly factor = input('reference-factor');
	private readonly pickPoints = button('reference-pick-points');
	private readonly clearPoints = button('reference-clear-points');
	private readonly distanceRow = element('reference-distance-row');
	private readonly distance = input('reference-distance');
	private readonly apply = button('reference-apply');
	private opacityStart: ReturnType<Workspace['checkpoint']> | undefined;

	constructor(private readonly workspace: Workspace, private readonly mesh: MeshOperations, private readonly dialogs: { units: MeshUnitsDialog; simplify: MeshSimplifyDialog }, converter: MeshConversion) {
		this.conversion = new ReferenceConversion(workspace, converter);
		for (const mode of ['move', 'place', 'scale'] as const) this.modeButtons[mode].onclick = () => this.begin(mode);
		this.opacity.oninput = () => {
			const item = this.entry(this.selectedReferenceId);
			if (!item) return;
			this.opacityStart ??= workspace.checkpoint();
			const next = Number(this.opacity.value) / 100;
			if (next === defaultReferenceOpacity) delete item.opacity;
			else item.opacity = next;
			this.refresh();
		};
		this.opacity.onchange = () => {
			if (!this.opacityStart) return;
			workspace.history.record(this.opacityStart);
			this.opacityStart = undefined;
			workspace.updateHistoryButtons();
		};
		this.tolerance.onchange = () => this.setTolerance();
		this.form.onsubmit = event => {
			event.preventDefault();
			void this.finish();
		};
		button('reference-cancel').onclick = () => this.cancel();
		for (const field of [...this.shift, ...this.turn, this.angle]) field.addEventListener('input', () => this.update());
		this.plane.onchange = this.flip.onchange = () => this.update();
		for (const slot of ['surface', 'direction', 'origin'] as const) {
			this.slots[slot].pick.onclick = () => this.setSlot(this.draft?.slot === slot ? undefined : slot);
			this.slots[slot].clear.onclick = () => {
				if (!this.draft) return;
				delete this.draft.picks[slot];
				delete this.draft.regions[slot];
				this.draft.slot = slot;
				this.update();
			};
		}
		this.factor.addEventListener('input', () => {
			const measured = this.measured();
			const factor = workspace.fieldNumber(this.factor);
			if (measured && factor > 0) this.distance.value = formatNumber(measured * factor);
			this.update();
		});
		this.distance.addEventListener('input', () => {
			const measured = this.measured();
			const distance = workspace.fieldNumber(this.distance);
			if (measured && distance > 0) this.factor.value = formatNumber(distance / measured);
			this.update();
		});
		this.pickPoints.onclick = () => this.setSlot(this.draft?.slot === 'points' ? undefined : 'points');
		this.clearPoints.onclick = () => {
			if (!this.draft) return;
			this.draft.points = [];
			this.draft.slot = 'points';
			this.update();
		};
	}

	private get items(): readonly MeshReference[] {
		return this.workspace.documents.project.references ?? [];
	}

	entry(id: number | undefined): MeshReference | undefined {
		return id === undefined ? undefined : this.items.find(item => item.id === id);
	}

	/** The mesh of a reference once it is ready to be drawn and picked. */
	loadedMesh(id: number): LoadedMesh | undefined {
		const item = this.entry(id);
		return item && this.loaded.get(item.mesh);
	}

	// Files

	/** Read a file and ask what it does not say. Undefined when the user gives it up. */
	private async readFile(file: File): Promise<FileMeshes | undefined> {
		if (this.reading) return undefined;
		if (file.size > maxMeshFileSize) throw new Error('The file is too large.');
		this.reading = true;
		try {
			this.workspace.show(`Reading ${file.name}…`);
			const { format, meshes } = await this.mesh.read(new Uint8Array(await file.arrayBuffer()));
			let placement = filePlacement();
			if (format === 'stl') {
				const { min, max } = meshes[0].prepared.info;
				const units = await this.dialogs.units.ask(file.name, [max[0] - min[0], max[1] - min[1], max[2] - min[2]]);
				if (units) placement = filePlacement(units);
				else {
					this.workspace.show('');
					return undefined;
				}
			}
			const read = await this.simplified(file.name, meshes, placement);
			if (!read) {
				this.workspace.show('');
				return undefined;
			}
			for (const { hash, data, prepared } of read.meshes) {
				if (!this.loaded.has(hash)) this.loaded.set(hash, loadMesh(hash, data, prepared));
			}
			return read;
		} finally {
			this.reading = false;
		}
	}

	/** Offer to simplify meshes that are too large to work with smoothly. Undefined when the user gives the file up. */
	private async simplified(name: string, meshes: ReadMesh[], placement: MeshPlacement): Promise<FileMeshes | undefined> {
		const isLarge = ({ prepared }: ReadMesh) => prepared.info.triangles > simplifyAbove;
		const large = meshes.filter(isLarge);
		if (!large.length) return { meshes, placement };
		const count = (some: readonly ReadMesh[]) => some.reduce((sum, { prepared }) => sum + prepared.info.triangles, 0);
		const noise = Math.max(...large.map(({ prepared }) => prepared.info.noise)) * placement.scale;
		const answer = await this.dialogs.simplify.ask(name, count(large), simplifyTolerance(noise));
		if (!answer) return undefined;
		if (answer === 'keep') return { meshes, placement };
		// A file may have the same mesh several times.
		const simple = new Map<string, ReadMesh>();
		let moved = 0;
		for (const { hash, prepared } of large) {
			if (simple.has(hash)) continue;
			this.workspace.show(`Simplifying ${name}…`);
			const known = this.workspace.documents.meshes.get(hash) !== undefined;
			const { error, ...mesh } = await this.mesh.simplify(hash, prepared.info.triangles * answer.share, answer.tolerance / placement.scale, !known);
			moved = Math.max(moved, error * placement.scale);
			simple.set(hash, mesh);
		}
		const next = meshes.map(mesh => isLarge(mesh) ? { ...mesh, ...simple.get(mesh.hash)! } : mesh);
		const [before, after] = [meshes, next].map(some => count(some).toLocaleString('en'));
		return { meshes: next, placement, note: ` Simplified from ${before} to ${after} triangles, which moved it by up to ${Number(moved.toPrecision(2))} mm.` };
	}

	private references(file: File, { meshes, placement }: FileMeshes, newId: () => number): MeshReference[] {
		return fileReferences(file.name, meshes, placement, this.items.map(item => item.name), newId);
	}

	/** An STL or 3MF file as a new document whose part has the meshes for references. */
	async readDocument(file: File): Promise<ReadDocument | undefined> {
		const read = await this.readFile(file);
		if (!read) return undefined;
		let id = 0;
		const project = emptyProject();
		addFileReferences(project, file.name, fileReferences(file.name, read.meshes, read.placement, [], () => ++id));
		const meshes = new Map(read.meshes.map(({ hash, data }) => [hash, data]));
		return { document: singlePartDocument(project, meshFileBase(file.name), meshes), name: meshFileBase(file.name), imported: true };
	}

	/** Add the meshes of a file to the active part as one step. */
	async importFile(file: File, canImport: () => boolean): Promise<void> {
		const { documents } = this.workspace;
		const { project } = documents;
		const read = await this.readFile(file);
		if (!read) return;
		if (documents.project !== project || !canImport()) {
			this.workspace.show('The part changed while the file was read. Import it again.', true);
			return;
		}
		const before = this.workspace.checkpoint();
		for (const { hash, data } of read.meshes) documents.meshes.set(hash, data);
		let next = this.workspace.newId();
		const added = this.references(file, read, () => next++);
		addFileReferences(project, file.name, added);
		this.workspace.visibility.references.group = true;
		this.workspace.history.record(before);
		this.workspace.updateHistoryButtons();
		if (this.workspace.tool === 'select') this.workspace.selectTreeTarget({ kind: 'reference', id: added[0].id });
		this.workspace.updateInspector();
		this.workspace.view?.fit();
		this.workspace.show(`Added ${added.length === 1 ? added[0].name : `${added.length} references`} to build after.${read.note ?? ''}`);
	}

	/** Prepare what the part shows, and forget meshes of a document that has closed. */
	private syncMeshes(): void {
		const { documents } = this.workspace;
		if (documents.isOpening || this.reading) return;
		for (const [hash, mesh] of this.loaded) {
			if (documents.meshes.get(hash)) continue;
			mesh.geometry.dispose();
			this.loaded.delete(hash);
		}
		for (const { mesh: hash } of this.items) {
			if (this.loaded.has(hash) || this.loading.has(hash) || this.failed.has(hash)) continue;
			const data = documents.meshes.get(hash);
			if (!data) continue;
			this.loading.set(hash, this.mesh.prepare(hash, data).then(prepared => {
				if (documents.meshes.get(hash) === data) this.loaded.set(hash, loadMesh(hash, data, prepared));
			}, error => {
				this.failed.add(hash);
				this.workspace.show(error instanceof Error ? error.message : String(error), true);
			}).finally(() => {
				this.loading.delete(hash);
				this.workspace.updateInspector(false);
			}));
		}
	}

	/** Resolves once the meshes of the part are ready to show, or could not be read. */
	async whenLoaded(): Promise<void> {
		while (this.loading.size) await Promise.all(this.loading.values());
	}

	/** Let the worker go of meshes that no document uses any more. */
	documentOpened(): void {
		this.failed.clear();
		this.conversion.documentOpened();
		void this.mesh.keep([...usedMeshes(this.workspace.documents.snapshot().parts)]);
	}

	// Selection and tools

	pick(target: ReferenceTarget): void {
		if (target.kind === 'pick') {
			this.pickFor(target.pick);
			return;
		}
		if (this.workspace.tool !== 'select') return;
		if (target.mode !== 'replace' && this.selectedReferenceId === target.id) {
			this.selectedReferenceId = undefined;
			this.workspace.updateInspector(false);
			return;
		}
		this.workspace.selectTreeTarget({ kind: 'reference', id: target.id });
		if (target.open) this.begin('move');
	}

	begin(mode: Mode, id = this.selectedReferenceId): void {
		const item = this.entry(id);
		if (!item || !this.workspace.modelTools.ready || !this.loaded.has(item.mesh)) return;
		this.workspace.finishInlineRename(true, false);
		this.selectedReferenceId = item.id;
		const start = structuredClone({ pose: item.pose, scale: item.scale });
		this.draft = {
			id: item.id, mode, start, placement: start, pivot: this.middle(item),
			picks: {}, regions: {}, points: [], slot: mode === 'place' ? 'surface' : undefined,
		};
		for (const field of [...this.shift, ...this.turn, this.angle]) field.value = '0';
		this.factor.value = '1';
		this.flip.checked = false;
		this.plane.value = 'XY';
		this.workspace.tool = 'reference';
		this.workspace.featureValueControls.refresh();
		this.workspace.updateInspector(false);
	}

	cancel(): void {
		const id = this.draft?.id;
		this.draft = undefined;
		if (this.workspace.tool === 'reference') this.workspace.tool = 'select';
		this.workspace.view?.setTransformGizmo(undefined);
		this.selectedReferenceId = id;
		this.workspace.updateInspector(false);
	}

	private async finish(): Promise<void> {
		const { draft } = this;
		const item = this.entry(draft?.id);
		if (!draft || !item || this.problem()) return;
		if (!samePlacement(item, draft.placement)) {
			const { project } = this.workspace.documents;
			const sketches = sectionedSketches(project.sketches, item.id);
			if (sketches.length) {
				const answer = await this.workspace.confirmDialog.ask({
					title: `${draft.mode === 'scale' ? 'Scale' : 'Move'} ${item.name}?`,
					message: 'Curves that sketches took from its section stay where they are. Each sketch can update them when you edit it.',
					details: { heading: 'Sketches with curves of this mesh:', items: sketches.map(({ name }) => name) },
					buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'move', label: draft.mode === 'scale' ? 'Scale' : 'Move', tone: 'primary', autofocus: true }],
					cancelValue: 'cancel',
				});
				if (answer !== 'move' || this.draft !== draft || this.workspace.documents.project !== project || this.entry(item.id) !== item) return;
			}
			const before = this.workspace.checkpoint();
			Object.assign(item, structuredClone(draft.placement));
			this.workspace.history.record(before);
			this.workspace.updateHistoryButtons();
			// What is built on the mesh goes with it.
			if (usesMeshes(this.workspace.documents.project, item.id)) void this.workspace.modelBuild.rebuild();
			this.workspace.show(`${draft.mode === 'scale' ? 'Scaled' : draft.mode === 'place' ? 'Placed' : 'Moved'} ${item.name}.`);
		}
		this.cancel();
	}

	private middle(item: MeshReference): Point3 {
		const info = this.loaded.get(item.mesh)?.info;
		return info ? placedPoint(new Vector3(...info.min).add(new Vector3(...info.max)).multiplyScalar(0.5).toArray(), item) : item.pose.position;
	}

	private setSlot(slot: Draft['slot']): void {
		if (!this.draft) return;
		this.draft.slot = slot;
		this.refresh();
	}

	private pickFor({ id, point, region, edge }: Extract<ReferenceTarget, { kind: 'pick' }>['pick']): void {
		const { draft } = this;
		if (!draft?.slot || id !== draft.id) return;
		const at = meshPoint(point, draft.placement);
		const { shape } = region.region;
		if (draft.slot === 'points') {
			if (draft.points.length >= 2) draft.points = [];
			draft.points.push(at);
			if (draft.points.length === 2) {
				draft.slot = undefined;
				const measured = this.measured();
				if (!measured) {
					draft.points.pop();
					draft.slot = 'points';
				} else {
					this.distance.value = formatNumber(measured * (this.workspace.fieldNumber(this.factor) || 1));
					this.workspace.featureValueControls.refresh();
				}
			}
		} else if (draft.slot === 'surface') {
			if (!('direction' in shape)) {
				this.workspace.show('A sphere has no direction. Pick a flat or cylindrical surface.', true);
				return;
			}
			draft.picks.surface = { origin: shape.origin, direction: shape.direction, round: shape.kind !== 'plane' };
			draft.regions.surface = region.region;
			if (draft.picks.direction && !turnsOnPlane(draft.picks, draft.picks.direction)) {
				delete draft.picks.direction;
				delete draft.regions.direction;
			}
			draft.slot = draft.picks.direction ? undefined : 'direction';
		} else if (draft.slot === 'direction') {
			const ends = edge?.map(end => new Vector3(...meshPoint(end, draft.placement)));
			const direction = ends ? ends[1].sub(ends[0]).normalize().toArray() : 'direction' in shape ? shape.direction : undefined;
			if (!direction || !turnsOnPlane(draft.picks, direction)) {
				this.workspace.show('That points straight out of the plane. Pick an edge or a surface to the side.', true);
				return;
			}
			draft.picks.direction = direction;
			if (edge) delete draft.regions.direction;
			else draft.regions.direction = region.region;
			draft.slot = draft.picks.origin ? undefined : 'origin';
		} else {
			draft.picks.origin = at;
			draft.slot = undefined;
		}
		this.update();
	}

	/** The distance of the two points before the scale changes, in millimeters. */
	private measured(): number | undefined {
		const { draft } = this;
		if (draft?.points.length !== 2) return undefined;
		const [a, b] = draft.points.map(point => new Vector3(...point));
		const distance = a.distanceTo(b) * draft.start.scale;
		return distance > 1e-6 ? distance : undefined;
	}

	/** Why the open form cannot be applied. */
	private problem(): string | undefined {
		const { draft, workspace } = this;
		if (!draft) return 'Select a reference.';
		if (!this.loaded.has(this.entry(draft.id)?.mesh ?? '')) return waitFor.preview;
		if (draft.mode === 'move') return [...this.shift, ...this.turn].every(field => Number.isFinite(workspace.fieldNumber(field))) ? undefined : 'Enter valid numbers.';
		if (draft.mode === 'place') return !Number.isFinite(workspace.fieldNumber(this.angle)) ? 'Enter a valid angle.'
			: Object.keys(draft.picks).length || workspace.fieldNumber(this.angle) ? undefined : 'Pick a surface, a direction or an origin.';
		const factor = workspace.fieldNumber(this.factor);
		return factor > 0 && Number.isFinite(factor * draft.start.scale) ? undefined : 'Enter a scale greater than zero.';
	}

	/** Place the mesh as the form says. */
	private update(): void {
		const { draft, workspace } = this;
		if (!draft) return;
		if (!this.problem() || draft.mode === 'place') {
			const read = (fields: readonly HTMLInputElement[]) => fields.map(field => workspace.fieldNumber(field)) as unknown as Point3;
			if (draft.mode === 'move') draft.placement = movedReference(draft.start, placementChange(draft.pivot, read(this.shift), read(this.turn)));
			else if (draft.mode === 'place') {
				draft.placement = placeReference(draft.start, draft.picks, { plane: this.plane.value, flip: this.flip.checked, angle: workspace.fieldNumber(this.angle) || 0 });
			} else {
				// The first of the two points stays; without them, the origin of the part does.
				const fixed = draft.points.length ? placedPoint(draft.points[0], draft.start) : [0, 0, 0] as const;
				draft.placement = scaledReference(draft.start, draft.start.scale * workspace.fieldNumber(this.factor), fixed);
			}
		}
		this.refresh();
	}

	dragGizmo(translation: Point3, rotation: Point3): void {
		if (this.draft?.mode !== 'move') return;
		const set = (fields: readonly HTMLInputElement[], values: Point3) => fields.forEach((field, axis) => {
			const next = Number(values[axis].toFixed(4));
			if (Math.abs(next - this.workspace.fieldNumber(field)) > 1e-6) field.value = formatNumber(next);
		});
		set(this.shift, translation);
		set(this.turn, rotation);
		this.workspace.featureValueControls.refresh();
		this.update();
	}

	// Display

	/** Close what no longer has a mesh. Goes before the panels and the pick mode are chosen. */
	validate(): void {
		this.conversion.syncCovered();
		if (this.workspace.tool !== 'reference' || !this.entry(this.draft?.id)) {
			this.draft = undefined;
			if (this.workspace.tool === 'reference') {
				this.workspace.tool = 'select';
				this.workspace.view?.setTransformGizmo(undefined);
			}
		}
		if (!this.entry(this.selectedReferenceId) || (this.workspace.tool !== 'select' && this.workspace.tool !== 'reference')) this.selectedReferenceId = undefined;
	}

	refresh(): void {
		const { documents, view, visibility } = this.workspace;
		this.syncMeshes();
		const { draft } = this;
		const layer = visibility.references;
		view?.setReferences(documents.isOpening ? [] : this.items.flatMap(item => {
			const mesh = this.loaded.get(item.mesh);
			const placement = draft?.id === item.id ? draft.placement : item;
			return mesh ? [{
				id: item.id, mesh, pose: placement.pose, scale: placement.scale, opacity: item.opacity ?? defaultReferenceOpacity,
				tolerance: item.tolerance, visible: draft?.id === item.id || (layer.group && !layer.hidden.has(item.id)),
				selected: !draft && this.selectedReferenceId === item.id,
			}] : [];
		}));
		view?.setReferencePick(!draft?.slot ? undefined : draft.slot === 'points' || draft.slot === 'origin' ? 'point' : draft.slot,
			draft ? Object.values(draft.regions).map(region => ({ id: draft.id, region })) : []);
		if (draft) {
			const read = (fields: readonly HTMLInputElement[]) => fields.map(field => this.workspace.fieldNumber(field) || 0) as [number, number, number];
			view?.setTransformGizmo(draft.mode !== 'move' ? undefined : {
				origin: draft.pivot, translation: read(this.shift), rotation: read(this.turn),
				translateAxes: ['x', 'y', 'z'], translatePlanes: ['xy', 'yz', 'xz'], rotateAxes: ['x', 'y', 'z'],
			});
		}
		this.syncInfo();
		this.syncForm();
	}

	private syncInfo(): void {
		const item = this.workspace.tool === 'select' && !this.workspace.documents.isOpening ? this.entry(this.selectedReferenceId) : undefined;
		this.info.hidden = !item;
		if (!item) return;
		const mesh = this.loaded.get(item.mesh);
		this.infoTitle.textContent = item.name;
		this.size.textContent = mesh ? `${this.placedSize(item, mesh).map(value => millimeters.format(value)).join(' × ')} mm` : '…';
		this.triangles.textContent = mesh ? mesh.info.triangles.toLocaleString('en') : '…';
		this.state.textContent = !mesh ? '…' : mesh.info.openEdges ? `Open: ${mesh.info.openEdges.toLocaleString('en')} free edges` : mesh.info.badEdges ? 'Closed, with faulty edges' : 'Closed';
		this.noiseRow.hidden = !mesh?.info.noise;
		this.noise.textContent = mesh ? `${Number((mesh.info.noise * item.scale).toPrecision(2))} mm` : '';
		this.tolerance.disabled = !mesh;
		if (document.activeElement !== this.tolerance) this.showTolerance(item);
		const opacity = Math.round((item.opacity ?? defaultReferenceOpacity) * 100);
		if (document.activeElement !== this.opacity) this.opacity.value = String(opacity);
		this.opacityValue.textContent = `${opacity} %`;
		for (const control of Object.values(this.modeButtons)) setBlocked(control, mesh && this.workspace.modelTools.ready ? undefined : waitFor.preview);
		this.conversion.sync(item, mesh);
	}

	private showTolerance(item: MeshReference): void {
		const mesh = this.loaded.get(item.mesh);
		this.tolerance.value = mesh ? String(referenceAccuracy(item, mesh.info.noise).tolerance) : '';
	}

	/** Take the tolerance from its field. An empty one goes back to what the mesh itself says. */
	private setTolerance(): void {
		const item = this.entry(this.selectedReferenceId);
		if (!item) return;
		const { workspace, tolerance: { validity, value, valueAsNumber } } = this;
		const next = value === '' ? undefined : valueAsNumber;
		if (validity.badInput || (next !== undefined && !(next >= minReferenceTolerance && next <= maxReferenceTolerance))) {
			workspace.show(`Enter a tolerance from ${minReferenceTolerance} to ${maxReferenceTolerance} mm.`, true);
		} else if (next !== item.tolerance) {
			const before = workspace.checkpoint();
			if (next === undefined) delete item.tolerance;
			else item.tolerance = next;
			workspace.history.record(before);
			workspace.updateHistoryButtons();
			workspace.show('');
		}
		this.showTolerance(item);
		this.refresh();
	}

	private sizeKey = '';
	private lastSize: Point3 = [0, 0, 0];

	private placedSize({ mesh, pose, scale }: MeshReference, { data }: LoadedMesh): Point3 {
		const key = JSON.stringify([mesh, pose.rotation, scale]);
		if (key !== this.sizeKey) {
			this.sizeKey = key;
			this.lastSize = placedSize(data, { pose, scale });
		}
		return this.lastSize;
	}

	private syncForm(): void {
		const { draft } = this;
		this.form.hidden = !draft;
		if (!draft) return;
		this.formTitle.textContent = titles[draft.mode];
		for (const mode of ['move', 'place', 'scale'] as const) this.modeFields[mode].hidden = mode !== draft.mode;
		for (const slot of ['surface', 'direction', 'origin'] as const) {
			const { pick, clear } = this.slots[slot];
			const picked = draft.picks[slot] !== undefined;
			pick.textContent = !picked ? 'Select' : slot === 'surface' ? draft.picks.surface!.round ? 'Axis' : 'Flat face' : slot === 'direction' ? draft.regions.direction ? 'Surface' : 'Edge' : 'Point';
			pick.classList.toggle('empty', !picked);
			pick.setAttribute('aria-pressed', String(draft.slot === slot));
			clear.hidden = !picked;
		}
		this.pickPoints.textContent = draft.points.length ? `${draft.points.length} of 2` : 'Select';
		this.pickPoints.classList.toggle('empty', !draft.points.length);
		this.pickPoints.setAttribute('aria-pressed', String(draft.slot === 'points'));
		this.clearPoints.hidden = !draft.points.length;
		this.distanceRow.hidden = !this.measured();
		this.distance.disabled = !this.measured();
		this.hint.textContent = draft.mode === 'move' ? 'Drag the arrows and rings, or enter values below.'
			: draft.mode === 'scale' ? draft.slot === 'points' ? 'Pick two points whose distance you know.' : 'Enter the scale, or pick two points and enter the distance between them.'
			: draft.slot === 'surface' ? 'Pick the face that goes to the plane, or a hole to stand it upright.'
			: draft.slot === 'direction' ? 'Pick an edge or a side to turn along the first axis of the plane.'
			: draft.slot === 'origin' ? 'Pick the point that goes to the origin.' : 'Change what you picked, or press OK.';
		setBlocked(this.apply, this.problem());
	}
}
