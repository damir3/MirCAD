import type { MeshOperations } from './meshProtocol';
import type { MeshReference } from './meshReference';
import { isCurrent, matchSection, sectionFrame, sectionPoints, type MeshCurveSource } from './sectionCurves';
import type { SketchPlane } from './modelProtocol';
import type { Coordinates } from './sketchProtocol';

export type SectionMesh = Pick<MeshReference, 'id' | 'mesh' | 'pose' | 'scale' | 'tolerance'> & { visible: boolean };

/** A curve of a section that shows under the open sketch. */
export interface SectionView {
	source: MeshCurveSource;
	/** The outline it belongs to. */
	loop: string;
	points: Coordinates[];
}

interface SectionViewport {
	setSketchSection(curves: readonly SectionView[], slice: boolean): void;
}

/** What the plane of the open sketch cuts out of the meshes of the part. */
export class SketchSections {
	private curves: SectionView[] = [];
	private shown = '';
	private sliced = false;

	constructor(
		private readonly mesh: Pick<MeshOperations, 'section'>,
		private readonly meshes: () => readonly SectionMesh[],
		private readonly view: () => SectionViewport | undefined,
		private readonly failed: (message: string) => void,
	) {}

	/** Whether there is a mesh to cut. */
	get available(): boolean {
		return this.meshes().some(({ visible }) => visible);
	}

	get slice(): boolean {
		return this.sliced;
	}

	set slice(value: boolean) {
		this.sliced = value;
		this.draw();
	}

	private draw(): void {
		this.view()?.setSketchSection(this.curves, this.sliced && this.shown !== '');
	}

	/** Cut the visible meshes with the plane of a sketch, unless that is what shows. */
	async show(plane: SketchPlane): Promise<void> {
		const cuts = this.meshes().filter(({ visible }) => visible).map(item => ({ item, frame: sectionFrame(plane, item) }));
		const key = JSON.stringify(cuts.map(({ item, frame }) => [item.id, item.mesh, frame, item.tolerance]));
		if (key === this.shown) return;
		this.shown = key;
		this.curves = [];
		this.draw();
		await Promise.all(cuts.map(async ({ item, frame }) => {
			try {
				const loops = await this.mesh.section(item.mesh, frame, item.tolerance);
				if (this.shown !== key) return;
				this.curves.push(...loops.flatMap(({ curves }, loop) => curves.map((segments): SectionView => ({
					source: { kind: 'meshCurve', reference: item.id, segments, stamp: { mesh: item.mesh, ...frame } },
					loop: `${item.id}:${loop}`, points: sectionPoints(segments),
				}))));
				this.draw();
			} catch (error) {
				if (this.shown === key) this.failed(error instanceof Error ? error.message : String(error));
			}
		}));
	}

	clear(): void {
		if (!this.shown && !this.curves.length) return;
		this.shown = '';
		this.curves = [];
		this.draw();
	}

	/** All the curves of an outline. */
	outline(loop: string): MeshCurveSource[] {
		return this.curves.flatMap(curve => curve.loop === loop ? [curve.source] : []);
	}

	/** The curves whose mesh is no longer where it was cut. A curve without its mesh is as good as ever. */
	outdated<Entry extends { source: { kind: string } }>(references: readonly Entry[], plane: SketchPlane): (Entry & { source: MeshCurveSource })[] {
		const meshes = new Map(this.meshes().map(item => [item.id, { item, frame: sectionFrame(plane, item) }]));
		return references.filter((entry): entry is Entry & { source: MeshCurveSource } => {
			if (entry.source.kind !== 'meshCurve') return false;
			const source = entry.source as MeshCurveSource;
			const found = meshes.get(source.reference);
			return found !== undefined && found.item.mesh === source.stamp.mesh && !isCurrent(source, found.item.mesh, found.frame);
		});
	}

	/** The same curves cut anew where the meshes are now, by reference. */
	async recut(references: readonly { id: string; source: MeshCurveSource }[], plane: SketchPlane): Promise<Map<string, MeshCurveSource>> {
		const found = new Map<string, MeshCurveSource>();
		await Promise.all(this.meshes().map(async item => {
			const own = references.filter(({ source }) => source.reference === item.id);
			if (!own.length) return;
			const frame = sectionFrame(plane, item);
			for (const [id, segments] of matchSection(own, await this.mesh.section(item.mesh, frame, item.tolerance), frame)) {
				found.set(id, { kind: 'meshCurve', reference: item.id, segments, stamp: { mesh: item.mesh, ...frame } });
			}
		}));
		return found;
	}

	/** The curves as they are, taken for the section where the meshes are now. */
	kept(references: readonly { id: string; source: MeshCurveSource }[], plane: SketchPlane): Map<string, MeshCurveSource> {
		const meshes = new Map(this.meshes().map(item => [item.id, item]));
		return new Map(references.flatMap(({ id, source }) => {
			const item = meshes.get(source.reference);
			return item ? [[id, { ...source, stamp: { mesh: item.mesh, ...sectionFrame(plane, item) } }] as const] : [];
		}));
	}
}
