import { Vector2, Vector3 } from 'three';
import type { Point3 } from './modelProtocol';

export interface HoleDistancePreview {
	from: Point3;
	to: Point3;
	label: string;
}

const svgNamespace = 'http://www.w3.org/2000/svg';

export function createHoleGizmo(
	overlay: SVGSVGElement,
	project: (points: readonly [Point3, Point3]) => readonly [Vector2, Vector2, ...number[]] | undefined,
	paintAxis: (line: SVGLineElement, points: readonly [Point3, Point3]) => void,
) {
	const group = document.createElementNS(svgNamespace, 'g');
	group.classList.add('mircad-hole-gizmo');
	overlay.append(group);
	const axes: SVGLineElement[] = [];
	const dimensions: { group: SVGGElement; path: SVGPathElement; text: SVGTextElement }[] = [];

	function render(centers: readonly Point3[], direction: Point3 | undefined, length: number, distances: readonly HoleDistancePreview[]): void {
		const count = direction ? centers.length : 0;
		while (axes.length > count) axes.pop()!.remove();
		while (axes.length < count) {
			const line = document.createElementNS(svgNamespace, 'line');
			line.classList.add('mircad-move-vector', 'mircad-hole-axis');
			axes.push(line);
			group.prepend(line);
		}
		if (direction) {
			const axis = new Vector3(...direction);
			axes.forEach((line, i) => {
				const center = new Vector3(...centers[i]);
				paintAxis(line, [center.clone().addScaledVector(axis, -0.28 * length).toArray(), center.addScaledVector(axis, length).toArray()]);
			});
		}

		while (dimensions.length > distances.length) dimensions.pop()!.group.remove();
		for (const [index, { from, to, label }] of distances.entries()) {
			let entry = dimensions[index];
			if (!entry) {
				const dimension = document.createElementNS(svgNamespace, 'g');
				const path = document.createElementNS(svgNamespace, 'path');
				const text = document.createElementNS(svgNamespace, 'text');
				dimension.classList.add('mircad-hole-distance');
				dimension.append(path, text);
				group.append(dimension);
				entry = { group: dimension, path, text };
				dimensions.push(entry);
			}
			const screen = project([from, to]);
			entry.group.style.display = screen ? '' : 'none';
			if (!screen) continue;
			const [a, b] = screen;
			const delta = b.clone().sub(a);
			const span = delta.length();
			const tangent = span > 1 ? delta.multiplyScalar(1 / span) : new Vector2(1, 0);
			const normal = new Vector2(-tangent.y, tangent.x);
			const point = (p: Vector2, along = 0, across = 0) => `${p.x + along * tangent.x + across * normal.x} ${p.y + along * tangent.y + across * normal.y}`;
			const arrow = Math.min(6, span / 3);
			entry.path.setAttribute('d', span < 1 ? '' : [
				`M${point(a)}L${point(b)}`,
				`M${point(a, 0, -4)}L${point(a, 0, 4)}M${point(b, 0, -4)}L${point(b, 0, 4)}`,
				`M${point(a, arrow, -2.5)}L${point(a)}L${point(a, arrow, 2.5)}`,
				`M${point(b, -arrow, -2.5)}L${point(b)}L${point(b, -arrow, 2.5)}`,
			].join(''));
			const offset = normal.y > 0 ? -11 : 11;
			const position = a.clone().lerp(b, 0.5).addScaledVector(normal, offset);
			entry.text.setAttribute('x', String(position.x));
			entry.text.setAttribute('y', String(position.y));
			entry.text.textContent = label;
		}
	}
	return { render };
}
