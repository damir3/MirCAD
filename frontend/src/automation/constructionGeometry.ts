import { Vector3 } from 'three';
import { pointReferenceInputs, resolveConstruction, type ConstructionGeometry, type ConstructionInput, type ConstructionItem, type PointReference } from '../construction';
import { resolveSketchPoint } from '../constructionSnap';
import { bodySources } from '../jointSnaps';
import { sketchCurves, sketchPoint, type SketchPlane } from '../modelProtocol';
import type { PlacedSketch } from '../partBuildService';
import { sketchPathCurve } from '../pathCurve';
import { sketchAxis } from '../project';
import { triple } from './geometryQuery';
import type { ModelBefore } from './references';
import { planeReport } from './planeReport';

/** Construction items on the model as it stands, with the sketches and bodies that these inputs lead to. */
export async function constructionResolver(model: Pick<ModelBefore, 'geometry' | 'project' | 'sketch'>, items: readonly ConstructionItem[], inputs: readonly ConstructionInput[]) {
	const sketches = new Map<number, PlacedSketch>();
	for (const input of pointReferenceInputs(items, inputs as readonly PointReference[])) {
		if ((input.kind === 'sketch' || input.kind === 'sketchPoint' || input.kind === 'sketchLine') && !sketches.has(input.id)) {
			sketches.set(input.id, await model.sketch(input.id));
		}
	}
	const planes: Record<number, SketchPlane> = Object.fromEntries([...sketches].map(([id, { plane }]) => [id, plane]));
	const { bodies } = await model.geometry();
	const sources = bodySources({ bodies: [...bodies], sketchPlanes: planes });
	return resolveConstruction(items, {
		...sources,
		mesh: id => model.project.references?.find(entry => entry.id === id),
		axis: input => {
			if (input.kind !== 'sketchLine') return sources.axis(input);
			const sketch = sketches.get(input.id);
			const line = sketch && sketchAxis(sketch.state, input.line, sketch.projection);
			return line && [sketchPoint(sketch.plane, line[0]), sketchPoint(sketch.plane, line[1])];
		},
		curve: input => {
			if (input.kind !== 'sketchLine') return sources.curve?.(input);
			const sketch = sketches.get(input.id);
			const curve = sketch && sketchCurves(sketch.state.drawing, sketch.projection).get(input.line);
			return curve && sketchPathCurve(sketch.plane, curve.segments);
		},
		point: input => {
			if (input.kind !== 'sketchPoint') return sources.point?.(input);
			const sketch = sketches.get(input.id);
			return sketch && resolveSketchPoint({
				id: input.id, plane: sketch.plane, drawing: sketch.state.drawing, projection: sketch.projection,
				projectionError: sketch.state.projectionError, regions: sketch.state.regions.map((region, index) => ({ ...region, index })),
			}, input);
		},
	});
}

export function geometryReport(geometry: ConstructionGeometry): Record<string, unknown> {
	const vector = (value: readonly number[]) => new Vector3(value[0], value[1], value[2]);
	switch (geometry.kind) {
		case 'plane': return planeReport(geometry.plane);
		case 'axis': {
			const [a, b] = geometry.points.map(vector);
			return { origin: triple(a), direction: triple(b.clone().sub(a).normalize()) };
		}
		case 'point': return { point: triple(vector(geometry.point)) };
	}
}
