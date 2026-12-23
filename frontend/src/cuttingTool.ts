import { planeFromNormal, planeNormal } from './construction';
import { datumFrame, faceIndices, resolveSplitBodyTool } from './modelInputs';
import { sketchCurves, sketchPoint } from './modelProtocol';
import type { BodyPick, Point3, SketchPlane, SplitBodyStepTool } from './modelProtocol';
import type { SplitBodyFeatureTool } from './project';
import type { SplitToolPickTarget } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'constructionEntry' | 'constructionResolver' | 'documents' | 'hasFace' | 'modelBuild' | 'resolveFacePicks'
	| 'sketchPlaneFrame' | 'sketchProjection' | 'sketchSession'
>;

/** What shows a cutting tool in the viewport. */
interface ShownTool {
	face?: BodyPick;
	/** The plane it cuts along, where it is one. */
	plane?: SketchPlane;
	curve?: readonly Point3[];
}

/** Whether a tool has no ends to run on past, or is taken as it is. */
export function isEndlessTool(tool: { kind: string } | undefined): boolean {
	return tool?.kind === 'body' || tool?.kind === 'datum' || tool?.kind === 'construction' || tool?.kind === 'frame';
}

/** The bodies, faces, planes and sketch curves that Split and Trim cut with, and the planes of Boundary Fill. */
export class CuttingTools {
	constructor(private readonly workspace: Workspace) {}

	/** Where a construction plane is now. */
	constructionPlane(id: number): SketchPlane | undefined {
		const geometry = this.workspace.constructionResolver().item(id)?.geometry;
		return geometry?.kind === 'plane' ? geometry.plane : undefined;
	}

	private sketchCurve(sketchId: number, curveId: string) {
		const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === sketchId);
		const state = sketch ? this.workspace.sketchSession.states.get(sketch.id) : undefined;
		const plane = sketch ? this.workspace.sketchPlaneFrame(sketch) : undefined;
		if (!sketch || !state || state.projectionError || !plane) return;
		const entry = sketchCurves(state.drawing, this.workspace.sketchProjection(sketch)).get(curveId);
		return entry && { plane, segments: entry.segments, points: entry.points.map(point => sketchPoint(plane, point)) };
	}

	private planarFace({ body, face }: Extract<SplitBodyFeatureTool, { kind: 'face' }>): SketchPlane | undefined {
		const summary = this.workspace.modelBuild.bodies.find(entry => entry.id === body);
		const axis = summary?.faceAxes[faceIndices(summary, face)[0] ?? -1];
		return axis?.planar ? planeFromNormal(axis.origin, axis.direction) : undefined;
	}

	/** The tool a click in the viewport or the tree takes, if it can cut. */
	picked(target: SplitToolPickTarget): SplitBodyFeatureTool | undefined {
		if (target.kind === 'plane') return { kind: 'datum', axis: target.axis };
		if (target.kind === 'construction') {
			const item = this.workspace.constructionEntry(target.id);
			const plane = item && this.constructionPlane(item.id);
			return plane && { kind: 'construction', id: item.id, name: item.name, plane };
		}
		if (target.kind === 'sketch') return { kind: 'sketch', sketch: target.sketchId, curve: target.curveId };
		const { body, face: index } = target.pick;
		const face = index === undefined ? undefined : this.workspace.modelBuild.bodies.find(entry => entry.id === body)?.faceKeys[index];
		return face ? { kind: 'face', body, face } : undefined;
	}

	/** The tool to save: a construction plane as it is now. */
	saved(tool: SplitBodyFeatureTool): SplitBodyFeatureTool {
		return tool.kind !== 'construction' ? tool : {
			...tool,
			name: this.workspace.constructionEntry(tool.id)?.name ?? tool.name,
			plane: this.constructionPlane(tool.id) ?? tool.plane,
		};
	}

	label(tool: SplitBodyFeatureTool | undefined): string {
		if (!tool) return 'Select tool';
		if (tool.kind === 'body') return this.workspace.bodyName(tool.body);
		if (tool.kind === 'datum') return tool.axis;
		if (tool.kind === 'construction') return this.workspace.constructionEntry(tool.id)?.name ?? tool.name ?? 'Construction plane';
		if (tool.kind === 'frame') return tool.name ?? 'Construction plane';
		if (tool.kind === 'sketch') {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === tool.sketch);
			return sketch ? `${sketch.name} curve` : 'Sketch curve';
		}
		const summary = this.workspace.modelBuild.bodies.find(entry => entry.id === tool.body);
		const index = summary ? faceIndices(summary, tool.face)[0] ?? -1 : -1;
		return index >= 0 && (summary?.faces[index] || summary?.faceAxes[index]?.planar) ? 'Planar face' : 'Face';
	}

	/** `extended` runs a flat face and a straight curve on into their planes. */
	shown(tool: SplitBodyFeatureTool | undefined, extended: boolean): ShownTool {
		switch (tool?.kind) {
			case 'datum': return { plane: datumFrame({ axis: tool.axis, offset: 0 }) };
			case 'construction': return { plane: this.constructionPlane(tool.id) ?? tool.plane };
			case 'frame': return { plane: tool.plane };
			case 'face': return { face: this.workspace.resolveFacePicks([tool])[0], plane: extended ? this.planarFace(tool) : undefined };
			case 'sketch': {
				const curve = this.sketchCurve(tool.sketch, tool.curve);
				if (!curve) return {};
				const [segment, ...others] = curve.segments;
				if (!extended || others.length || segment?.type !== 'line') return { curve: curve.points };
				const start = sketchPoint(curve.plane, segment.a), end = sketchPoint(curve.plane, segment.b);
				const [dx, dy, dz] = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
				const length = Math.hypot(dx, dy, dz);
				if (length <= 1e-9) return { curve: curve.points };
				const normal = planeNormal(curve.plane);
				return { curve: curve.points, plane: {
					origin: start, x_dir: [dx / length, dy / length, dz / length], y_dir: [normal.x, normal.y, normal.z],
				} };
			}
			default: return {};
		}
	}

	/** Whether an earlier change took the tool away. Only the built model can tell. */
	missing(tool: SplitBodyFeatureTool | undefined): boolean {
		if (tool?.kind === 'body') return !this.workspace.modelBuild.bodies.some(body => body.id === tool.body);
		if (tool?.kind === 'face') return !this.workspace.hasFace(tool);
		if (tool?.kind === 'construction') return !this.shown(tool, false).plane;
		return tool?.kind === 'sketch' && !this.sketchCurve(tool.sketch, tool.curve);
	}

	/** The tool as the kernel takes it. */
	resolved(tool: SplitBodyFeatureTool): SplitBodyStepTool | undefined {
		return resolveSplitBodyTool(tool, id => this.constructionPlane(id), (sketch, curve) => this.sketchCurve(sketch, curve));
	}
}
