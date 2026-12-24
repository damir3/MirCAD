import { Vector3, type Scene } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createArrowGizmo, type ArrowControl, type ArrowHandle } from './arrowGizmo';
import type { ViewportCamera } from './camera';
import { edgeBisector, halfWedge, MIN_EDGE_DISTANCE } from './chamferGizmo';
import { svgEl } from './gizmoSvg';
import type { ChamferFrame, FilletParameters } from './modelProtocol';

export interface FilletGizmoState {
	frame: ChamferFrame;
	parameters: FilletParameters;
}

/** How far the middle of a fillet is from the edge, for each millimeter of its radius. */
function radiusScale(wedge: number): number {
	return Math.max(0, 1 / Math.sin(halfWedge(wedge)) - 1);
}

/** The same for each millimeter of its chord. */
function chordScale(wedge: number): number {
	return radiusScale(wedge) / (2 * Math.cos(halfWedge(wedge)));
}

const size = (value: number) => Number.isFinite(value) && value > 0 ? value : 0;

function filletArrows({ frame, parameters }: FilletGizmoState): ArrowHandle[] {
	const common = { origin: new Vector3(...frame.origin), direction: edgeBisector(frame), anchor: 'tip', min: MIN_EDGE_DISTANCE, step: 0.5 } as const;
	switch (parameters.type) {
		case 'constant':
			return [{ ...common, value: size(parameters.radius), scale: radiusScale(frame.wedge), label: 'R' }];
		case 'chord':
			return [{ ...common, value: size(parameters.length), scale: chordScale(frame.wedge) }];
		case 'asymmetric': {
			const directions = [frame.dir1, frame.dir2].map(direction => new Vector3(...direction).normalize());
			if (parameters.flip) directions.reverse();
			return [parameters.offset1, parameters.offset2].map((offset, i) =>
				({ ...common, direction: directions[i], value: size(offset), label: `O${i + 1}` }));
		}
		case 'variable': {
			const radii = [size(parameters.startRadius), size(parameters.endRadius)];
			return [frame.startPoint, frame.endPoint].map((point, i) => ({
				...common, origin: new Vector3(...point), value: radii[i], scale: radiusScale(frame.wedge), label: `R${i + 1}`,
				// One end may go down to nothing, not both.
				min: radii[1 - i] ? 0 : MIN_EDGE_DISTANCE,
			}));
		}
	}
}

function withArrowValue(parameters: FilletParameters, index: number, value: number): FilletParameters {
	switch (parameters.type) {
		case 'constant': return { ...parameters, radius: value };
		case 'chord': return { ...parameters, length: value };
		case 'asymmetric': return { ...parameters, [index ? 'offset2' : 'offset1']: value };
		case 'variable': return { ...parameters, [index ? 'endRadius' : 'startRadius']: value };
	}
}

export function createFilletGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: {
		onChange: (parameters: FilletParameters, commit: boolean) => void;
		requestRender: () => void;
	},
): ArrowControl<number> & { setState: (next: FilletGizmoState | undefined) => void } {
	const svg = svgEl('svg', { class: 'mircad-arrow-gizmo', 'aria-hidden': 'true' });
	host.append(svg);
	let state: FilletGizmoState | undefined;
	const { update, pill: _pill, ...control } = createArrowGizmo(svg, host, scene, getCamera, controls, {
		onChange: (value, commit, index) => {
			if (!state) return;
			const parameters = withArrowValue(state.parameters, index, value);
			setState({ ...state, parameters });
			callbacks.onChange(parameters, commit);
		},
		requestRender: callbacks.requestRender,
	});

	function setState(next: FilletGizmoState | undefined): void {
		state = next;
		update(state ? filletArrows(state) : []);
	}

	return { ...control, setState };
}
