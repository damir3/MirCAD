import { beltGroups, beltProfile, type BeltId } from './beltCatalog';
import { needsSolid, needsTarget, setBlocked, waitFor } from './blocked';
import { createToolPopup } from './toolPopup';
import { modelPreviewKey } from './modelStepEncoding';
import { roundCoord } from './modelInputs';
import { button, input, iconOptions, segmented, select, element } from './dom';
import { datumFrame, uprightPlane } from './modelInputs';
import { Vector3 } from 'three';
import { planeNormal, type PointReference } from './construction';
import { boreTypeIcons, coilSectionIcons, gearTypeIcons, mircadIcons } from './icons';
import type { Coordinates } from './sketchProtocol';
import type { ModelRequest, ModelResult, ModelStep, Operation, Point3, SketchPlane, SweepPathStep } from './modelProtocol';
import { sketchPoint } from './modelProtocol';
import { solidIdsBefore } from './project';
import type { Feature, SweepPathRef } from './project';
import type { PipeFeature, PrimitiveFeature } from './project';
import type { CoilGizmoKey } from './coilGizmo';
import { activeDimensions, beltThickness, bevelCone, coilFollower, coilReach, coilRise, boreTypes, diametralPitchSeries, moduleSeries, toothStandardOf, toothStandards, toothStandardValues, type ToothStandardId, isWorm, pitchTypes, wormLead, type PitchType, coilSections, coilTypes, defaultDimension, dimensionId, dimensionKeys, flangeEnds, gearDiameters, gearError,
	canMesh, gearHands, gearMesh, gearTypes, primitiveDimensions, primitiveNames, primitiveStepShape, pulleyLength, resolveGear, validPipe, validShape, type CoilType, type FlangeEnds,
	type GearHand, type GearShape, type PipeType, type PrimitiveDimension, type PrimitiveShape,
	type PrimitiveTool } from './primitives';
import { meshSketchPlane } from './meshInputs';
import { type ConstructionViewportInput, type SketchPickTarget } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyOptions' | 'canReferenceProfileFeature' | 'checkpoint' | 'constructionEntry' | 'constructionResolver'
	| 'currentUnion' | 'documents' | 'featureIndexById' | 'fieldNumber' | 'history' | 'holdToolPreview'
	| 'insertFeature' | 'liveSweepPath' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'number' | 'previewHold'
	| 'primaryScenePick' | 'profileRequestSeq' | 'profileSteps' | 'refreshConstruction' | 'nextRequest' | 'restoreFeatureExpressions'
	| 'roundCoord' | 'saveFeatureExpressions' | 'sceneSelection' | 'selectedConstructionId' | 'selectedEdges' | 'selectedFeatureId'
	| 'selectedSketch' | 'selectedSketchLine' | 'sketchSession' | 'sweeping' | 'timelineActiveCount' | 'tool' | 'updateInspector'
	| 'view'
>;

type SolidPrimitiveFeature = (PrimitiveFeature | PipeFeature) & Pick<Feature, 'expressions'>;

type PrimitiveModelStep = Extract<ModelStep, { kind: 'primitive' | 'pipe' }>;

const cylinderModes = ['cylinder', 'cone'] as const;
type CylinderMode = typeof cylinderModes[number];

export type PrimitiveDraft = {
	kind: PrimitiveTool;
	feature?: SolidPrimitiveFeature;
	profile?: Pick<PrimitiveFeature, 'support' | 'plane'>;
	profileName?: string;
	faceFrame?: SketchPlane;
	frameSequence?: number;
	point?: { kind: 'reference'; position: Point3; reference?: PointReference } | { kind: 'plane' };
	pickingProfile: boolean;
	pickingPoint: boolean;
	path: SweepPathRef[];
	pending: boolean;
	error?: string;
	previewError?: string;
};

export class PrimitiveController {
	readonly primitiveSettings = element<HTMLFormElement>('primitive-settings');
	private readonly primitiveApply = button('primitive-apply');
	private readonly primitiveOperation = segmented<Operation>('primitive-operation');
	private readonly primitiveTarget = select('primitive-target');
	private readonly primitiveCoilType = select('primitive-coil-type');
	private readonly primitiveGearType = iconOptions('primitive-gear-type', gearTypes, gearTypeIcons);
	private readonly primitiveGearMate = select('primitive-gear-mate');
	private readonly primitiveGearHand = select('primitive-gear-hand');
	private readonly primitiveGearBoreType = iconOptions('primitive-gear-bore-type', boreTypes, boreTypeIcons);
	private readonly primitiveGearBelt = select('primitive-gear-belt');
	private readonly primitiveGearFlanges = select('primitive-gear-flanges');
	private readonly primitiveGearPitchType = select('primitive-gear-pitch-type');
	private readonly primitiveGearStandard = select('primitive-gear-standard');
	private readonly primitivePipeType = segmented<PipeType>('primitive-pipe-type');
	private readonly primitiveSection = iconOptions('primitive-section', coilSections, coilSectionIcons);
	private readonly primitiveChain = input('primitive-chain');
	private readonly primitiveClockwise = input('primitive-clockwise');
	private readonly primitiveReverse = input('primitive-reverse');
	private readonly primitivePointX = input('primitive-point-x');
	private readonly primitivePointY = input('primitive-point-y');
	private readonly primitivePointZ = input('primitive-point-z');
	private readonly primitivePointOffset = input('primitive-point-offset');
	private cylinderMode: CylinderMode = 'cylinder';
	private readonly cylinderModeButtons = cylinderModes.map(mode => ({ mode, control: button(`primitive-mode-${mode}`) }));
	readonly primitiveTools = (Object.keys(primitiveNames) as PrimitiveTool[]).filter(kind => kind !== 'cone').map(kind => {
		const control = document.createElement('button');
		control.type = 'button';
		control.className = 'tool-btn';
		control.id = `${kind}-tool`;
		control.disabled = true;
		control.title = primitiveNames[kind];
		control.setAttribute('aria-label', primitiveNames[kind]);
		control.innerHTML = mircadIcons[kind];
		const currentKind = () => kind === 'cylinder' ? this.cylinderMode : kind;
		control.onclick = () => this.beginPrimitive(currentKind());
		element('primitive-tools').append(control);
		return { control, tool: kind === 'pipe' ? 'pipe' as const : 'primitive' as const, isActive: () => this.primitiveDraft?.kind === currentKind() };
	});
	private readonly dimensionFields = (Object.keys(primitiveDimensions) as PrimitiveDimension[]).map(key => {
		const [caption, unit] = primitiveDimensions[key];
		const row = document.createElement('div');
		row.className = 'inspector-param-row';
		const label = document.createElement('label');
		label.className = 'inspector-param-label';
		label.htmlFor = dimensionId(key);
		label.textContent = caption;
		const group = document.createElement('span');
		group.className = 'inspector-value-group mircad-unit-input';
		const field = document.createElement('input');
		field.className = 'mircad-field';
		field.type = 'number';
		field.step = 'any';
		field.id = dimensionId(key);
		group.append(field);
		if (unit) {
			const suffix = document.createElement('span');
			suffix.textContent = unit;
			group.append(suffix);
		}
		row.append(label, group);
		element('primitive-dimensions').append(row);
		return { key, row, field };
	});
	primitiveDraft: PrimitiveDraft | undefined;
	private primitivePreviewKey = '';
	private primitivePreviewReady = false;
	private primitivePreviewTimer: number | undefined;
	private primitivePreviewInFlight = false;
	readonly primitivePopup: ReturnType<typeof createToolPopup>;
	private confirmPopupRequest?: number;
	private primitivePreviewWanted: Extract<ModelRequest, { type: 'primitive-preview' }> | undefined;
	private coilGizmoShown = false;
	private pipeSelectionActive = false;
	private pipeChainKey = '';
	private pipeChainRequest = 0;
	private pipeChain: { body: number; indices: number[] }[] = [];

	constructor(private readonly workspace: Workspace) {
		for (const [control, options] of [[this.primitiveCoilType, coilTypes], [this.primitiveGearHand, gearHands], [this.primitiveGearPitchType, pitchTypes],
			[this.primitiveGearFlanges, flangeEnds]] as const) {
			control.replaceChildren(...Object.entries(options).map(([value, label]) => new Option(label, value)));
		}
		this.primitiveGearBelt.replaceChildren(...beltGroups.map(([label, belts]) => {
			const group = document.createElement('optgroup');
			group.label = label;
			group.append(...belts.map(belt => new Option(beltProfile(belt).label, belt)));
			return group;
		}));
		this.primitiveGearStandard.replaceChildren(new Option('Custom', ''),
			...Object.entries(toothStandards).map(([value, { label }]) => new Option(label, value)));
		// Picking a standard fills its fields before the form's own input handler syncs the draft.
		this.primitiveGearStandard.addEventListener('input', () => {
			const id = this.primitiveGearStandard.value as ToothStandardId | '';
			if (!id) return;
			for (const [key, value] of Object.entries(toothStandardValues(id, this.activeGearDimensions()))) input(dimensionId(key as PrimitiveDimension)).value = String(value);
		});
		for (const [key, series] of [['module', moduleSeries], ['diametralPitch', diametralPitchSeries]] as const) {
			const list = document.createElement('datalist');
			list.id = `${dimensionId(key)}-series`;
			list.append(...series.map(value => new Option(String(value))));
			// Kept out of the field's row and hidden: Safari draws a datalist's options as text where its row's styles reach it.
			list.hidden = true;
			document.body.append(list);
			input(dimensionId(key)).setAttribute('list', list.id);
		}
		for (const [index, { control }] of this.cylinderModeButtons.entries()) {
			control.onclick = () => this.selectCylinderMode(index);
		}
		this.primitiveSettings.onsubmit = event => { event.preventDefault(); void this.applyPrimitive(); };
		const syncInput = () => {
			if (this.primitiveDraft) this.primitiveDraft.error = undefined;
			this.syncPrimitive();
			this.workspace.refreshConstruction();
		};
		this.primitiveSettings.oninput = () => {
			this.deriveCoil();
			syncInput();
		};
		this.primitiveSection.onchange = syncInput;
		this.primitiveGearBoreType.onchange = syncInput;
		this.primitiveGearType.onchange = () => {
			// A helical gear starts at a usual helix angle rather than none.
			const helix = input(dimensionId('helix'));
			const type = this.primitiveGearType.value;
			if ((type === 'helical' || type === 'herringbone') && this.workspace.fieldNumber(helix) === 0) helix.value = '20';
			this.fitBevelWidth();
			// A partner that the new type does not mesh with goes, and a belt starts on the last pulley.
			const partners = this.gearFeatures(this.primitiveDraft?.feature?.id);
			const mate = this.gearMate();
			if (type === 'belt' && partners.length || mate !== undefined && !partners.some(feature => feature.id === mate)) {
				const pulley = type === 'belt' ? partners.at(-1) : undefined;
				this.setGearPartners(this.primitiveDraft?.feature?.id, pulley?.id ?? null);
				if (pulley) this.fitBelt(pulley.id);
				this.primitiveGearMate.dispatchEvent(new Event('change'));
			}
			syncInput();
		};
		// A ratio sets the tooth count from the partner's; the teeth set the ratio shown back.
		input(dimensionId('gearRatio')).addEventListener('input', () => {
			const ratio = this.workspace.fieldNumber(input(dimensionId('gearRatio')));
			const partner = this.partnerTeeth();
			if (!(ratio > 0) || partner === undefined) return;
			input(dimensionId('teeth')).value = String(Math.max(1, Math.round(ratio * partner)));
		});
		this.primitiveGearMate.addEventListener('change', () => {
			const draft = this.primitiveDraft;
			if (!draft) return;
			// A meshing gear takes its partner's plane; without one it needs its own again.
			const mated = Boolean(this.primitiveGearMate.value);
			draft.pickingProfile = !mated && !draft.profile;
			draft.pickingPoint = !mated && Boolean(draft.profile) && !draft.point;
			this.fitBevelWidth();
			this.workspace.updateInspector();
		});
		this.primitivePipeType.onchange = syncInput;
		this.primitiveOperation.onchange = syncInput;
		button('primitive-cancel').onclick = this.cancelPrimitive.bind(this);
		this.primitivePopup = createToolPopup(() => workspace.documents.parameterValues, () => {
			// Typing and immediately pressing Enter can precede the debounced preview.
			if (this.primitivePreviewWanted) this.confirmPopupRequest = this.primitivePreviewWanted.request;
			else this.primitiveApply.click();
		}, () => button('primitive-cancel').click());
		button('primitive-profile').onclick = () => {
			if (!this.primitiveDraft) return;
			this.primitiveDraft.pickingProfile = true;
			this.primitiveDraft.error = undefined;
			this.workspace.updateInspector();
		};
		button('primitive-point').onclick = () => {
			if (!this.primitiveDraft) return;
			this.primitiveDraft.pickingPoint = true;
			this.primitiveDraft.error = undefined;
			this.workspace.updateInspector();
		};
		button('primitive-clear-path').onclick = () => {
			if (!this.primitiveDraft) return;
			this.primitiveDraft.path = [];
			this.primitiveDraft.error = undefined;
			this.syncPrimitive();
			this.workspace.refreshConstruction();
		};
	}

	pointOffset(): number { return this.workspace.fieldNumber(this.primitivePointOffset); }

	dragPoint(translation: Point3): void {
		const draft = this.primitiveDraft;
		if (!draft?.point) return;
		if (draft.point.kind === 'reference') {
			this.primitivePointOffset.value = String(roundCoord(translation[2]));
		} else {
			this.primitivePointX.value = String(roundCoord(translation[0]));
			this.primitivePointY.value = String(roundCoord(translation[1]));
			this.primitivePointZ.value = String(roundCoord(translation[2]));
		}
		draft.error = undefined;
		this.syncPrimitive();
		this.workspace.refreshConstruction();
	}

	primitiveKind(feature: SolidPrimitiveFeature): PrimitiveTool {
		return feature.kind === 'pipe' ? 'pipe' : feature.shape.type;
	}

	beginPrimitive(kind: PrimitiveTool, feature?: SolidPrimitiveFeature): void {
		if (!this.workspace.modelTools.canOpen(kind === 'pipe' ? 'pipe' : 'primitive', Boolean(feature)) || !this.workspace.view) return;
		const preselectedBody = this.workspace.tool === 'select' ? this.workspace.primaryScenePick()?.body : undefined;
		const initialPath: SweepPathRef[] = [];
		if (kind === 'pipe' && !feature && this.workspace.tool === 'select') {
			const sketch = this.workspace.selectedSketch();
			if (sketch !== undefined && this.workspace.selectedSketchLine !== undefined) {
				initialPath.push({ kind: 'sketch', sketch, curve: this.workspace.selectedSketchLine });
			} else {
				const spline = this.workspace.sweeping.pathSpline(this.workspace.selectedConstructionId);
				if (spline) initialPath.push(spline);
				initialPath.push(...this.workspace.selectedEdges.map(edge => ({ kind: 'edge' as const, ...edge })));
			}
		}
		const placed = feature?.kind === 'primitive' ? feature : undefined;
		const pipe = feature?.kind === 'pipe' ? feature : undefined;
		const shape = placed?.shape;
		this.primitiveDraft = {
			kind, feature, profile: placed && { support: placed.support, plane: placed.plane },
			point: placed && (placed.planePoint ? { kind: 'plane' } : { kind: 'reference', position: placed.point, reference: placed.pointReference }),
			pickingProfile: !placed, pickingPoint: false,
			path: pipe ? structuredClone(pipe.path) : initialPath, pending: false,
		};
		this.workspace.tool = 'primitive';
		++this.workspace.profileRequestSeq;
		this.workspace.sceneSelection = [];
		this.workspace.selectedEdges = [];
		this.workspace.currentUnion = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.primitiveCoilType.value = shape?.type === 'coil' ? shape.coilType : 'revolution_pitch';
		this.primitiveSection.value = shape?.type === 'coil' ? shape.section : 'circular';
		this.primitiveGearType.value = shape?.type === 'gear' ? shape.gearType : 'spur';
		this.primitiveGearHand.value = shape?.type === 'gear' ? shape.hand : 'right';
		this.primitiveGearBoreType.value = shape?.type === 'gear' ? shape.boreType : 'round';
		this.primitiveGearPitchType.value = shape?.type === 'gear' ? shape.pitchType : 'module';
		this.primitiveGearBelt.value = shape?.type === 'gear' ? shape.belt : 'gt2_2m';
		this.primitiveGearFlanges.value = shape?.type === 'gear' ? shape.flanges : 'none';
		this.setGearPartners(feature?.id, shape?.type === 'gear' && shape.mate ? shape.mate.gear : null);
		this.primitiveClockwise.checked = shape?.type === 'coil' && shape.clockwise;
		this.primitiveReverse.checked = shape?.type === 'coil' && shape.reverseDirection;
		this.primitivePipeType.value = pipe?.wall != null ? 'hollow' : 'solid';
		this.primitiveChain.checked = pipe?.chainSelection ?? true;
		this.primitiveOperation.value = feature?.operation ?? 'new';
		const values = (shape ?? pipe) as Partial<Record<PrimitiveDimension, number | null>> | undefined;
		for (const { key, field } of this.dimensionFields) field.value = String(values?.[key] ?? defaultDimension(kind, key));
		if (shape?.type === 'gear' && shape.mate) {
			input(dimensionId('matePosition')).value = String(shape.mate.position);
			this.primitiveDraft.pickingProfile = false;
		}
		this.primitivePointX.value = String(placed?.planePoint?.[0] ?? 0);
		this.primitivePointY.value = String(placed?.planePoint?.[1] ?? 0);
		this.primitivePointZ.value = String(placed?.planePoint?.[2] ?? 0);
		this.primitivePointOffset.value = String(placed?.pointOffset ?? 0);
		this.workspace.restoreFeatureExpressions(feature);
		this.deriveCoil();
		this.setPrimitiveTargets(feature?.target ?? preselectedBody);
		this.updatePrimitiveMode(kind);
		this.workspace.updateInspector();
	}

	selectCylinderMode(index: number): boolean {
		const option = this.cylinderModeButtons[index];
		const draft = this.primitiveDraft;
		if (!option || !draft || draft.pending || draft.kind !== this.cylinderMode) return false;
		if (draft.kind !== option.mode) {
			draft.kind = option.mode;
			draft.error = undefined;
			this.updatePrimitiveMode(option.mode);
			this.workspace.updateInspector(false);
			if (this.cylinderModeButtons.some(({ control }) => control === document.activeElement)) option.control.focus();
		}
		return true;
	}

	private updatePrimitiveMode(kind: PrimitiveTool): void {
		element('primitive-title').textContent = primitiveNames[kind];
		element('primitive-icon').innerHTML = mircadIcons[kind];
		if (kind === 'cylinder' || kind === 'cone') {
			this.cylinderMode = kind;
			const control = button('cylinder-tool');
			control.title = primitiveNames[kind];
			control.setAttribute('aria-label', primitiveNames[kind]);
			control.innerHTML = mircadIcons[kind];
		}
	}

	/** A bevel gear's face may span at most half its cone distance, and a spur gear's width
	 * often does not fit: one too wide starts at the customary third instead. */
	private fitBevelWidth(): void {
		const draft = this.primitiveDraft;
		const raw = draft && this.primitiveGearType.value === 'bevel' ? this.readGearShape(draft) : undefined;
		const resolved = raw && resolveGear(raw, this.gearShape);
		if (!resolved || 'error' in resolved) return;
		const { distance } = bevelCone(resolved.shape);
		if (Number.isFinite(distance) && resolved.shape.width > distance / 2) {
			input(dimensionId('width')).value = String(Math.floor(distance / 3 * 10) / 10);
		}
	}

	/** Starts a belt on a pulley with a second pulley like it, one turn of it away; between flanges it has 1 mm to spare, as stock belts have. */
	private fitBelt(id: number): void {
		const raw = this.gearShape(id);
		const resolved = raw && resolveGear(raw, this.gearShape);
		if (!resolved || 'error' in resolved) return;
		const { teeth, width, flanges } = resolved.shape;
		input(dimensionId('teeth')).value = String(3 * teeth);
		input(dimensionId('mateTeeth')).value = String(teeth);
		input(dimensionId('width')).value = String(flanges !== 'none' && width > 2 ? width - 1 : width);
		input(dimensionId('matePosition')).value = '0';
	}

	/** Gear features earlier in the timeline than `own` that the chosen type can mesh with. */
	private gearFeatures(own?: number): PrimitiveFeature[] {
		return this.workspace.documents.project.features.filter((feature): feature is PrimitiveFeature =>
			feature.kind === 'primitive' && feature.shape.type === 'gear' && canMesh(this.primitiveGearType.value, feature.shape.gearType) && feature.id !== own
			&& this.workspace.canReferenceProfileFeature(feature.id));
	}

	/** Lists the gears this one can mesh with, keeping the choice unless `selected` sets it
	 * (`null`: none). */
	private setGearPartners(own: number | undefined, selected?: number | null): void {
		const value = selected === undefined ? this.primitiveGearMate.value : selected === null ? '' : String(selected);
		const partners = this.gearFeatures(own);
		const options = [new Option('None', ''), ...partners.map(feature =>
			new Option(feature.name ?? `Gear ${feature.id}`, String(feature.id)))];
		if (typeof selected === 'number' && !partners.some(feature => feature.id === selected)) {
			options.push(new Option('Missing gear', String(selected)));
		}
		// Rebuilt only when the list changes, so an open or focused list is left alone.
		const listed = Array.from(this.primitiveGearMate.options).map(option => `${option.value}=${option.text}`).join('|');
		if (listed !== options.map(option => `${option.value}=${option.text}`).join('|')) this.primitiveGearMate.replaceChildren(...options);
		this.primitiveGearMate.value = value;
		if (this.primitiveGearMate.value !== value) this.primitiveGearMate.value = '';
	}

	private pitchType(): PitchType {
		return this.primitiveGearPitchType.value as PitchType;
	}

	private flanges(): FlangeEnds {
		return this.primitiveGearFlanges.value as FlangeEnds;
	}

	/** The gear's settings that are chosen from lists. */
	private gearChoices(): Pick<GearShape, 'gearType' | 'hand' | 'boreType' | 'pitchType' | 'belt' | 'flanges'> {
		return { gearType: this.primitiveGearType.value, hand: this.primitiveGearHand.value as GearHand, boreType: this.primitiveGearBoreType.value,
			pitchType: this.pitchType(), belt: this.primitiveGearBelt.value as BeltId, flanges: this.flanges() };
	}

	/** An inch gear's module, from its diametral pitch, to save beside it. */
	private inchModule(values: Record<string, number>): { module?: number } {
		return this.pitchType() === 'diametral_pitch' && values.diametralPitch > 0 ? { module: 25.4 / values.diametralPitch } : {};
	}

	/** The tooth count a ratio multiplies: the partner's teeth, a worm's starts. */
	private partnerTeeth(): number | undefined {
		const mate = this.gearMate();
		const partner = mate === undefined ? undefined : this.gearShape(mate);
		const resolved = partner && resolveGear(partner, this.gearShape);
		if (!resolved || 'error' in resolved) return;
		const shape = resolved.shape;
		return shape.gearType === 'worm' ? shape.starts : shape.teeth;
	}

	/** A gear feature's shape by id, for resolving meshes. */
	private gearShape = (id: number): GearShape | undefined => {
		const feature = this.workspace.documents.project.features.find(candidate => candidate.id === id);
		return feature?.kind === 'primitive' && feature.shape.type === 'gear'
			&& this.workspace.canReferenceProfileFeature(id) ? feature.shape : undefined;
	};

	private gearMate(): number | undefined {
		const value = this.primitiveGearMate.value;
		return value ? Number(value) : undefined;
	}

	/** The gear fields the panel shows now. */
	private activeGearDimensions(): readonly PrimitiveDimension[] {
		const mate = this.gearMate();
		const partner = mate === undefined ? undefined : this.gearShape(mate);
		return activeDimensions('gear', this.primitiveCoilType.value as CoilType, this.primitivePipeType.value as PipeType,
			this.primitiveGearType.value, mate !== undefined, { bore: this.primitiveGearBoreType.value, partner: partner?.gearType, pitch: this.pitchType(), flanges: this.flanges() });
	}

		cancelPrimitive(): void {
		if (this.workspace.tool !== 'primitive') return;
		this.workspace.tool = 'select';
		this.workspace.updateInspector();
	}

	private setPrimitiveTargets(preferred?: number): void {
		const index = this.workspace.featureIndexById(this.primitiveDraft?.feature?.id);
		const ids = solidIdsBefore(this.workspace.documents.project, index < 0 ? this.workspace.timelineActiveCount() : index, this.workspace.modelBuild);
		this.primitiveOperation.blockOptions(op => op !== 'new' && !ids.length ? needsSolid : undefined);
		this.workspace.bodyOptions(this.primitiveTarget, ids, preferred ?? (ids.length === 1 ? ids[0] : undefined), 'Choose a target');
	}

	dragCoil(key: CoilGizmoKey, value: number): void {
		const draft = this.primitiveDraft;
		if (draft?.kind !== 'coil' || draft.pending) return;
		input(dimensionId(key)).value = String(value);
		this.deriveCoil(key);
		draft.error = undefined;
		this.syncPrimitive();
	}

	/** Keeps the value of a coil that its type hides equal to what the others make, so that the
	 * height has its arrow in every type, and another type starts from the same coil. */
	private deriveCoil(edited?: CoilGizmoKey): void {
		if (this.primitiveDraft?.kind !== 'coil') return;
		const field = (key: PrimitiveDimension) => input(dimensionId(key));
		const number = (key: PrimitiveDimension) => this.workspace.fieldNumber(field(key));
		const values = { revolutions: number('revolutions'), pitch: number('pitch'), height: number('height') };
		const next = coilFollower(this.primitiveCoilType.value as CoilType, values, edited);
		if (next && values[next.key] !== next.value) field(next.key).value = String(next.value);
	}

	/** Shows the handles of a coil that stands in its place. */
	private syncCoilGizmo(feature?: SolidPrimitiveFeature, plane?: SketchPlane): void {
		const shape = feature?.kind === 'primitive' && feature.shape.type === 'coil' ? feature.shape : undefined;
		const shown = Boolean(shape && plane);
		if (!shown && !this.coilGizmoShown) return;
		this.coilGizmoShown = shown;
		if (feature?.kind !== 'primitive' || !shape || !plane) return this.workspace.view?.setCoilGizmo(undefined);
		this.workspace.view?.setCoilGizmo({
			origin: feature.point, x: plane.x_dir, y: plane.y_dir, reverse: shape.reverseDirection,
			diameter: shape.diameter, rise: coilRise(shape), angle: shape.coilAngle, reach: coilReach(shape),
		});
	}

	pickPrimitiveProfile(target: SketchPickTarget): void {
		const draft = this.primitiveDraft;
		if (!draft?.pickingProfile || draft.kind === 'pipe' || draft.pending || this.workspace.documents.isOpening) return;
		if (target.kind === 'plane') {
			draft.profile = { support: null, plane: { axis: target.axis, offset: 0, ...(target.axis === 'XZ' ? { z_up: true } : {}) } };
			draft.profileName = target.axis;
		} else if (target.kind === 'construction') {
			const geometry = this.workspace.constructionResolver().item(target.id)?.geometry;
			if (geometry?.kind !== 'plane') return;
			draft.profile = { support: null, plane: uprightPlane(geometry.plane) };
			draft.profileName = this.workspace.constructionEntry(target.id)?.name;
		} else if (target.kind === 'mesh') {
			const placement = this.workspace.documents.project.references?.find(entry => entry.id === target.plane.reference);
			if (!placement) return;
			draft.profile = { support: null, plane: uprightPlane(meshSketchPlane(target.plane, placement)) };
			draft.profileName = 'Mesh face';
		} else {
			const { body, face } = target.pick;
			const source = this.workspace.modelBuild.bodies.find(candidate => candidate.id === body);
			const axis = face === undefined ? undefined : source?.faceAxes[face];
			if (!axis?.planar || !this.workspace.canReferenceProfileFeature(axis.key.feature)) return;
			draft.profile = { support: axis.key };
			draft.profileName = 'Planar face';
			this.setPrimitiveTargets(body);
		}
		draft.pickingProfile = false;
		draft.pickingPoint = true;
		draft.faceFrame = undefined;
		draft.frameSequence = undefined;
		draft.point = undefined;
		draft.error = undefined;
		this.workspace.updateInspector();
	}

	primitiveProfileFrame(draft: PrimitiveDraft): SketchPlane | undefined {
		const plane = draft.profile?.plane;
		return plane ? ('axis' in plane ? datumFrame(plane) : plane) : draft.faceFrame;
	}

	private loadPrimitiveFaceFrame(draft: PrimitiveDraft): void {
		const profile = draft.profile;
		const sequence = this.workspace.modelBuild.buildSequence;
		if (!profile?.support || this.workspace.modelBuild.preparedSequence !== sequence || draft.frameSequence === sequence) return;
		draft.frameSequence = sequence;
		void this.workspace.modelWorker.projectFace(profile.support, this.workspace.profileSteps()).then(projection => {
			if (this.primitiveDraft !== draft || draft.profile !== profile || this.workspace.modelBuild.buildSequence !== sequence) return;
			draft.faceFrame = projection.frame;
			draft.error = undefined;
			this.workspace.updateInspector(false);
		}, error => {
			if (this.primitiveDraft !== draft || draft.profile !== profile || this.workspace.modelBuild.buildSequence !== sequence) return;
			draft.faceFrame = undefined;
			draft.error = error instanceof Error ? error.message : String(error);
			this.workspace.updateInspector(false);
		});
	}

	primitivePointCoordinates(): [number, number, number] {
		return [this.workspace.fieldNumber(this.primitivePointX), this.workspace.fieldNumber(this.primitivePointY), this.workspace.fieldNumber(this.primitivePointZ)];
	}

	private primitivePlaneCoordinates(plane: SketchPlane, point: Point3): Coordinates {
		const offset = new Vector3(...point).sub(new Vector3(...plane.origin));
		return [offset.dot(new Vector3(...plane.x_dir)), offset.dot(new Vector3(...plane.y_dir))];
	}

	private primitiveWorldPoint(plane: SketchPlane, [x, y, z]: Point3): Point3 {
		const point = sketchPoint(plane, [x, y]);
		return new Vector3(...point).addScaledVector(planeNormal(plane), z).toArray();
	}

	private referencePosition(point: Extract<NonNullable<PrimitiveDraft['point']>, { kind: 'reference' }>): Point3 | undefined {
		return point.reference ? this.workspace.constructionResolver().resolvePoint(point.reference)?.point.toArray() : point.position;
	}

	primitivePlacementPoint(draft: PrimitiveDraft, plane: SketchPlane): Point3 | undefined {
		if (draft.point?.kind === 'reference') {
			const offset = this.workspace.fieldNumber(this.primitivePointOffset);
			const position = this.referencePosition(draft.point);
			if (position && Number.isFinite(offset)) return new Vector3(...position).addScaledVector(planeNormal(plane), offset).toArray();
		}
		if (draft.point?.kind === 'plane') {
			const coordinates = this.primitivePointCoordinates();
			if (coordinates.every(Number.isFinite)) return this.primitiveWorldPoint(plane, coordinates);
		}
	}

	pickPrimitiveConstructionPoint(reference: ConstructionViewportInput): void {
		const draft = this.primitiveDraft;
		if (!draft?.pickingPoint || draft.kind === 'pipe' || draft.pickingProfile || draft.pending || this.workspace.documents.isOpening) return;
		const plane = this.primitiveProfileFrame(draft);
		if (!plane) return;
		if (reference.kind === 'planePoint') {
			const [x, y] = reference.coordinates ?? this.primitivePlaneCoordinates(plane, reference.point).map(roundCoord);
			this.primitivePointX.value = String(x);
			this.primitivePointY.value = String(y);
			this.primitivePointZ.value = '0';
			draft.point = { kind: 'plane' };
		} else if (reference.kind === 'construction' || reference.kind === 'sketchPoint' || reference.kind === 'meshPoint'
			|| reference.kind === 'edgePoint' || reference.kind === 'faceCenter' || reference.kind === 'faceAxisCenter' || reference.kind === 'facePoint'
			|| (reference.kind === 'position' && reference.plane)) {
			const resolved = this.workspace.constructionResolver().resolvePoint(reference);
			if (!resolved) return;
			const position = resolved.point.toArray();
			const previous = draft.point;
			if (previous?.kind !== 'reference' || JSON.stringify(previous.reference) !== JSON.stringify(reference)) {
				this.primitivePointOffset.value = '0';
			}
			draft.point = { kind: 'reference', position, reference };
		} else {
			return;
		}
		draft.pickingPoint = false;
		draft.error = undefined;
		this.workspace.updateInspector();
	}

	private readPrimitiveFeature(draft: PrimitiveDraft): SolidPrimitiveFeature | undefined {
		const operation = this.primitiveOperation.value as Operation;
		const target = operation === 'new' ? null : Number(this.primitiveTarget.value) || null;
		const settings = { id: draft.feature?.id ?? this.workspace.newId(), name: draft.feature?.name,
			suppressed: draft.feature?.suppressed, operation, target };
		const coilType = this.primitiveCoilType.value as CoilType;
		const pipeType = this.primitivePipeType.value as PipeType;
		const gearType = this.primitiveGearType.value;
		const mate = draft.kind === 'gear' ? this.gearMate() : undefined;
		const active = activeDimensions(draft.kind, coilType, pipeType, gearType, mate !== undefined, { bore: this.primitiveGearBoreType.value, pitch: this.pitchType(), flanges: this.flanges() });
		const values = Object.fromEntries(dimensionKeys(draft.kind).map(key => {
			const value = active.includes(key) ? this.workspace.fieldNumber(input(dimensionId(key))) : defaultDimension(draft.kind, key);
			return [key, value];
		}));
		if (draft.kind === 'pipe') {
			const { diameter } = values;
			const wall = pipeType === 'hollow' ? values.wall : null;
			if (!draft.path.length || !validPipe(diameter, wall)) return;
			return { kind: 'pipe', ...settings, path: [...draft.path], chainSelection: this.primitiveChain.checked, diameter, wall };
		}
		if (mate !== undefined) {
			// A meshing gear stands on its partner's plane; the kernel places it from the mesh.
			const shape = this.readGearShape(draft);
			const partner = this.gearFeatures(draft.feature?.id).find(feature => feature.id === mate);
			if (!shape || !partner || !validShape(shape)) return;
			const resolved = resolveGear(shape, this.gearShape);
			if ('error' in resolved || gearError(resolved.shape)) return;
			const { support, plane, point, planePoint, pointOffset, pointReference } = partner;
			return { kind: 'primitive', ...settings, support, plane, point, planePoint, pointOffset, shape, ...(pointReference ? { pointReference } : {}) };
		}
		const plane = this.primitiveProfileFrame(draft);
		if (!draft.profile || !draft.point || !plane || draft.pickingProfile) return;
		const pointReference = draft.point.kind === 'reference' ? draft.point.reference : undefined;
		const reference = draft.point.kind === 'reference' ? this.referencePosition(draft.point) : undefined;
		const planePoint = draft.point.kind === 'plane' ? this.primitivePointCoordinates() : undefined;
		const pointOffset = draft.point.kind === 'reference' ? this.workspace.fieldNumber(this.primitivePointOffset) : 0;
		if (!Number.isFinite(pointOffset) || (planePoint && !planePoint.every(Number.isFinite))) return;
		const point = planePoint ? this.primitiveWorldPoint(plane, planePoint) : reference;
		if (!point) return;
		const shape = (draft.kind === 'coil' ? {
			type: draft.kind, ...values, coilType, section: this.primitiveSection.value,
			clockwise: this.primitiveClockwise.checked, reverseDirection: this.primitiveReverse.checked,
		} : draft.kind === 'gear' ? { type: draft.kind, ...values, ...this.inchModule(values), ...this.gearChoices() }
			: { type: draft.kind, ...values }) as PrimitiveShape;
		if (!validShape(shape)) return;
		return { kind: 'primitive', ...settings, ...draft.profile, point, planePoint, pointOffset: pointOffset || undefined, shape, ...(pointReference ? { pointReference } : {}) };
	}

	/** The gear shape the fields describe, when every field holds a valid number. */
	private readGearShape(draft: PrimitiveDraft): GearShape | undefined {
		const gearType = this.primitiveGearType.value;
		const mate = this.gearMate();
		const active = activeDimensions(draft.kind, 'revolution_pitch', 'solid', gearType, mate !== undefined, { bore: this.primitiveGearBoreType.value, pitch: this.pitchType(), flanges: this.flanges() });
		const values = Object.fromEntries(dimensionKeys('gear').map(key =>
			[key, active.includes(key) ? this.workspace.fieldNumber(input(dimensionId(key))) : defaultDimension('gear', key)]));
		const position = mate !== undefined && !active.includes('matePosition') ? 0 : this.workspace.fieldNumber(input(dimensionId('matePosition')));
		const shape = { type: 'gear', ...values, ...this.inchModule(values), ...this.gearChoices(),
			...(mate === undefined ? {} : { mate: { gear: mate, position } }) } as GearShape;
		return dimensionKeys('gear').every(key => Number.isFinite(values[key])) && (mate === undefined || Number.isFinite(position))
			? shape : undefined;
	}

	private describeGear(shape: GearShape, partner?: GearShape): string {
		const { pitch, tip, root } = gearDiameters(shape);
		const format = (value: number, digits = 1000) => this.workspace.number.format(Math.round(value * digits) / digits);
		if (shape.gearType === 'belt') {
			if (!partner) return '';
			const { label, pitch: step } = beltProfile(shape.belt);
			const { distance, ratio = 1 } = gearMesh(shape, partner);
			return [label, `Length ${format(step * shape.teeth)} mm`, `Center distance ${format(distance)} mm`, `Ratio ${format(ratio)}`, `Thickness ${format(beltThickness(shape))} mm`].join(' · ');
		}
		if (shape.gearType === 'pulley') {
			const sizes = [...(partner ? [`${beltProfile(shape.belt).label}, ${shape.teeth} teeth`] : []), `Pitch Ø ${format(pitch)} mm`, `Outside Ø ${format(tip)} mm`, `Root Ø ${format(root)} mm`];
			if (shape.flanges !== 'none') {
				sizes.push(`Flange Ø ${format(tip + 2 * shape.flangeHeight)} mm`, `Overall length ${format(pulleyLength(shape))} mm`);
			}
			const { label, minTeeth = 10 } = beltProfile(shape.belt);
			if (shape.teeth < minTeeth) sizes.push(`Standard ${label} pulleys have at least ${minTeeth} teeth`);
			return sizes.join(' · ');
		}
		// An inch gear shows its sizes in inches too.
		const inch = shape.pitchType === 'diametral_pitch';
		const mm = (value: number) => inch ? `${format(value)} mm (${format(value / 25.4, 10000)} in)` : `${format(value)} mm`;
		const parts = shape.gearType === 'rack'
			? [`Pitch ${mm(pitch)}`, `Length ${mm(pitch * shape.teeth)}`, `Tooth height ${mm(tip + root)}`]
			: [`Pitch Ø ${mm(pitch)}`, `Tip Ø ${mm(tip)}`, `Root Ø ${mm(root)}`];
		parts.unshift(inch ? `${format(shape.diametralPitch, 1000)} DP = module ${format(shape.module, 10000)} mm` : '');
		if (!parts[0]) parts.shift();
		if (isWorm(shape.gearType)) {
			const lead = wormLead(shape) * 180 / Math.PI;
			parts.push(`${gearHands[shape.hand]} hand, lead angle ${format(lead, 100)}°`);
			if (shape.gearType === 'worm') parts.push(`Lead ${mm(Math.PI * shape.module * shape.starts)}`);
			if (partner) {
				const mesh = gearMesh(shape, partner);
				parts.push(`Center distance ${mm(mesh.distance)}`);
				const wheel = shape.gearType === 'worm_wheel' ? shape : partner;
				parts.push(`Ratio ${format(wheel.teeth / wheel.starts, 1000)}:1`);
			}
			if (lead > 15 && lead <= 45) parts.push('Over 15° the worm wheel can drive the worm back');
			return parts.join(' · ');
		}
		if (shape.gearType !== 'spur' && shape.helix > 0) {
			parts.push(`${gearHands[shape.hand]} hand ${format(shape.helix, 100)}°`);
		}
		if (shape.gearType === 'bevel') {
			const cone = bevelCone(shape);
			parts.push(`Cone distance ${mm(cone.distance)}`, `Pitch angle ${format(cone.angle * 180 / Math.PI, 100)}°`);
			if (shape.width > cone.distance / 3) parts.push('Face width over a third of the cone distance');
			if (partner) parts.push(`Ratio ${format(shape.teeth / partner.teeth, 1000)}`);
			return parts.join(' · ');
		}
		if (partner) {
			const mesh = gearMesh(shape, partner);
			parts.push(`Center distance ${mm(mesh.distance)}`);
			if (mesh.ratio !== undefined) parts.push(`Ratio ${format(mesh.ratio, 1000)}`);
			if (mesh.transverse !== undefined) parts.push(`Contact ratio ${format(mesh.transverse, 100)}`);
			if (mesh.overlap !== undefined) parts.push(`Overlap ratio ${format(mesh.overlap, 100)}`);
			if (shape.gearType === 'herringbone' && shape.width !== partner.width) parts.push('Use the same face width as the partner so the helices turn back together');
		}
		const beta = shape.gearType === 'spur' ? 0 : shape.helix * Math.PI / 180;
		const alphaT = Math.atan(Math.tan(shape.pressureAngle * Math.PI / 180) / Math.cos(beta));
		const ratio = Math.sin(alphaT) ** 2 / Math.cos(beta);
		const external = shape.gearType !== 'internal' && shape.gearType !== 'rack';
		if (external && shape.teeth * ratio / 2 < shape.addendum - shape.shift) {
			parts.push(`Undercut: use a profile shift of at least ${format(Math.ceil((shape.addendum - shape.teeth * ratio / 2) * 100) / 100)}`);
		}
		return parts.join(' · ');
	}

	/** The built steps a meshing gear's preview needs: the gears it meshes with, back to the
	 * first, made as new bodies; everything before it when one of them stands on a face. */
	private gearChainSteps(mate: number): ModelStep[] {
		const steps = this.workspace.profileSteps();
		const chain: ModelStep[] = [];
		for (let id: number | undefined = mate; id !== undefined;) {
			const step = steps.find(candidate => candidate.id === id);
			if (step?.kind !== 'primitive' || step.shape.type !== 'gear' || chain.includes(step)) return chain.reverse();
			if (step.support) return steps;
			chain.push({ ...step, operation: 'new', target: null });
			id = step.shape.mate?.gear;
		}
		return chain.reverse();
	}

	private primitiveModelStep(feature: SolidPrimitiveFeature, resolvedPath?: SweepPathStep[]): PrimitiveModelStep | undefined {
		const { kind, id, operation, target } = feature;
		if (kind === 'primitive') {
			const { support, plane, point, planePoint, pointOffset, shape } = feature;
			return { kind, id, operation, target, support, plane, point, planePoint, pointOffset, shape: primitiveStepShape(shape, this.gearShape) };
		}
		const { chainSelection, diameter, wall } = feature;
		const path = resolvedPath ?? this.workspace.liveSweepPath(feature.path, chainSelection).pathSteps;
		if (path.length) return { kind, id, operation, target, path, chainSelection, diameter, wall };
	}

	private dispatchPrimitivePreview(): void {
		if (!this.primitivePreviewWanted || this.primitivePreviewInFlight || this.primitivePreviewTimer !== undefined) return;
		this.primitivePreviewInFlight = true;
		this.workspace.modelWorker.send(this.primitivePreviewWanted);
	}

	private requestPrimitivePreview(step?: PrimitiveModelStep, steps: ModelStep[] = []): void {
		const key = step ? modelPreviewKey(steps, step) : '';
		if (key === this.primitivePreviewKey) return;
		this.primitivePreviewKey = key;
		this.confirmPopupRequest = undefined;
		this.primitivePreviewReady = false;
		window.clearTimeout(this.primitivePreviewTimer);
		this.primitivePreviewTimer = undefined;
		this.primitivePreviewWanted = undefined;
		if (this.primitiveDraft) this.primitiveDraft.previewError = undefined;
		if (!step) {
			if (!this.workspace.previewHold) this.workspace.view?.setPrimitivePreview();
			return;
		}
		this.primitivePreviewWanted = { type: 'primitive-preview', request: this.workspace.nextRequest(), steps, step };
		this.primitivePreviewTimer = window.setTimeout(() => {
			this.primitivePreviewTimer = undefined;
			this.dispatchPrimitivePreview();
		}, 80);
	}

	syncPrimitive(): void {
		const draft = this.primitiveDraft;
		if (!draft || this.workspace.documents.isOpening) {
			this.primitivePopup.hide();
			this.syncCoilGizmo();
			this.requestPrimitivePreview();
			if (this.pipeSelectionActive && this.workspace.tool !== 'sweep') this.workspace.view?.setSweepSelection([], [], [], [], []);
			this.pipeSelectionActive = false;
			this.pipeChainKey = '';
			this.pipeChain = [];
			return;
		}
		this.loadPrimitiveFaceFrame(draft);
		const plane = this.primitiveProfileFrame(draft);
		const checking = draft.pending ? 'Wait until the geometry is checked.' : undefined;
		const isPipe = draft.kind === 'pipe';
		const isCoil = draft.kind === 'coil';
		const isGear = draft.kind === 'gear';
		element('primitive-cylinder-modes').hidden = draft.kind !== this.cylinderMode;
		for (const { mode, control } of this.cylinderModeButtons) {
			const active = draft.kind === mode;
			control.classList.toggle('active', active);
			control.setAttribute('aria-pressed', String(active));
			setBlocked(control, checking, control.title.split('\n')[0]);
		}
		const isPulley = isGear && this.primitiveGearType.value === 'pulley';
		const isBelt = isGear && this.primitiveGearType.value === 'belt';
		const isDrive = isPulley || isBelt;
		if (isGear) this.setGearPartners(draft.feature?.id);
		const mate = isGear ? this.gearMate() : undefined;
		const mated = mate !== undefined;
		for (const field of ['profile', 'point']) element(`primitive-${field}-row`).hidden = isPipe || mated;
		for (const field of ['path', 'chain', 'pipe-type']) element(`primitive-${field}-row`).hidden = !isPipe;
		for (const field of ['coil-type', 'section', 'clockwise', 'reverse']) element(`primitive-${field}-row`).hidden = !isCoil;
		element('primitive-gear-type-row').hidden = !isGear;
		element('primitive-gear-mate-row').hidden = !isGear;
		element('primitive-gear-belt-row').hidden = !isPulley || mated;
		element('primitive-gear-flanges-row').hidden = !isPulley;
		element('primitive-gear-hand-row').hidden = !isGear || isDrive || mated || this.primitiveGearType.value === 'spur' || this.primitiveGearType.value === 'bevel';
		// A worm's face width is its length, and a belt has two pulleys, one of them around the other.
		const labels: [PrimitiveDimension, string | undefined][] = [
			['width', isGear && this.primitiveGearType.value === 'worm' ? 'Length' : undefined], ['teeth', isBelt ? 'Belt Teeth' : undefined],
			['mateTeeth', isBelt ? 'Second Pulley Teeth' : undefined], ['matePosition', isBelt ? 'Direction' : undefined],
		];
		for (const [key, text] of labels) {
			const label = this.dimensionFields.find(field => field.key === key)?.row.querySelector('label');
			if (label) label.textContent = text ?? primitiveDimensions[key][0];
		}
		const partnerShape = mate === undefined ? undefined : this.gearShape(mate);
		const positionUnit = this.dimensionFields.find(field => field.key === 'matePosition')?.field.nextElementSibling;
		if (positionUnit) positionUnit.textContent = partnerShape?.gearType === 'rack' ? 'mm' : '°';
		const active = activeDimensions(draft.kind, this.primitiveCoilType.value as CoilType, this.primitivePipeType.value as PipeType,
			this.primitiveGearType.value, mated, { bore: this.primitiveGearBoreType.value, partner: partnerShape?.gearType, pitch: this.pitchType(), flanges: this.flanges() });
		if (!isPipe && !isGear && plane && draft.point && !draft.pickingPoint && !draft.pickingProfile && !draft.pending
			&& this.primitivePlacementPoint(draft, plane)) {
			this.primitivePopup.sync(active.map(key => {
				const [label, unit] = primitiveDimensions[key];
				return { id: dimensionId(key), label, unit };
			}));
		} else this.primitivePopup.hide(true);
		element('primitive-gear-pitch-type-row').hidden = !isGear || isDrive || mated;
		element('primitive-gear-standard-row').hidden = !isGear || isDrive;
		if (isGear) {
			const values = Object.fromEntries(active.map(key => [key, this.workspace.fieldNumber(input(dimensionId(key)))]));
			// A meshing gear keeps its partner's pressure angle: standards with another are not offered.
			const alpha = partnerShape?.pressureAngle;
			for (const option of Array.from(this.primitiveGearStandard.options)) {
				option.disabled = alpha !== undefined && option.value !== '' && toothStandards[option.value as ToothStandardId].pressureAngle !== alpha;
			}
			this.primitiveGearStandard.value = toothStandardOf(alpha === undefined ? values : { ...values, pressureAngle: alpha },
				alpha === undefined ? active : [...active, 'pressureAngle']) ?? '';
		}
		element('primitive-gear-bore-type-row').hidden = !isGear || !active.includes('bore');
		const ratioField = input(dimensionId('gearRatio'));
		const partnerTeeth = this.partnerTeeth();
		const teeth = this.workspace.fieldNumber(input(dimensionId('teeth')));
		if (active.includes('gearRatio') && document.activeElement !== ratioField && partnerTeeth && teeth > 0) {
			ratioField.value = String(Math.round(teeth / partnerTeeth * 1000) / 1000);
		}
		for (const { key, row } of this.dimensionFields) row.hidden = !active.includes(key);
		// Shown in the tool's own order: a gear's module and teeth come before its width.
		// Moving a row takes the focus from its field, so rows move only when the order changes.
		const container = element('primitive-dimensions');
		const rows = active.flatMap(key => this.dimensionFields.find(field => field.key === key)?.row ?? []);
		const shown = Array.from(container.children).filter(row => rows.includes(row as HTMLDivElement));
		if (rows.some((row, index) => shown[index] !== row)) container.append(...rows);
		element('primitive-target-row').hidden = this.primitiveOperation.value === 'new';
		const profile = button('primitive-profile');
		profile.textContent = draft.profileName ?? (draft.profile?.support ? 'Planar face'
			: draft.profile?.plane && 'axis' in draft.profile.plane ? draft.profile.plane.axis
			: draft.profile ? 'Construction plane' : 'Select');
		profile.setAttribute('aria-pressed', String(draft.pickingProfile && !isPipe));
		profile.classList.toggle('empty', !draft.profile);
		setBlocked(profile, checking);
		const point = button('primitive-point');
		const isPlanePoint = draft.point?.kind === 'plane';
		const reference = draft.point?.kind === 'reference' ? this.referencePosition(draft.point) : undefined;
		const missingPoint = draft.point?.kind === 'reference' && !reference;
		point.textContent = reference ? reference.map(value => this.workspace.number.format(value)).join(', ')
			: missingPoint ? 'Point unavailable' : isPlanePoint ? 'Free point' : 'Select';
		point.setAttribute('aria-pressed', String(draft.pickingPoint && !draft.pickingProfile));
		point.classList.toggle('empty', !draft.point);
		setBlocked(point, checking ?? (draft.pickingProfile || !draft.profile ? 'Select the plane first.' : !plane ? 'Wait until the plane is loaded.' : undefined));
		element('primitive-point-coordinates').hidden = !isPlanePoint || draft.pickingProfile || mated;
		element('primitive-point-offset-row').hidden = draft.point?.kind !== 'reference' || draft.pickingProfile || mated;
		let pathSteps: SweepPathStep[] | undefined;
		if (isPipe) {
			const pathInputs = this.workspace.liveSweepPath(draft.path, this.primitiveChain.checked);
			const { polylines, edgePicks } = pathInputs;
			pathSteps = pathInputs.pathSteps;
			const steps = this.workspace.profileSteps();
			const key = this.primitiveChain.checked && edgePicks.length ? modelPreviewKey(steps, edgePicks) : '';
			if (key !== this.pipeChainKey) {
				this.pipeChainKey = key;
				this.pipeChain = [];
				this.pipeChainRequest = this.workspace.nextRequest();
				if (key) this.workspace.modelWorker.send({ type: 'edge-chain', request: this.pipeChainRequest, steps, edges: edgePicks });
			}
			const count = polylines.length + edgePicks.length;
			const path = element('primitive-path');
			path.textContent = count ? `${count} selected` : 'Select in 3D';
			path.classList.toggle('empty', !count);
			button('primitive-clear-path').hidden = !draft.path.length;
			setBlocked(button('primitive-clear-path'), checking);
			this.workspace.view?.setSweepSelection([], [], polylines, edgePicks, this.pipeChain);
			this.pipeSelectionActive = true;
		} else if (this.pipeSelectionActive) {
			this.workspace.view?.setSweepSelection([], [], [], [], []);
			this.pipeSelectionActive = false;
			this.pipeChainKey = '';
			this.pipeChain = [];
		}
		const feature = this.readPrimitiveFeature(draft);
		this.syncCoilGizmo(draft.pickingPoint || draft.pending ? undefined : feature, plane);
		const rawGear = isGear ? this.readGearShape(draft) : undefined;
		const resolvedGear = rawGear && resolveGear(rawGear, this.gearShape);
		const gearShape = resolvedGear && !('error' in resolvedGear) ? resolvedGear.shape : undefined;
		// A belt has nothing to choose before there is a pulley.
		const noPulley = rawGear?.gearType === 'belt' && !rawGear.mate && !this.gearFeatures(this.primitiveDraft?.feature?.id).length;
		const gearProblem = noPulley ? 'Make a belt pulley first: the belt goes around it.'
			: resolvedGear && 'error' in resolvedGear ? resolvedGear.error : gearShape && gearError(gearShape);
		const gearInfo = element('primitive-gear-info');
		gearInfo.textContent = gearShape && resolvedGear && !('error' in resolvedGear) ? this.describeGear(gearShape, resolvedGear.partner) : '';
		gearInfo.hidden = !gearInfo.textContent;
		const step = feature && this.primitiveModelStep(feature, pathSteps);
		const previewStep = step?.kind === 'primitive' && plane && !mated ? { ...step, support: null, plane } : step;
		const needsPathBodies = previewStep?.kind === 'pipe' && previewStep.path.some(item => item.kind === 'edge' || (item.kind === 'sketch' && item.support));
		this.requestPrimitivePreview(previewStep, needsPathBodies ? this.workspace.profileSteps()
			: mate !== undefined ? this.gearChainSteps(mate) : []);
		const hint = element('primitive-hint');
		hint.textContent = draft.error ?? (draft.pending ? 'Checking geometry…'
			: isPipe && !pathSteps?.length ? draft.path.length ? 'The path is unavailable. Clear it and select it again.' : 'Select sketch curves, body edges or splines to define the path.'
			: mated ? gearProblem ?? draft.previewError ?? (!this.primitivePreviewReady && step ? 'Updating preview…' : '')
			: !isPipe && draft.pickingProfile ? 'Select an origin plane, construction plane or planar face.'
			: !isPipe && !plane ? 'Loading the placement plane…'
			: !isPipe && draft.pickingPoint ? 'Pick a point on the plane grid or select a reference point. Hold Alt to pick only on the plane.'
			: missingPoint ? 'The selected point is unavailable. Select a point again.'
			: gearProblem ?? draft.previewError ?? (!this.primitivePreviewReady && step ? 'Updating preview…' : ''));
		hint.hidden = !hint.textContent;
		// Problems with the values read in red; guidance and progress do not.
		const problem = draft.error ?? (draft.pending || (isPipe && !pathSteps?.length) ? undefined
			: mated ? gearProblem ?? draft.previewError
			: !isPipe && (draft.pickingProfile || !plane || draft.pickingPoint) ? undefined
			: missingPoint ? hint.textContent : gearProblem ?? draft.previewError);
		hint.toggleAttribute('data-error', Boolean(problem) && hint.textContent === problem);
		const missingTarget = step && step.operation !== 'new' && step.target === null;
		const canApply = !draft.pending && !draft.pickingPoint && step && this.primitivePreviewReady && !missingTarget;
		setBlocked(this.primitiveApply, canApply ? undefined
			: hint.textContent || (missingTarget ? needsTarget : !step ? 'Enter valid dimensions.' : waitFor.preview));
	}

	private async applyPrimitive(): Promise<void> {
		const draft = this.primitiveDraft;
		if (!draft || this.workspace.documents.isOpening || this.primitiveApply.disabled) return;
		const feature = this.readPrimitiveFeature(draft);
		if (!feature) return;
		const step = this.primitiveModelStep(feature);
		if (!step) return;
		this.workspace.saveFeatureExpressions(feature);
		const activeProject = this.workspace.documents.project;
		const version = this.workspace.modelBuild.buildSequence;
		draft.error = undefined;
		draft.pending = true;
		this.syncPrimitive();
		this.workspace.refreshConstruction();
		try {
			await this.workspace.modelBuild.whenPrepared;
			if (this.primitiveDraft !== draft || this.workspace.documents.isOpening || this.workspace.documents.project !== activeProject || this.workspace.modelBuild.buildSequence !== version) return;
			if (this.workspace.modelBuild.builtSteps.length && this.workspace.modelBuild.preparedSequence !== version) throw new Error('Wait for the model rebuild to finish before creating the primitive.');
			await this.workspace.modelWorker.bodyIds([...this.workspace.profileSteps(), step], feature.id);
			if (this.primitiveDraft !== draft || this.workspace.documents.isOpening || this.workspace.documents.project !== activeProject || this.workspace.modelBuild.buildSequence !== version) return;
			const latest = this.readPrimitiveFeature(draft);
			if (!latest) return;
			this.workspace.saveFeatureExpressions(latest);
			if (JSON.stringify(latest) !== JSON.stringify(feature)) return;
			const index = this.workspace.featureIndexById(draft.feature?.id);
			if (draft.feature && index < 0) return;
			const previous = this.workspace.documents.project.features[index];
			const changed = JSON.stringify(previous) !== JSON.stringify(feature);
			if (changed) {
				const before = this.workspace.checkpoint();
				if (previous) this.workspace.documents.project.features[index] = feature;
				else this.workspace.insertFeature(feature);
				this.workspace.history.record(before);
			}
			const rolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
			if (this.primitivePreviewReady && (changed || rolledBack)) this.workspace.holdToolPreview('primitive');
			this.workspace.selectedFeatureId = feature.id;
			this.workspace.tool = 'select';
			this.workspace.updateInspector();
			if (changed && !rolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : feature);
		} catch (error) {
			if (this.primitiveDraft === draft) draft.error = error instanceof Error ? error.message : String(error);
		} finally {
			if (this.primitiveDraft === draft) {
				draft.pending = false;
				this.syncPrimitive();
				this.workspace.refreshConstruction();
			}
		}
	}

	receivePrimitivePreview(data: Extract<ModelResult, { type: 'primitive-preview' }>): void {
		this.primitivePreviewInFlight = false;
		const wanted = this.primitivePreviewWanted;
		if (this.primitiveDraft && !this.workspace.documents.isOpening && data.request === wanted?.request) {
			this.primitivePreviewWanted = undefined;
			this.primitivePreviewReady = Boolean(data.mesh);
			this.primitiveDraft.previewError = data.failure;
			this.workspace.view?.setPrimitivePreview(data.mesh, wanted.step.operation);
			this.syncPrimitive();
			if (this.confirmPopupRequest === data.request && this.primitivePopup.isOpen()) {
				this.confirmPopupRequest = undefined;
				this.primitiveApply.click();
			}
		}
		this.dispatchPrimitivePreview();
	}

	receivePipeChain(data: Extract<ModelResult, { type: 'edge-chain' }>): boolean {
		if (this.workspace.tool !== 'primitive' || this.primitiveDraft?.kind !== 'pipe' || data.request !== this.pipeChainRequest || this.workspace.documents.isOpening) return false;
		this.pipeChain = data.chain ?? [];
		this.syncPrimitive();
		return true;
	}
}
