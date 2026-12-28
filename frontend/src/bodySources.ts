import { resolveBodyMaterials, type DocumentMaterial } from './materials';
import type { Feature, Project } from './project';

/** The bodies that an operation makes copies or pieces of, each a body of its own. */
export function copySources(feature: Feature): readonly number[] {
	switch (feature.kind) {
		case 'align': return feature.createCopy ? feature.bodies : [];
		case 'move': return feature.object === 'bodies' && feature.createCopy ? feature.bodies : [];
		case 'mirror':
		case 'rectangular_pattern':
		case 'circular_pattern':
		case 'path_pattern': return feature.object === 'bodies' && feature.operation === 'new' ? feature.bodies : [];
		case 'split_body': return feature.bodies;
		default: return [];
	}
}

/** Each body's material in a part. A flat pattern is made of what its sheet is, unless it has a material of its own. */
export function partBodyMaterials({ features, bodyMaterials, materials }: Pick<Project, 'features' | 'bodyMaterials' | 'materials'>): Record<number, DocumentMaterial> | undefined {
	if (!bodyMaterials) return;
	const refs = { ...bodyMaterials };
	for (const feature of features) {
		if (feature.kind !== 'flat_pattern') continue;
		const material = refs[feature.id] ?? refs[feature.face.body];
		if (material !== undefined) refs[feature.id] = material;
	}
	return resolveBodyMaterials(refs, materials);
}

/** Gives copies and pieces of bodies the material of the body they came from, unless they have one. Returns whether any took it. */
export function inheritMaterials({ bodyMaterials: refs }: Pick<Project, 'bodyMaterials'>, bodies: readonly { id: number; sourceBody?: number }[]): boolean {
	if (!refs) return false;
	let changed = false;
	for (const { id, sourceBody } of bodies) {
		if (sourceBody === undefined || sourceBody === id || refs[id] !== undefined || refs[sourceBody] === undefined) continue;
		refs[id] = refs[sourceBody];
		changed = true;
	}
	return changed;
}
