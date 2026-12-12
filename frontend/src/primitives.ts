export const primitiveNames = {
	box: 'Box', cylinder: 'Cylinder', cone: 'Cone', sphere: 'Sphere', torus: 'Torus', coil: 'Coil', gear: 'Gear', pipe: 'Pipe',
} as const;

export type PrimitiveTool = keyof typeof primitiveNames;
export type CoilType = 'revolution_pitch' | 'revolution_height' | 'height_pitch' | 'spiral';
export type CoilSection = 'circular' | 'square' | 'triangular_external' | 'triangular_internal';
export type PipeType = 'solid' | 'hollow';
export type GearType = 'spur' | 'internal' | 'rack';

export const gearTypes: Record<GearType, string> = { spur: 'Spur', internal: 'Internal', rack: 'Rack' };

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
		sectionSize: number; section: CoilSection; startAngle: number; clockwise: boolean; reverseDirection: boolean }
	| { type: 'gear'; gearType: GearType; module: number; teeth: number; pressureAngle: number; shift: number;
		addendum: number; clearance: number; rootRadius: number; backlash: number; width: number; bore: number;
		rim: number; base: number; phase: number };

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
	sectionSize: ['Section Size', 'mm', 3],
	startAngle: ['Start Angle', '°', 0],
	wall: ['Wall', 'mm', 1],
	module: ['Module', 'mm', 1],
	teeth: ['Teeth', '', 20],
	pressureAngle: ['Pressure Angle', '°', 20],
	shift: ['Profile Shift', '× m', 0],
	addendum: ['Addendum', '× m', 1],
	clearance: ['Clearance', '× m', 0.3],
	rootRadius: ['Root Radius', '× m', 0.38],
	backlash: ['Backlash', 'mm', 0.15],
	bore: ['Bore', 'mm', 0],
	rim: ['Rim Diameter', 'mm', 30],
	base: ['Base Height', 'mm', 3],
	phase: ['Phase', '°', 0],
} as const;

export type PrimitiveDimension = keyof typeof primitiveDimensions;
const shapeDimensions: Record<PrimitiveTool, readonly PrimitiveDimension[]> = {
	box: ['length', 'width', 'height'],
	cylinder: ['diameter', 'height'],
	cone: ['diameter', 'topDiameter', 'height'],
	sphere: ['radius'],
	torus: ['majorRadius', 'minorRadius'],
	coil: ['diameter', 'revolutions', 'pitch', 'height', 'sectionSize', 'startAngle'],
	gear: ['module', 'teeth', 'pressureAngle', 'shift', 'addendum', 'clearance', 'rootRadius', 'backlash', 'width',
		'bore', 'rim', 'base', 'phase'],
	pipe: ['diameter', 'wall'],
};

export function dimensionKeys(tool: PrimitiveTool): readonly PrimitiveDimension[] {
	return shapeDimensions[tool];
}

const gearOnly: Record<GearType, PrimitiveDimension> = { spur: 'bore', internal: 'rim', rack: 'base' };

export function activeDimensions(tool: PrimitiveTool, coil: CoilType, pipe: PipeType, gear: GearType = 'spur'): readonly PrimitiveDimension[] {
	if (tool === 'gear') {
		return shapeDimensions.gear.filter(key => !Object.values(gearOnly).includes(key) || gearOnly[gear] === key);
	}
	const hidden = tool === 'pipe' && pipe === 'solid' ? 'wall' : tool !== 'coil' ? undefined
		: coil === 'height_pitch' ? 'revolutions' : coil === 'revolution_height' ? 'pitch' : 'height';
	return shapeDimensions[tool].filter(key => key !== hidden);
}

export function dimensionId(key: PrimitiveDimension): string {
	return `primitive-${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`;
}

export function defaultDimension(tool: PrimitiveTool, key: PrimitiveDimension): number {
	if (tool === 'coil' && key === 'height') return primitiveDimensions.revolutions[2] * primitiveDimensions.pitch[2];
	return primitiveDimensions[key][2];
}

const signedDimensions: readonly PrimitiveDimension[] = ['startAngle', 'shift', 'phase'];
const nonnegativeDimensions: readonly PrimitiveDimension[] = ['topDiameter', 'clearance', 'rootRadius', 'backlash', 'bore'];

export function validDimension(key: PrimitiveDimension, value: unknown): value is number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return false;
	if (key === 'teeth') return Number.isInteger(value) && value >= 1;
	if (key === 'pressureAngle') return value > 0 && value < 45;
	return signedDimensions.includes(key) || (nonnegativeDimensions.includes(key) ? value >= 0 : value > 0);
}

/** Pitch, tip and root diameters of a gear shape, mm (for a rack: pitch, tip height and
 * root depth about the datum line). */
export function gearDiameters(shape: Extract<PrimitiveShape, { type: 'gear' }>): { pitch: number; tip: number; root: number } {
	const { gearType, module: m, teeth, shift, addendum, clearance } = shape;
	const pitch = m * teeth;
	if (gearType === 'internal') return { pitch, tip: pitch - 2 * m * (addendum + shift), root: pitch + 2 * m * (addendum + clearance - shift) };
	if (gearType === 'rack') return { pitch: Math.PI * m, tip: addendum * m, root: (addendum + clearance) * m };
	return { pitch, tip: pitch + 2 * m * (addendum + shift), root: pitch - 2 * m * (addendum + clearance - shift) };
}

/** Why a gear shape cannot be built, for the checks that need no geometry. */
export function gearError(shape: Extract<PrimitiveShape, { type: 'gear' }>): string | undefined {
	const { gearType, module: m, teeth } = shape;
	if (gearType === 'spur' && teeth < 4) return 'A gear needs at least 4 teeth.';
	if (gearType === 'internal' && teeth < 8) return 'An internal gear needs at least 8 teeth.';
	const { tip, root } = gearDiameters(shape);
	if (gearType === 'spur' && shape.bore > 0 && shape.bore / 2 > root / 2 - m) return 'The bore must leave at least one module of material under the teeth.';
	if (gearType === 'internal' && shape.rim / 2 < root / 2 + m) return `The rim diameter must be at least ${Math.ceil((root + 2 * m) * 100) / 100} mm.`;
	if (gearType !== 'rack' && (tip <= 0 || root <= 0)) return 'The teeth reach the gear axis.';
}

export function validShape(shape: PrimitiveShape): boolean {
	const dimensions = shape as PrimitiveShape & Record<PrimitiveDimension, number>;
	return dimensionKeys(shape.type).every(key => validDimension(key, dimensions[key]))
		&& (shape.type !== 'torus' || shape.minorRadius < shape.majorRadius)
		&& (shape.type !== 'gear' || (Object.hasOwn(gearTypes, shape.gearType) && !gearError(shape)));
}

export function validPipe(diameter: unknown, wall: unknown): boolean {
	return validDimension('diameter', diameter) && (wall === null || (validDimension('wall', wall) && wall < diameter / 2));
}
