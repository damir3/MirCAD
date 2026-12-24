import { buildSketch } from './mircad-automation';
import { sketchState, withParameters } from './mircad-embed';
import { projectionGeometry, solveLinkedSketch } from './mircad-projection';
import { loadFontAsync } from './canvas/fonts';
import { setGeometryKernel } from './kernel';
import { createWasmGeometryKernel } from './kernel/wasm';
import type { SketchSnapshot } from './model/history';
import { SketchDocument } from './model/sketch';
import type { PointLink, ProjectedEdge, SketchBuildInput, SketchBuildReport, SketchState } from './mircad-protocol';

/** Makes the fonts of the texts ready. A text whose font is not there has no outline, and the state says so. */
async function loadFonts(snapshots: readonly unknown[]): Promise<void> {
	const texts = snapshots.flatMap(snapshot => (snapshot as SketchSnapshot | undefined)?.texts ?? []);
	await Promise.all(texts.map(text => loadFontAsync(text.fontFamily, text.bold, text.italic).catch(() => null)));
}

/**
 * What the sketch editor does for MirCAD, without its page. `start` gives the bindings of the
 * geometry kernel once they are ready to use.
 */
export function headlessSketcher(start: () => Promise<Parameters<typeof createWasmGeometryKernel>[0]>) {
	let ready: Promise<void> | undefined;
	const prepare = async (snapshots: readonly unknown[]) => {
		await (ready ??= start().then(bindings => setGeometryKernel(createWasmGeometryKernel(bindings))));
		await loadFonts(snapshots);
	};
	return {
		async resolve(sketches: readonly { id: number; snapshot: unknown }[], parameters: Map<string, number>): Promise<{ id: number; state: SketchState }[]> {
			if (!sketches.length) return [];
			await prepare(sketches.map(({ snapshot }) => snapshot));
			return sketches.map(({ id, snapshot }) => {
				const document = new SketchDocument();
				document.restoreSnapshot(withParameters(snapshot as SketchSnapshot, parameters));
				return { id, state: sketchState(document) };
			});
		},
		async solveProjection(snapshot: unknown, links: PointLink[], edges: ProjectedEdge[], constructionEdges: string[], parameters: Map<string, number>): Promise<SketchState> {
			await prepare([snapshot]);
			const projected = projectionGeometry(edges, constructionEdges);
			const state = sketchState(solveLinkedSketch(withParameters(snapshot as SketchSnapshot, parameters), links, edges, projected), projected.curves);
			if (state.projectionError) throw new Error(state.projectionError);
			return state;
		},
		async build(input: SketchBuildInput): Promise<{ state: SketchState; report: SketchBuildReport }> {
			await prepare([input.snapshot]);
			const { sketch, projected, report } = buildSketch(input);
			const state = sketchState(sketch, projected);
			const problem = state.projectionError ?? state.parameterSolveError;
			if (problem) throw new Error(problem);
			return { state, report };
		},
	};
}
