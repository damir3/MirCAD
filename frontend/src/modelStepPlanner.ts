import { alignMatrix, alignSnapFrame, type AlignSnap } from './align';
import { sketchPathCurve } from './pathCurve';
import { constructionExpressionError, constructionExpressions, resolveConstruction, type PointReference, type SnapPointReference, type SplineGeometry } from './construction';
import { profileMeshCenter, resolveSketchPoint } from './constructionSnap';
import { sameModelStep } from './modelStepEncoding';
import { coplanarPlanes, profileToWorldGeometry, reprojectProfile } from './extrudeGizmo';
import { resolvePartFeature } from './featureParameters';
import { holeError, holeStep } from './holeParameters';
import { threadError, threadStep } from './threadParameters';
import { LOST_SKETCH_FACE, cellGridAnchor, sketchCurves, sketchPoint, splitBodyId, splitBodyOwner } from './modelProtocol';
import type { DisplaySketch, FaceKey, FaceProjection, LoftProfileStep, ModelStep, PointSource, PointSourceResult, ProfilePlane, ProjectionSupport, RevolveAxis, SketchPlane, SplitBodyStepTool } from './modelProtocol';
import { alignStep, boundaryFillStep, circularPatternStep, crossSlotStep, datumFrame, draftStep, flangeStep, flatPatternStep, hemStep, mirrorStep, moveReferenceTransform, moveStep, rectangularPatternStep, refoldStep, removeStep, resolveSweepPath, scaleStep, sheetStep, shellStep, tabSlotStep, sketchProjectionSteps, trimStep, unfoldStep } from './modelInputs';
import { sketchParameterResults } from './parameters';
import { primitiveStepShape, type GearShape } from './primitives';
import { FeatureChain, featurePointInputs, featurePointReferences, featureSketchIds, featureSupports, followsPath, hasSketchInputs, isCurveFeature, isSheetFeature, originAxisLine, profileSources, reanchorRegion, resolvedRegion, resolvedRegions, revolutionAngles, sketchAxis, takesSplines } from './project';
import type { Feature, Project, RegionRef, SketchFeature } from './project';
import { bendStep, lostPathSpline, surfaceStep } from './surfaceCurves';
import { needsProjection, projectionSupport, referencedSketchIds, staticPlane, type ReferencedSketch } from './sketchReferences';
import { MISSING_REFERENCES } from './sketchProtocol';
import type { NamedCircle, NamedCurve, NamedSide, PointLink, Profile, ProjectedEdge, Region, SketchState } from './sketchProtocol';

export type Placement = { support: ProjectionSupport; projection: FaceProjection };

interface PlanInput {
	project: Project;
	targetFeatures: readonly Feature[];
	steps: ModelStep[];
	splitBodies: Map<number, number[]>;
	applied: Map<number, Placement>;
	reusableSteps: readonly ModelStep[];
}

interface PlanContext {
	parameters(): Map<string, number>;
	sketchStates: ReadonlyMap<number, SketchState>;
	setSketchState(id: number, state: SketchState): void;
	solveProjection(snapshot: unknown, links: PointLink[], edges: ProjectedEdge[], constructionEdges: string[]): Promise<SketchState>;
	pointSource(source: PointSource, steps: ModelStep[]): Promise<PointSourceResult>;
	projectFace(support: ProjectionSupport, steps: ModelStep[]): Promise<FaceProjection>;
	bodyIds(steps: ModelStep[], validate?: number): Promise<number[]>;
	isCurrent(): boolean;
	preparing(kind: 'projection' | 'body-ids'): void;
	/**
	 * Point the features' profile references at their regions as the sketches now have them, so
	 * each edit of a sketch is matched against the last. Only for the part being edited: other
	 * parts' records are shared and never changed in place.
	 */
	reanchorRegions?: boolean;
}

interface ModelPlan {
	blocked: Map<number, string>;
	/** Sketches on a face the model no longer has. */
	lostFaces: Set<number>;
	incomplete?: string;
	resolvingProjection: boolean;
	resolvingSplitBodies: boolean;
}

export async function prepareModelSteps(
	{ project, targetFeatures, steps, splitBodies, applied, reusableSteps }: PlanInput,
	context: PlanContext,
): Promise<ModelPlan | undefined> {
	const chain = new FeatureChain();
	for (const step of steps) chain.add(step, splitBodies.get(step.id));
	const blocked = new Map<number, string>();
	const lostFaces = new Set<number>();
	const hasSuppression = project.features.some(feature => feature.suppressed);
	/** A suppressed feature took the input away: only the features that use it are blocked. */
	const lostToSuppression = (message: string) => hasSuppression
		&& (message === LOST_SKETCH_FACE || message.startsWith(MISSING_REFERENCES));
	let incomplete: string | undefined;
	let resolvingProjection = false;
	let resolvingSplitBodies = false;
	const sketchResults = new Map(project.sketches.map(sketch => [sketch.id, sketchParameterResults(sketch.snapshot, context.parameters())]));
	const validateGeometry = project.features.some(feature => feature.expressions) || Boolean(project.sheetRule?.expressions)
		|| project.construction.some(item => constructionExpressions(item).length > 0)
		|| [...sketchResults.values()].some(results => results.length > 0);
	let validatedPrefix = steps.length;
	const block = (feature: Feature, message: string) => {
		blocked.set(feature.id, message);
		if (validateGeometry || feature.kind === 'hole' || feature.kind === 'thread') chain.block(feature);
	};
	const acceptFeature = async (feature: Feature, split = false): Promise<void> => {
		const index = steps.length - 1;
		const checkGeometry = validateGeometry || feature.kind === 'hole' || feature.kind === 'thread';
		const reusable = !split && index === validatedPrefix && sameModelStep(steps[index], reusableSteps[index]);
		if (reusable) validatedPrefix++;
		if (split || (checkGeometry && !reusable)) {
			if (!resolvingSplitBodies) {
				resolvingSplitBodies = true;
				context.preparing('body-ids');
			}
			try {
				const ids = await context.bodyIds(steps, checkGeometry ? feature.id : undefined);
				if (!context.isCurrent()) return;
				if (split) splitBodies.set(feature.id, ids.filter(body => splitBodyOwner(body) === feature.id
					|| (feature.kind === 'stitch' && feature.bodies.includes(body))
					|| ('object' in feature && feature.object === 'features' && body === feature.id)));
			} catch (error) {
				if (!context.isCurrent()) return;
				const message = error instanceof Error ? error.message : String(error);
				steps.pop();
				if (checkGeometry) block(feature, message);
				else incomplete = message;
				return;
			}
		}
		chain.add(feature, splitBodies.get(feature.id));
	};
	/** Keeps a resolved profile reference, and the saved feature's, up to date with its region. */
	const anchorRegion = (state: SketchState, region: Region, ref: RegionRef | null, saved?: { kind: string; region?: RegionRef | null }) => {
		const savedRef = saved?.kind === 'sketch' && saved.region ? saved.region : undefined;
		for (const target of new Set([ref, savedRef])) {
			if (!target) continue;
			if (context.reanchorRegions) reanchorRegion(target, state, region);
		}
	};
	const projecting = new Set<number>();
	/** A sketch that another one takes geometry from, as it stands after the steps so far. */
	async function referencedSketch(id: number): Promise<ReferencedSketch | undefined> {
		const sketch = project.sketches.find(entry => entry.id === id);
		let state = context.sketchStates.get(id);
		if (!sketch || !state || projecting.has(id) || state.parameterSolveError
			|| sketchResults.get(id)?.some(result => typeof result === 'string')) return;
		let projection = applied.get(id)?.projection;
		if (needsProjection(sketch) && !projection) {
			try {
				const placed = await projectSketch(sketch);
				if (!placed) return;
				({ state, projection } = placed);
			} catch {
				// The reference is reported as missing from the sketch that uses it.
				return;
			}
		}
		return { id, plane: projection?.frame ?? staticPlane(sketch), drawing: state.drawing, projection, projectionError: state.projectionError };
	}
	/** Projects the sketch's face and references. Undefined once the build is out of date. */
	async function placeSketch(sketch: SketchFeature): Promise<Placement | undefined> {
		const sources = new Map<number, ReferencedSketch>();
		projecting.add(sketch.id);
		try {
			for (const id of referencedSketchIds(sketch)) {
				const source = await referencedSketch(id);
				if (!context.isCurrent()) return;
				if (source) sources.set(id, source);
			}
		} finally {
			projecting.delete(sketch.id);
		}
		const support = projectionSupport(sketch, id => sources.get(id));
		if (!support) throw new Error('Restore the linked sketch to a supported face.');
		let projection: FaceProjection;
		try {
			projection = await context.projectFace(support, sketchProjectionSteps(project, sketch.id, steps));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!sketch.support || !message.includes('supporting face is missing or ambiguous')) throw error;
			lostFaces.add(sketch.id);
			throw new Error(LOST_SKETCH_FACE);
		}
		if (!context.isCurrent()) return;
		const placement = { support, projection };
		applied.set(sketch.id, placement);
		return placement;
	}
	/** Places the sketch and solves it against its projected geometry. Undefined once the build is out of date. */
	async function projectSketch(sketch: SketchFeature): Promise<{ state: SketchState; projection: FaceProjection } | undefined> {
		if (!resolvingProjection) {
			resolvingProjection = true;
			context.preparing('projection');
		}
		if (sketch.links.length && !sketch.support) throw new Error('Restore the linked sketch to a supported face.');
		const placement = await placeSketch(sketch);
		if (!placement) return;
		const { projection } = placement;
		const state = await context.solveProjection(sketch.snapshot, sketch.links, projection.edges, sketch.constructionEdges);
		if (!context.isCurrent()) return;
		if (JSON.stringify(context.sketchStates.get(sketch.id)) !== JSON.stringify(state)) {
			context.setSketchState(sketch.id, state);
			sketch.snapshot = state.snapshot;
		}
		return { state, projection };
	}
	async function pointResolver(feature: Feature) {
		const sketches = new Map<number, DisplaySketch>();
		const bodySources = new Map<string, PointSourceResult>();
		for (const input of featurePointInputs(project, feature)) {
			if (input.kind === 'sketch' || input.kind === 'sketchPoint' || input.kind === 'sketchLine') {
				if (sketches.has(input.id)) continue;
				const sketch = project.sketches.find(entry => entry.id === input.id);
				let state = context.sketchStates.get(input.id);
				if (!sketch || !state || state.parameterSolveError || sketchResults.get(input.id)?.some(value => typeof value === 'string')) continue;
				let projection = applied.get(sketch.id)?.projection;
				if (needsProjection(sketch) && !projection) {
					const placed = await projectSketch(sketch);
					if (!placed) return;
					({ state, projection } = placed);
				}
				if (state.projectionError || (sketch.support && !projection)) continue;
				const plane = projection?.frame ?? staticPlane(sketch);
				sketches.set(sketch.id, { id: sketch.id, plane, drawing: state.drawing, projection,
					regions: state.regions.map((region, index) => ({ ...region, index })), constructionEdges: sketch.constructionEdges });
			} else if (input.kind === 'edgePoint' || input.kind === 'faceCenter' || input.kind === 'faceAxisCenter' || input.kind === 'facePoint'
				|| input.kind === 'face' || input.kind === 'faceAxis' || input.kind === 'edge') {
				const key = JSON.stringify(input);
				if (bodySources.has(key)) continue;
				const source = feature.kind === 'mirror' && input.kind === 'face' ? { ...input, includeCenter: true }
					: feature.kind === 'align' && (input.kind === 'edgePoint' || input.kind === 'faceCenter' || input.kind === 'faceAxisCenter')
						? { ...input, snapFrame: true as const } : input;
				const result = await context.pointSource(source, steps);
				if (!context.isCurrent()) return;
				bodySources.set(key, result);
			}
		}
		const resolver = resolveConstruction(project.construction, {
			parameters: context.parameters(),
			datum: axis => datumFrame({ axis, offset: 0 }),
			sketch: id => sketches.get(id)?.plane,
			face: face => bodySources.get(JSON.stringify({ kind: 'face', face }))?.frame,
			point: (reference: SnapPointReference) => {
				if (reference.kind !== 'sketchPoint') return bodySources.get(JSON.stringify(reference))?.sample;
				const sketch = sketches.get(reference.id);
				return sketch && resolveSketchPoint(sketch, reference);
			},
			axis: input => {
				if (input.kind !== 'sketchLine') return bodySources.get(JSON.stringify(input))?.axis;
				const sketch = sketches.get(input.id);
				const line = sketchAxis(context.sketchStates.get(input.id), input.line, sketch?.projection);
				if (sketch && line) return [sketchPoint(sketch.plane, line[0]), sketchPoint(sketch.plane, line[1])];
			},
			mesh: id => project.references?.find(entry => entry.id === id),
			round: face => bodySources.get(JSON.stringify({ kind: 'faceAxis', face }))?.round,
			curve: input => {
				if (input.kind === 'edge') {
					const source = bodySources.get(JSON.stringify(input));
					return source?.axis ? [{ type: 'line', a: source.axis[0], b: source.axis[1] }] : source?.curve;
				}
				const sketch = sketches.get(input.id);
				const curve = sketch && sketchCurves(sketch.drawing, sketch.projection).get(input.line);
				return curve && sketchPathCurve(sketch.plane, curve.segments);
			},
			// Midplanes through non-parallel inputs use the same wedge as the viewport.
			center: input => {
				if (feature.kind !== 'mirror') return;
				if (input.kind === 'face') return bodySources.get(JSON.stringify(input))?.sample?.point;
				const sketch = sketches.get(input.id);
				const state = context.sketchStates.get(input.id);
				if (!sketch || !state) return;
				const region = input.region && resolvedRegion(state, input.region);
				let x = 0, y = 0, z = 0, area = 0;
				for (const item of region ? [region] : state.regions) {
					const mesh = profileToWorldGeometry(sketch.plane, item.profile);
					if (!mesh) continue;
					const center = profileMeshCenter(mesh);
					mesh.dispose();
					if (!center) continue;
					x += center[0] * item.area;
					y += center[1] * item.area;
					z += center[2] * item.area;
					area += item.area;
				}
				if (area > 0) return [x / area, y / area, z / area];
			},
		});
		return Object.assign(resolver, {
			/** The frame the worker made for a body snap; set only when the feature asked for it. */
			bodySnap: (reference: PointReference) => bodySources.get(JSON.stringify(reference))?.snap,
			sketchPlane: (id: number) => sketches.get(id)?.plane,
		});
	}
	/** From the steps, as those before the first of `targetFeatures` are made already when a feature is added to them. */
	const builtGear = (id: number): GearShape | undefined => {
		const step = steps.find(candidate => candidate.id === id);
		return step?.kind === 'primitive' && step.shape.type === 'gear' ? step.shape : undefined;
	};
	/** The construction items with an expression that has no result, and why. */
	const brokenItems = new Map(project.construction.flatMap(item => {
		const error = constructionExpressionError(item, context.parameters());
		return error ? [[item.id, `${item.name}: ${error}`] as const] : [];
	}));
	const brokenConstruction = (feature: Feature): string | undefined => {
		if (!brokenItems.size) return;
		for (const input of featurePointInputs(project, feature)) if (input.kind === 'construction' && brokenItems.has(input.id)) return brokenItems.get(input.id);
	};
	features: for (const saved of targetFeatures) {
		const resolved = resolvePartFeature(project, saved, context.parameters());
		let feature = resolved.feature;
		const points = featurePointReferences(feature);
		const supports = featureSupports(project, feature);
		const missing = chain.missingInput(feature, supports);
		if (feature.suppressed) {
			// A suppressed feature can still have a visible sketch on its original support.
			if (hasSketchInputs(feature)) {
				for (const id of featureSketchIds(feature)) {
					const sketch = project.sketches.find(entry => entry.id === id);
					if (sketch && needsProjection(sketch) && (!sketch.support || chain.solids.has(sketch.support.feature))) {
						try {
							if (!await placeSketch(sketch)) return;
						} catch {
							if (!context.isCurrent()) return;
						}
					}
				}
			}
			continue;
		}
		const problem = resolved.error ?? missing ?? brokenConstruction(feature);
		if (problem) {
			block(feature, problem);
			if (points.length && !validateGeometry) chain.block(feature);
			continue;
		}
		if (hasSketchInputs(feature)) {
			const sketchIds = featureSketchIds(feature);
			const badSketch = project.sketches.find(sketch => sketchIds.has(sketch.id)
				&& (sketchResults.get(sketch.id)?.some(result => typeof result === 'string') || context.sketchStates.get(sketch.id)?.parameterSolveError));
			if (badSketch) {
				const error = sketchResults.get(badSketch.id)?.find(result => typeof result === 'string')
					?? context.sketchStates.get(badSketch.id)?.parameterSolveError;
				block(feature, `${badSketch.name}: ${error}`);
				continue;
			}
		}
		if (feature.kind === 'thread') {
			const step = threadStep(feature);
			if (!step) {
				block(feature, threadError(feature.settings, feature.faces) ?? 'Invalid Thread settings.');
				continue;
			}
			steps.push(step);
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'hole') {
			const error = holeError(feature.settings);
			if (error) {
				block(feature, error);
				continue;
			}
			let step;
			try {
				const resolver = points.length ? await pointResolver(feature) : undefined;
				if (!context.isCurrent()) return;
				step = holeStep(feature, point => resolver?.resolvePoint(point)?.point.toArray());
			} catch {
				if (!context.isCurrent()) return;
			}
			if (!step) {
				block(feature, 'A Hole point is unavailable. Select it again.');
				continue;
			}
			steps.push(step);
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'align') {
			let lost: 'From' | 'To' | undefined = 'From';
			let step;
			try {
				const resolver = points.length ? await pointResolver(feature) : undefined;
				if (!context.isCurrent() || (points.length && !resolver)) return;
				const frame = (snap: AlignSnap) => alignSnapFrame(snap, {
					body: reference => resolver?.bodySnap(reference),
					construction: id => resolver?.item(id)?.geometry,
					mesh: id => project.references?.find(entry => entry.id === id),
					sketchPoint: ({ id, sample }) => {
						const plane = resolver?.sketchPlane(id);
						const point = resolver?.resolvePoint({ kind: 'sketchPoint', id, sample })?.point;
						return plane && point && { plane, point: point.toArray() };
					},
				});
				const from = frame(feature.from.snap);
				if (from) lost = 'To';
				const to = from && frame(feature.to.snap);
				if (from && to) {
					lost = undefined;
					step = alignStep(feature, alignMatrix(from, to, feature));
				}
			} catch {
				if (!context.isCurrent()) return;
			}
			if (!step) {
				block(feature, `The Align ${lost ?? 'From'} geometry is unavailable. Select it again.`);
				if (!validateGeometry) chain.block(feature);
				continue;
			}
			steps.push(step);
			await acceptFeature(feature, feature.createCopy && feature.bodies.length > 1);
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		// A path or surface takes its splines as they are on the model made so far, not as later operations leave them.
		const splines = new Map<number, SplineGeometry>();
		if ((feature.kind === 'loft' || followsPath(feature) || takesSplines(feature)) && points.length) {
			const inputs = points.filter(point => point.kind === 'construction');
			try {
				const resolver = await pointResolver(feature);
				if (!context.isCurrent() || !resolver) return;
				for (const { id } of inputs) {
					const geometry = resolver.item(id)?.geometry;
					if (geometry?.kind === 'curve') splines.set(id, geometry);
				}
			} catch {
				if (!context.isCurrent()) return;
			}
			if (inputs.some(({ id }) => !splines.has(id))) {
				block(feature, takesSplines(feature) ? 'A spline of the surface is unavailable. Check its points and tangents.' : lostPathSpline);
				if (!validateGeometry) chain.block(feature);
				continue;
			}
		} else if (points.length) {
			let located: Exclude<Feature, { kind: 'hole' | 'thread' | 'align' }> | undefined;
			try {
				const resolver = await pointResolver(feature);
				if (!context.isCurrent() || !resolver) return;
				const resolve = (reference: PointReference) => resolver.resolvePoint(reference)?.point.toArray();
				if (feature.kind === 'move') {
					const transform = moveReferenceTransform(feature, resolve);
					if (transform) located = { ...feature, ...transform };
				} else if (feature.kind === 'cell_grid' && feature.anchorReference) {
					const anchorPoint = resolve(feature.anchorReference);
					if (anchorPoint) located = { ...feature, anchorPoint };
				} else if ((feature.kind === 'primitive' || feature.kind === 'scale') && feature.pointReference) {
					const point = resolve(feature.pointReference);
					if (point) located = { ...feature, point };
				} else if (feature.kind === 'mirror' && feature.plane.kind === 'construction') {
					const geometry = resolver.item(feature.plane.id)?.geometry;
					if (geometry?.kind === 'plane') located = { ...feature, plane: { kind: 'frame', plane: geometry.plane } };
				} else if ((feature.kind === 'split_body' || feature.kind === 'trim') && feature.tool.kind === 'construction') {
					const geometry = resolver.item(feature.tool.id)?.geometry;
					const plane = geometry?.kind === 'plane' ? geometry.plane : feature.tool.plane;
					if (plane) {
						located = {
							...feature,
							tool: { kind: 'frame', plane, ...(feature.tool.name ? { name: feature.tool.name } : {}) },
						};
					}
				} else if (feature.kind === 'boundary_fill') {
					const step = boundaryFillStep(feature, id => {
						const geometry = resolver.item(id)?.geometry;
						return geometry?.kind === 'plane' ? geometry.plane : undefined;
					});
					if (step) located = { ...feature, tools: step.tools };
				}
			} catch {
				if (!context.isCurrent()) return;
			}
			if (!located) {
				block(feature, feature.kind === 'mirror' ? 'The mirror construction plane is unavailable. Select a plane again.'
					: feature.kind === 'trim' ? 'The construction plane of the trim tool is unavailable. Select the tool again.'
					: feature.kind === 'boundary_fill' ? 'A construction plane of the fill is unavailable. Select the tools again.'
					: feature.kind === 'split_body'
					? 'The selected splitting plane is unavailable. Select a splitting tool again.'
					: 'The selected point is unavailable. Select a point again.');
				if (!validateGeometry) chain.block(feature);
				continue;
			}
			feature = located;
		}
		if (feature.kind === 'step_import') {
			const { kind, id, records } = feature;
			steps.push({ kind, id, records });
			// Each solid after the first is an extra body of the import, numbered in order.
			if (records.length > 1) splitBodies.set(id, records.slice(1).map((_, index) => splitBodyId(id, index + 1)));
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'union') {
			const { kind, id, target, source } = feature;
			steps.push({ kind, id, target, source });
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'combine') {
			const { kind, id, target, tools, operation, offset, keepTools } = feature;
			steps.push({ kind, id, target, tools, operation, offset, keepTools });
			await acceptFeature(feature, operation === 'intersect');
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'split_body' || feature.kind === 'trim') {
			let stepTool: SplitBodyStepTool | undefined;
			if (feature.tool.kind === 'body' || feature.tool.kind === 'datum' || feature.tool.kind === 'frame' || feature.tool.kind === 'face') {
				stepTool = feature.tool;
			} else if (feature.tool.kind === 'construction') {
				if (feature.tool.plane) {
					stepTool = { kind: 'frame', plane: feature.tool.plane, ...(feature.tool.name ? { name: feature.tool.name } : {}) };
				}
			} else if (feature.tool.kind === 'sketch') {
				const sketchTool = feature.tool;
				const sketch = project.sketches.find(entry => entry.id === sketchTool.sketch);
				let state = sketch ? context.sketchStates.get(sketch.id) : undefined;
				let projection = sketch ? applied.get(sketch.id)?.projection : undefined;
				if (sketch && state && needsProjection(sketch) && !projection) {
					try {
						const placed = await projectSketch(sketch);
						if (!placed) return;
						({ state, projection } = placed);
					} catch {
						if (!context.isCurrent()) return;
						state = undefined;
					}
				}
				if (sketch && state && !state.projectionError) {
					const plane = projection?.frame ?? staticPlane(sketch);
					const entry = sketchCurves(state.drawing, projection).get(sketchTool.curve);
					if (entry) {
						stepTool = { kind: 'sketch', support: null, plane, segments: entry.segments };
					}
				}
			}
			if (!stepTool) {
				const message = `Operation ${feature.id}: The ${feature.kind === 'trim' ? 'trim' : 'splitting'} tool is unavailable.`;
				if (validateGeometry) {
					block(feature, message);
					continue features;
				}
				incomplete = message;
				break;
			}
			if (feature.kind === 'trim') steps.push(trimStep(feature, stepTool));
			else steps.push({ kind: 'split_body', id: feature.id, bodies: feature.bodies, tool: stepTool, extendTool: feature.extendTool });
			await acceptFeature(feature, true);
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'draft') {
			steps.push(draftStep(feature));
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'move') {
			steps.push(moveStep(feature));
			await acceptFeature(feature, feature.object === 'bodies' && feature.createCopy && feature.bodies.length > 1);
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'scale') {
			steps.push(scaleStep(feature));
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'mirror') {
			if (feature.plane.kind === 'construction') {
				block(feature, 'The mirror construction plane is unavailable. Select a plane again.');
				continue;
			}
			steps.push(mirrorStep(feature, feature.plane));
			await acceptFeature(feature, feature.object === 'features' || (feature.object === 'bodies'
				&& ((feature.operation === 'new' && feature.bodies.length > 1) || feature.operation === 'intersect')));
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'rectangular_pattern') {
			steps.push(rectangularPatternStep(feature));
			await acceptFeature(feature, (feature.object === 'bodies' && (feature.operation === 'new' || feature.operation === 'intersect')) || feature.object === 'features');
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'circular_pattern') {
			steps.push(circularPatternStep(feature));
			await acceptFeature(feature, (feature.object === 'bodies' && (feature.operation === 'new' || feature.operation === 'intersect')) || feature.object === 'features');
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'boundary_fill') {
			const step = boundaryFillStep(feature);
			if (!step) {
				block(feature, 'A construction plane of the fill is unavailable. Select the tools again.');
				continue;
			}
			steps.push(step);
			await acceptFeature(feature, feature.operation === 'intersect' || (feature.operation === 'new' && feature.cells.length > 1));
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		if (isSheetFeature(feature)) {
			steps.push(sheetStep(feature));
			await acceptFeature(feature, feature.kind === 'stitch' || feature.kind === 'unstitch'
				|| (feature.kind === 'offset_surface' && feature.bodies.length + feature.faces.length > 1)
				|| (feature.kind === 'thicken' && (feature.operation === 'intersect'
					|| (feature.operation === 'new' && feature.bodies.length + feature.faces.length > 1))));
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'remove') {
			steps.push(removeStep(feature));
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'shell') {
			steps.push(shellStep(feature));
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'unfold' || feature.kind === 'refold') {
			steps.push(feature.kind === 'unfold' ? unfoldStep(feature) : refoldStep(feature));
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'flange' || feature.kind === 'hem' || feature.kind === 'tab_slot' || feature.kind === 'cross_slot' || feature.kind === 'flat_pattern') {
			steps.push(feature.kind === 'flange' ? flangeStep(feature) : feature.kind === 'hem' ? hemStep(feature) : feature.kind === 'tab_slot' ? tabSlotStep(feature) : feature.kind === 'cross_slot' ? crossSlotStep(feature) : flatPatternStep(feature));
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'fillet' || feature.kind === 'chamfer' || feature.kind === 'pull') {
			if (feature.kind === 'fillet') {
				const { kind, id, edges, parameters, tangentChain, cornerType } = feature;
				steps.push({ kind, id, edges, parameters, tangentChain, cornerType: cornerType ?? 'rolling_ball' });
			} else if (feature.kind === 'chamfer') {
				const { kind, id, edges, parameters, tangentChain, cornerType } = feature;
				steps.push({ kind, id, edges, parameters, tangentChain, cornerType: cornerType ?? 'miter' });
			} else {
				const { kind, id, faces, distance } = feature;
				steps.push({ kind, id, faces, distance });
			}
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (feature.kind === 'primitive') {
			const { kind, id, support, plane, point, planePoint, pointOffset, shape, operation, target } = feature;
			steps.push({ kind, id, support, plane, point, planePoint, pointOffset, shape: primitiveStepShape(shape, builtGear), operation, target });
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		if (isCurveFeature(feature) || feature.kind === 'bend') {
			const placed = new Map<number, { state: SketchState; frame: SketchPlane; projection?: FaceProjection }>();
			let failure: string | undefined;
			let lost = false;
			for (const id of featureSketchIds(feature)) {
				const sketch = project.sketches.find(entry => entry.id === id);
				let state = sketch && context.sketchStates.get(sketch.id);
				if (!sketch || !state) return;
				let projection = applied.get(sketch.id)?.projection;
				if (!projection && (needsProjection(sketch) || sketch.links.length)) {
					try {
						const solved = await projectSketch(sketch);
						if (!solved) return;
						({ state, projection } = solved);
					} catch (error) {
						if (!context.isCurrent()) return;
						const message = error instanceof Error ? error.message : String(error);
						lost = lostToSuppression(message);
						failure = lost ? message : `${sketch.name}: ${message}`;
						break;
					}
				}
				if (state.projectionError) {
					failure = `${sketch.name}: ${state.projectionError}`;
					break;
				}
				placed.set(id, { state, projection, frame: projection?.frame ?? staticPlane(sketch) });
			}
			if (failure === undefined) {
				const place = (id: number) => placed.get(id);
				const step = feature.kind === 'bend' ? bendStep(feature, place) : surfaceStep(feature, place, id => splines.get(id));
				if (typeof step === 'string') failure = `Operation ${feature.id}: ${step}`;
				else steps.push(step);
			}
			if (failure !== undefined) {
				if (validateGeometry || lost) {
					block(feature, failure);
					continue;
				}
				incomplete = failure;
				break;
			}
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		const sources = feature.kind === 'pipe' || feature.kind === 'path_pattern' ? [] : profileSources(feature);
		const savedSources = saved.kind === 'extrusion' || saved.kind === 'revolution' || saved.kind === 'loft' || saved.kind === 'sweep' || saved.kind === 'cell_grid' || saved.kind === 'emboss'
			? profileSources(saved) : [];
		if (!sources.length && feature.kind !== 'pipe' && feature.kind !== 'path_pattern') {
			if (validateGeometry) {
				block(feature, `Operation ${feature.id}: Choose at least one profile or face.`);
				continue features;
			}
			incomplete = `Operation ${feature.id}: Choose at least one profile or face.`;
			break;
		}
		if (feature.kind === 'loft') {
			if (sources.length < 2) {
				if (validateGeometry) {
					block(feature, `Operation ${feature.id}: Choose at least two profiles to loft.`);
					continue features;
				}
				incomplete = `Operation ${feature.id}: Choose at least two profiles to loft.`;
				break;
			}
			const loftProfiles: LoftProfileStep[] = [];
			const solvedSketches = new Map<number, { state: SketchState; plane: ProfilePlane | undefined }>();
			let failed = false;
			let blockedHere = false;
			for (const [sourceIndex, src] of sources.entries()) {
				if (src.kind === 'face') {
					try {
						await context.projectFace(src.face, steps);
						if (!context.isCurrent()) return;
					} catch (error) {
						if (!context.isCurrent()) return;
						const message = error instanceof Error ? error.message : String(error);
						if (lostToSuppression(message)) {
							block(feature, message);
							blockedHere = true;
							break;
						}
						incomplete = `Operation ${feature.id}: ${message}`;
						failed = true;
						break;
					}
					loftProfiles.push({ kind: 'face', face: src.face });
					continue;
				}
				const sketch = project.sketches.find(entry => entry.id === src.sketch);
				if (!sketch) return;
				const solved = solvedSketches.get(sketch.id);
				let state = solved?.state ?? context.sketchStates.get(sketch.id);
				let plane = solved?.plane ?? sketch.plane;
				if (!state) return;
				if (!solved && (needsProjection(sketch) || sketch.links.length)) {
					try {
						const placed = await projectSketch(sketch);
						if (!placed) return;
						state = placed.state;
						plane = placed.projection.frame;
					} catch (error) {
						if (!context.isCurrent()) return;
						const message = error instanceof Error ? error.message : String(error);
						if (lostToSuppression(message)) {
							block(feature, message);
							blockedHere = true;
							break;
						}
						incomplete = `${sketch.name}: ${message}`;
						failed = true;
						break;
					}
				}
				if (state.projectionError) {
					incomplete = `${sketch.name}: ${state.projectionError}`;
					failed = true;
					break;
				}
				solvedSketches.set(sketch.id, { state, plane });
				const region = resolvedRegion(state, src.region);
				if (!region) {
					incomplete = `Choose a closed profile for ${sketch.name}.`;
					failed = true;
					break;
				}
				anchorRegion(state, region, src.region, savedSources[sourceIndex]);
				loftProfiles.push({
					kind: 'sketch',
					support: null,
					plane,
					profile: region.profile,
				});
			}
			if (blockedHere) continue;
			if (failed) {
				if (!validateGeometry) break;
				block(feature, incomplete ?? 'The feature inputs are unavailable.');
				incomplete = undefined;
				continue;
			}
			const rails = [];
			for (const ref of feature.rails ?? []) {
				if (ref.kind === 'sketch' && !solvedSketches.has(ref.sketch)) {
					const sketch = project.sketches.find(entry => entry.id === ref.sketch);
					if (sketch && (needsProjection(sketch) || sketch.links.length)) {
						try {
							const placed = await projectSketch(sketch);
							if (!context.isCurrent() || !placed) return;
							solvedSketches.set(sketch.id, { state: placed.state, plane: placed.projection.frame });
						} catch (error) {
							if (!context.isCurrent()) return;
							block(feature, error instanceof Error ? error.message : String(error));
							continue features;
						}
					}
				}
				const { pathSteps } = resolveSweepPath(project.sketches, [ref], false,
					sketch => !sketch.support || chain.solids.has(sketch.support.feature),
					sketch => {
						const solved = solvedSketches.get(sketch.id);
						const state = solved?.state ?? context.sketchStates.get(sketch.id);
						const plane = solved?.plane ?? staticPlane(sketch);
						return state && plane ? { state, plane: 'axis' in plane ? datumFrame(plane) : plane, projection: applied.get(sketch.id)?.projection } : undefined;
					}, id => splines.get(id));
				if (pathSteps.length !== 1) {
					const message = `Operation ${feature.id}: A loft rail is unavailable. Choose the rails again.`;
					if (validateGeometry) { block(feature, message); continue features; }
					incomplete = message;
					break features;
				}
				rails.push(pathSteps[0]);
			}
			steps.push({
				kind: 'loft',
				id: feature.id,
				profiles: loftProfiles,
				...(rails.length ? { rails } : {}),
				operation: feature.operation,
				target: feature.target,
			});
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			continue;
		}
		let anchorSupport: FaceKey | null = null;
		let anchorPlane: ProfilePlane | undefined;
		let anchorFrame: SketchPlane | undefined;
		const profiles: Profile[] = [];
		const faces: FaceKey[] = [];
		const sidesMap = new Map<string, NamedSide>();
		const circularSidesMap = new Map<string, NamedCircle>();
		const curveSidesMap = new Map<string, NamedCurve>();
		const profileSides: NamedSide[][] = [];
		let failed = false;
		let blockedHere = false;

		const axisRef = feature.kind === 'revolution' ? feature.axis : undefined;
		let axis: RevolveAxis | undefined = axisRef?.kind === 'line' ? undefined : axisRef?.kind === 'global' ? originAxisLine(axisRef.axis) : axisRef;
		const sweepPathSketches = feature.kind === 'sweep' || feature.kind === 'pipe' || feature.kind === 'path_pattern'
			? [...new Set(feature.path.flatMap(entry => entry.kind === 'sketch' ? [entry.sketch] : []))]
				.map(sketch => ({ kind: 'pathSketch' as const, sketch }))
			: [];
		const cellSketches = feature.kind === 'cell_grid' && feature.shape === 'sketch' && feature.cellSource
			? [{ kind: 'cellSketch' as const, sketch: feature.cellSource.sketch, region: feature.cellSource.region }]
			: [];
		let cellProfile: Profile | undefined;
		const inputs = axisRef?.kind === 'line'
			? [...sources, { kind: 'axisSketch' as const, sketch: axisRef.sketch, line: axisRef.line }]
			: [...sources, ...sweepPathSketches, ...cellSketches];
		const solvedSketches = new Map<number, { state: SketchState; frame: SketchPlane }>();
		const seenRegions = new Set<Region>();
		for (const [sourceIndex, src] of inputs.entries()) {
			if (src.kind === 'face') {
				if (!anchorFrame) {
					try {
						const projected = await context.projectFace(src.face, steps);
						if (!context.isCurrent()) return;
						anchorFrame = projected.frame;
						anchorSupport = src.face;
					} catch (error) {
						if (!context.isCurrent()) return;
						const message = error instanceof Error ? error.message : String(error);
						if (lostToSuppression(message)) {
							block(feature, message);
							blockedHere = true;
							break;
						}
						incomplete = `Operation ${feature.id}: ${message}`;
						failed = true;
						break;
					}
				}
				faces.push(src.face);
				continue;
			}

			const sketch = project.sketches.find(entry => entry.id === src.sketch);
			if (!sketch) return;
			const solved = solvedSketches.get(sketch.id);
			let state = solved?.state ?? context.sketchStates.get(sketch.id);
			if (!state) return;
			let sketchFrame: SketchPlane;
			if (solved) {
				sketchFrame = solved.frame;
			} else if (needsProjection(sketch) || sketch.links.length) {
				try {
					const placed = await projectSketch(sketch);
					if (!placed) return;
					state = placed.state;
					sketchFrame = placed.projection.frame;
				} catch (error) {
					if (!context.isCurrent()) return;
					const message = error instanceof Error ? error.message : String(error);
					if (lostToSuppression(message)) {
						block(feature, message);
						blockedHere = true;
						break;
					}
					incomplete = `${sketch.name}: ${message}`;
					failed = true;
					break;
				}
			} else {
				sketchFrame = staticPlane(sketch);
			}
			if (state.projectionError) {
				incomplete = `${sketch.name}: ${state.projectionError}`;
				failed = true;
				break;
			}
			solvedSketches.set(sketch.id, { state, frame: sketchFrame });
			if (src.kind === 'pathSketch') continue;
			if (src.kind === 'axisSketch') {
				const line = sketchAxis(state, src.line, applied.get(sketch.id)?.projection);
				if (!line) {
					incomplete = `The Revolve axis line in ${sketch.name} is unavailable.`;
					failed = true;
					break;
				}
				axis = { kind: 'line', a: sketchPoint(sketchFrame, line[0]), b: sketchPoint(sketchFrame, line[1]) };
				continue;
			}
			if (src.kind === 'cellSketch') {
				const cell = resolvedRegion(state, src.region);
				const problem = !cell ? `Choose the cell's closed profile in ${sketch.name}.`
					: cell.profile.holes.length ? `The cell profile in ${sketch.name} has holes: choose a profile without holes.`
						: cell.profile.outer.segs.some(seg => seg.type !== 'line' && seg.type !== 'arc')
							? `The cell profile in ${sketch.name} has splines or ellipses: draw it with lines and arcs.` : undefined;
				if (problem || !cell) {
					incomplete = `Operation ${feature.id}: ${problem}`;
					failed = true;
					break;
				}
				anchorRegion(state, cell, src.region, saved.kind === 'cell_grid' ? saved.cellSource : undefined);
				cellProfile = cell.profile;
				continue;
			}
			const regions = resolvedRegions(state, src.region);
			if (!regions.length) {
				incomplete = state.missingFonts && src.region?.text
					? `${sketch.name}: the font ${state.missingFonts.join(', ')} is not available. Edit the sketch to load it or to choose another one.`
					: src.region?.text ? `The text in ${sketch.name} is empty or missing.` : `Choose a closed profile for ${sketch.name}.`;
				failed = true;
				break;
			}
			if (regions.length === 1) anchorRegion(state, regions[0], src.region, savedSources[sourceIndex]);
			if (!anchorFrame) {
				anchorFrame = sketchFrame;
				anchorPlane = sketchFrame;
			} else if (!coplanarPlanes(sketchFrame, anchorFrame)) {
				incomplete = `Operation ${feature.id}: All selected profiles must lie on the same plane.`;
				failed = true;
				break;
			}
			for (const region of regions) {
				if (seenRegions.has(region)) continue;
				seenRegions.add(region);
				profiles.push(reprojectProfile(region.profile, sketchFrame, anchorFrame));
				if (feature.kind === 'revolution') {
					const { origin, x_dir: x, y_dir: y } = anchorFrame;
					const projected = (point: typeof region.sides[number]['a']): typeof point => {
						const world = sketchPoint(sketchFrame, point);
						const coordinate = (direction: typeof x) => direction.reduce((sum, component, i) => sum + component * (world[i] - origin[i]), 0);
						return [coordinate(x), coordinate(y)];
					};
					profileSides.push(region.sides.map(({ id, a, b }) => ({ id: `${sketch.id}:${id}`, a: projected(a), b: projected(b) })));
				} else if (sketchFrame === anchorFrame) {
					for (const side of region.sides) sidesMap.set(side.id, side);
					for (const circle of region.circularSides ?? []) circularSidesMap.set(circle.id, circle);
					for (const curve of region.curveSides ?? []) curveSidesMap.set(curve.id, curve);
				}
			}
		}
		if (blockedHere) continue;
		if (failed) {
			if (!validateGeometry) break;
			block(feature, incomplete ?? 'The feature inputs are unavailable.');
			incomplete = undefined;
			continue;
		}
		if (feature.kind === 'path_pattern') {
			const { pathSteps } = resolveSweepPath(project.sketches, feature.path, feature.tangentChain,
				sketch => !sketch.support || chain.solids.has(sketch.support.feature),
				sketch => {
					const solved = solvedSketches.get(sketch.id);
					const projection = applied.get(sketch.id)?.projection;
					if (solved) return { state: solved.state, plane: solved.frame, projection };
					const state = context.sketchStates.get(sketch.id);
					const plane = sketch.support ? projection?.frame : staticPlane(sketch);
					return state && plane ? { state, plane, projection } : undefined;
				}, id => splines.get(id));
			if (!pathSteps.length) {
				const message = `Operation ${feature.id}: The Pattern on Path curve is unavailable.`;
				if (validateGeometry) {
					block(feature, message);
					continue features;
				}
				incomplete = message;
				break;
			}
			const {
				id, object, bodies, faces: patFaces, features: patFeatures,
				tangentChain, quantity, spacing, startType, startDistance, startFraction, flipDirection,
				distribution, orientation, suppression, suppressedIndices, operation, target, sourceNames,
			} = feature;
			steps.push({
				kind: 'path_pattern', id, object, bodies, faces: patFaces, features: patFeatures,
				path: pathSteps, tangentChain, quantity, spacing, startType, startDistance, startFraction,
				...(flipDirection ? { flipDirection } : {}),
				distribution, orientation, suppression, suppressedIndices, operation,
				...(target != null ? { target } : {}),
				...(sourceNames ? { sourceNames } : {}),
			});
			await acceptFeature(feature, (feature.object === 'bodies' && (feature.operation === 'new' || feature.operation === 'intersect')) || feature.object === 'features');
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'cell_grid') {
			if (!faces.length && !profiles.length || (feature.shape === 'sketch' && !cellProfile)) {
				const message = !faces.length && !profiles.length
					? `Operation ${feature.id}: Choose a sketch profile or a planar face for the Cell Grid.`
					: `Operation ${feature.id}: Choose the sketch profile of a cell.`;
				if (validateGeometry) {
					block(feature, message);
					continue features;
				}
				incomplete = message;
				break;
			}
			const {
				id, targets, mode, shape, sides, cornerRadius, seed, irregularity, cellSize, web, margin, angle, clip, keepOutClip,
				snapInset, suppressedCells, throughAll, depth, direction, anchorPoint, pitchX, pitchY, stagger, cellAngle, flip,
			} = feature;
			const anchor = anchorPoint && anchorFrame ? cellGridAnchor(anchorFrame, anchorPoint) : undefined;
			steps.push({
				kind: 'cell_grid', id, support: anchorSupport, ...(anchorPlane ? { plane: anchorPlane } : {}), profiles,
				...(faces.length ? { faces } : {}), targets,
				mode, shape, sides, cornerRadius, seed, irregularity, cellSize, web, margin, angle, clip, keepOutClip,
				snapInset, suppressedCells, throughAll, depth, direction, ...(anchor ? { anchor } : {}),
				pitchX, pitchY, stagger, cellAngle, flip, ...(shape === 'sketch' && cellProfile ? { cellProfile } : {}),
			});
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'emboss') {
			const { id, target, faces: embossFaces, effect, depth, horizontal, vertical, angle, flip, tangentChain } = feature;
			steps.push({
				kind: 'emboss', id, support: null, plane: anchorPlane, profiles, target, faces: embossFaces,
				effect, depth, horizontal, vertical, angle, flip, tangentChain,
				sides: [...sidesMap.values()],
				...(circularSidesMap.size ? { circularSides: [...circularSidesMap.values()] } : {}),
				...(curveSidesMap.size ? { curveSides: [...curveSidesMap.values()] } : {}),
			});
			await acceptFeature(feature);
			if (!context.isCurrent()) return;
			if (incomplete) break;
			continue;
		}
		const inputsForStep = {
			id: feature.id, support: anchorSupport, plane: anchorPlane, target: feature.target, profiles, faces,
		};
		if (feature.kind === 'revolution') {
			const angles = revolutionAngles(feature.extent, feature.direction, feature.angle, feature.angle2);
			if (!axis || !angles) {
				if (validateGeometry) {
					block(feature, `Operation ${feature.id}: Choose an axis and valid angles.`);
					continue features;
				}
				incomplete = `Operation ${feature.id}: Choose an axis and valid angles.`;
				break;
			}
			steps.push({ ...inputsForStep, ...angles, kind: 'revolution', axis, profileSides, operation: feature.operation });
		} else if (feature.kind === 'sweep' || feature.kind === 'pipe') {
			const { pathSteps } = resolveSweepPath(project.sketches, feature.path, feature.chainSelection,
				sketch => !sketch.support || chain.solids.has(sketch.support.feature),
				sketch => {
					const solved = solvedSketches.get(sketch.id);
					const projection = applied.get(sketch.id)?.projection;
					if (solved) return { state: solved.state, plane: solved.frame, projection };
					const state = context.sketchStates.get(sketch.id);
					const plane = sketch.support ? projection?.frame : staticPlane(sketch);
					return state && plane ? { state, plane, projection } : undefined;
				}, id => splines.get(id));
			if (!pathSteps.length) {
				const message = `Operation ${feature.id}: The ${feature.kind === 'pipe' ? 'Pipe' : 'Sweep'} path is unavailable.`;
				if (validateGeometry) {
					block(feature, message);
					continue features;
				}
				incomplete = message;
				break;
			}
			const { id, operation, target, chainSelection } = feature;
			if (feature.kind === 'pipe') {
				const { diameter, wall } = feature;
				steps.push({ kind: 'pipe', id, operation, target, path: pathSteps, chainSelection, diameter, wall });
			} else {
				steps.push({
					...inputsForStep, kind: 'sweep', path: pathSteps, chainSelection,
					orientation: feature.orientation, twist: feature.twist, endScale: feature.endScale, operation,
				});
			}
		} else {
			steps.push({
				...inputsForStep, kind: 'extrusion', operation: feature.operation, depth: feature.depth,
				taperAngle: feature.taperAngle ?? 0, reverse: feature.reverse, profile: null, sides: [...sidesMap.values()],
				...(circularSidesMap.size ? { circularSides: [...circularSidesMap.values()] } : {}),
				...(curveSidesMap.size ? { curveSides: [...curveSidesMap.values()] } : {}),
				direction: feature.direction, depth2: feature.depth2, taperAngle2: feature.taperAngle2, offset: feature.offset,
			});

		}
		await acceptFeature(feature, feature.kind === 'extrusion' && feature.operation === 'new' && sources.length > 1);
		if (!context.isCurrent()) return;
		if (incomplete) break;
	}
	return { blocked, lostFaces, incomplete, resolvingProjection, resolvingSplitBodies };
}
