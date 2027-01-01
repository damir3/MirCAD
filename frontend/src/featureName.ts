import { primitiveNames } from './primitives';
import type { Feature } from './project';

/** What an operation is called until the user names it: by its kind and its place among the operations. */
export function defaultFeatureName(feature: Feature, index: number): string {
	if (feature.kind === 'step_import') return `STEP Import ${index + 1}`;
	if (feature.kind === 'union') return `Union ${index + 1}`;
	if (feature.kind === 'combine') return `Combine ${index + 1}`;
	if (feature.kind === 'split_body') return `Split ${index + 1}`;
	if (feature.kind === 'fillet') return `Fillet ${index + 1}`;
	if (feature.kind === 'chamfer') return `Chamfer ${index + 1}`;
	if (feature.kind === 'pull') return `Pull ${index + 1}`;
	if (feature.kind === 'shell') return `Shell ${index + 1}`;
	if (feature.kind === 'hole') return `Hole ${index + 1}`;
	if (feature.kind === 'cell_grid') return `Cell Grid ${index + 1}`;
	if (feature.kind === 'emboss') return `Emboss ${index + 1}`;
	if (feature.kind === 'thread') return `Thread ${index + 1}`;
	if (feature.kind === 'draft') return `Draft ${index + 1}`;
	if (feature.kind === 'mirror') return `Mirror ${index + 1}`;
	if (feature.kind === 'rectangular_pattern') return `Rectangular Pattern ${index + 1}`;
	if (feature.kind === 'circular_pattern') return `Circular Pattern ${index + 1}`;
	if (feature.kind === 'path_pattern') return `Pattern on Path ${index + 1}`;
	if (feature.kind === 'move') return `${feature.createCopy ? 'Copy' : 'Move'} ${index + 1}`;
	if (feature.kind === 'scale') return `Scale ${index + 1}`;
	if (feature.kind === 'align') return `Align ${index + 1}`;
	if (feature.kind === 'remove') return `Remove ${index + 1}`;
	if (feature.kind === 'revolution') return `Revolve ${index + 1}`;
	if (feature.kind === 'loft') return `Loft ${index + 1}`;
	if (feature.kind === 'surface_extrusion') return `Extrude Surface ${index + 1}`;
	if (feature.kind === 'surface_revolution') return `Revolve Surface ${index + 1}`;
	if (feature.kind === 'patch') return `Patch ${index + 1}`;
	if (feature.kind === 'ruled') return `Ruled ${index + 1}`;
	if (feature.kind === 'surface_loft') return `Loft Surface ${index + 1}`;
	if (feature.kind === 'surface_sweep') return `Sweep Surface ${index + 1}`;
	if (feature.kind === 'stitch') return `Stitch ${index + 1}`;
	if (feature.kind === 'unstitch') return `Unstitch ${index + 1}`;
	if (feature.kind === 'reverse_normal') return `Reverse Normal ${index + 1}`;
	if (feature.kind === 'thicken') return `Thicken ${index + 1}`;
	if (feature.kind === 'boundary_fill') return `Boundary Fill ${index + 1}`;
	if (feature.kind === 'trim') return `Trim ${index + 1}`;
	if (feature.kind === 'extend') return `Extend ${index + 1}`;
	if (feature.kind === 'untrim') return `Untrim ${index + 1}`;
	if (feature.kind === 'offset_surface') return `Offset Surface ${index + 1}`;
	if (feature.kind === 'sweep') return `Sweep ${index + 1}`;
	if (feature.kind === 'primitive' || feature.kind === 'pipe') return `${primitiveNames[feature.kind === 'pipe' ? 'pipe' : feature.shape.type]} ${index + 1}`;
	if (feature.kind === 'flange') return `Flange ${index + 1}`;
	if (feature.kind === 'hem') return `Hem ${index + 1}`;
	if (feature.kind === 'tab_slot') return `Tab & Slot ${index + 1}`;
	if (feature.kind === 'cross_slot') return `Cross Slots ${index + 1}`;
	if (feature.kind === 'bend') return `Bend ${index + 1}`;
	if (feature.kind === 'unfold') return `Unfold ${index + 1}`;
	if (feature.kind === 'refold') return `Refold ${index + 1}`;
	if (feature.kind === 'flat_pattern') return `Flat Pattern ${index + 1}`;
	if (feature.kind === 'contour_flange') return `Contour Flange ${index + 1}`;
	if (feature.sheet) return `Base Flange ${index + 1}`;
	const opLabel = feature.operation === 'join' ? 'Join'
		: feature.operation === 'cut' ? 'Cut'
		: feature.operation === 'intersect' ? 'Intersect'
		: 'Extrude';
	return `${opLabel} ${index + 1}`;
}
