import { Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { worldPerPixelAt, type ViewportCamera } from './camera';
import {
	evaluateSampledPath,
	type PathStartType, type Point3, type SampledPath,
} from './modelProtocol';

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface PathPatternGizmoState {
	sampled: SampledPath;
	startType: PathStartType;
	startDistance: number;
	spacing: number;
	anchor?: Point3;
	copyRange?: readonly [number, number];
}

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}): SVGElementTagNameMap[K] {
	const node = document.createElementNS(SVG_NS, tag);
	for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
	return node;
}

function clamp(v: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, v));
}

function roundStep(v: number, step: number): number {
	const r = Math.round(v / step) * step;
	return Object.is(r, -0) ? 0 : Math.round(r * 1000) / 1000;
}

function formatNumber(v: number, decimals = 1): string {
	const r = Math.round(v * 10 ** decimals) / 10 ** decimals;
	return Number.isInteger(r) ? String(r) : r.toFixed(decimals).replace(/\.?0+$/, '');
}

/** Exact arc-length on `sampled` closest in 3D to `target`. */
export function closestArcLengthOnPath(sampled: SampledPath, target: Point3): number {
	let bestDistSq = Infinity;
	let bestS = 0;
	for (let i = 0; i < sampled.points.length - 1; i++) {
		const pa = sampled.points[i];
		const pb = sampled.points[i + 1];
		const abx = pb[0] - pa[0];
		const aby = pb[1] - pa[1];
		const abz = pb[2] - pa[2];
		const lenSq = abx * abx + aby * aby + abz * abz;
		const t = lenSq > 1e-18
			? clamp(((target[0] - pa[0]) * abx + (target[1] - pa[1]) * aby + (target[2] - pa[2]) * abz) / lenSq, 0, 1)
			: 0;
		const qx = pa[0] + abx * t;
		const qy = pa[1] + aby * t;
		const qz = pa[2] + abz * t;
		const dSq = (target[0] - qx) ** 2 + (target[1] - qy) ** 2 + (target[2] - qz) ** 2;
		if (dSq < bestDistSq) {
			bestDistSq = dSq;
			bestS = sampled.distances[i] + t * (sampled.distances[i + 1] - sampled.distances[i]);
		}
	}
	return clamp(bestS, 0, sampled.length);
}

/**
 * Draggable Start Point dot constrained to the selected path curve,
 * curve-following drag controller for the standard 3D spacing arrow,
 * and semi-transparent dashed guide path from the object center on open paths.
 */
export function createPathPatternGizmo(
	host: HTMLElement,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	onStartChange: (value: number, commit: boolean) => void,
	onSpacingChange: (spacing: number, commit: boolean) => void,
) {
	const svg = el('svg', { class: 'mircad-revolve-gizmo mircad-path-pattern-gizmo', 'aria-hidden': 'true' });
	svg.style.display = 'none';
	const root = el('g');

	// Semi-transparent dashed cloning guide passing through the object center on open paths.
	const guidePath = el('path', { class: 'mircad-path-gizmo-guide' });
	const guideCenterDot = el('circle', { class: 'mircad-path-gizmo-guide-dot', r: '3.2' });

	// Subtle snap target marker on the path at the closest point to the object center.
	const closestMarker = el('circle', { class: 'mircad-path-gizmo-closest', r: '4.5' });

	const startHit = el('circle', { class: 'mircad-taper-handle-hit', r: '14' });
	const startRing = el('circle', { class: 'mircad-path-gizmo-start-ring', r: '8' });
	const startDot = el('circle', { class: 'mircad-path-gizmo-start-dot', r: '5.5' });

	const pillGroup = el('g', { class: 'mircad-gizmo-pill' });
	const pillBg = el('rect', { rx: '5', ry: '5' });
	const pillText = el('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
	pillGroup.append(pillBg, pillText);

	root.append(guidePath, guideCenterDot, closestMarker, startRing, startDot, startHit, pillGroup);
	svg.append(root);
	host.append(svg);

	let state: PathPatternGizmoState | undefined;
	let hovered = false;
	let startDrag: { pointerId: number; lastCommitted: number; snapped: boolean } | undefined;
	let spacingDrag: {
		pointerId: number;
		offset: Point3;
		grabOffsetS: number;
		lastS: number;
		lastCommitted: number;
	} | undefined;

	const tempVec = new Vector3();
	const tempVec2 = new Vector3();

	function project3D(point: Point3, width: number, height: number): { x: number; y: number } | undefined {
		const p = tempVec.set(point[0], point[1], point[2]).project(getCamera());
		if (p.z < -1 || p.z > 1) return;
		return { x: (p.x + 1) * width * 0.5, y: (1 - p.y) * height * 0.5 };
	}

	function screenDirectionAt(
		point: Point3,
		dir: Point3,
		width: number,
		height: number,
	): { dx: number; dy: number; pxPerUnit: number } | undefined {
		const camera = getCamera();
		const a = project3D(point, width, height);
		if (!a) return;
		const wpp = worldPerPixelAt(camera, tempVec2.set(point[0], point[1], point[2]), height);
		const step = Math.max(1e-3, wpp * 10);
		const b = project3D([point[0] + dir[0] * step, point[1] + dir[1] * step, point[2] + dir[2] * step], width, height);
		if (!b) return;
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const pxLen = Math.hypot(dx, dy);
		if (pxLen < 1e-4) return;
		return { dx: dx / pxLen, dy: dy / pxLen, pxPerUnit: pxLen / step };
	}

	function projectPointerToPath(
		clientX: number,
		clientY: number,
		offset: Point3 = [0, 0, 0],
		allowExtrapolate = false,
	): number | undefined {
		if (!state) return;
		const rect = host.getBoundingClientRect();
		if (!rect.width || !rect.height) return;
		const px = clientX - rect.left;
		const py = clientY - rect.top;
		const { sampled } = state;
		const camera = getCamera();
		camera.updateMatrixWorld();

		const shifted = (p: Point3): Point3 => [p[0] + offset[0], p[1] + offset[1], p[2] + offset[2]];

		let bestDistSq = Infinity;
		let bestS = 0;
		let bestSeg = 0;
		let bestT = 0;
		const n = sampled.points.length;
		let prev = project3D(shifted(sampled.points[0]), rect.width, rect.height);
		for (let i = 1; i < n; i++) {
			const cur = project3D(shifted(sampled.points[i]), rect.width, rect.height);
			if (prev && cur) {
				const vx = cur.x - prev.x;
				const vy = cur.y - prev.y;
				const lenSq = vx * vx + vy * vy;
				const t = lenSq > 1e-6 ? clamp(((px - prev.x) * vx + (py - prev.y) * vy) / lenSq, 0, 1) : 0;
				const cx = prev.x + vx * t;
				const cy = prev.y + vy * t;
				const dSq = (px - cx) ** 2 + (py - cy) ** 2;
				if (dSq < bestDistSq) {
					bestDistSq = dSq;
					bestSeg = i - 1;
					bestT = t;
					bestS = sampled.distances[i - 1] + t * (sampled.distances[i] - sampled.distances[i - 1]);
				}
			}
			prev = cur;
		}
		if (!Number.isFinite(bestDistSq)) return;

		if (allowExtrapolate && !sampled.closed) {
			if (bestSeg === 0 && bestT <= 1e-4) {
				const p0 = shifted(sampled.points[0]);
				const startScreen = project3D(p0, rect.width, rect.height);
				const dir = screenDirectionAt(p0, sampled.tangents[0], rect.width, rect.height);
				if (startScreen && dir && dir.pxPerUnit > 1e-5) {
					const projPx = (px - startScreen.x) * dir.dx + (py - startScreen.y) * dir.dy;
					if (projPx < 0) return projPx / dir.pxPerUnit;
				}
			}
			if (bestSeg === n - 2 && bestT >= 1 - 1e-4) {
				const last = n - 1;
				const pe = shifted(sampled.points[last]);
				const endScreen = project3D(pe, rect.width, rect.height);
				const dir = screenDirectionAt(pe, sampled.tangents[last], rect.width, rect.height);
				if (endScreen && dir && dir.pxPerUnit > 1e-5) {
					const projPx = (px - endScreen.x) * dir.dx + (py - endScreen.y) * dir.dy;
					if (projPx > 0) return sampled.length + projPx / dir.pxPerUnit;
				}
			}
		}
		return bestS;
	}

	function placePill(label: string, anchorX: number, anchorY: number, width: number, height: number): void {
		pillText.textContent = label;
		const pillW = Math.max(46, label.length * 7.2 + 14);
		const pillH = 22;
		const px = clamp(anchorX, pillW / 2 + 6, width - pillW / 2 - 6);
		const py = clamp(anchorY - 24, pillH / 2 + 6, height - pillH / 2 - 6);
		pillBg.setAttribute('x', (px - pillW / 2).toFixed(1));
		pillBg.setAttribute('y', (py - pillH / 2).toFixed(1));
		pillBg.setAttribute('width', pillW.toFixed(1));
		pillBg.setAttribute('height', String(pillH));
		pillText.setAttribute('x', px.toFixed(1));
		pillText.setAttribute('y', py.toFixed(1));
		pillGroup.style.display = '';
	}

	function sync(): void {
		if (!state || state.sampled.points.length < 2 || state.sampled.length <= 1e-9) {
			svg.style.display = 'none';
			return;
		}
		const width = host.clientWidth;
		const height = host.clientHeight;
		if (!width || !height) {
			svg.style.display = 'none';
			return;
		}
		getCamera().updateMatrixWorld();

		const { sampled, startDistance: s0, spacing, anchor, copyRange } = state;
		const startFrame = evaluateSampledPath(sampled, s0);
		const ox = anchor ? anchor[0] - startFrame.point[0] : 0;
		const oy = anchor ? anchor[1] - startFrame.point[1] : 0;
		const oz = anchor ? anchor[2] - startFrame.point[2] : 0;

		// Semi-transparent dashed cloning guide from object center for open paths.
		if (!sampled.closed && anchor) {
			const minS = Math.min(0, copyRange?.[0] ?? s0);
			const maxS = Math.max(sampled.length, copyRange?.[1] ?? s0);
			const shifted: Point3[] = [];
			if (minS < -1e-4) {
				const p = evaluateSampledPath(sampled, minS).point;
				shifted.push([p[0] + ox, p[1] + oy, p[2] + oz]);
			}
			for (const p of sampled.points) {
				shifted.push([p[0] + ox, p[1] + oy, p[2] + oz]);
			}
			if (maxS > sampled.length + 1e-4) {
				const p = evaluateSampledPath(sampled, maxS).point;
				shifted.push([p[0] + ox, p[1] + oy, p[2] + oz]);
			}
			const parts: string[] = [];
			for (const pt of shifted) {
				const scr = project3D(pt, width, height);
				if (!scr) continue;
				parts.push(`${parts.length ? 'L' : 'M'}${scr.x.toFixed(1)},${scr.y.toFixed(1)}`);
			}
			guidePath.setAttribute('d', parts.join(' '));
			guidePath.style.display = parts.length >= 2 ? '' : 'none';
			const centerScr = project3D(anchor, width, height);
			if (centerScr) {
				guideCenterDot.setAttribute('cx', centerScr.x.toFixed(1));
				guideCenterDot.setAttribute('cy', centerScr.y.toFixed(1));
				guideCenterDot.style.display = '';
			} else {
				guideCenterDot.style.display = 'none';
			}
		} else {
			guidePath.style.display = 'none';
			guideCenterDot.style.display = 'none';
		}

		const startActive = Boolean(startDrag) || hovered;
		if (startActive && anchor) {
			const closestS = closestArcLengthOnPath(sampled, anchor);
			const closestScr = project3D(evaluateSampledPath(sampled, closestS).point, width, height);
			if (closestScr) {
				closestMarker.setAttribute('cx', closestScr.x.toFixed(1));
				closestMarker.setAttribute('cy', closestScr.y.toFixed(1));
				closestMarker.style.display = '';
			} else {
				closestMarker.style.display = 'none';
			}
		} else {
			closestMarker.style.display = 'none';
		}

		const startScreen = project3D(startFrame.point, width, height);
		if (startScreen) {
			startHit.style.display = startRing.style.display = startDot.style.display = '';
			startHit.setAttribute('cx', startScreen.x.toFixed(1));
			startHit.setAttribute('cy', startScreen.y.toFixed(1));
			startRing.setAttribute('cx', startScreen.x.toFixed(1));
			startRing.setAttribute('cy', startScreen.y.toFixed(1));
			startRing.setAttribute('r', startActive ? '10' : '8');
			startRing.style.stroke = startDrag?.snapped ? 'var(--cad-blue, #4b8cf5)' : '#f59e0b';
			startDot.setAttribute('cx', startScreen.x.toFixed(1));
			startDot.setAttribute('cy', startScreen.y.toFixed(1));
			startDot.setAttribute('r', startActive ? '6.5' : '5.5');
			startDot.style.fill = startDrag?.snapped ? 'var(--cad-blue, #4b8cf5)' : '#f59e0b';
		} else {
			startHit.style.display = startRing.style.display = startDot.style.display = 'none';
		}

		if (spacingDrag) {
			const f1 = evaluateSampledPath(sampled, s0 + spacing);
			const arrowPt: Point3 = [f1.point[0] + ox, f1.point[1] + oy, f1.point[2] + oz];
			const arrowScr = project3D(arrowPt, width, height);
			if (arrowScr) placePill(`${formatNumber(spacing, 1)} mm`, arrowScr.x, arrowScr.y, width, height);
			else pillGroup.style.display = 'none';
		} else if (startActive && startScreen) {
			const label = state.startType === 'fraction'
				? `Start ${formatNumber(clamp(s0 / sampled.length, 0, 1), 3)}`
				: `Start ${formatNumber(s0, 1)} mm`;
			placePill(label, startScreen.x, startScreen.y, width, height);
		} else {
			pillGroup.style.display = 'none';
		}

		svg.style.display = '';
	}

	function setState(next?: PathPatternGizmoState): void {
		state = next;
		if (!next) {
			hovered = false;
			if (startDrag || spacingDrag) {
				controls.enabled = true;
				startDrag = undefined;
				spacingDrag = undefined;
			}
		}
		sync();
	}

	function beginSpacingDrag(event: PointerEvent): boolean {
		if (!state || state.sampled.points.length < 2 || state.sampled.length <= 1e-9) return false;
		const { sampled, startDistance: s0, spacing, anchor } = state;
		const startFrame = evaluateSampledPath(sampled, s0);
		const offset: Point3 = anchor
			? [anchor[0] - startFrame.point[0], anchor[1] - startFrame.point[1], anchor[2] - startFrame.point[2]]
			: [0, 0, 0];
		const currentS = s0 + spacing;
		const hitS = projectPointerToPath(event.clientX, event.clientY, offset, true);
		let grabOffsetS = 0;
		if (hitS !== undefined) {
			let diff = currentS - hitS;
			if (sampled.closed && sampled.length > 1e-9) {
				diff = ((diff + sampled.length * 0.5) % sampled.length + sampled.length) % sampled.length - sampled.length * 0.5;
			}
			grabOffsetS = diff;
		}
		controls.enabled = false;
		spacingDrag = {
			pointerId: event.pointerId,
			offset,
			grabOffsetS,
			lastS: currentS,
			lastCommitted: spacing,
		};
		sync();
		return true;
	}

	function moveSpacingDrag(event: PointerEvent): boolean {
		if (!spacingDrag || !state || event.pointerId !== spacingDrag.pointerId) return false;
		const { sampled, startDistance: s0 } = state;
		const rawS = projectPointerToPath(event.clientX, event.clientY, spacingDrag.offset, true);
		if (rawS === undefined) return true;
		let s = rawS + spacingDrag.grabOffsetS;
		if (sampled.closed && sampled.length > 1e-9) {
			while (s - spacingDrag.lastS > sampled.length * 0.5) s -= sampled.length;
			while (s - spacingDrag.lastS < -sampled.length * 0.5) s += sampled.length;
		}
		spacingDrag.lastS = s;
		let nextSpacing = roundStep(s - s0, event.shiftKey ? 0.1 : 0.5);
		if (Math.abs(nextSpacing) < 0.1) nextSpacing = nextSpacing < 0 ? -0.5 : 0.5;
		if (Math.abs(nextSpacing - spacingDrag.lastCommitted) > 1e-6) {
			spacingDrag.lastCommitted = nextSpacing;
			onSpacingChange(nextSpacing, false);
		}
		sync();
		return true;
	}

	function endSpacingDrag(event: PointerEvent): boolean {
		if (!spacingDrag || event.pointerId !== spacingDrag.pointerId) return false;
		const finished = spacingDrag;
		spacingDrag = undefined;
		controls.enabled = true;
		onSpacingChange(finished.lastCommitted, true);
		sync();
		return true;
	}

	startHit.addEventListener('pointerenter', () => { hovered = true; sync(); });
	startHit.addEventListener('pointerleave', () => { hovered = false; sync(); });
	startHit.addEventListener('pointerdown', event => {
		if (!state || event.button !== 0) return;
		event.preventDefault();
		event.stopPropagation();
		startHit.setPointerCapture(event.pointerId);
		controls.enabled = false;
		const initialVal = state.startType === 'fraction'
			? clamp(state.startDistance / Math.max(1e-9, state.sampled.length), 0, 1)
			: state.startDistance;
		startDrag = { pointerId: event.pointerId, lastCommitted: initialVal, snapped: false };
		sync();
	});
	startHit.addEventListener('pointermove', event => {
		if (!startDrag || !state || event.pointerId !== startDrag.pointerId) return;
		event.preventDefault();
		event.stopPropagation();
		const hitS = projectPointerToPath(event.clientX, event.clientY, [0, 0, 0], false);
		if (hitS === undefined) return;
		const { sampled, anchor } = state;
		const clampedS = clamp(hitS, 0, sampled.length);
		const closestS = anchor ? closestArcLengthOnPath(sampled, anchor) : undefined;
		let nextVal: number;
		let snapped = false;
		if (state.startType === 'fraction') {
			let frac = clamp(clampedS / Math.max(1e-9, sampled.length), 0, 1);
			if (!event.shiftKey) {
				const closestFrac = closestS !== undefined
					? clamp(closestS / Math.max(1e-9, sampled.length), 0, 1)
					: undefined;
				if (closestFrac !== undefined && Math.abs(frac - closestFrac) < 0.02) {
					frac = roundStep(closestFrac, 0.001);
					snapped = true;
				} else if (frac < 0.015) {
					frac = 0;
					snapped = true;
				} else if (1 - frac < 0.015) {
					frac = 1;
					snapped = true;
				} else {
					frac = roundStep(frac, 0.005);
				}
			} else {
				frac = roundStep(frac, 0.001);
			}
			nextVal = clamp(frac, 0, 1);
		} else {
			let dist = clampedS;
			if (!event.shiftKey) {
				const snapTol = Math.max(1, sampled.length * 0.02);
				if (closestS !== undefined && Math.abs(dist - closestS) < snapTol) {
					dist = roundStep(closestS, 0.01);
					snapped = true;
				} else if (dist < sampled.length * 0.015) {
					dist = 0;
					snapped = true;
				} else if (sampled.length - dist < sampled.length * 0.015) {
					dist = roundStep(sampled.length, 0.01);
					snapped = true;
				} else {
					dist = roundStep(dist, 0.5);
				}
			} else {
				dist = roundStep(dist, 0.1);
			}
			nextVal = dist;
		}
		startDrag.snapped = snapped;
		if (Math.abs(nextVal - startDrag.lastCommitted) > 1e-6) {
			startDrag.lastCommitted = nextVal;
			onStartChange(nextVal, false);
		}
		sync();
	});
	const endStartDrag = (event: PointerEvent) => {
		if (!startDrag || event.pointerId !== startDrag.pointerId) return;
		event.preventDefault();
		event.stopPropagation();
		const finished = startDrag;
		startDrag = undefined;
		controls.enabled = true;
		if (startHit.hasPointerCapture(event.pointerId)) startHit.releasePointerCapture(event.pointerId);
		onStartChange(finished.lastCommitted, true);
		sync();
	};
	startHit.addEventListener('pointerup', endStartDrag);
	startHit.addEventListener('pointercancel', endStartDrag);

	return {
		setState,
		sync,
		hasState: () => Boolean(state),
		beginSpacingDrag,
		moveSpacingDrag,
		endSpacingDrag,
		isSpacingDragging: () => Boolean(spacingDrag),
		isDragging: () => Boolean(startDrag || spacingDrag),
		dispose: () => {
			if (startDrag || spacingDrag) controls.enabled = true;
			svg.remove();
		},
	};
}
