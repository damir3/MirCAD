import { beltDistance, beltGroove, beltProfile, beltProfiles, beltTooth, type BeltGroove, type BeltId } from './beltCatalog';

export const primitiveNames = {
	box: 'Box', cylinder: 'Cylinder', cone: 'Cone', sphere: 'Sphere', torus: 'Torus', coil: 'Coil', gear: 'Gear', pipe: 'Pipe',
} as const;

export type PrimitiveTool = keyof typeof primitiveNames;
export type CoilType = 'revolution_pitch' | 'revolution_height' | 'height_pitch' | 'spiral';
export type CoilSection = 'circular' | 'square' | 'triangular_external' | 'triangular_internal';
export type PipeType = 'solid' | 'hollow';
export type GearType = 'spur' | 'helical' | 'herringbone' | 'internal' | 'rack' | 'bevel' | 'worm' | 'worm_wheel' | 'pulley' | 'belt';
export type GearHand = 'right' | 'left';
export type BoreType = 'round' | 'keyway' | 'd_flat';
export type PitchType = 'module' | 'diametral_pitch';
export type FlangeEnds = 'none' | 'both' | 'start' | 'end';

export const gearTypes: Record<GearType, string> = {
	spur: 'Spur', helical: 'Helical', herringbone: 'Herringbone', internal: 'Internal', rack: 'Rack', bevel: 'Bevel',
	worm: 'Worm', worm_wheel: 'Worm Wheel', pulley: 'Belt Pulley', belt: 'Timing Belt',
};
export const gearHands: Record<GearHand, string> = { right: 'Right', left: 'Left' };
export const boreTypes: Record<BoreType, string> = { round: 'Round', keyway: 'Keyway', d_flat: 'D-Flat' };
export const flangeEnds: Record<FlangeEnds, string> = { none: 'None', both: 'Both Ends', start: 'Start', end: 'End' };
export const pitchTypes: Record<PitchType, string> = { module: 'Module (mm)', diametral_pitch: 'Diametral Pitch (in)' };

/** The tooth proportions of a standard basic rack, in modules, and the backlash it is cut with. */
export interface ToothStandard { label: string; pressureAngle: number; addendum: number; clearance: number; rootRadius: number; backlash: number }
/** The catalog of tooth standards. The default fits 3D printing; the rest are cut with no backlash. */
export const toothStandards = {
	print: { label: '3D Printing (20°, play)', pressureAngle: 20, addendum: 1, clearance: 0.3, rootRadius: 0.38, backlash: 0.15 },
	iso_a: { label: 'ISO 53 Profile A', pressureAngle: 20, addendum: 1, clearance: 0.25, rootRadius: 0.38, backlash: 0 },
	iso_b: { label: 'ISO 53 B / AGMA 20° Full Depth', pressureAngle: 20, addendum: 1, clearance: 0.25, rootRadius: 0.3, backlash: 0 },
	iso_c: { label: 'ISO 53 Profile C', pressureAngle: 20, addendum: 1, clearance: 0.25, rootRadius: 0.25, backlash: 0 },
	iso_d: { label: 'ISO 53 Profile D', pressureAngle: 20, addendum: 1, clearance: 0.4, rootRadius: 0.39, backlash: 0 },
	agma_25: { label: 'AGMA 25° Full Depth', pressureAngle: 25, addendum: 1, clearance: 0.25, rootRadius: 0.3, backlash: 0 },
	agma_14_5: { label: '14.5° Full Depth (legacy)', pressureAngle: 14.5, addendum: 1, clearance: 0.157, rootRadius: 0.209, backlash: 0 },
} satisfies Record<string, ToothStandard>;
export type ToothStandardId = keyof typeof toothStandards;
const standardKeys = ['pressureAngle', 'addendum', 'clearance', 'rootRadius', 'backlash'] as const;

/** The standard whose values the shown fields hold, or undefined for custom proportions. */
export function toothStandardOf(values: Partial<Record<PrimitiveDimension, number>>, active: readonly PrimitiveDimension[]): ToothStandardId | undefined {
	const shown = standardKeys.filter(key => active.includes(key));
	return (Object.keys(toothStandards) as ToothStandardId[]).find(id =>
		shown.every(key => Math.abs((values[key] ?? NaN) - toothStandards[id][key]) < 1e-9));
}

/** The standard values of the fields a tooth standard sets among `active`. */
export function toothStandardValues(id: ToothStandardId, active: readonly PrimitiveDimension[]): Partial<Record<PrimitiveDimension, number>> {
	return Object.fromEntries(standardKeys.filter(key => active.includes(key)).map(key => [key, toothStandards[id][key]]));
}

/** Preferred modules, ISO 54 series I then II, and the usual diametral pitches, offered in their fields. */
export const moduleSeries = [0.5, 0.6, 0.8, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 16, 20, 25, 32, 40, 50,
	0.55, 0.7, 0.9, 1.125, 1.375, 1.75, 2.25, 2.75, 3.5, 4.5, 5.5, 7, 9, 11, 14, 18, 22, 28, 36, 45];
export const diametralPitchSeries = [64, 48, 40, 32, 24, 20, 16, 12, 10, 8, 6, 5, 4, 3, 2.5, 2];

export const coilTypes: Record<CoilType, string> = {
	revolution_pitch: 'Revolution and Pitch', revolution_height: 'Revolution and Height',
	height_pitch: 'Height and Pitch', spiral: 'Spiral',
};
export const coilSections: Record<CoilSection, string> = {
	circular: 'Circular', square: 'Square',
	triangular_external: 'Triangular (External)', triangular_internal: 'Triangular (Internal)',
};

export type PrimitiveShape =
	| { type: 'box'; length: number; width: number; height: number }
	| { type: 'cylinder'; diameter: number; height: number }
	| { type: 'cone'; diameter: number; topDiameter: number; height: number }
	| { type: 'sphere'; radius: number }
	| { type: 'torus'; majorRadius: number; minorRadius: number }
	| { type: 'coil'; coilType: CoilType; diameter: number; revolutions: number; pitch: number; height: number;
		/** How far the coil widens as it goes, degrees from its axis; a spiral does not use it. */
		coilAngle: number;
		sectionSize: number; section: CoilSection; startAngle: number; clockwise: boolean; reverseDirection: boolean }
	| { type: 'gear'; gearType: GearType; module: number; teeth: number; pressureAngle: number; shift: number;
		addendum: number; clearance: number; rootRadius: number; backlash: number; width: number; bore: number;
		rim: number; base: number; phase: number; helix: number; hand: GearHand;
		/** A bevel gear's: the teeth of the bevel gear it is made for and the angle between their axes.
		 * A belt's: the teeth of its second pulley. */
		mateTeeth: number; shaftAngle: number;
		/** A worm's starts and pitch diameter; a worm wheel's are those of its worm. */
		starts: number; wormDiameter: number;
		/** The bore's shape: a keyway or a D-flat on the gear's x axis. */
		boreType: BoreType; keyWidth: number; keyDepth: number; flatDepth: number;
		/** The 45° chamfer on the teeth's tips at both faces, mm (0 for none). */
		chamfer: number;
		/** Whether the module or the diametral pitch (teeth per inch of pitch diameter) sets the
		 * tooth size; an inch gear's module is 25.4 / diametralPitch. */
		pitchType: PitchType; diametralPitch: number;
		/** A belt pulley's belt, its backlash (how much wider than the belt's profile each groove is: half of it is
		 * on each side of the belt's tooth and under it), and the flanges beside the toothed rim, which is as wide
		 * as the width. The belt sets the tooth size. A timing belt goes around the pulley it meshes with and has
		 * its profile; its second pulley meshes with the belt. A belt's backlash makes its teeth smaller in
		 * the same way, and a negative one the whole belt larger: cut out of a body, it leaves a slot that holds the belt. */
		belt: BeltId; groovePlay: number; flanges: FlangeEnds; flangeHeight: number; flangeThickness: number;
		/** The gear this one meshes with (its feature id), and where: degrees about a round gear's
		 * axis, mm along a rack. The mate takes that gear's module, pressure angle, helix and plane. */
		mate?: { gear: number; position: number } };

export type GearShape = Extract<PrimitiveShape, { type: 'gear' }>;

export const primitiveDimensions = {
	length: ['Length', 'mm', 10],
	width: ['Width', 'mm', 10],
	diameter: ['Diameter', 'mm', 10],
	topDiameter: ['Top Diameter', 'mm', 0],
	height: ['Height', 'mm', 10],
	radius: ['Radius', 'mm', 5],
	majorRadius: ['Major Radius', 'mm', 5],
	minorRadius: ['Minor Radius', 'mm', 2],
	revolutions: ['Revolutions', '', 3],
	pitch: ['Pitch', 'mm', 5],
	coilAngle: ['Coil Angle', '°', 0],
	sectionSize: ['Section Size', 'mm', 3],
	startAngle: ['Start Angle', '°', 0],
	wall: ['Wall', 'mm', 1],
	module: ['Module', 'mm', 1],
	diametralPitch: ['Diametral Pitch', '1/in', 24],
	teeth: ['Teeth', '', 20],
	starts: ['Starts', '', 1],
	wormDiameter: ['Worm Diameter', 'mm', 10],
	pressureAngle: ['Pressure Angle', '°', 20],
	shift: ['Profile Shift', '× m', 0],
	addendum: ['Addendum', '× m', 1],
	clearance: ['Clearance', '× m', 0.3],
	rootRadius: ['Root Radius', '× m', 0.38],
	backlash: ['Backlash', 'mm', 0.15],
	chamfer: ['Tip Chamfer', 'mm', 0],
	groovePlay: ['Backlash', 'mm', 0],
	flangeHeight: ['Flange Height', 'mm', 1.5],
	flangeThickness: ['Flange Thickness', 'mm', 1],
	bore: ['Bore', 'mm', 0],
	keyWidth: ['Key Width', 'mm', 2],
	keyDepth: ['Key Depth', 'mm', 1],
	flatDepth: ['Flat Depth', 'mm', 0.5],
	rim: ['Rim Diameter', 'mm', 30],
	base: ['Base Height', 'mm', 3],
	phase: ['Phase', '°', 0],
	helix: ['Helix Angle', '°', 0],
	mateTeeth: ['Mate Teeth', '', 30],
	shaftAngle: ['Shaft Angle', '°', 90],
	matePosition: ['Mesh Position', '°', 0],
	gearRatio: ['Ratio', ': 1', 1],
} as const;

export type PrimitiveDimension = keyof typeof primitiveDimensions;
const shapeDimensions: Record<PrimitiveTool, readonly PrimitiveDimension[]> = {
	box: ['length', 'width', 'height'],
	cylinder: ['diameter', 'height'],
	cone: ['diameter', 'topDiameter', 'height'],
	sphere: ['radius'],
	torus: ['majorRadius', 'minorRadius'],
	coil: ['diameter', 'revolutions', 'pitch', 'height', 'coilAngle', 'sectionSize', 'startAngle'],
	gear: ['module', 'diametralPitch', 'teeth', 'starts', 'wormDiameter', 'pressureAngle', 'helix', 'shift', 'addendum', 'clearance', 'rootRadius', 'backlash', 'width', 'chamfer',
		'groovePlay', 'flangeHeight', 'flangeThickness',
		'bore', 'keyWidth', 'keyDepth', 'flatDepth', 'rim', 'base', 'mateTeeth', 'shaftAngle', 'phase'],
	pipe: ['diameter', 'wall'],
};

export function dimensionKeys(tool: PrimitiveTool): readonly PrimitiveDimension[] {
	return shapeDimensions[tool];
}

const gearOnly: Partial<Record<GearType, PrimitiveDimension>> = { spur: 'bore', helical: 'bore', herringbone: 'bore', internal: 'rim', rack: 'base', bevel: 'bore',
	worm: 'bore', worm_wheel: 'bore', pulley: 'bore' };
const bevelOnly: readonly PrimitiveDimension[] = ['mateTeeth', 'shaftAngle'];
const wormOnly: readonly PrimitiveDimension[] = ['starts', 'wormDiameter'];
const flangeOnly: readonly PrimitiveDimension[] = ['flangeHeight', 'flangeThickness'];
const pulleyOnly: readonly PrimitiveDimension[] = ['groovePlay', ...flangeOnly];
/** What a pulley has besides these; the rest of its teeth follows from its belt. */
const onPulley: readonly PrimitiveDimension[] = ['teeth', 'width', 'bore', 'keyWidth', 'keyDepth', 'flatDepth', 'phase'];
/** What a belt has: its own teeth, its width, the teeth of its second pulley and the backlash of its teeth. */
const onBelt: readonly PrimitiveDimension[] = ['teeth', 'width', 'mateTeeth', 'groovePlay'];
/** A worm's teeth are its starts; its thread has no profile shift or rounded root. */
const notOnWorm: readonly PrimitiveDimension[] = ['teeth', 'shift', 'rootRadius'];
/** What a gear that meshes with another takes from it instead of its own fields. */
const mateTaken: readonly PrimitiveDimension[] = ['module', 'diametralPitch', 'pressureAngle', 'helix', 'phase', 'mateTeeth', 'shaftAngle', 'starts', 'wormDiameter'];
/** Whether a gear type's helix comes from elsewhere or it has none. */
const noHelix = (gear: GearType) => gear === 'spur' || gear === 'bevel' || isWorm(gear);
export const isWorm = (gear: GearType) => gear === 'worm' || gear === 'worm_wheel';

/** Whether a type is a belt or its pulley: these mesh with each other only. */
export const isBeltDrive = (gear: GearType) => gear === 'pulley' || gear === 'belt';
/** Whether a gear of type `gear` can go on one of type `partner`, as far as the types tell: a belt on a pulley, a pulley in a belt. */
export const canMesh = (gear: GearType, partner: GearType) => isBeltDrive(gear) || isBeltDrive(partner)
	? gear !== partner && isBeltDrive(gear) && isBeltDrive(partner) : true;

/** Gear types whose tooth count follows from a ratio to the partner they mesh with. */
export function takesRatio(gear: GearType, partner: GearType): boolean {
	return gear !== 'bevel' && gear !== 'rack' && gear !== 'worm' && partner !== 'rack' && partner !== 'bevel' && !isBeltDrive(gear) && !isBeltDrive(partner);
}

export function activeDimensions(tool: PrimitiveTool, coil: CoilType, pipe: PipeType, gear: GearType = 'spur', mated = false,
	{ bore = 'round', partner, pitch = 'module', flanges = 'none' }: { bore?: BoreType; partner?: GearType; pitch?: PitchType; flanges?: FlangeEnds } = {}): readonly PrimitiveDimension[] {
	if (tool === 'gear' && gear === 'belt') return mated ? [...onBelt, 'matePosition'] : onBelt;
	if (tool === 'gear') {
		const bored = gearOnly[gear] === 'bore';
		const dimensions = shapeDimensions.gear.filter(key => (!Object.values(gearOnly).includes(key) || gearOnly[gear] === key)
			&& (gear === 'pulley' ? onPulley.includes(key) || pulleyOnly.includes(key) && (flanges !== 'none' || !flangeOnly.includes(key)) : !pulleyOnly.includes(key))
			&& (key !== 'chamfer' || gear !== 'bevel' && gear !== 'rack')
			&& (key !== 'module' || pitch === 'module') && (key !== 'diametralPitch' || pitch === 'diametral_pitch')
			&& (key !== 'keyWidth' && key !== 'keyDepth' || bored && bore === 'keyway') && (key !== 'flatDepth' || bored && bore === 'd_flat')
			&& (key !== 'helix' || !noHelix(gear)) && (!bevelOnly.includes(key) || gear === 'bevel')
			&& (!wormOnly.includes(key) || isWorm(gear)) && (gear !== 'worm' || !notOnWorm.includes(key))
			&& (!mated || (!mateTaken.includes(key) && (key !== 'teeth' || gear !== 'bevel' && gear !== 'pulley'))));
		// A belt's second pulley has one place in it.
		if (!mated || gear === 'pulley') return dimensions;
		// The ratio sits beside the tooth count it sets.
		const ratio = partner && takesRatio(gear, partner);
		return [...dimensions.flatMap(key => key === 'teeth' && ratio ? [key, 'gearRatio' as const] : [key]), 'matePosition'];
	}
	const hidden: readonly PrimitiveDimension[] = tool === 'pipe' && pipe === 'solid' ? ['wall']
		: tool === 'coil' ? coil === 'spiral' ? ['height', 'coilAngle'] : [coilDerived[coil]] : [];
	return shapeDimensions[tool].filter(key => !hidden.includes(key));
}

/** What follows from the two values that a coil's type names, as its height is its revolutions by its pitch. */
const coilDerived = { revolution_pitch: 'height', revolution_height: 'pitch', height_pitch: 'revolutions' } as const;

type CoilValues = Record<'revolutions' | 'pitch' | 'height', number>;

/** What changes to keep a coil's height equal to its revolutions by its pitch: the value that its
 * type leaves out, or the pitch when that is the height and an arrow has set it. */
export function coilFollower(type: CoilType, values: CoilValues, edited?: string): { key: keyof CoilValues; value: number } | undefined {
	if (type === 'spiral') return;
	const derived = coilDerived[type];
	const key = derived === 'height' && edited === 'height' ? 'pitch' : derived;
	const { revolutions, pitch, height } = values;
	const raw = key === 'height' ? revolutions * pitch : height / (key === 'pitch' ? revolutions : pitch);
	if (!Number.isFinite(raw) || raw <= 0) return;
	// A height of 20 in 3 turns has a pitch of 6.666666667, which has to give 20 again.
	const short = Math.round(raw * 1e4) / 1e4;
	return { key, value: short > 0 && Math.abs(raw - short) < 1e-5 ? short : Number(raw.toPrecision(10)) };
}

type CoilShape = Extract<PrimitiveShape, { type: 'coil' }>;

/** How far a coil goes along its axis, from the middle of its first turn to the last; a spiral stays flat. */
export function coilRise({ coilType, revolutions, pitch, height }: CoilShape): number | undefined {
	return coilType === 'spiral' ? undefined : coilType === 'revolution_pitch' ? revolutions * pitch : height;
}

/** How far a coil's section reaches from its middle towards the axis. The kernel keeps every spiral as far off as the widest section. */
export function coilReach({ coilType, section, sectionSize }: CoilShape): number {
	return sectionSize / (coilType === 'spiral' || section === 'triangular_internal' ? Math.sqrt(3) : section === 'triangular_external' ? Math.sqrt(12) : 2);
}

export function dimensionId(key: PrimitiveDimension): string {
	return `primitive-${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`;
}

export function defaultDimension(tool: PrimitiveTool, key: PrimitiveDimension): number {
	if (tool === 'coil' && key === 'height') return primitiveDimensions.revolutions[2] * primitiveDimensions.pitch[2];
	return primitiveDimensions[key][2];
}

const signedDimensions: readonly PrimitiveDimension[] = ['startAngle', 'coilAngle', 'shift', 'phase', 'matePosition', 'groovePlay'];
const nonnegativeDimensions: readonly PrimitiveDimension[] = ['topDiameter', 'clearance', 'rootRadius', 'backlash', 'bore', 'chamfer'];

export function validDimension(key: PrimitiveDimension, value: unknown): value is number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return false;
	if (key === 'teeth' || key === 'mateTeeth' || key === 'starts') return Number.isInteger(value) && value >= 1;
	if (key === 'coilAngle') return Math.abs(value) < 90;
	if (key === 'shaftAngle') return value > 0 && value < 180;
	if (key === 'pressureAngle') return value > 0 && value < 45;
	if (key === 'helix') return value >= 0 && value <= 45;
	return signedDimensions.includes(key) || (nonnegativeDimensions.includes(key) ? value >= 0 : value > 0);
}

const radians = (degrees: number) => degrees * Math.PI / 180;
const inv = (angle: number) => Math.tan(angle) - angle;

/** The angle whose involute function is `value`. */
function invInverse(value: number): number {
	let angle = Math.cbrt(3 * value);
	for (let i = 0; i < 30; i++) {
		const step = (inv(angle) - value) / Math.tan(angle) ** 2;
		angle -= step;
		if (Math.abs(step) < 1e-15) break;
	}
	return angle;
}

const isExternal = (type: GearType) => type === 'spur' || type === 'helical' || type === 'herringbone';

/** Signed helix angle, radians: positive for a right hand. A worm's and its wheel's is the
 * worm's lead angle. */
function signedHelix(shape: GearShape): number {
	const angle = isWorm(shape.gearType) ? wormLead(shape) : shape.gearType === 'spur' || shape.gearType === 'bevel' ? 0 : radians(shape.helix);
	return angle * (shape.hand === 'left' ? -1 : 1);
}

/** A worm's lead angle (its wheel's helix angle), radians. */
export function wormLead(shape: GearShape): number {
	return Math.atan(shape.starts * shape.module / shape.wormDiameter);
}

/** Transverse module and pressure angle (radians): a worm's module is axial and its
 * wheel's transverse already. */
function transverse(shape: GearShape): { mt: number; alphaT: number; beta: number } {
	const beta = Math.abs(signedHelix(shape));
	if (isWorm(shape.gearType)) return { mt: shape.module, alphaT: radians(shape.pressureAngle), beta };
	return { mt: shape.module / Math.cos(beta), alphaT: Math.atan(Math.tan(radians(shape.pressureAngle)) / Math.cos(beta)), beta };
}

/** Pitch, tip and root diameters of a gear shape, mm (for a rack: transverse pitch, tip height
 * and root depth about the datum line). Heights follow the normal module. */
/** A bevel gear's pitch cone: half its opening angle (radians) and its cone distance, mm. */
export function bevelCone(shape: GearShape): { angle: number; distance: number } {
	const shaft = radians(shape.shaftAngle);
	const angle = Math.atan2(Math.sin(shaft), shape.mateTeeth / shape.teeth + Math.cos(shaft));
	return { angle, distance: shape.module * shape.teeth / 2 / Math.sin(angle) };
}

export function gearDiameters(shape: GearShape): { pitch: number; tip: number; root: number } {
	const { gearType, module: m, teeth, shift, addendum, clearance } = shape;
	if (isBeltDrive(gearType)) {
		const { pitch: step, pitchLine, depth } = beltGroove(shape.belt, teeth);
		const pitch = step * teeth / Math.PI;
		return { pitch, tip: pitch - 2 * pitchLine, root: pitch - 2 * (pitchLine + depth) - shape.groovePlay };
	}
	if (gearType === 'bevel') {
		// At the heel: the heights stand on the back cone.
		const cos = Math.cos(bevelCone(shape).angle);
		const pitch = m * teeth;
		return { pitch, tip: pitch + 2 * m * (addendum + shift) * cos, root: pitch - 2 * m * (addendum + clearance - shift) * cos };
	}
	if (gearType === 'worm') {
		const pitch = shape.wormDiameter;
		return { pitch, tip: pitch + 2 * m * addendum, root: pitch - 2 * m * (addendum + clearance) };
	}
	const { mt } = transverse(shape);
	const pitch = mt * teeth;
	if (gearType === 'internal') return { pitch, tip: pitch - 2 * m * (addendum + shift), root: pitch + 2 * m * (addendum + clearance - shift) };
	if (gearType === 'rack') return { pitch: Math.PI * mt, tip: addendum * m, root: (addendum + clearance) * m };
	return { pitch, tip: pitch + 2 * m * (addendum + shift), root: pitch - 2 * m * (addendum + clearance - shift) };
}

/** How thick a belt is from its teeth's tips to its back, mm: backlash lowers the teeth, and a negative one moves both out. */
export function beltThickness({ belt, groovePlay }: GearShape): number {
	return beltProfile(belt).thickness - (groovePlay < 0 ? groovePlay : groovePlay / 2);
}

/** How long a pulley is with its flanges, mm. */
export function pulleyLength({ width, flanges, flangeThickness }: GearShape): number {
	return width + flangeThickness * { none: 0, start: 1, end: 1, both: 2 }[flanges];
}

/** The end face that has the outline of the teeth; none where flanges cover both ends of a pulley. */
export function toothedFace({ gearType, flanges }: Pick<GearShape, 'gearType' | 'flanges'>): 'start' | 'end' | undefined {
	return gearType !== 'pulley' || flanges === 'none' || flanges === 'end' ? 'start' : flanges === 'start' ? 'end' : undefined;
}

/** The shape as the kernel takes it: a pulley with the groove of its belt, and a belt with its tooth. In mesh with each
 * other they have one belt, which `gear` finds. */
export function primitiveStepShape(shape: PrimitiveShape, gear: (id: number) => GearShape | undefined = () => undefined):
	PrimitiveShape & { groove?: BeltGroove; beltTooth?: BeltGroove; beltThickness?: number } {
	if (shape.type !== 'gear' || !isBeltDrive(shape.gearType)) return shape;
	const { belt, teeth } = onDrive(shape, gear);
	return { ...shape, ...(shape.gearType === 'belt' ? beltTooth(belt) : { groove: beltGroove(belt, teeth) }) };
}

/** The profile and teeth of a pulley or belt from the chain it is in, also where the sizes do not fit: the kernel tells
 * that better than a difference between the profiles. */
function onDrive(shape: GearShape, gear: (id: number) => GearShape | undefined, seen: readonly number[] = []): Pick<GearShape, 'belt' | 'teeth'> {
	const id = shape.mate?.gear;
	const partner = id === undefined || seen.includes(id) ? undefined : gear(id);
	if (id === undefined || !partner || !canMesh(shape.gearType, partner.gearType)) return shape;
	return { belt: onDrive(partner, gear, [...seen, id]).belt, teeth: shape.gearType === 'pulley' ? partner.mateTeeth : shape.teeth };
}

/** The gear's module, mm: an inch gear's from its diametral pitch, a pulley's from its belt. */
export function gearModule(shape: GearShape): number {
	if (isBeltDrive(shape.gearType)) return beltProfile(shape.belt).pitch / Math.PI;
	return shape.pitchType === 'diametral_pitch' ? 25.4 / shape.diametralPitch : shape.module;
}

/** A gear that meshes with another, with what it takes from it: module, pressure angle, helix
 * (opposite hand on an external pair and a rack, the same hand inside a ring) and, for an
 * external gear, whether it is spur, helical or herringbone. Without a mate the shape itself. */
export function resolveGear(shape: GearShape, gear: (id: number) => GearShape | undefined, seen = new Set<number>()):
	{ shape: GearShape; partner?: GearShape } | { error: string } {
	if (!shape.mate) return { shape: { ...shape, module: gearModule(shape) } };
	const { gear: id } = shape.mate;
	const found = seen.has(id) ? undefined : gear(id);
	if (!found) return { error: 'The gear to mesh with is missing or comes later in the timeline.' };
	const resolved = resolveGear(found, gear, new Set([...seen, id]));
	if ('error' in resolved) return resolved;
	const partner = resolved.shape;
	const [a, b] = [partner.gearType, shape.gearType];
	if (a === 'pulley' && b === 'belt') {
		const fit = beltDistance(partner.belt, shape.teeth, [partner.teeth, shape.mateTeeth]);
		if (shape.mateTeeth < 10) return { error: 'The second pulley needs at least 10 teeth.' };
		if ('least' in fit) return { error: `The belt is too short for its pulleys: it needs at least ${fit.least} teeth.` };
		if (partner.flanges !== 'none' && shape.width > partner.width + 1e-9) return { error: `The belt is wider than its pulley, ${Math.floor(partner.width * 100) / 100} mm beside the flanges.` };
		return { shape: { ...shape, belt: partner.belt, module: partner.module }, partner };
	}
	if (a === 'belt' && b === 'pulley') {
		if (shape.flanges !== 'none' && partner.width > shape.width + 1e-9) return { error: `The pulley is narrower than its belt, ${Math.ceil(partner.width * 100) / 100} mm wide.` };
		return { shape: { ...shape, belt: partner.belt, module: partner.module, teeth: partner.mateTeeth }, partner };
	}
	if (b === 'belt') return { error: 'A belt goes on a belt pulley.' };
	if (a === 'belt') return { error: 'Only a belt pulley goes in a belt.' };
	if (a === 'pulley' || b === 'pulley') return { error: 'A belt pulley does not mesh with gears.' };
	if ((a === 'bevel') !== (b === 'bevel')) return { error: 'A bevel gear meshes only with another bevel gear.' };
	if (isWorm(a) || isWorm(b)) {
		if (!isWorm(a) || !isWorm(b) || a === b) {
			return { error: a === 'worm' ? 'A worm meshes only with a worm wheel.' : a === 'worm_wheel' ? 'A worm wheel meshes only with a worm.'
				: `${gearTypes[b]}s mesh only with a ${b === 'worm' ? 'worm wheel' : 'worm'}.` };
		}
		// A worm and its wheel share the worm's starts, diameter and hand.
		return { shape: { ...shape, module: partner.module, pitchType: partner.pitchType, diametralPitch: partner.diametralPitch, pressureAngle: partner.pressureAngle, helix: 0,
			starts: partner.starts, wormDiameter: partner.wormDiameter, hand: partner.hand }, partner };
	}
	if (a === 'bevel') {
		// A bevel pair is made together: this gear has the teeth its partner was made for.
		return { shape: { ...shape, teeth: partner.mateTeeth, module: partner.module, pitchType: partner.pitchType, diametralPitch: partner.diametralPitch, pressureAngle: partner.pressureAngle,
			helix: 0, mateTeeth: partner.teeth, shaftAngle: partner.shaftAngle }, partner };
	}
	if ((a === 'rack' || a === 'internal') && !isExternal(b) || (b === 'rack' || b === 'internal') && !isExternal(a)) {
		return { error: `${gearTypes[b]} gears cannot mesh with ${gearTypes[a].toLowerCase()} gears.` };
	}
	if (a === 'herringbone' && !isExternal(b)) return { error: 'A herringbone gear meshes only with another herringbone gear.' };
	const internalPair = a === 'internal' || b === 'internal';
	const flip = partner.hand === 'left' ? 'right' : 'left';
	const hand = partner.gearType === 'spur' ? shape.hand : internalPair ? partner.hand : flip;
	const gearType = isExternal(b) ? (a === 'helical' || a === 'herringbone' ? a
		: partner.gearType !== 'spur' && partner.helix > 0 ? 'helical' : 'spur') : b;
	const ring = a === 'internal' ? partner : b === 'internal' ? shape : undefined;
	const pinion = a === 'internal' ? shape : partner;
	if (ring && ring.teeth <= pinion.teeth) return { error: 'The internal gear needs more teeth than the gear inside it.' };
	return {
		shape: { ...shape, gearType, module: partner.module, pitchType: partner.pitchType, diametralPitch: partner.diametralPitch, pressureAngle: partner.pressureAngle,
			helix: partner.gearType === 'spur' ? 0 : partner.helix, hand },
		partner,
	};
}

/** Center distance, ratio and contact ratios of a resolved gear and its partner. */
export function gearMesh(shape: GearShape, partner: GearShape): { distance: number; ratio?: number; transverse?: number; overlap?: number } {
	if (shape.gearType === 'belt') {
		const fit = beltDistance(partner.belt, shape.teeth, [partner.teeth, shape.mateTeeth]);
		return { distance: 'distance' in fit ? fit.distance : NaN, ratio: shape.mateTeeth / partner.teeth };
	}
	if (shape.gearType === 'bevel') return { distance: bevelCone(shape).distance, ratio: shape.teeth / partner.teeth };
	if (isWorm(shape.gearType)) {
		const wheel = shape.gearType === 'worm_wheel' ? shape : partner;
		const distance = (wheel.wormDiameter + wheel.module * wheel.teeth) / 2 + wheel.shift * wheel.module;
		return { distance, ratio: shape.gearType === 'worm_wheel' ? wheel.teeth / wheel.starts : wheel.starts / wheel.teeth };
	}
	const { mt, alphaT, beta } = transverse(shape);
	const tanAlpha = Math.tan(radians(shape.pressureAngle));
	const overlap = beta > 0 ? Math.min(shape.width, partner.width) * Math.sin(beta) / (Math.PI * shape.module) : undefined;
	if (shape.gearType === 'rack' || partner.gearType === 'rack') {
		const pinion = shape.gearType === 'rack' ? partner : shape;
		return { distance: mt * pinion.teeth / 2 + pinion.shift * pinion.module, overlap };
	}
	const ratio = shape.teeth / partner.teeth;
	if (shape.gearType === 'internal' || partner.gearType === 'internal') {
		const [ring, pinion] = shape.gearType === 'internal' ? [shape, partner] : [partner, shape];
		const z = ring.teeth - pinion.teeth;
		const alphaW = invInverse(inv(alphaT) - 2 * tanAlpha * (ring.shift + pinion.shift) / z);
		return { distance: mt * z / 2 * Math.cos(alphaT) / Math.cos(alphaW), ratio, overlap };
	}
	const z = shape.teeth + partner.teeth;
	const alphaW = invInverse(inv(alphaT) + 2 * tanAlpha * (shape.shift + partner.shift) / z);
	const distance = mt * z / 2 * Math.cos(alphaT) / Math.cos(alphaW);
	const reach = (gear: GearShape) => {
		const ra = gearDiameters(gear).tip / 2;
		const rb = mt * gear.teeth / 2 * Math.cos(alphaT);
		return Math.sqrt(Math.max(ra * ra - rb * rb, 0));
	};
	const transverseRatio = (reach(shape) + reach(partner) - distance * Math.sin(alphaW)) / (Math.PI * mt * Math.cos(alphaT));
	return { distance, ratio, transverse: transverseRatio, overlap };
}

/** How far from the axis the gear's bore reaches with its keyway, mm. */
function holeReach(shape: GearShape): number {
	const r = shape.bore / 2;
	return shape.boreType === 'keyway' ? Math.hypot(r + shape.keyDepth, shape.keyWidth / 2) : r;
}

/** Why the gear's keyway or flat does not fit its bore. */
function holeError(shape: GearShape): string | undefined {
	if (!(shape.bore > 0) || shape.gearType === 'internal' || shape.gearType === 'rack') return;
	if (shape.boreType === 'keyway' && shape.keyWidth >= shape.bore) return 'The keyway must be narrower than the bore.';
	if (shape.boreType === 'd_flat' && shape.flatDepth >= shape.bore / 2) return 'The flat\'s depth must be between 0 and the bore\'s radius.';
}

/** Why a gear shape cannot be built, for the checks that need no geometry. A meshing gear is
 * checked as resolved ([`resolveGear`]). */
export function gearError(shape: GearShape): string | undefined {
	const { gearType, module: m, teeth } = shape;
	if (gearType === 'belt') return shape.mate ? undefined : 'Choose the pulley that the belt goes on.';
	const hole = holeError(shape);
	if (hole) return hole;
	if (gearType === 'pulley') {
		if (teeth < 10) return 'A pulley needs at least 10 teeth.';
		if (shape.groovePlay < 0) return 'Only a belt can have a negative backlash.';
		const { root } = gearDiameters(shape);
		const wall = gearModule(shape);
		if (shape.bore > 0 && holeReach(shape) > root / 2 - wall) return `The bore must leave at least ${Math.ceil(wall * 100) / 100} mm of material under the grooves.`;
		return;
	}
	if (gearType !== 'bevel' && gearType !== 'rack' && shape.chamfer > 0) {
		if (shape.chamfer > shape.addendum * m + 1e-9) return `The chamfer must be at most the addendum, ${Math.floor(shape.addendum * m * 100) / 100} mm.`;
		if (2 * shape.chamfer >= shape.width) return 'The chamfers must leave some face width between them.';
	}
	if (isExternal(gearType) && teeth < 4) return 'A gear needs at least 4 teeth.';
	if (gearType === 'internal' && teeth < 8) return 'An internal gear needs at least 8 teeth.';
	if (gearType === 'herringbone' && !(shape.helix > 0)) return 'A herringbone gear needs a helix angle.';
	if (isWorm(gearType)) {
		if (shape.starts < 1 || shape.starts > 8) return 'A worm has 1 to 8 starts.';
		if (wormLead(shape) > radians(45) + 1e-12) return 'The lead angle is over 45 degrees: use fewer starts or a larger worm diameter.';
	}
	if (gearType === 'worm') {
		const { root } = gearDiameters(shape);
		if (root / 2 <= m) return `The worm diameter must be more than ${Math.ceil((2 * m * (shape.addendum + shape.clearance) + 2 * m) * 100) / 100} mm to leave a core under the thread.`;
		const tan = Math.tan(radians(shape.pressureAngle));
		const thickness = (h: number) => Math.PI * m / 2 - shape.backlash - 2 * h * tan;
		if (thickness(m * shape.addendum) < 0.05 * m) return 'The thread comes to a point: lower the addendum, the pressure angle or the backlash.';
		if (Math.PI * m - thickness(-m * (shape.addendum + shape.clearance)) < 0.05 * m) return 'The thread space closes at its root: lower the clearance or the pressure angle.';
		if (shape.bore > 0 && holeReach(shape) > root / 2 - m) return 'The bore must leave at least one module of material under the thread.';
		return;
	}
	if (gearType === 'worm_wheel' && teeth < 10) return 'A worm wheel needs at least 10 teeth.';
	if (gearType === 'bevel') {
		if (teeth < 4 || shape.mateTeeth < 4) return 'A bevel gear and its mate need at least 4 teeth.';
		if (shape.shaftAngle < 10 || shape.shaftAngle > 170) return 'The shaft angle must be between 10 and 170 degrees.';
		const cone = bevelCone(shape);
		if (cone.angle >= radians(85)) return 'The pitch cone is too flat: use fewer teeth or a smaller shaft angle.';
		if (shape.width > cone.distance / 2) return `The face width must be at most half the cone distance, ${Math.floor(cone.distance / 2 * 100) / 100} mm.`;
		const { root } = gearDiameters(shape);
		const scale = 1 - shape.width / cone.distance;
		if (shape.bore > 0 && holeReach(shape) > (root / 2 - m) * scale) return 'The bore must leave at least one module of material under the teeth.';
		return;
	}
	const { tip, root } = gearDiameters(shape);
	if ((isExternal(gearType) || gearType === 'worm_wheel') && shape.bore > 0 && holeReach(shape) > root / 2 - m) return 'The bore must leave at least one module of material under the teeth.';
	if (gearType === 'internal' && shape.rim / 2 < root / 2 + m) return `The rim diameter must be at least ${Math.ceil((root + 2 * m) * 100) / 100} mm.`;
	if (gearType !== 'rack' && (tip <= 0 || root <= 0)) return 'The teeth reach the gear axis.';
}

/** Whether the shape's fields are well formed: a meshing gear's own fields only. */
function validGearFields(shape: GearShape): boolean {
	return Object.hasOwn(gearTypes, shape.gearType) && Object.hasOwn(gearHands, shape.hand) && Object.hasOwn(boreTypes, shape.boreType) && Object.hasOwn(pitchTypes, shape.pitchType)
		&& Object.hasOwn(beltProfiles, shape.belt) && Object.hasOwn(flangeEnds, shape.flanges)
		&& (shape.mate === undefined || (Number.isInteger(shape.mate.gear) && Number.isFinite(shape.mate.position)))
		&& (shape.mate !== undefined || !gearError(shape));
}

export function validShape(shape: PrimitiveShape): boolean {
	const dimensions = shape as PrimitiveShape & Record<PrimitiveDimension, number>;
	return dimensionKeys(shape.type).every(key => validDimension(key, dimensions[key]))
		&& (shape.type !== 'torus' || shape.minorRadius < shape.majorRadius)
		&& (shape.type !== 'gear' || validGearFields(shape));
}

export function validPipe(diameter: unknown, wall: unknown): boolean {
	return validDimension('diameter', diameter) && (wall === null || (validDimension('wall', wall) && wall < diameter / 2));
}
