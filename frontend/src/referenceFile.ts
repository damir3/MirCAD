import { nextGroupId, type ItemGroup } from './itemGroups';
import { identityPose, type MeshPlacement, type MeshPose, type MeshReference } from './meshReference';
import type { Project } from './project';

/** Millimeters in the units an STL file may be in. The file does not say which. */
export const meshUnits = { mm: 1, cm: 10, m: 1000, inch: 25.4 } as const;
export type MeshUnit = keyof typeof meshUnits;

export interface MeshUnits {
	/** Millimeters in a unit of the file. */
	scale: number;
	up: 'y' | 'z';
}

const upright: MeshPose['rotation'] = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];

/** Where the meshes of a file stand at first: 3MF says its units, and Z is up in it. */
export function filePlacement({ scale, up }: MeshUnits = { scale: 1, up: 'z' }): MeshPlacement {
	return { pose: up === 'y' ? { position: [0, 0, 0], rotation: [...upright] } : identityPose(), scale };
}

export const meshFileBase = (name: string) => name.replace(/\.(stl|3mf)$/i, '').trim().slice(0, 120).trim() || 'Reference';

/** The meshes of a file as references, with names that are not taken. */
export function fileReferences(fileName: string, meshes: readonly { name?: string; hash: string }[], placement: MeshPlacement, taken: Iterable<string>, newId: () => number): MeshReference[] {
	const names = new Set(taken);
	return meshes.map(({ name, hash }) => {
		const base = (meshes.length > 1 && name ? name : meshFileBase(fileName)).slice(0, 110);
		let unique = base;
		for (let index = 2; names.has(unique); index++) unique = `${base} ${index}`;
		names.add(unique);
		return { id: newId(), name: unique, mesh: hash, ...structuredClone(placement) };
	});
}

/** Adds the references of a file to a part, those of one file as a group. */
export function addFileReferences(project: Pick<Project, 'references' | 'groups'>, fileName: string, added: readonly MeshReference[]): void {
	project.references = [...project.references ?? [], ...added];
	if (added.length < 2) return;
	const group: ItemGroup = { id: nextGroupId(project.groups), name: meshFileBase(fileName), kind: 'reference', items: added.map(({ id }) => id) };
	project.groups = [...project.groups ?? [], group];
}

/**
 * How far simplifying may move a mesh when nobody says, in millimeters: as far as its noise spreads.
 * With less, hardly a triangle of a scan can go.
 */
export const simplifyTolerance = (noise: number) => Math.max(0.01, Number((noise * 4).toPrecision(1)));
