import {
	Box3, BoxGeometry, BufferAttribute, BufferGeometry, CanvasTexture, CylinderGeometry, DoubleSide, EdgesGeometry, Group, LineBasicMaterial, LineSegments,
	Matrix4, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, Raycaster, SphereGeometry, Sprite, SpriteMaterial, SRGBColorSpace, Vector3, type Intersection,
} from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import type { Theme } from '../../../vendor/svg-sketcher/src/theme/themes';
import type { AssemblyViewContext } from '../assemblyView';
import { bodyGeometry } from '../bodyGeometry';
import { createFrameMarkers } from '../frameMarkers';
import { faceSnaps, planarFace, type SnapCandidate } from '../jointSnaps';
import { faceIndex } from '../modelInputs';
import { sameEdge, type EdgePick, type FacePick, type ModelMesh, type Point3 } from '../modelProtocol';
import type { PartBuild } from '../partBuildService';
import { resolveColor, VIEWPORT_STYLES } from '../styles';
import type { ViewportOverlay } from '../viewport';
import type { OriginReference } from './camData';
import type { CamTab, OperationPath } from './camPaths';
import type { CamHole, CamWall, PartContours } from './partContours';
import { circleLines, nearestShare, pathLines, wallLines, type MoveTone } from './pathLines';
import { setupMatrix, type SetupGeometry } from './setupGeometry';
import { createSimulationView, type SimulationColors, type SimulationShown } from './simView';
import type { CamTool } from './camTool';
import type { StockChunk } from './simulation';

export type CamViewContext = Pick<AssemblyViewContext, 'canvas' | 'fitImmediately' | 'getCamera' | 'host' | 'pointerNdc' | 'render' | 'theme'>;

/** What a click in the view chooses. A level face lies across the axis of the tool. */
export type CamPickMode = 'body' | 'face' | 'point' | 'level' | 'anyFace' | 'edge' | 'hole';

export interface CamViewCallbacks {
	pickBody(body: number): void;
	pickFace(face: FacePick): void;
	pickPoint(point: OriginReference): void;
	pickEdges(edges: EdgePick[]): void;
	pickHole(hole: CamHole): void;
	/** `tab` counts the tabs of one wall. */
	moveTab(wall: number, tab: number, at: number): void;
}

export interface CamViewState {
	build?: PartBuild;
	/** The setup that shows; without one, the part shows as it is. */
	setup?: SetupGeometry;
	part?: PartContours;
	paths?: readonly OperationPath[];
	/** What the operation being edited or looked at goes along. */
	walls?: readonly CamWall[];
	holes?: readonly CamHole[];
	/** The only faces that the operation finishes. */
	faces?: readonly FacePick[];
	/** The tabs that can be dragged along their walls. */
	tabs?: readonly CamTab[];
	/** The stock shows as it is cut; the part only when it is asked for. */
	simulation?: { part: boolean };
}

interface BodyObject {
	id: number;
	surface: Mesh<BufferGeometry, MeshPhysicalMaterial | MeshBasicMaterial>;
	edges: LineSegments<BufferGeometry, LineBasicMaterial>;
}

const style = {
	stock: { light: '#c98a1b', dark: '#f0b849' },
	stockOpacity: 0.16,
	/** Bodies of the part that the setup does not make. */
	otherOpacity: 0.18,
	fixture: { light: '#8a6fb0', dark: '#a78bd0' },
	hover: '#1e88e5',
	axes: ['#e53935', '#43a047', '#1e88e5'],
	/** In pixels on screen. */
	axisLength: 62, axisRadius: 1.6, headLength: 13, headRadius: 4.6, letter: 17,
	snapRadius: 18,
	moves: { rapid: { light: '#e08a00', dark: '#ffc04d' }, down: { light: '#d81b60', dark: '#ff6f9f' }, cut: { light: '#1565c0', dark: '#64b5f6' } } satisfies Record<MoveTone, object>,
	moveWidth: 1.5,
	/** Moves behind the part show through it. */
	hiddenMoves: 0.22,
	chosen: { light: '#00897b', dark: '#4ddbc4' },
	chosenWidth: 3,
	tabRadius: 6, tabReach: 12, edgeReach: 24,
};
const tones = ['rapid', 'down', 'cut'] as const;

/** A letter in the color of its axis, with an outline to be read on anything. */
function letterSprite(text: string, color: string): Sprite {
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = 64;
	const context = canvas.getContext('2d');
	if (context) {
		context.font = 'bold 46px sans-serif';
		context.textAlign = 'center';
		context.textBaseline = 'middle';
		context.lineWidth = 8;
		context.lineJoin = 'round';
		context.strokeStyle = '#ffffff';
		context.strokeText(text, 32, 34);
		context.fillStyle = color;
		context.fillText(text, 32, 34);
	}
	const map = new CanvasTexture(canvas);
	map.colorSpace = SRGBColorSpace;
	return new Sprite(new SpriteMaterial({ map, depthTest: false, depthWrite: false, toneMapped: false }));
}

/** The program's axes: three arrows of a fixed size on screen from its zero, over everything else. */
function createAxes(): Group {
	const root = new Group();
	root.matrixAutoUpdate = false;
	const shaft = new CylinderGeometry(style.axisRadius, style.axisRadius, style.axisLength, 10).translate(0, style.axisLength / 2, 0);
	const head = new CylinderGeometry(0, style.headRadius, style.headLength, 16).translate(0, style.axisLength + style.headLength / 2, 0);
	style.axes.forEach((color, axis) => {
		const material = new MeshBasicMaterial({ color, depthTest: false, depthWrite: false, transparent: true, toneMapped: false });
		const arrow = new Group();
		arrow.add(new Mesh(shaft, material), new Mesh(head, material));
		if (axis === 0) arrow.rotation.z = -Math.PI / 2;
		if (axis === 2) arrow.rotation.x = Math.PI / 2;
		const letter = letterSprite('XYZ'[axis], color);
		letter.scale.setScalar(style.letter);
		letter.position.setComponent(axis, style.axisLength + style.headLength + style.letter * 0.6);
		root.add(arrow, letter);
	});
	root.traverse(object => {
		object.renderOrder = 1200;
		object.frustumCulled = false;
	});
	return root;
}

/** Draws a setup in the model viewport: the part, the stock around it and the program's axes. */
export function createCamView(context: CamViewContext, callbacks: CamViewCallbacks) {
	const root = new Group();
	root.name = 'manufacture';
	const parts = new Group(), stockRoot = new Group();
	stockRoot.matrixAutoUpdate = false;
	const axes = createAxes();
	axes.visible = false;
	const markers = createFrameMarkers({ canvas: context.canvas, getCamera: () => context.getCamera() });
	/** In the coordinates of the program. */
	const program = new Group(), pathRoot = new Group(), chosenRoot = new Group(), hoverRoot = new Group(), tabRoot = new Group();
	program.matrixAutoUpdate = false;
	const simulation = createSimulationView();
	program.add(pathRoot, chosenRoot, hoverRoot, tabRoot, simulation.root);
	root.add(parts, stockRoot, axes, markers.root, program);

	let state: CamViewState = {};
	let objects: BodyObject[] = [];
	let drawn: PartBuild | undefined;
	let theme = context.theme();
	let active = false;
	let pickMode: CamPickMode | undefined;
	let hovered: { body: number; face?: number; snap?: SnapCandidate; edges?: EdgePick[]; lines?: number[]; hole?: CamHole } | undefined;
	let drawnPaths: readonly OperationPath[] = [];
	let tabDrag: { pointer: number; wall: number; tab: number; height: number } | undefined;
	let tabHovered: number | undefined;
	let pointerStart: { id: number; x: number; y: number } | undefined;
	let hoverFrame = 0;
	let pointer: { x: number; y: number; single: boolean } | undefined;

	const solid = new MeshPhysicalMaterial({ ...VIEWPORT_STYLES.solidMaterial });
	const other = new MeshPhysicalMaterial({ ...VIEWPORT_STYLES.solidMaterial, transparent: true, opacity: style.otherOpacity, depthWrite: false });
	const fixture = solid.clone();
	const lit = solid.clone();
	const edgeMaterial = new LineBasicMaterial({ transparent: true, opacity: VIEWPORT_STYLES.body.edges.opacity, toneMapped: false });
	const stockMaterial = new MeshBasicMaterial({ transparent: true, opacity: style.stockOpacity, depthWrite: false, side: DoubleSide, toneMapped: false,
		// Where the stock ends with the part, the part shows.
		polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
	});
	const stockEdges = new LineBasicMaterial({ transparent: true, opacity: 0.9, toneMapped: false });
	const faceMaterial = new MeshBasicMaterial({
		color: style.hover, transparent: true, opacity: 0.45, depthWrite: false, side: DoubleSide, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
	});
	const faceMark = new Mesh(new BufferGeometry(), faceMaterial);
	faceMark.visible = false;
	faceMark.renderOrder = 20;
	const chosenFaces = faceMaterial.clone(), faceRoot = new Group();
	root.add(faceMark, faceRoot);

	const line = (linewidth: number, opacity = 1, depthTest = true) => new LineMaterial({ linewidth, opacity, depthTest, depthWrite: false, transparent: true, toneMapped: false });
	const moveMaterials = { rapid: line(1), down: line(style.moveWidth), cut: line(style.moveWidth) };
	const hiddenMaterials = { rapid: line(1, style.hiddenMoves, false), down: line(style.moveWidth, style.hiddenMoves, false), cut: line(style.moveWidth, style.hiddenMoves, false) };
	const chosenMaterial = line(style.chosenWidth, 1, false), hoverMaterial = line(style.chosenWidth, 1, false);
	hoverMaterial.color.set(style.hover);
	const tabShape = new SphereGeometry(1, 16, 12);
	const tabMaterial = new MeshBasicMaterial({ depthTest: false, depthWrite: false, transparent: true, toneMapped: false });
	const tabLit = tabMaterial.clone();
	tabLit.color.set(style.hover);

	function drawLines(parent: Group, points: readonly number[], materials: readonly LineMaterial[], order: number): void {
		if (!points.length) return;
		const geometry = new LineSegmentsGeometry().setPositions(points as number[]);
		for (const material of materials) {
			const lines = new LineSegments2(geometry, material);
			lines.renderOrder = order;
			lines.frustumCulled = false;
			parent.add(lines);
		}
	}

	function clearLines(parent: Group): void {
		for (const object of parent.children) if (object instanceof LineSegments2) object.geometry.dispose();
		parent.clear();
	}

	function drawPaths(): void {
		const paths = state.paths ?? [];
		if (paths.length === drawnPaths.length && paths.every((path, index) => path === drawnPaths[index])) return;
		drawnPaths = paths;
		clearLines(pathRoot);
		const all = paths.map(({ moves }) => pathLines(moves));
		tones.forEach((tone, index) => drawLines(pathRoot, all.flatMap(lines => lines[tone]), [hiddenMaterials[tone], moveMaterials[tone]], 30 + index));
	}

	function drawChosen(): void {
		clearLines(chosenRoot);
		drawLines(chosenRoot, [
			...(state.walls ?? []).flatMap(wallLines), ...(state.holes ?? []).flatMap(({ x, y, top, diameter }) => circleLines(x, y, top, diameter / 2)),
		], [chosenMaterial], 40);
		tabRoot.clear();
		state.tabs?.forEach((tab, index) => {
			const mark = new Mesh(tabShape, index === tabHovered ? tabLit : tabMaterial);
			mark.position.set(...tab.place as [number, number, number]);
			mark.renderOrder = 50;
			mark.frustumCulled = false;
			tabRoot.add(mark);
		});
	}

	function syncTheme(): void {
		const color = resolveColor(VIEWPORT_STYLES.body.surface.color, theme);
		for (const material of [solid, other]) material.color.set(color);
		fixture.color.set(resolveColor(style.fixture, theme));
		simulation.setTheme(theme);
		const highlight = resolveColor(VIEWPORT_STYLES.body.highlight.color, theme);
		lit.color.set(highlight);
		lit.emissive.set(highlight);
		lit.emissiveIntensity = VIEWPORT_STYLES.body.highlight.emissiveIntensity;
		edgeMaterial.color.set(resolveColor(VIEWPORT_STYLES.body.edges.color, theme));
		const stock = resolveColor(style.stock, theme);
		stockMaterial.color.set(stock);
		stockEdges.color.set(stock);
		for (const tone of tones) for (const materials of [moveMaterials, hiddenMaterials]) materials[tone].color.set(resolveColor(style.moves[tone], theme));
		chosenMaterial.color.set(resolveColor(style.chosen, theme));
		chosenFaces.color.set(resolveColor(style.chosen, theme));
		tabMaterial.color.set(resolveColor(style.chosen, theme));
	}
	syncTheme();

	function drawBodies(build: PartBuild | undefined): void {
		if (build === drawn) return;
		drawn = build;
		hovered = undefined;
		for (const { surface, edges } of objects) {
			surface.geometry.dispose();
			edges.geometry.dispose();
		}
		parts.clear();
		objects = (build?.bodies ?? []).flatMap(({ id, kind, mesh }): BodyObject[] => {
			if (!mesh || kind !== 'solid') return [];
			const geometry = bodyGeometry(mesh);
			const surface = new Mesh<BufferGeometry, MeshPhysicalMaterial | MeshBasicMaterial>(geometry, solid);
			surface.userData.body = id;
			const edges = new LineSegments(new EdgesGeometry(geometry, VIEWPORT_STYLES.body.edges.thresholdAngle), edgeMaterial);
			edges.renderOrder = VIEWPORT_STYLES.renderOrder.bodyEdges;
			parts.add(surface, edges);
			return [{ id, surface, edges }];
		});
	}

	const picksFaces = () => pickMode === 'face' || pickMode === 'level' || pickMode === 'anyFace';

	/** Put the triangles of faces of a body into a mark over them. */
	function coverFaces(mark: Mesh, mesh: ModelMesh | undefined, faces: ReadonlySet<number>): void {
		const indices: number[] = [];
		mesh?.faces.forEach((face, triangle) => {
			if (faces.has(face)) indices.push(...mesh.indices.subarray(triangle * 3, triangle * 3 + 3));
		});
		mark.geometry.dispose();
		mark.geometry = new BufferGeometry();
		if (mesh) mark.geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
		mark.geometry.setIndex(indices);
	}

	function drawFaces(): void {
		for (const mark of faceRoot.children as Mesh[]) mark.geometry.dispose();
		faceRoot.clear();
		for (const body of new Set(state.faces?.map(pick => pick.body))) {
			const owner = state.build?.bodies.find(({ id }) => id === body);
			if (!owner) continue;
			const mark = new Mesh(new BufferGeometry(), chosenFaces);
			coverFaces(mark, owner.mesh, new Set(state.faces!.flatMap(pick => pick.body === body ? faceIndex(owner, pick.face) : [])));
			mark.renderOrder = 19;
			faceRoot.add(mark);
		}
	}

	function paint(): void {
		const { setup } = state;
		const stockBody = setup?.stock?.kind === 'body' ? setup.stock.body : undefined;
		for (const { id, surface, edges } of objects) {
			const made = !setup || setup.bodies.includes(id), fixed = setup?.fixtures.includes(id) ?? false;
			surface.material = pickMode === 'body' && hovered?.body === id ? lit : id === stockBody ? stockMaterial : fixed ? fixture : made ? solid : other;
			surface.renderOrder = made || fixed ? 0 : 5;
			surface.visible = !state.simulation || fixed || (made && state.simulation.part);
			edges.material = id === stockBody ? stockEdges : edgeMaterial;
			edges.visible = surface.visible && (made || fixed || id === stockBody);
		}
		faceMark.visible = picksFaces() && hovered?.face !== undefined;
		markers.set(pickMode === 'point' && hovered?.snap ? [{ frame: hovered.snap.frame, tone: 'hover' }] : []);
		clearLines(hoverRoot);
		drawLines(hoverRoot, hovered?.lines ?? [], [hoverMaterial], 45);
	}

	function drawStock(): void {
		for (const object of stockRoot.children as Mesh[]) object.geometry.dispose();
		stockRoot.clear();
		const { setup } = state;
		if (!setup?.stock || setup.stock.kind === 'body' || state.simulation) return;
		const { stock } = setup;
		const [x, y, z] = [0, 1, 2].map(axis => stock.max[axis] - stock.min[axis]);
		if (!(x > 0 && y > 0 && z > 0)) return;
		const shape = stock.kind === 'cylinder'
			? new CylinderGeometry(stock.radius, stock.radius, z, 96).rotateX(Math.PI / 2)
			: new BoxGeometry(x, y, z);
		shape.translate(...[0, 1, 2].map(axis => (stock.min[axis] + stock.max[axis]) / 2) as [number, number, number]);
		const surface = new Mesh(shape, stockMaterial);
		surface.renderOrder = 6;
		stockRoot.add(surface, new LineSegments(new EdgesGeometry(shape, 30), stockEdges));
		stockRoot.matrix.copy(setupMatrix(setup.axes));
		stockRoot.matrixWorldNeedsUpdate = true;
	}

	function update(next: CamViewState, fit = false): void {
		state = next;
		drawBodies(next.build);
		drawStock();
		axes.visible = program.visible = Boolean(next.setup);
		if (next.setup) {
			program.matrix.copy(setupMatrix(next.setup.axes)).setPosition(...next.setup.origin);
			program.matrixWorldNeedsUpdate = true;
		}
		if (tabHovered !== undefined && !next.tabs?.[tabHovered]) tabHovered = undefined;
		drawPaths();
		drawChosen();
		drawFaces();
		paint();
		root.updateMatrixWorld(true);
		const all = bounds();
		if (fit && !all.isEmpty()) context.fitImmediately(all);
		context.render();
	}

	function bounds(): Box3 {
		const result = new Box3();
		for (const { surface } of objects) result.expandByObject(surface);
		// What the simulation cuts takes the place of the stock.
		const stock = state.setup?.stock;
		if (stock) result.union(new Box3(new Vector3(...stock.min), new Vector3(...stock.max)).applyMatrix4(setupMatrix(state.setup!.axes)));
		return result;
	}

	/** How many mm a pixel is at a place. */
	function pixelSize(place: Vector3): number {
		const camera = context.getCamera();
		const height = Math.max(1, context.canvas.clientHeight);
		return camera instanceof PerspectiveCamera
			? 2 * place.distanceTo(camera.position) * Math.tan(camera.fov * Math.PI / 360) / height
			: (camera.top - camera.bottom) / camera.zoom / height;
	}

	/** Keep the size of the arrows and tabs on screen. */
	function scaleAxes(): void {
		if (!state.setup) return;
		for (const mark of tabRoot.children) {
			mark.scale.setScalar(pixelSize(mark.position.clone().applyMatrix4(program.matrix)) * style.tabRadius);
			mark.updateMatrixWorld(true);
		}
		const { mark } = simulation;
		if (mark.visible) {
			mark.scale.setScalar(pixelSize(mark.position.clone().applyMatrix4(program.matrix)) * style.tabRadius);
			mark.updateMatrixWorld(true);
		}
		const origin = new Vector3(...state.setup.origin);
		const perPixel = pixelSize(origin);
		axes.matrix.copy(setupMatrix(state.setup.axes)).scale(new Vector3(perPixel, perPixel, perPixel)).setPosition(origin);
		axes.matrixWorldNeedsUpdate = true;
		axes.updateMatrixWorld(true);
	}

	const raycaster = new Raycaster();
	function hitAt(x: number, y: number): Intersection | undefined {
		const ndc = context.pointerNdc(x, y);
		if (!ndc) return;
		raycaster.setFromCamera(ndc, context.getCamera());
		const { setup } = state;
		// Only what the setup makes has its faces and points.
		const targets = objects.filter(({ id }) => pickMode === 'body' || !setup || setup.bodies.includes(id)).map(({ surface }) => surface);
		return raycaster.intersectObjects(targets, false)[0];
	}

	function stockAt(x: number, y: number): Intersection | undefined {
		const ndc = context.pointerNdc(x, y);
		if (!ndc) return;
		raycaster.setFromCamera(ndc, context.getCamera());
		return raycaster.intersectObject(simulation.root.children[0], true)[0];
	}

	function onScreen(point: Vector3): { x: number; y: number } {
		const place = point.project(context.getCamera());
		const box = context.canvas.getBoundingClientRect();
		return { x: box.left + (place.x + 1) / 2 * box.width, y: box.top + (1 - place.y) / 2 * box.height };
	}

	/** Where the line of sight meets a height of the program, with how far that is. */
	function onHeight(x: number, y: number, height: number): { point: Point3; distance: number } | undefined {
		const ndc = context.pointerNdc(x, y);
		if (!ndc) return;
		raycaster.setFromCamera(ndc, context.getCamera());
		const ray = raycaster.ray.clone().applyMatrix4(new Matrix4().copy(program.matrix).invert());
		const distance = (height - ray.origin.z) / ray.direction.z;
		return Number.isFinite(distance) && distance > 0 ? { point: ray.at(distance, new Vector3()).toArray(), distance } : undefined;
	}

	/** A hole is hit by its walls, and by the air in it. */
	function holeUnder(x: number, y: number): CamHole | undefined {
		const hit = hitAt(x, y);
		let found: CamHole | undefined, nearest = (hit?.distance ?? Infinity) + 1e-3;
		for (const hole of state.part?.holes() ?? []) {
			const place = onHeight(x, y, hole.top);
			if (place && place.distance < nearest && Math.hypot(place.point[0] - hole.x, place.point[1] - hole.y) <= Math.max(hole.diameter, hole.sink ?? 0) / 2) [found, nearest] = [hole, place.distance];
		}
		const face = hit && state.build?.bodies.find(({ id }) => id === hit.object.userData.body)?.mesh?.faces[hit.faceIndex ?? -1];
		return found ?? (face === undefined ? undefined : state.part?.holeAt(hit!.object.userData.body as number, face));
	}

	/** The level edge nearest to the pointer: one of the face under it, or any where there is no face. */
	function edgeUnder(x: number, y: number): { body: number; edge: number } | undefined {
		const { build, part, setup } = state;
		if (!build || !part) return;
		const hit = hitAt(x, y), hitBody = hit?.object.userData.body as number | undefined;
		let found: { body: number; edge: number } | undefined, least = hit ? style.edgeReach : style.edgeReach / 2;
		for (const { id, mesh, faceEdges, edges } of build.bodies) {
			if (!mesh || (hit ? id !== hitBody : setup && !setup.bodies.includes(id))) continue;
			const near = hit ? new Set(faceEdges?.[mesh.faces[hit.faceIndex ?? -1]] ?? []) : edges.keys();
			for (const edge of near) {
				if (!edges[edge]) continue;
				let last: { x: number; y: number } | undefined;
				for (let point = mesh.edgeOffsets[edge]; point < mesh.edgeOffsets[edge + 1]; point++) {
					const place = onScreen(new Vector3().fromArray(mesh.edgePoints, point * 3));
					if (last) {
						const [dx, dy] = [place.x - last.x, place.y - last.y], size = dx * dx + dy * dy;
						const along = size ? Math.min(1, Math.max(0, ((x - last.x) * dx + (y - last.y) * dy) / size)) : 0;
						const distance = Math.hypot(last.x + dx * along - x, last.y + dy * along - y);
						if (distance < least && part.isLevel(id, edge)) [found, least] = [{ body: id, edge }, distance];
					}
					last = place;
				}
			}
		}
		return found;
	}

	/** The tab under the pointer, as its place in the list. */
	function tabUnder(x: number, y: number): number | undefined {
		let found: number | undefined, least = style.tabReach;
		state.tabs?.forEach(({ place }, index) => {
			const at = onScreen(new Vector3(...place).applyMatrix4(program.matrix));
			const distance = Math.hypot(at.x - x, at.y - y);
			if (distance < least) [found, least] = [index, distance];
		});
		return found;
	}

	function hoverTab(next: number | undefined): void {
		if (next === tabHovered) return;
		tabHovered = next;
		drawChosen();
		program.updateMatrixWorld(true);
		context.canvas.style.cursor = next !== undefined ? 'grab' : pickMode ? 'crosshair' : '';
		context.render();
	}

	function targetAt(x: number, y: number, single = false): typeof hovered {
		if (pickMode === 'hole') {
			const hole = holeUnder(x, y);
			return hole && { body: hole.body, hole, lines: circleLines(hole.x, hole.y, hole.top, Math.max(hole.diameter, hole.sink ?? 0) / 2) };
		}
		if (pickMode === 'edge') {
			const found = edgeUnder(x, y), { part } = state;
			if (!found || !part) return;
			// The loop it is in, or only the edge itself.
			const name = state.build?.bodies.find(({ id }) => id === found.body)?.edges[found.edge];
			const edges = single && name ? [{ body: found.body, edge: name }] : part.loop(found.body, found.edge);
			return { body: found.body, edges, lines: part.edgeWalls(edges).walls.flatMap(wallLines) };
		}
		const hit = pickMode && hitAt(x, y);
		const { build } = state;
		if (!hit || !build) return;
		const body = hit.object.userData.body as number;
		if (pickMode === 'body') return { body };
		const face = build.bodies.find(({ id }) => id === body)?.mesh?.faces[hit.faceIndex ?? -1];
		if (face === undefined) return;
		if (pickMode === 'face') return planarFace(build, body, face) ? { body, face } : undefined;
		if (pickMode === 'anyFace') return !state.setup || state.setup.bodies.includes(body) ? { body, face } : undefined;
		if (pickMode === 'level') {
			const key = build.bodies.find(({ id }) => id === body)?.faceKeys[face];
			return key && state.part?.faceHeight({ body, face: key }) !== undefined ? { body, face } : undefined;
		}
		let nearest: SnapCandidate | undefined, least = Infinity;
		for (const snap of faceSnaps(build, body, face)) {
			const place = onScreen(new Vector3(...snap.frame.origin));
			const distance = Math.hypot(place.x - x, place.y - y);
			if (distance < least) [nearest, least] = [snap, distance];
		}
		// Away from every point, the middle of the face is meant.
		if (nearest && least > style.snapRadius) nearest = faceSnaps(build, body, face).find(({ reference }) => reference.kind === 'faceCenter') ?? nearest;
		return nearest && { body, face, snap: nearest };
	}

	function setHovered(next: typeof hovered): void {
		const sameEdges = next?.edges?.length === hovered?.edges?.length && (next?.edges ?? []).every(({ edge }, index) => sameEdge(edge, hovered!.edges![index].edge));
		if (next?.body === hovered?.body && next?.face === hovered?.face && next?.snap === hovered?.snap && next?.hole === hovered?.hole && sameEdges) return;
		hovered = next;
		if (picksFaces() && next?.face !== undefined) {
			coverFaces(faceMark, state.build?.bodies.find(({ id }) => id === next.body)?.mesh, new Set([next.face]));
		}
		paint();
		program.updateMatrixWorld(true);
		context.canvas.style.cursor = pickMode ? next ? 'pointer' : 'crosshair' : '';
		context.render();
	}

	// Before the camera takes the pointer.
	context.host.addEventListener('pointerdown', event => {
		if (!active || !event.isPrimary || event.button !== 0 || event.target !== context.canvas) return;
		const index = tabUnder(event.clientX, event.clientY), { tabs } = state;
		if (index === undefined || !tabs) return;
		event.stopPropagation();
		event.preventDefault();
		context.canvas.setPointerCapture(event.pointerId);
		const { wall, place } = tabs[index];
		pointer = undefined;
		tabDrag = { pointer: event.pointerId, wall, tab: tabs.slice(0, index).filter(tab => tab.wall === wall).length, height: place[2] };
		pointerStart = undefined;
		setHovered(undefined);
		context.canvas.style.cursor = 'grabbing';
	}, { capture: true });
	function followTab(x: number, y: number): void {
		const wall = tabDrag && state.walls?.[tabDrag.wall], place = tabDrag && onHeight(x, y, tabDrag.height);
		if (tabDrag && wall && place) callbacks.moveTab(tabDrag.wall, tabDrag.tab, nearestShare(wall, [place.point[0], place.point[1]]));
	}
	const endDrag = (event: PointerEvent) => {
		if (tabDrag?.pointer !== event.pointerId) return;
		// The last move may still wait for its frame. Where nothing moved, nothing changes.
		if (event.type === 'pointerup' && pointer) followTab(event.clientX, event.clientY);
		tabDrag = undefined;
		context.canvas.style.cursor = 'grab';
	};
	context.canvas.addEventListener('pointerup', endDrag);
	context.canvas.addEventListener('lostpointercapture', endDrag);
	context.canvas.addEventListener('pointerdown', event => {
		if (!active || !event.isPrimary) return;
		pointerStart = event.button === 0 ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
	});
	context.canvas.addEventListener('pointermove', event => {
		if (!active || (!tabDrag && ((!pickMode && !state.tabs?.length) || event.pointerType === 'touch'))) return;
		if (!tabDrag && event.buttons) return setHovered(undefined);
		pointer = { x: event.clientX, y: event.clientY, single: event.shiftKey };
		hoverFrame ||= requestAnimationFrame(() => {
			hoverFrame = 0;
			if (!active || !pointer) return;
			if (tabDrag) return followTab(pointer.x, pointer.y);
			const tab = tabUnder(pointer.x, pointer.y);
			if (pickMode) setHovered(tab === undefined ? targetAt(pointer.x, pointer.y, pointer.single) : undefined);
			hoverTab(tab);
		});
	});
	context.canvas.addEventListener('pointerleave', () => {
		if (tabDrag) return;
		pointer = undefined;
		if (active) setHovered(undefined);
	});
	context.canvas.addEventListener('pointercancel', () => { pointerStart = undefined; });
	context.canvas.addEventListener('pointerup', event => {
		const start = pointerStart;
		pointerStart = undefined;
		if (!active || !pickMode || !start || start.id !== event.pointerId || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
		const target = targetAt(event.clientX, event.clientY, event.shiftKey);
		if (!target) return;
		if (pickMode === 'body') return callbacks.pickBody(target.body);
		if (target.hole) return callbacks.pickHole(target.hole);
		if (target.edges) return callbacks.pickEdges(target.edges);
		const key = target.face === undefined ? undefined : state.build?.bodies.find(({ id }) => id === target.body)?.faceKeys[target.face];
		if (picksFaces() && key) callbacks.pickFace({ body: target.body, face: key });
		const reference = target.snap?.reference;
		if (pickMode === 'point' && reference && reference.kind !== 'facePoint') callbacks.pickPoint(reference);
	});

	const overlay: ViewportOverlay = {
		root,
		bounds,
		orbitPoint: (x, y) => (simulation.active ? stockAt(x, y) : hitAt(x, y))?.point,
		beforeRender: () => {
			scaleAxes();
			markers.scale();
		},
		setTheme: (next: Theme) => {
			theme = next;
			syncTheme();
		},
	};

	return {
		overlay,
		update,
		/** The stock of the program that is played, until `stop`. */
		simulation: {
			start: () => simulation.start(),
			stop: () => simulation.stop(),
			setColors(colors: SimulationColors): void {
				simulation.setColors(colors);
				context.render();
			},
			setShown(shown: SimulationShown): void {
				simulation.setShown(shown);
				context.render();
			},
			show(tool: CamTool | undefined, tip: Point3 | undefined, chunks: readonly StockChunk[] = [], all = false): void {
				simulation.setChunks(chunks, all);
				simulation.setTool(tool, tip);
				simulation.root.updateMatrixWorld(true);
				context.render();
			},
			mark(place: Point3 | undefined): void {
				simulation.setMark(place);
				context.render();
			},
		},
		/** What a click chooses, until it is undefined. */
		setPick(mode: CamPickMode | undefined): void {
			if (mode === pickMode) return;
			pickMode = mode;
			hovered = undefined;
			context.canvas.style.cursor = mode ? 'crosshair' : '';
			paint();
			context.render();
		},
		/** Whether the view handles pointer input: only while Manufacture shows. */
		setActive(next: boolean): void {
			active = next;
			if (next) return;
			pointerStart = pointer = pickMode = hovered = tabDrag = tabHovered = undefined;
			context.canvas.style.cursor = '';
			paint();
		},
	};
}

export type CamView = ReturnType<typeof createCamView>;
