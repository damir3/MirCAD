import { MathUtils, Vector2, Vector3 } from 'three';
import type { ViewportCamera } from './camera';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PILL_HEIGHT = 22;

export function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}): SVGElementTagNameMap[K] {
	const el = document.createElementNS(SVG_NS, tag);
	for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
	return el;
}

/** Where a point is on screen, unless the camera's near or far plane cuts it off. */
export function projectPoint(camera: ViewportCamera, point: Vector3, width: number, height: number): Vector2 | undefined {
	const seen = point.clone().applyMatrix4(camera.matrixWorldInverse);
	if (-seen.z < camera.near || -seen.z > camera.far) return;
	seen.applyMatrix4(camera.projectionMatrix);
	return new Vector2((seen.x + 1) * width / 2, (1 - seen.y) * height / 2);
}

/** The part of a segment between the camera's near and far planes, on screen. */
export function projectSegment(camera: ViewportCamera, a: Vector3, b: Vector3, width: number, height: number): [Vector2, Vector2] | undefined {
	const { near, far } = camera;
	const from = a.clone().applyMatrix4(camera.matrixWorldInverse);
	const to = b.clone().applyMatrix4(camera.matrixWorldInverse);
	if (Math.max(-from.z, -to.z) < near || Math.min(-from.z, -to.z) > far) return;
	const clip = (end: Vector3, other: Vector3) => {
		const depth = MathUtils.clamp(-end.z, near, far);
		return depth === -end.z ? end.clone() : end.clone().lerp(other, (depth + end.z) / (end.z - other.z));
	};
	const toScreen = (point: Vector3) => {
		point.applyMatrix4(camera.projectionMatrix);
		return new Vector2((point.x + 1) * width / 2, (1 - point.y) * height / 2);
	};
	return [toScreen(clip(from, to)), toScreen(clip(to, from))];
}

export function pillSize(label: string): { w: number; h: number } {
	return { w: Math.max(38, label.length * 7.2 + 12), h: PILL_HEIGHT };
}

/** A value shown beside a gizmo. Where a popup has the same value in its fields, only an active one is seen. */
export function createGizmoPill() {
	const group = svgEl('g', { class: 'mircad-gizmo-pill' });
	const background = svgEl('rect', { rx: '5', ry: '5' });
	const text = svgEl('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
	group.append(background, text);
	group.style.display = 'none';
	let shown: { label: string; x: number; y: number; active: boolean } | undefined;

	/** `active` when its gizmo is hovered or dragged. */
	function show(label: string, x: number, y: number, active: boolean): void {
		const { w, h } = pillSize(label);
		text.textContent = label;
		background.setAttribute('x', (x - w / 2).toFixed(1));
		background.setAttribute('y', (y - h / 2).toFixed(1));
		background.setAttribute('width', w.toFixed(1));
		background.setAttribute('height', String(h));
		text.setAttribute('x', x.toFixed(1));
		text.setAttribute('y', y.toFixed(1));
		group.setAttribute('class', `mircad-gizmo-pill${active ? ' active' : ''}`);
		group.style.display = '';
		shown = { label, x, y, active };
	}

	return {
		group,
		show,
		hide(): void {
			group.style.display = 'none';
			shown = undefined;
		},
		place: () => shown,
		/** Moves this pill up or down off those of the others that it would cover. */
		keepOff(...others: { place: () => typeof shown }[]): void {
			const minY = PILL_HEIGHT + 4;
			let way: 1 | -1 | undefined;
			// Off one of them it may come to lie on the next, so it goes on the same way.
			for (let left = others.length; shown && left; left--) {
				const { x, y, label, active } = shown;
				const fixed = others.map(other => other.place()).find(other => other
					&& Math.abs(x - other.x) < (pillSize(label).w + pillSize(other.label).w) / 2 + 4 && Math.abs(y - other.y) < minY - 0.01);
				if (!fixed) return;
				way ??= y >= fixed.y ? 1 : -1;
				show(label, x, fixed.y + way * minY, active);
			}
		},
	};
}

export type GizmoPill = ReturnType<typeof createGizmoPill>;
