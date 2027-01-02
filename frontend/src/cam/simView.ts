import {
	BufferAttribute, BufferGeometry, Color, Group, LatheGeometry, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, SphereGeometry, Vector2, type Material,
} from 'three';
import type { Theme } from '../../../vendor/svg-sketcher/src/theme/themes';
import type { Point3 } from '../modelProtocol';
import { resolveColor, VIEWPORT_STYLES } from '../styles';
import { toolProfile, type CamTool } from './camTool';
import type { StockChunk } from './simulation';

export type SimulationColors = 'operation' | 'deviation';

const stockColor = '#c9b48a';
/** Told apart with any kind of color vision, and none near the color of the stock. */
const operationPalette = ['#4c9be8', '#f2994a', '#3fb68b', '#c77dd8', '#e5c93a', '#e06c75', '#56c7d8', '#8d86e0'];
/** From much too deep to much left, as `bands` has them. */
const deviationPalette = ['#b3261e', '#ef8a62', '#c8ccd0', '#7fb5e6', '#2f6fb5'];

export const operationColor = (operation: number): string => operation < 0 ? stockColor : operationPalette[operation % operationPalette.length];
/** `band` goes from -2 to 2. */
export const deviationColor = (band: number): string => deviationPalette[band + 2];

const linear = (colors: readonly string[]) => colors.map(color => new Color(color).toArray());
const operationColors = linear(operationPalette), stockLinear = new Color(stockColor).toArray(), deviationColors = linear(deviationPalette);

export interface SimulationShown {
	stock: boolean;
	tool: boolean;
	holder: boolean;
}

/** Draws the stock while it is cut, and the tool on it, in the coordinates of the program. */
export function createSimulationView() {
	const root = new Group(), stockRoot = new Group(), toolRoot = new Group();
	root.visible = false;
	root.add(stockRoot, toolRoot);
	const surface = new MeshPhysicalMaterial({ ...VIEWPORT_STYLES.solidMaterial, vertexColors: true, flatShading: true });
	const cutter = new MeshPhysicalMaterial({ color: '#dfe5ea', metalness: 0.5, roughness: 0.3 });
	const shank = new MeshPhysicalMaterial({ color: '#9aa5af', metalness: 0.5, roughness: 0.4 });
	const holder = new MeshPhysicalMaterial({ color: '#5c6773', metalness: 0.3, roughness: 0.5, transparent: true, opacity: 0.55 });
	const mark = new Mesh(new SphereGeometry(1, 20, 14), new MeshBasicMaterial({ color: '#e53935', depthTest: false, depthWrite: false, transparent: true, opacity: 0.85, toneMapped: false }));
	mark.visible = false;
	mark.renderOrder = 60;
	mark.frustumCulled = false;
	root.add(mark);
	const chunks = new Map<number, { mesh: Mesh<BufferGeometry>; chunk: StockChunk }>();
	let colors: SimulationColors = 'operation';
	let drawn: CamTool | undefined;
	let shown: SimulationShown = { stock: true, tool: true, holder: true };

	function paint({ mesh, chunk }: { mesh: Mesh<BufferGeometry>; chunk: StockChunk }): void {
		const { operations, bands } = chunk, values = new Float32Array(operations.length * 3);
		for (let index = 0; index < operations.length; index++) {
			const color = colors === 'deviation' ? deviationColors[bands[index] + 2] : operations[index] ? operationColors[(operations[index] - 1) % operationColors.length] : stockLinear;
			values.set(color, index * 3);
		}
		mesh.geometry.setAttribute('color', new BufferAttribute(values, 3));
	}

	function clear(): void {
		for (const { mesh } of chunks.values()) mesh.geometry.dispose();
		chunks.clear();
		stockRoot.clear();
	}

	function setTool(tool: CamTool | undefined): void {
		if (tool === drawn) return;
		drawn = tool;
		for (const part of toolRoot.children as Mesh[]) part.geometry.dispose();
		toolRoot.clear();
		if (!tool) return;
		const profile = toolProfile(tool);
		for (const [name, material] of Object.entries({ cutter, shank, holder } satisfies Record<keyof typeof profile, Material>) as [keyof typeof profile, Material][]) {
			const part = new Mesh(new LatheGeometry(profile[name].map(([radius, height]) => new Vector2(radius, height)), 64).rotateX(Math.PI / 2), material);
			part.name = name;
			if (name === 'holder') part.renderOrder = 8;
			toolRoot.add(part);
		}
		syncShown();
	}

	function syncShown(): void {
		stockRoot.visible = shown.stock;
		for (const part of toolRoot.children) part.visible = part.name === 'holder' ? shown.holder : shown.tool;
	}

	return {
		root,
		get active(): boolean { return root.visible; },
		mark,
		/** Put changed chunks in the place of what was there. */
		setChunks(next: readonly StockChunk[], all: boolean): void {
			if (all) clear();
			for (const chunk of next) {
				const old = chunks.get(chunk.index);
				if (old) {
					old.mesh.geometry.dispose();
					stockRoot.remove(old.mesh);
					chunks.delete(chunk.index);
				}
				if (!chunk.indices.length) continue;
				const geometry = new BufferGeometry();
				geometry.setAttribute('position', new BufferAttribute(chunk.positions, 3));
				geometry.setIndex(new BufferAttribute(chunk.indices, 1));
				const entry = { mesh: new Mesh(geometry, surface), chunk };
				paint(entry);
				chunks.set(chunk.index, entry);
				stockRoot.add(entry.mesh);
			}
		},
		setColors(next: SimulationColors): void {
			if (next === colors) return;
			colors = next;
			for (const entry of chunks.values()) paint(entry);
		},
		setShown(next: SimulationShown): void {
			shown = next;
			syncShown();
		},
		/** The tool with its tip at a place; without one there is none. */
		setTool(tool: CamTool | undefined, tip: Point3 | undefined): void {
			setTool(tip && tool);
			if (tip) toolRoot.position.set(...tip as [number, number, number]);
		},
		/** Point at a place, such as that of a collision. */
		setMark(place: Point3 | undefined): void {
			mark.visible = place !== undefined;
			if (place) mark.position.set(...place as [number, number, number]);
		},
		setTheme(theme: Theme): void {
			holder.color.set(resolveColor({ light: '#5c6773', dark: '#a7b3bf' }, theme));
		},
		start(): void {
			root.visible = true;
		},
		stop(): void {
			root.visible = false;
			mark.visible = false;
			clear();
			setTool(undefined);
		},
	};
}

export type SimulationView = ReturnType<typeof createSimulationView>;
