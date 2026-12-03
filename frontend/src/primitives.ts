export const primitiveNames = {
	box: 'Box', cylinder: 'Cylinder', cone: 'Cone', sphere: 'Sphere', torus: 'Torus', coil: 'Coil', pipe: 'Pipe',
} as const;

export type PrimitiveTool = keyof typeof primitiveNames;
export type CoilType = 'revolution_pitch' | 'revolution_height' | 'height_pitch' | 'spiral';
export type CoilSection = 'circular' | 'square' | 'triangular_external' | 'triangular_internal';
export type PipeType = 'solid' | 'hollow';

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
		sectionSize: number; section: CoilSection; startAngle: number; clockwise: boolean; reverseDirection: boolean };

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
} as const;

export type PrimitiveDimension = keyof typeof primitiveDimensions;
const shapeDimensions: Record<PrimitiveTool, readonly PrimitiveDimension[]> = {
	box: ['length', 'width', 'height'],
	cylinder: ['diameter', 'height'],
	cone: ['diameter', 'topDiameter', 'height'],
	sphere: ['radius'],
	torus: ['majorRadius', 'minorRadius'],
	coil: ['diameter', 'revolutions', 'pitch', 'height', 'sectionSize', 'startAngle'],
	pipe: ['diameter', 'wall'],
};

export function dimensionKeys(tool: PrimitiveTool): readonly PrimitiveDimension[] {
	return shapeDimensions[tool];
}

export function activeDimensions(tool: PrimitiveTool, coil: CoilType, pipe: PipeType): readonly PrimitiveDimension[] {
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

export function validDimension(key: PrimitiveDimension, value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value)
		&& (key === 'startAngle' || (key === 'topDiameter' ? value >= 0 : value > 0));
}

export function validShape(shape: PrimitiveShape): boolean {
	const dimensions = shape as PrimitiveShape & Record<PrimitiveDimension, number>;
	return dimensionKeys(shape.type).every(key => validDimension(key, dimensions[key]))
		&& (shape.type !== 'torus' || shape.minorRadius < shape.majorRadius);
}

export function validPipe(diameter: unknown, wall: unknown): boolean {
	return validDimension('diameter', diameter) && (wall === null || (validDimension('wall', wall) && wall < diameter / 2));
}
