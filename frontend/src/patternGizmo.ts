import { Vector3 } from 'three';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import type { ViewportCamera } from './camera';
import type { Point3 } from './modelProtocol';
import { resolveColor, VIEWPORT_STYLES } from './styles';

const SVG_NS = 'http://www.w3.org/2000/svg';
const BOX_SIZE = 16;

export interface PatternCheckboxItem {
	copyIndex: number;
	position: Point3;
	suppressed: boolean;
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs?: Record<string, string>): SVGElementTagNameMap[K] {
	const el = document.createElementNS(SVG_NS, tag);
	if (attrs) {
		for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
	}
	return el;
}

export function createPatternGizmo(
	host: HTMLElement,
	getCamera: () => ViewportCamera,
	onToggle: (copyIndex: number) => void,
) {
	const svg = svgEl('svg', {
		class: 'mircad-pattern-overlay',
		'aria-hidden': 'true',
	});
	svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible;z-index:4;';
	host.appendChild(svg);

	let items: readonly PatternCheckboxItem[] = [];
	let nodes: {
		item: PatternCheckboxItem;
		group: SVGGElement;
		rect: SVGRectElement;
		check: SVGPathElement;
	}[] = [];
	let accentColor = '#2563eb';
	let surfaceColor = '#ffffff';
	let borderColor = '#64748b';
	const projected = new Vector3();

	function applyStyles(): void {
		for (const { item, rect, check } of nodes) {
			if (item.suppressed) {
				rect.setAttribute('fill', surfaceColor);
				rect.setAttribute('fill-opacity', '0.88');
				rect.setAttribute('stroke', borderColor);
				check.style.display = 'none';
			} else {
				rect.setAttribute('fill', accentColor);
				rect.setAttribute('fill-opacity', '0.95');
				rect.setAttribute('stroke', accentColor);
				check.style.display = '';
			}
		}
	}

	function rebuild(): void {
		svg.replaceChildren();
		nodes = items.map(item => {
			const group = svgEl('g');
			group.style.pointerEvents = 'auto';
			group.style.cursor = 'pointer';
			const half = BOX_SIZE / 2;
			const rect = svgEl('rect', {
				x: String(-half),
				y: String(-half),
				width: String(BOX_SIZE),
				height: String(BOX_SIZE),
				rx: '3.5',
				'stroke-width': '1.5',
			});
			const check = svgEl('path', {
				d: 'M -4 0.3 L -1.2 3.2 L 4.2 -3',
				fill: 'none',
				stroke: '#ffffff',
				'stroke-width': '2',
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			});
			group.append(rect, check);
			group.addEventListener('pointerdown', event => {
				event.stopPropagation();
				event.preventDefault();
			});
			group.addEventListener('click', event => {
				event.stopPropagation();
				event.preventDefault();
				onToggle(item.copyIndex);
			});
			svg.appendChild(group);
			return { item, group, rect, check };
		});
		applyStyles();
		sync();
	}

	function sync(): void {
		if (!nodes.length) return;
		const width = host.clientWidth;
		const height = host.clientHeight;
		if (!width || !height) return;
		const camera = getCamera();
		for (const { item, group } of nodes) {
			projected.set(...item.position).project(camera);
			if (projected.z < -1 || projected.z > 1) {
				group.style.display = 'none';
				continue;
			}
			const x = (projected.x * 0.5 + 0.5) * width;
			const y = (-projected.y * 0.5 + 0.5) * height;
			group.style.display = '';
			group.setAttribute('transform', `translate(${x.toFixed(1)}, ${(y - 14).toFixed(1)})`);
		}
	}

	function setItems(next: readonly PatternCheckboxItem[]): void {
		const same = next.length === items.length && next.every((entry, i) => {
			const prev = items[i];
			return prev.copyIndex === entry.copyIndex
				&& prev.suppressed === entry.suppressed
				&& prev.position[0] === entry.position[0]
				&& prev.position[1] === entry.position[1]
				&& prev.position[2] === entry.position[2];
		});
		if (same) return;
		items = next;
		rebuild();
	}

	function setTheme(theme: Theme): void {
		accentColor = resolveColor(VIEWPORT_STYLES.gizmos.arrow.color, theme);
		surfaceColor = theme.ui['bg-surface'] ?? '#ffffff';
		borderColor = theme.ui['text-muted'] ?? '#64748b';
		applyStyles();
	}

	return { setItems, sync, setTheme };
}
