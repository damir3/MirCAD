import { edgePathCurve } from './pathCurve';
import { surfaceUsesBodies } from './surfaceCurves';
import { planeFromNormal } from './construction';
import { resolveBodyPoint } from './constructionSnap';
import { snapFrame } from './snapFrames';
import { isSheetKind, NO_SOLIDS_TO_EXPORT, sameEdge, UNRESOLVED_REFERENCE } from './modelProtocol';
import { faceIndices } from './modelInputs';
import { export3mf, export3mfParts, exportStl, placedBodies, printLayout, solidsOf, type PrintablePart } from './printExport';
import { gunzipSync } from 'three/addons/libs/fflate.module.js';
import initKernel, { AssemblyBodies, import_step_document, import_step_native, rebuild_part } from '../../web/pkg/mircad_kernel.js';
import { encodeModelStep, matchesStepPrefix, type EncodedModelStep } from './modelStepEncoding';
import type { DisplayMesh, Model } from '../../web/pkg/mircad_kernel.js';
import kernelUrl from '../../web/pkg/mircad_kernel_bg.wasm.gz?url';
import type { MeasureReport } from './measureProtocol';
import type { InterferenceResult } from './modelProtocol';
import type { BodySize, BodySummary, CellGridPreview, SeamReport, EmbossPreview, ChamferFrame, DisplayBody, DraftPreview, EdgeToolPreviewBody, ExtrusionTargets, FaceProjection, FillCell, LostEdges, ModelMesh, ModelRequest, ModelResult, PullFrame, PullPreviewBody, PointSource, PointSourceResult, ProjectionSupport, ShellPreviewBody, SketchPlacement, SplitBodyPreviewBody, TrimPiece } from './modelProtocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let initialization: ReturnType<typeof init> | undefined;
let generation = 0;
type BuiltTimeline = { part: Model; steps: EncodedModelStep[] };
let current: (BuiltTimeline & { revision: number; bodies: BodySummary[] }) | undefined;
let projectionBase: BuiltTimeline | undefined;
/** Interference checks asked to stop; each check looks between pairs. */
const cancelledChecks = new Set<number>();

async function init(): ReturnType<typeof initKernel> {
	const response = await fetch(kernelUrl);
	if (!response.ok) throw new Error(`Could not load the modeling kernel (${response.status}).`);
	if (response.headers.get('Content-Type') === 'application/wasm' && response.headers.get('Content-Encoding') === 'gzip') {
		return initKernel({ module_or_path: response });
	}
	if (response.body && typeof DecompressionStream === 'function') {
		const wasm = response.body.pipeThrough(new DecompressionStream('gzip'));
		return initKernel({ module_or_path: new Response(wasm, { headers: { 'Content-Type': 'application/wasm' } }) });
	}
	return initKernel({ module_or_path: gunzipSync(new Uint8Array(await response.arrayBuffer())) });
}

function clearProjectionBase(): void {
	projectionBase?.part.free();
	projectionBase = undefined;
}

function clear(): void {
	current?.part.free();
	current = undefined;
	clearProjectionBase();
}

function send(message: ModelResult, transfer: Transferable[] = []): void {
	scope.postMessage(message, transfer);
}

function projectFace(part: Model, support: ProjectionSupport): FaceProjection {
	return JSON.parse(part.projection(JSON.stringify(support))) as FaceProjection;
}

function appendStep(part: Model, step: EncodedModelStep): string | undefined {
	return typeof step === 'string' ? part.append_step(step) : part.append_native_step(step.id, step.records);
}

function rebuildPart(steps: readonly EncodedModelStep[]): Model {
	const records: Uint8Array[] = [];
	const operations = steps.map(step => {
		if (typeof step === 'string') return step;
		records.push(...step.records);
		return JSON.stringify({ kind: 'native_import', id: step.id, count: step.records.length });
	});
	return rebuild_part(`[${operations.join(',')}]`, records.length ? records : undefined);
}

function replayFromProjection(steps: EncodedModelStep[]): { part: Model; failure?: string } {
	const base = projectionBase;
	if (base && matchesStepPrefix(base.steps, steps)) {
		projectionBase = undefined;
		try {
			for (let i = base.steps.length; i < steps.length; i++) {
				const failure = appendStep(base.part, steps[i]);
				if (failure !== undefined) return { part: base.part, failure };
			}
			return { part: base.part };
		} catch (error) {
			base.part.free();
			throw error;
		}
	}
	clearProjectionBase();
	const part = rebuildPart(steps);
	return { part, failure: part.failure() };
}

function readMesh(part: Model, body: number, transfer: Transferable[]): ModelMesh {
	return readDisplayMesh(part.mesh(BigInt(body)), transfer);
}

function readDisplayMesh(result: DisplayMesh, transfer: Transferable[]): ModelMesh {
	try {
		const mesh = {
			positions: result.positions(),
			normals: result.normals(),
			indices: result.indices(),
			faces: result.triangle_faces(),
			edgeOffsets: result.edge_offsets(),
			edgePoints: result.edge_points(),
		};
		transfer.push(...Object.values(mesh).map(array => array.buffer as ArrayBuffer));
		return mesh;
	} finally {
		result.free();
	}
}

/** A body as a fillet or a chamfer leaves it, with the edges that the operation has made. */
function readEdgeToolBody(preview: Model, id: number, featureId: number, transfer: Transferable[]): EdgeToolPreviewBody {
	const [summary] = JSON.parse(preview.bodies(BigInt(id))) as BodySummary[];
	const featureEdges = summary?.edges.flatMap((edge, index) => edge && 'feature' in edge && edge.feature === featureId ? [index] : []) ?? [];
	return { id, mesh: readMesh(preview, id, transfer), featureEdges, ...(summary?.kind === 'surface' ? { openEdges: summary.openEdges } : {}) };
}

function pointSource(part: Model, source: PointSource): PointSourceResult {
	if (source.kind === 'edge') {
		const [body] = JSON.parse(part.bodies(BigInt(source.body))) as BodySummary[];
		const matches = body?.edges.flatMap((key, i) => key && sameEdge(key, source.edge) ? [i] : []);
		if (matches?.length !== 1) return {};
		const axis = body.straightEdges[matches[0]];
		return axis ? { axis } : { curve: edgePathCurve(readMesh(part, source.body, []), matches[0], body) };
	}
	if (source.kind === 'faceAxis') {
		const bodies = JSON.parse(part.bodies(undefined)) as BodySummary[];
		const matches = bodies.flatMap(body => faceIndices(body, source.face).flatMap(index => {
			const axis = body.faceAxes[index];
			return axis ? [{ axis, round: body.roundSurfaces?.[index] ?? undefined }] : [];
		}));
		if (matches.length !== 1) return {};
		const [{ axis, round }] = matches;
		if (source.boundary) {
			const edge = axis.boundary.find(edge => edge.key === source.boundary);
			return { axis: edge && [edge.a, edge.b] };
		}
		const [x, y, z] = axis.origin;
		const [a, b, c] = axis.direction;
		return { axis: [axis.origin, [x + a, y + b, z + c]], round };
	}
	if (source.kind === 'face') {
		const bodies = JSON.parse(part.bodies(undefined)) as BodySummary[];
		const matches = bodies.flatMap(body => faceIndices(body, source.face).flatMap(index => {
			const axis = body.faceAxes[index];
			return axis?.planar ? [{ body, index, axis }] : [];
		}));
		if (matches.length !== 1) return {};
		const [{ body, index, axis }] = matches;
		const frame = planeFromNormal(axis.origin, axis.direction);
		if (!source.includeCenter) return { frame };
		const mesh = readMesh(part, body.id, []);
		const triangles = Array.from(mesh.faces).flatMap((face, i) => face === index ? [i * 3] : []);
		const sample = resolveBodyPoint({ kind: 'faceCenter', body: body.id, face: source.face }, mesh, triangles, { ...body, axis });
		return { frame, sample };
	}
	const [body] = JSON.parse(part.bodies(BigInt(source.body))) as BodySummary[];
	if (!body) return {};
	const faces = faceIndices(body, source.face);
	if (faces.length !== 1) return {};
	const mesh = readMesh(part, source.body, []);
	const triangles = Array.from(mesh.faces).flatMap((index, triangle) => index === faces[0] ? [triangle * 3] : []);
	const sample = resolveBodyPoint(source, mesh, triangles, { ...body, axis: body.faceAxes[faces[0]], center: body.roundCenters?.[faces[0]] });
	if (!source.snapFrame || !sample) return { sample };
	return { sample, snap: snapFrame({ ...body, mesh }, faces[0], triangles, source, sample.point, sample.normal) };
}

scope.onmessage = async ({ data }: MessageEvent<ModelRequest>) => {
	if (data.type === 'import-step') {
		const { request } = data;
		try {
			await (initialization ??= init());
			const progress = (percent: number) => send({ type: 'import-step-progress', request, percent });
			if (data.flat) {
				const native = import_step_native(data.contents, progress);
				try {
					const bodies = native.map(body => ({ name: body.name(), record: body.take_record() }));
					send({ type: 'import-step', request, imported: { bodies } }, bodies.map(body => body.record.buffer));
				} finally {
					for (const body of native) body.free();
				}
				return;
			}
			const imported = import_step_document(data.contents, progress);
			const native = imported.take_bodies();
			try {
				const bodies = native.map(body => ({ name: body.name(), record: body.take_record() }));
				const layout = imported.layout();
				send({ type: 'import-step', request, imported: { bodies, ...layout ? { assembly: JSON.parse(layout) } : {} } }, bodies.map(body => body.record.buffer));
			} finally {
				for (const body of native) body.free();
				imported.free();
			}
		} catch (error) {
			send({ type: 'import-step-error', request, message: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'clear') {
		generation++;
		clear();
		return;
	}
	if (data.type === 'body-records') {
		try {
			if (current?.revision !== data.revision) throw new Error('The model changed. Try again once it is rebuilt.');
			const part = current.part;
			const records = data.bodies.map(body => part.body_record(BigInt(body)));
			send({ type: 'body-records', request: data.request, records }, records.map(record => record.buffer));
		} catch (error) {
			send({ type: 'body-records-error', request: data.request, message: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'curved-mesh' || data.type === 'seams') {
		try {
			if (current?.revision !== data.revision) throw new Error('The model changed. Try again once it is rebuilt.');
			if (data.type === 'seams') {
				const report = JSON.parse(current.part.seams(BigUint64Array.from(data.bodies, BigInt))) as SeamReport;
				send({ type: 'seams', request: data.request, report });
			} else {
				const curved = current.part.curved_mesh(BigInt(data.body));
				try {
					const transfer: Transferable[] = [];
					const curvatures = curved.curvatures();
					transfer.push(curvatures.buffer);
					send({ type: 'curved-mesh', request: data.request, mesh: { ...readDisplayMesh(curved.mesh(), transfer), curvatures } }, transfer);
				} finally {
					curved.free();
				}
			}
		} catch (error) {
			send({ type: 'analysis-error', request: data.request, message: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'build-part') {
		// Another part of the document, built on its own so the active part's model stays.
		const { request } = data;
		try {
			await (initialization ??= init());
			const part = rebuildPart(data.steps.map(encodeModelStep));
			try {
				const failure = part.failure() ?? undefined;
				const transfer: Transferable[] = [];
				const bodies = part.has_part()
					? (JSON.parse(part.bodies(undefined)) as BodySummary[]).map((body): DisplayBody => ({ ...body, mesh: readMesh(part, body.id, transfer) }))
					: [];
				const records = bodies.map(body => {
					try {
						const record = part.body_record(BigInt(body.id));
						transfer.push(record.buffer);
						return record;
					} catch {
						return null;
					}
				});
				send({ type: 'part-built', request, bodies, records, ...(failure ? { failure } : {}) }, transfer);
			} finally {
				part.free();
			}
		} catch (error) {
			send({ type: 'build-part-error', request, message: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'cancel-interference') {
		cancelledChecks.add(data.request);
		return;
	}
	if (data.type === 'interference') {
		const { request } = data;
		let checker: AssemblyBodies | undefined;
		try {
			await (initialization ??= init());
			checker = new AssemblyBodies();
			const bodies = new Map<number, number>();
			const failures = new Map<number, string>();
			const body = (index: number): number => {
				const known = bodies.get(index);
				if (known !== undefined) return known;
				const failure = failures.get(index);
				if (failure !== undefined) throw new Error(failure);
				try {
					const added = checker!.add(data.records[index]);
					bodies.set(index, added);
					return added;
				} catch (error) {
					failures.set(index, error instanceof Error ? error.message : String(error));
					throw error;
				}
			};
			const results: InterferenceResult[] = [];
			const transfer: Transferable[] = [];
			for (const [index, pair] of data.pairs.entries()) {
				// Let a cancel message in between pairs.
				await new Promise(resolve => setTimeout(resolve, 0));
				if (cancelledChecks.delete(request)) return;
				try {
					const overlap = checker.overlap(body(pair.a), new Float64Array(pair.poseA), body(pair.b), new Float64Array(pair.poseB));
					if (!overlap) results.push(null);
					else {
						try {
							const volume = overlap.volume();
							const mesh = overlap.take_mesh();
							results.push({ volume, ...(mesh ? { mesh: readDisplayMesh(mesh, transfer) } : {}) });
						} finally {
							overlap.free();
						}
					}
				} catch (error) {
					results.push({ failure: error instanceof Error ? error.message : String(error) });
				}
				send({ type: 'interference-progress', request, done: index + 1 });
			}
			send({ type: 'interference', request, results }, transfer);
		} catch (error) {
			send({ type: 'interference-error', request, message: error instanceof Error ? error.message : String(error) });
		} finally {
			checker?.free();
			cancelledChecks.delete(request);
		}
		return;
	}
	if (data.type === 'body-sizes') {
		const { request } = data;
		let bodies: AssemblyBodies | undefined;
		try {
			await (initialization ??= init());
			bodies = new AssemblyBodies();
			const sizes = data.records.map((record): BodySize | null => {
				try {
					const index = bodies!.add(record);
					return bodies!.is_surface(index) ? { area: bodies!.area(index) } : { volume: bodies!.volume(index) };
				} catch {
					return null;
				}
			});
			send({ type: 'body-sizes', request, sizes });
		} catch {
			send({ type: 'body-sizes', request, sizes: data.records.map(() => null) });
		} finally {
			bodies?.free();
		}
		return;
	}
	if (data.type === 'assembly-export') {
		const { request, format, spec } = data;
		let bodies: AssemblyBodies | undefined;
		try {
			await (initialization ??= init());
			bodies = new AssemblyBodies();
			const indices = spec.records.map(record => bodies!.add(record));
			if (format === 'step') {
				const parts = spec.parts.map(part => ({ name: part.name, bodies: part.bodies.map(body => ({ body: indices[body.record], name: body.name, color: body.color })) }));
				send({ type: 'assembly-exported', request, exported: { contents: bodies.step(JSON.stringify({ name: spec.name, parts, components: spec.components })) } });
				return;
			}
			const meshes = new Map<number, { positions: Float64Array; indices: Uint32Array }>();
			const mesh = (record: number) => {
				let found = meshes.get(record);
				if (!found) {
					const printed = bodies!.print_mesh(indices[record]);
					try {
						found = { positions: printed.positions(), indices: printed.indices() };
					} finally {
						printed.free();
					}
					meshes.set(record, found);
				}
				return found;
			};
			const solids = solidsOf(spec, spec.records.map((_, record) => bodies!.is_surface(indices[record])));
			if (!solids.components.length) throw new Error(NO_SOLIDS_TO_EXPORT);
			const parts: PrintablePart[] = solids.parts.map(part => ({ name: part.name, bodies: part.bodies.map(body => ({ name: body.name, ...mesh(body.record) })) }));
			const items = format === '3mf-print'
				? printLayout(parts, parts.map((_, index) => solids.components.filter(component => component.part === index).length))
				: solids.components.map(component => ({ part: component.part, transform: component.pose }));
			const contents = format === 'stl' ? exportStl(placedBodies(parts, items)) : export3mfParts(parts, items);
			send({ type: 'assembly-exported', request, exported: { contents, surfaces: solids.surfaces } }, [contents]);
		} catch (error) {
			send({ type: 'assembly-exported', request, failure: error instanceof Error ? error.message : String(error) });
		} finally {
			bodies?.free();
		}
		return;
	}
	if (data.type === 'assembly-measure') {
		let bodies: AssemblyBodies | undefined;
		try {
			await (initialization ??= init());
			bodies = new AssemblyBodies();
			for (const record of data.records) bodies.add(record);
			const report = JSON.parse(bodies.measure(JSON.stringify(data.placements), JSON.stringify(data.picks))) as MeasureReport;
			send({ type: 'measure', request: data.request, report });
		} catch (error) {
			send({ type: 'measure-error', request: data.request, message: error instanceof Error ? error.message : String(error) });
		} finally {
			bodies?.free();
		}
		return;
	}
	if (data.type === 'measure') {
		let empty: Model | undefined;
		try {
			await (initialization ??= init());
			const part = current?.revision === data.revision ? current.part : undefined;
			if (!part && data.picks.some(pick => pick.kind !== 'point')) {
				throw new Error('The current model is unavailable for measurement.');
			}
			const model = part ?? (empty = rebuild_part('[]'));
			const report = JSON.parse(model.measure(JSON.stringify(data.picks))) as MeasureReport;
			send({ type: 'measure', request: data.request, report });
		} catch (error) {
			send({ type: 'measure-error', request: data.request, message: error instanceof Error ? error.message : String(error) });
		} finally {
			empty?.free();
		}
		return;
	}
	if (data.type === 'projection' || data.type === 'body-ids' || data.type === 'point-source') {
		const requested = generation;
		try {
			await (initialization ??= init());
			const steps = data.steps.map(encodeModelStep);
			const cached = current && current.steps.length === steps.length && matchesStepPrefix(current.steps, steps)
				? current.part : undefined;
			const { part, failure } = cached ? { part: cached, failure: undefined } : replayFromProjection(steps);
			try {
				const needsBody = data.type !== 'projection' || !('plane' in data.support);
				if (!part.has_part() && needsBody) throw new Error(failure ?? 'No supporting solid.');
				if (data.type === 'body-ids' && data.validate !== undefined && Array.from(part.blocked_fillets()).includes(data.validate)) {
					throw new Error(UNRESOLVED_REFERENCE);
				}
				// Consecutive face projections often need successively longer prefixes of the timeline.
				if (!cached && !failure && part.has_part() && requested === generation) projectionBase = { part, steps };
				if (data.type === 'projection') {
					send({ type: 'projection', request: data.request, projection: projectFace(part, data.support) });
				} else if (data.type === 'point-source') {
					if (failure) throw new Error(failure);
					send({ type: 'point-source', request: data.request, result: pointSource(part, data.source) });
				} else {
					if (failure) throw new Error(failure);
					send({ type: 'body-ids', request: data.request, bodies: Array.from(part.body_ids(), Number) });
				}
			} finally {
				if (!cached && projectionBase?.part !== part) part.free();
			}
		} catch (error) {
			const type = data.type === 'projection' ? 'projection-error'
				: data.type === 'point-source' ? 'point-source-error' : 'body-ids-error';
			send({ type, request: data.request,
				message: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'extrusion-targets' || data.type === 'combine-preview' || data.type === 'split-body-preview' || data.type === 'sheet-preview' || data.type === 'hole-preview' || data.type === 'cell-grid-preview' || data.type === 'emboss-preview' || data.type === 'thread-face' || data.type === 'thread-preview' || data.type === 'mirror-preview' || data.type === 'pattern-preview' || data.type === 'circular-pattern-preview' || data.type === 'path-pattern-preview') {
		const { request } = data;
		try {
			await (initialization ??= init());
			const steps = data.steps.map(encodeModelStep);
			const cached = [current, projectionBase].find(entry =>
				entry && entry.steps.length === steps.length && matchesStepPrefix(entry.steps, steps))?.part;
			const part = cached ?? rebuildPart(steps);
			try {
				const failure = part.failure();
				if (failure) throw new Error(failure);
				if (data.type === 'extrusion-targets') {
					const result: ExtrusionTargets = part.has_part()
						? JSON.parse(part.extrusion_targets(JSON.stringify(data.step)))
						: { operation: 'new', targets: [] };
					send({ type: 'extrusion-targets', request, result });
					return;
				}
				if (data.type === 'mirror-preview' || data.type === 'pattern-preview' || data.type === 'circular-pattern-preview' || data.type === 'path-pattern-preview') {
					const preview = data.type === 'mirror-preview'
						? part.preview_mirror(JSON.stringify(data.step))
						: data.type === 'pattern-preview'
							? part.preview_pattern(JSON.stringify(data.step))
							: data.type === 'circular-pattern-preview'
								? part.preview_circular_pattern(JSON.stringify(data.step))
								: part.preview_path_pattern(JSON.stringify(data.step));
					try {
						const transfer: Transferable[] = [];
						// Only a mirror of whole bodies makes new surfaces here.
						const mirrored = data.type === 'mirror-preview' && data.step.object === 'bodies'
							? JSON.parse(preview.bodies(undefined)) as BodySummary[] : [];
						const openEdges = new Map(mirrored.map(body => [body.id, body.openEdges]));
						const bodies = Array.from(preview.body_ids(), rawId => {
							const id = Number(rawId);
							return { id, mesh: readMesh(preview, id, transfer), openEdges: openEdges.get(id) };
						});
						send({ type: data.type, request, bodies }, transfer);
					} finally {
						preview.free();
					}
					return;
				}
				if (data.type === 'split-body-preview' || data.type === 'sheet-preview') {
					const step = JSON.stringify(data.step);
					const preview = data.type === 'sheet-preview' ? part.preview_sheets(step) : part.preview_split_body(step);
					try {
						const transfer: Transferable[] = [];
						const summaries = JSON.parse(preview.bodies(undefined)) as BodySummary[];
						const bodies: SplitBodyPreviewBody[] = summaries.map(summary => ({
							id: summary.id,
							sourceBody: summary.sourceBody ?? summary.id,
							mesh: readMesh(preview, summary.id, transfer),
							seamEdges: summary.seamEdges ?? [],
							kind: summary.kind,
							openEdges: summary.openEdges,
						}));
						const pieces = data.type === 'sheet-preview' && data.step.kind === 'trim'
							? { pieces: JSON.parse(preview.trim_pieces()) as TrimPiece[] }
							: data.type === 'sheet-preview' && data.step.kind === 'boundary_fill'
								? { cells: JSON.parse(preview.fill_cells()) as FillCell[] } : {};
						send({ type: data.type, request, bodies, ...pieces }, transfer);
					} finally {
						preview.free();
					}
					return;
				}
				if (data.type === 'hole-preview') {
					const preview = part.preview_hole(JSON.stringify(data.step));
					try {
						const transfer: Transferable[] = [];
						const mesh = readMesh(preview, data.step.target, transfer);
						send({ type: 'hole-preview', request, mesh }, transfer);
					} finally {
						preview.free();
					}
					return;
				}
				if (data.type === 'cell-grid-preview') {
					if (!cached) {
						clearProjectionBase();
						projectionBase = { part, steps };
					}
					const preview: CellGridPreview = JSON.parse(part.preview_cell_grid(JSON.stringify(data.step)));
					send({ type: 'cell-grid-preview', request, preview });
					return;
				}
				if (data.type === 'emboss-preview') {
					if (!cached) {
						clearProjectionBase();
						projectionBase = { part, steps };
					}
					const preview: EmbossPreview = JSON.parse(part.preview_emboss(JSON.stringify(data.step)));
					send({ type: 'emboss-preview', request, preview });
					return;
				}
				if (data.type === 'thread-face') {
					const face = JSON.parse(part.thread_face(JSON.stringify(data.pick)));
					send({ type: 'thread-face', request, face });
					return;
				}
				if (data.type === 'thread-preview') {
					if (!cached) {
						clearProjectionBase();
						projectionBase = { part, steps };
					}
					const preview = part.preview_thread(JSON.stringify(data.step));
					try {
						const transfer: Transferable[] = [];
						const bodies = Array.from(preview.body_ids(), id => ({ id: Number(id), mesh: readDisplayMesh(preview.mesh(id), transfer) }));
						send({ type: 'thread-preview', request, guides: JSON.parse(preview.guides()), bodies }, transfer);
					} finally {
						preview.free();
					}
					return;
				}
				const preview = part.preview_combine(JSON.stringify(data.step));
				try {
					const transfer: Transferable[] = [];
					const meshes = Array.from(preview.body_ids(), id => readMesh(preview, Number(id), transfer));
					send({ type: 'combine-preview', request, meshes }, transfer);
				} finally {
					preview.free();
				}
			} finally {
				if (!cached && projectionBase?.part !== part) part.free();
			}
		} catch (error) {
			if (data.type === 'extrusion-targets') send({ type: 'extrusion-targets', request });
			else if (data.type === 'split-body-preview' || data.type === 'sheet-preview') send({ type: data.type, request, failure: error instanceof Error ? error.message : String(error) });
			else if (data.type === 'cell-grid-preview') send({ type: 'cell-grid-preview', request, failure: error instanceof Error ? error.message : String(error) });
			else if (data.type === 'emboss-preview') send({ type: 'emboss-preview', request, failure: error instanceof Error ? error.message : String(error) });
			else if (data.type === 'hole-preview') send({ type: 'hole-preview', request, failure: error instanceof Error ? error.message : String(error) });
			else if (data.type === 'thread-face' || data.type === 'thread-preview') send({ type: data.type, request, failure: error instanceof Error ? error.message : String(error) });
			else if (data.type === 'mirror-preview' || data.type === 'pattern-preview' || data.type === 'circular-pattern-preview' || data.type === 'path-pattern-preview') send({ type: data.type, request, failure: error instanceof Error ? error.message : String(error) });
			else send({ type: 'combine-preview', request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'fillet-preview') {
		const { request } = data;
		try {
			await (initialization ??= init());
			const steps = data.steps.map(encodeModelStep);
			const cached = current && steps.length === current.steps.length && matchesStepPrefix(current.steps, steps)
				? current.part : undefined;
			const part = cached ?? rebuildPart(steps);
			try {
				const preview = part.preview_fillet(JSON.stringify(data.step));
				try {
					const transfer: Transferable[] = [];
					const bodies = [...new Set(data.step.edges.map(({ body }) => body))]
						.map(id => readEdgeToolBody(preview, id, data.step.id, transfer));
					send({ type: 'fillet-preview', request, bodies, chain: JSON.parse(preview.fillet_chain()) }, transfer);
				} finally {
					preview.free();
				}
			} finally {
				if (!cached) part.free();
			}
		} catch (error) {
			send({ type: 'fillet-preview', request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'chamfer-preview') {
		const { request } = data;
		try {
			await (initialization ??= init());
			const steps = data.steps.map(encodeModelStep);
			const cached = current && steps.length === current.steps.length && matchesStepPrefix(current.steps, steps)
				? current.part : undefined;
			const part = cached ?? rebuildPart(steps);
			try {
				const preview = part.preview_chamfer(JSON.stringify(data.step));
				try {
					const transfer: Transferable[] = [];
					const bodies = [...new Set(data.step.edges.map(({ body }) => body))]
						.map(id => readEdgeToolBody(preview, id, data.step.id, transfer));
					send({ type: 'chamfer-preview', request, bodies, chain: JSON.parse(preview.fillet_chain()) }, transfer);
				} finally {
					preview.free();
				}
			} finally {
				if (!cached) part.free();
			}
		} catch (error) {
			send({ type: 'chamfer-preview', request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'chamfer-frame') {
		const { request } = data;
		try {
			await (initialization ??= init());
			const steps = data.steps.map(encodeModelStep);
			const cached = current && steps.length === current.steps.length && matchesStepPrefix(current.steps, steps)
				? current.part : undefined;
			const part = cached ?? rebuildPart(steps);
			try {
				const raw = part.chamfer_frame(JSON.stringify(data.edges), data.tangentChain);
				const frame = raw ? JSON.parse(raw) as ChamferFrame : null;
				send({ type: 'chamfer-frame', request, frame });
			} finally {
				if (!cached) part.free();
			}
		} catch (error) {
			send({ type: 'chamfer-frame', request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'shell-preview' || data.type === 'draft-preview') {
		const { request } = data;
		try {
			await (initialization ??= init());
			const steps = data.steps.map(encodeModelStep);
			const cached = current && steps.length === current.steps.length && matchesStepPrefix(current.steps, steps)
				? current.part : undefined;
			const part = cached ?? rebuildPart(steps);
			try {
				const step = JSON.stringify(data.step);
				const preview = data.type === 'draft-preview' ? part.preview_draft(step) : part.preview_shell(step);
				try {
					const meta = JSON.parse(preview.metadata());
					const transfer: Transferable[] = [];
					const display = preview.take_mesh();
					const mesh = display && readDisplayMesh(display, transfer);
					if (data.type === 'draft-preview') {
						send({ type: 'draft-preview', request, preview: { ...(meta as DraftPreview), mesh } }, transfer);
					} else {
						if (!mesh) throw new Error('Could not read the shell preview.');
						const body = { id: data.step.target, mesh, ...(meta as Omit<ShellPreviewBody, 'id' | 'mesh'>) };
						send({ type: 'shell-preview', request, body }, transfer);
					}
				} finally {
					preview.free();
				}
			} finally {
				if (!cached) part.free();
			}
		} catch (error) {
			send({ type: data.type, request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'pull-preview' || data.type === 'move-preview') {
		const { request } = data;
		try {
			await (initialization ??= init());
			const steps = data.steps.map(encodeModelStep);
			const cached = current && steps.length === current.steps.length && matchesStepPrefix(current.steps, steps)
				? current.part : undefined;
			const part = cached ?? rebuildPart(steps);
			try {
				const stepJson = JSON.stringify(data.step);
				const preview = data.type === 'move-preview' ? part.preview_move_faces(stepJson) : part.preview_pull(stepJson);
				try {
					const transfer: Transferable[] = [];
					const meta = JSON.parse(preview.pull_meta()) as { body: number; movedFaces: number[]; faceMap: (number | null)[] }[];
					const bodies: PullPreviewBody[] = meta.map(({ body: id, movedFaces, faceMap }) => ({
						id,
						mesh: readMesh(preview, id, transfer),
						movedFaces,
						faceMap,
					}));
					send({ type: data.type, request, bodies }, transfer);
				} finally {
					preview.free();
				}
			} finally {
				if (!cached) part.free();
			}
		} catch (error) {
			send({ type: data.type, request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'pull-frame') {
		const { request } = data;
		try {
			await (initialization ??= init());
			const steps = data.steps.map(encodeModelStep);
			const cached = current && steps.length === current.steps.length && matchesStepPrefix(current.steps, steps)
				? current.part : undefined;
			const part = cached ?? rebuildPart(steps);
			try {
				const raw = part.pull_frame(JSON.stringify(data.faces));
				const frame = raw ? JSON.parse(raw) as PullFrame : null;
				send({ type: 'pull-frame', request, frame });
			} finally {
				if (!cached) part.free();
			}
		} catch (error) {
			send({ type: 'pull-frame', request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'revolve-preview') {
		const { request, steps, step } = data;
		try {
			await (initialization ??= init());
			const needsBody = step.support || step.faces.length || step.axis.kind !== 'line';
			const part = rebuildPart([...(needsBody ? steps.map(encodeModelStep) : []), encodeModelStep({ ...step, operation: 'new', target: null })]);
			try {
				const failure = part.failure();
				if (failure) throw new Error(failure.replace(/^Operation \d+: /, ''));
				const transfer: Transferable[] = [];
				const mesh = readMesh(part, step.id, transfer);
				send({ type: 'revolve-preview', request, mesh }, transfer);
			} finally {
				part.free();
			}
		} catch (error) {
			send({ type: 'revolve-preview', request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'loft-preview') {
		const { request, steps, step } = data;
		try {
			await (initialization ??= init());
			const needsBody = step.profiles.some(profile => profile.kind === 'face' || profile.support !== null);
			const part = rebuildPart([...(needsBody ? steps.map(encodeModelStep) : []), encodeModelStep({ ...step, operation: 'new', target: null })]);
			try {
				const failure = part.failure();
				if (failure) throw new Error(failure.replace(/^Operation \d+: /, ''));
				const transfer: Transferable[] = [];
				const mesh = readMesh(part, step.id, transfer);
				send({ type: 'loft-preview', request, mesh }, transfer);
			} finally {
				part.free();
			}
		} catch (error) {
			send({ type: 'loft-preview', request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'sweep-preview' || data.type === 'primitive-preview') {
		const { request, steps, step, type } = data;
		try {
			await (initialization ??= init());
			const needsPath = step.kind !== 'primitive'
				&& step.path.some(item => item.kind === 'edge' || item.support !== null);
			const needsBody = (step.kind !== 'pipe' && Boolean(step.support))
				|| (step.kind === 'primitive' && step.shape.type === 'gear' && step.shape.mate !== undefined)
				|| (step.kind === 'sweep' && step.faces.length > 0) || needsPath;
			const part = rebuildPart([...(needsBody ? steps.map(encodeModelStep) : []), encodeModelStep({ ...step, operation: 'new', target: null })]);
			try {
				const failure = part.failure();
				if (failure) throw new Error(failure.replace(/^Operation \d+: /, ''));
				const transfer: Transferable[] = [];
				const mesh = readMesh(part, step.id, transfer);
				send({ type, request, mesh }, transfer);
			} finally {
				part.free();
			}
		} catch (error) {
			send({ type, request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'surface-preview') {
		const { request, steps, step, type } = data;
		try {
			await (initialization ??= init());
			const part = rebuildPart([...(surfaceUsesBodies(step) ? steps.map(encodeModelStep) : []), encodeModelStep(step)]);
			try {
				const failure = part.failure();
				if (failure) throw new Error(failure.replace(/^Operation \d+: /, ''));
				const transfer: Transferable[] = [];
				const mesh = readMesh(part, step.id, transfer);
				send({ type, request, mesh }, transfer);
			} finally {
				part.free();
			}
		} catch (error) {
			send({ type, request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'sample-path') {
		const { request } = data;
		try {
			await (initialization ??= init());
			const steps = data.steps.map(encodeModelStep);
			const cached = [current, projectionBase].find(entry =>
				entry && entry.steps.length === steps.length && matchesStepPrefix(entry.steps, steps))?.part;
			const part = cached ?? rebuildPart(steps);
			try {
				const path = JSON.parse(part.sample_path(
					JSON.stringify(data.path),
					data.chainSelection,
					data.anchor ? JSON.stringify(data.anchor) : undefined,
				));
				send({ type: 'sample-path', request, path });
			} finally {
				if (!cached) part.free();
			}
		} catch (error) {
			send({ type: 'sample-path', request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	if (data.type === 'edge-chain') {
		const { request } = data;
		try {
			await (initialization ??= init());
			const steps = data.steps.map(encodeModelStep);
			const cached = current && steps.length === current.steps.length && matchesStepPrefix(current.steps, steps)
				? current.part : undefined;
			const part = cached ?? rebuildPart(steps);
			try {
				const chain = JSON.parse(part.edge_tangent_chain(JSON.stringify(data.edges))) as { body: number; indices: number[] }[];
				send({ type: 'edge-chain', request, chain });
			} finally {
				if (!cached) part.free();
			}
		} catch (error) {
			send({ type: 'edge-chain', request, failure: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	try {
		if (data.type === 'export') {
			const { revision, format, names } = data;
			if (current?.revision !== revision) throw new Error('The part has changed. Export again after it finishes rebuilding.');
			const { part } = current;
			if (format === 'step') {
				send({ type: 'exported', revision, format, contents: part.step() });
				return;
			}
			const solids = current.bodies.filter(body => body.kind !== 'surface');
			if (!solids.length) throw new Error(NO_SOLIDS_TO_EXPORT);
			const bodies = solids.map(({ id }) => {
				const mesh = part.print_mesh(BigInt(id));
				try {
					return { name: names?.[id] ?? `Body ${id}`, positions: mesh.positions(), indices: mesh.indices() };
				} finally {
					mesh.free();
				}
			});
			const contents = format === 'stl' ? exportStl(bodies) : export3mf(bodies);
			send({ type: 'exported', revision, format, contents, surfaces: current.bodies.length - solids.length }, [contents]);
			return;
		}
		const requested = ++generation;
		await (initialization ??= init());
		if (requested !== generation) return;
		const steps = data.steps.map(encodeModelStep);
		const hasPreparedPart = projectionBase?.steps.length === steps.length && matchesStepPrefix(projectionBase.steps, steps);
		const previous = !hasPreparedPart && current && steps.length <= current.steps.length + 1 && matchesStepPrefix(current.steps, steps)
			? current : undefined;
		if (!previous) {
			current?.part.free();
			current = undefined;
		}
		const { part, failure: replayFailure } = previous
			? { part: previous.part, failure: undefined }
			: replayFromProjection(steps);
		current = undefined;
		try {
			clearProjectionBase();
			const appended = previous && steps.length > previous.steps.length ? data.steps.at(-1) : undefined;
			const operationFailure = appended ? appendStep(part, steps[steps.length - 1]) : replayFailure;
			const blockedFillets = Array.from(part.blocked_fillets());
			const lost = Array.from(part.lost_edges());
			const lostEdges: LostEdges[] = [];
			for (let i = 0; i + 2 < lost.length; i += 3) lostEdges.push({ id: lost[i], missing: lost[i + 1], total: lost[i + 2] });
			const failure = operationFailure ?? data.incomplete;
			if (!part.has_part()) throw new Error(failure ?? 'No solid was built');

			// Mesh buffers can be omitted only when the viewport has the same base revision.
			const changed = appended && !operationFailure ? appended : undefined;
			const isMultiBodyEdit = changed?.kind === 'fillet' || changed?.kind === 'chamfer' || changed?.kind === 'pull' || changed?.kind === 'thread' || changed?.kind === 'move' || changed?.kind === 'scale' || changed?.kind === 'mirror' || changed?.kind === 'rectangular_pattern' || changed?.kind === 'circular_pattern' || changed?.kind === 'path_pattern' || changed?.kind === 'remove' || changed?.kind === 'split_body' || changed?.kind === 'cell_grid'
				|| (changed !== undefined && isSheetKind(changed.kind));
			const maySplit = (changed?.kind === 'combine' && changed.operation === 'intersect')
				|| (changed?.kind === 'step_import' && changed.records.length > 1)
				|| (changed?.kind === 'extrusion' && changed.operation === 'new'
					&& (changed.profiles?.length ?? 0) + (changed.faces?.length ?? 0) + Number(Boolean(changed.profile)) > 1);
			const canReuseMeshes = !isMultiBodyEdit && !maySplit;
			const baseBodies = previous && previous.revision === data.baseRevision && canReuseMeshes ? previous.bodies : undefined;
			const changedId = changed && !isMultiBodyEdit
				? ('target' in changed ? changed.target ?? changed.id : changed.id)
				: undefined;
			const removed = changed?.kind === 'union' ? [changed.source]
				: changed?.kind === 'combine' && !changed.keepTools ? changed.tools : [];
			const summaries = new Map(baseBodies?.filter(body => !removed.includes(body.id)).map(body => [body.id, body]));
			if (!baseBodies || changedId !== undefined) {
				const updated = JSON.parse(part.bodies(baseBodies && changedId !== undefined ? BigInt(changedId) : undefined)) as BodySummary[];
				for (const body of updated) summaries.set(body.id, body);
			}
			const transfer: Transferable[] = [];
			const bodies = [...summaries.values()].map((body): DisplayBody => {
				if (baseBodies && body.id !== changedId) return body;
				return { ...body, mesh: readMesh(part, body.id, transfer) };
			});
			const cached = new Map<string, FaceProjection | null>();
			const placements = data.drafts.map((draft): SketchPlacement => {
				const key = JSON.stringify(draft.support);
				if (!cached.has(key)) {
					try {
						cached.set(key, projectFace(part, draft.support));
					} catch {
						// An unresolved draft does not invalidate an already built body.
						cached.set(key, null);
					}
				}
				return { ...draft, projection: cached.get(key) ?? null };
			});
			send({ type: 'mesh', revision: data.revision, bodies, placements, blockedFillets, lostEdges, failure }, transfer);
			if (!failure && !blockedFillets.length) current = { revision: data.revision, part, steps, bodies: [...summaries.values()] };
		} finally {
			if (current?.part !== part) part.free();
		}
	} catch (error) {
		if (data.type === 'rebuild') clear();
		send({ type: 'error', revision: data.revision, operation: data.type,
			message: error instanceof Error ? error.message : String(error) });
	}
};
