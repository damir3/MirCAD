import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import type { DatumAxis, GlobalAxis, Operation } from './modelProtocol';

export type ColorValue = string | ((theme: Theme) => string);

export interface ThemedValue<T> {
	light: T;
	dark: T;
}

export type ThemedColor = ColorValue | ThemedValue<ColorValue>;
export type ThemedNumber = number | ThemedValue<number>;

function isThemedValue<T>(value: unknown): value is ThemedValue<T> {
	return typeof value === 'object' && value !== null && 'light' in value && 'dark' in value;
}

export function resolveColor(spec: ThemedColor, theme: Theme): string {
	const chosen = isThemedValue<ColorValue>(spec)
		? (theme.colorScheme === 'dark' ? spec.dark : spec.light)
		: spec;
	return typeof chosen === 'function' ? chosen(theme) : chosen;
}

export function resolveNumber(spec: ThemedNumber, theme: Theme): number {
	return isThemedValue<number>(spec)
		? (theme.colorScheme === 'dark' ? spec.dark : spec.light)
		: spec;
}

const OPERATION_COLORS = {
	default: (t: Theme) => t.canvas.primary,
	join: (t: Theme) => t.ui['cad-green'],
	cut: (t: Theme) => t.ui['cad-red'],
	cutSoft: (t: Theme) => t.ui['cad-red-soft'],
	intersect: { light: '#e5b312', dark: '#ffd52e' },
	intersectSoft: (t: Theme) => t.ui['cad-amber-soft'],
} as const satisfies Record<string, ThemedColor>;

/**
 * Centralized UI layout metrics shared across MirCAD controls.
 */
export const UI_STYLES = {
	inspector: {
		controlHeightPx: 28,
	},
} as const;

/**
 * Centralized 3D rendering colors, opacities, and styles for MirCAD.
 *
 * Any color field accepts:
 *  - a fixed color string (`'#ff8533'`),
 *  - a light/dark pair (`{ light: '#...', dark: '#...' }`),
 *  - a function of the active theme (`(theme) => theme.canvas.primary`).
 */
export const VIEWPORT_STYLES = {
	operations: OPERATION_COLORS,

	fallbackLights: {
		directional: {
			color: '#ffffff',
			intensity: 3.2,
			position: [-35, -80, 115] as const,
		},
		hemisphere: {
			skyColor: '#f4f9ff',
			groundColor: '#8296aa',
			intensity: 2.15,
		},
	},
	solidMaterial: {
		ior: 1.5,
		specularIntensity: 1,
		roughness: 0.25,
		metalness: 0.5,
	},
	gtao: {
		intensity: 1,
		radiusScale: 0.44,
		minWorldRadius: 1,
		maxWorldRadius: 1000,
		minScreenRadiusCssPx: 1.5,
		maxScreenRadiusCssPx: 192,
		power: 1.6,
		maxPixels: 2_400_000,
	},

	body: {
		surface: {
			color: { light: '#aeaeae', dark: '#7a7a7a' },
		},
		edges: {
			color: { light: '#294966', dark: '#a5c6df' },
			opacity: 0.7,
			thresholdAngle: 24,
		},
		/** A surface body: a sheet with no material inside, seen from both sides. */
		sheet: {
			back: {
				color: { light: '#c98b3c', dark: '#a8712c' },
				/** How much of it covers the body's own colour. */
				amount: 0.75,
			},
			openEdges: {
				color: { light: '#d9480f', dark: '#ff922b' },
				linewidth: 2,
			},
		},
		/** The bend lines of a flat pattern; `dash` is that of the bends down, in mm. */
		flat: {
			up: { light: '#1d4ed8', dark: '#74a9ff' },
			down: { light: '#c92a2a', dark: '#ff8787' },
			dash: [3, 1.5],
			linewidth: 2,
			hoverLinewidth: 3.5,
			/** The parts of a sheet being laid out, and its sides. */
			outline: { light: '#1f2937', dark: '#e2e8f0' },
			sheet: { light: '#64748b', dark: '#94a3b8' },
		},
		/** A hovered or selected body, in Model and in Assembly, whatever its material. */
		highlight: {
			color: '#0ea5e9',
			emissiveIntensity: 0.38,
			/** Wide lines along the body's edges. */
			outlineColor: (t: Theme) => t.canvas.primary,
			outlineWidth: 2,
		},
	},

	analysis: {
		/** From the most hollow to the most bulging; the legend in the panel has the same. */
		curvatureColors: ['#2166ac', '#67a9cf', '#f7f7f7', '#ef8a62', '#b2182b'],
		/** The seams by how smooth they are, unlike open edges; the list in the panel has the same. */
		seamColors: { gap: '#d81b60', g0: '#dfae00', g1: '#1e88e5', g2: '#2e9e4f' },
		seamWidth: 3,
		focusedSeamWidth: 6,
		spotColor: '#ffffff',
		spotSize: 9,
	},

	comparison: {
		/** Too much material, right at the tolerance and at the end of the range; the legend has the same. */
		below: ['#a6d3f5', '#2446b8'],
		within: '#58b368',
		above: ['#fbe26a', '#c4201d'],
		spotSize: 9,
	},
	/** A mesh from an STL or 3MF file, which geometry is built after. */
	reference: {
		color: { light: '#c98a5e', dark: '#b9835f' },
		edges: { color: { light: '#6d3a18', dark: '#efc3a0' }, opacity: 0.85 },
		/** Where the plane of the open sketch cuts a mesh. */
		section: { color: { light: '#d6336c', dark: '#ff7aa8' }, linewidth: 2.4 },
	},

	faces: {
		color: (t: Theme) => t.canvas.regionHoverFill,
		hover: {
			opacity: 0.5,
		},
		selected: {
			opacity: 0.75,
		},
		neutral: {
			color: { light: '#8953c4', dark: '#b78af4' },
			outline: { light: '#59328b', dark: '#dec4ff' },
			faceOpacity: 0.72,
			planeOpacity: 0.26,
		},
		outline: {
			color: (t: Theme) => t.canvas.primary,
			linewidth: 1,
			opacity: 1,
		},
	},

	/** Hovered and selected edges: a colour line down the middle of an outline one, to show on any face. */
	edges: {
		outline: {
			color: { light: '#000000', dark: '#ffffff' },
			/** Of the outline showing along both sides together, out of the whole `linewidth`. */
			widthPx: 1,
		},
		hover: {
			color: '#38bdf8',
			opacity: 1,
			/** The whole width, the outline included. */
			linewidth: 3,
			depthTest: false,
			alphaToCoverage: false,
		},
		selected: {
			color: '#0ea5e9',
			opacity: 1,
			/** Opacity of selected edges while Fillet or Chamfer tools are active. */
			edgeToolOpacity: 0.4,
			/** The whole width, the outline included. */
			linewidth: 3.5,
			depthTest: false,
			alphaToCoverage: false,
		},
	},

	profiles: {
		idle: {
			color: { light: '#38bdf8', dark: '#38bdf8' },
			opacity: 0.22,
		},
		hover: {
			color: { light: '#ff996d', dark: '#ffab86' },
			opacity: 0.50,
		},
		selected: {
			color: { light: '#ff7639', dark: '#ff854f' },
			opacity: 0.64,
		},
		outline: {
			color: { light: '#812c16', dark: '#ffd0aa' },
			linewidth: 2.5,
			opacity: 1,
		},
	},

	sketches: {
		color: { light: '#5b9bd5', dark: '#5a9bc4' },
		highlightedColor: { light: '#2c74b3', dark: '#8cc8eb' },
		lines: {
			linewidth: 2,
			highlightedLinewidth: 2,
			opacity: 0.85,
			highlightedOpacity: 1,
		},
		construction: {
			linewidth: 1.5,
			highlightedLinewidth: 2,
			opacity: 0.65,
			highlightedOpacity: 0.9,
			dashSize: 1.6,
			gapSize: 0.8,
		},
		points: {
			size: 10,
			highlightedSize: 12,
			opacity: 1,
			strokeColor: (t: Theme) => t.ui['bg-surface'],
		},
	},

	originPlanes: {
		sizePx: 140,
		renderOrder: 20,
		inactiveOpacityScale: 0.4,
		altOpacityScale: 0.2,
		colors: {
			XY: { light: '#1655d8', dark: '#79aaff' },
			XZ: { light: '#00804e', dark: '#51e4a2' },
			YZ: { light: '#ce400d', dark: '#ff895c' },
		} satisfies Record<DatumAxis, ThemedColor>,
		fillOpacity: {
			idle: { light: 0.26, dark: 0.30 },
			hover: { light: 0.48, dark: 0.54 },
			selected: { light: 0.64, dark: 0.70 },
		},
		outlineWidth: { idle: 1.6, hover: 2.4 },
		outlineOpacity: {
			idle: 0.95,
			hover: 1,
		},
		label: {
			opacity: {
				idle: 1,
				hover: 1,
			},
			haloColor: (t: Theme) => t.canvas.background,
			haloWidth: 10,
			font: '700 44px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
		},
	},

	originAxes: {
		sizePx: 200,
		renderOrder: 22,
		colors: {
			X: (t: Theme) => t.ui['cad-red'],
			Y: (t: Theme) => t.ui['cad-green'],
			Z: (t: Theme) => t.ui['cad-blue'],
		} satisfies Record<GlobalAxis, ThemedColor>,
		linewidth: {
			idle: 2.5,
			hover: 4,
			selected: 4.5,
		},
		opacity: {
			idle: 0.82,
			hover: 1,
			selected: 1,
		},
		label: {
			opacity: {
				idle: 0.88,
				hover: 1,
				selected: 1,
			},
		},
	},

	sectionPlane: {
		fill: { light: '#f59e0b', dark: '#fbbf24' },
		border: { light: '#d97706', dark: '#fcd34d' },
		selectedFill: { light: '#ea580c', dark: '#fb923c' },
		selectedBorder: { light: '#c2410c', dark: '#fdba74' },
		fillOpacity: { light: 0.11, dark: 0.14 },
		selectedFillOpacity: { light: 0.18, dark: 0.22 },
		borderOpacity: 0.85,
		selectedBorderOpacity: 1,
	},

	sectionHatch: {
		color: { light: '#000000', dark: '#ffffff' },
		lineWidthPx: 0.5,
		gapPx: 5,
		perimeterColor: { light: '#000000', dark: '#ffffff' },
		perimeterWidthPx: 1,
	},

	renderOrder: {
		faceOverlay: 1,
		bodyEdges: 2,
		profileIdle: 2,
		openEdges: 3,
		bodyOutline: 3,
		faceOutline: 3,
		profileHighlighted: 4,
		revolveFallbackPreview: 4,
		profileOutline: 5,
		previewFill: 6,
		previewEdges: 7,
		/** A mesh is seen through: what is behind it is drawn first. */
		referenceDepth: 7.1,
		referenceFill: 7.2,
		referenceRegion: 7.3,
		referenceEdges: 7.4,
		referenceSection: 7.5,
		sketchPrimitives: 9,
		sketchPrimitivesSelected: 10,
		/** The outlines of hovered and selected edges, under the colour of both. */
		edgeOutlines: 11,
		selectedEdges: 12,
		hoverEdges: 13,
		pathSnaps: 14,
		gizmoPlane: 78,
		gizmoOutline: 79,
		gizmoShaft: 81,
		gizmoCone: 82,
		gizmoAnchorOutline: 83,
		gizmoAnchor: 84,
	},

	previews: {
		extrude: {
			color: OPERATION_COLORS.default,
			edgeOpacity: 0.9,
			edgeThresholdAngle: 24,
		},
		revolve: {
			color: OPERATION_COLORS.default,
			edgeOpacity: 0.9,
			edgeThresholdAngle: 24,
		},
		loft: {
			color: OPERATION_COLORS.default,
			edgeOpacity: 0.9,
		},
		sweep: {
			color: OPERATION_COLORS.default,
			edgeOpacity: 0.9,
		},
		unfold: {
			color: OPERATION_COLORS.default,
			opacity: 0.35,
			edgeOpacity: 0.9,
		},
		/** Suppressed cells of a Cell Grid preview: neutral, so they read as left uncut. */
		cellGridSuppressed: { light: '#f8fafc', dark: '#1e293b' },
		splitSeam: {
			color: { light: '#dc2626', dark: '#f87171' },
			linewidth: 3,
			opacity: 0.95,
		},
		trimmedPiece: {
			opacity: 0.22,
			hoverOpacity: 0.45,
		},
		/** Cells of a Boundary Fill: those to choose from, and the chosen ones in the color of the operation. */
		fillCell: {
			opacity: 0.16,
			hoverOpacity: 0.34,
			chosenOpacity: 0.62,
			chosenHoverOpacity: 0.8,
		},
		patternPending: {
			color: (t: Theme) => t.ui['cad-blue'],
			opacity: 0.35,
		},
		edgeTool: {
			/** Boundary edge style for active Fillet and Chamfer previews. */
			edgeColor: { light: '#000000', dark: '#ffffff' },
			edgeLinewidth: 1,
			edgeOpacity: 1,
		},
	},

	gizmos: {
		arrow: {
			color: OPERATION_COLORS.default,
			cutColor: OPERATION_COLORS.cut,
			intersectColor: OPERATION_COLORS.intersect,
			/** How much lighter a hovered or dragged arrow gets, of the same hue. */
			activeLightness: 0.12,
			outlineColor: { light: '#000000', dark: '#ffffff' },
			outlineWidthPx: 1,
			opacity: 0.95,
			/** Arrow length in pixels for 3D gizmo arrows. */
			lengthPx: 44,
			/** Short arrow length in pixels for Chamfer and Fillet gizmos. */
			shortLengthPx: 32,
			anchorRadiusPx: 3.5,
			shaftRadiusPx: 1.7,
			activeShaftRadiusPx: 2.4,
			coneRadiusPx: 6.5,
			coneLengthPx: 18,
		},
		/** The dial that every tool turns an angle with. */
		arc: {
			radiusPx: 100,
			handleRadiusPx: 7,
			activeHandleRadiusPx: 8,
			/** The soft disc round a handle that is hovered or dragged. */
			glowRadiusPx: 15,
			centerDotRadiusPx: 3,
			/** The light band inside the ring, under the ticks. */
			bandWidthPx: 15,
			/** Ticks stand inside the ring, this far from it. */
			tickGapPx: 4,
			/** Each 15°, 45° and 90°. */
			tickLengthPx: { minor: 4, medium: 5.5, major: 7 },
		},
		transform: {
			arrowTipDistancePx: 92,
			planeSquareSizePx: 32,
			planeSquareOffsetPx: 8,
			/** A ring whose handle can stand over an arrow, so its radius clears the arrow tips. */
			rotateOuterRadiusPx: 124,
			stemOpacity: 0.55,
			planeIdleOpacity: 0.24,
			planeActiveOpacity: 0.52,
			planeOutlineIdleOpacity: 0.78,
			planeOutlineActiveOpacity: 1,
			axes: {
				x: (t: Theme) => t.ui['cad-red'],
				y: (t: Theme) => t.ui['cad-green'],
				z: (t: Theme) => t.ui['cad-blue'],
			},
		},
		axisOverlay: {
			stroke: '#f4a428',
			strokeWidth: 2.5,
			dashArray: '12 4 2 4',
		},
		svg: {
			accentColor: (t: Theme) => t.ui['cad-blue'],
			cutColor: OPERATION_COLORS.cut,
			intersectColor: OPERATION_COLORS.intersect,
			/** Around lines, so that they show on a body of any color. */
			haloColor: (t: Theme) => t.ui['bg-surface'],
			trackColor: (t: Theme) => t.ui['text-secondary'],
			tickMajorColor: (t: Theme) => t.ui['text-primary'],
			handleFill: (t: Theme) => t.ui['bg-surface'],
			pillFill: (t: Theme) => t.ui['bg-surface'],
			pillFillOpacity: 0.92,
			pillStroke: (t: Theme) => t.ui['border-strong'],
			pillStrokeWidth: 1,
			pillTextColor: (t: Theme) => t.ui['text-primary'],
			pillFontSizePx: 11,
		},
	},
} as const;

export function operationColor(
	operation: Operation | undefined,
	fallback: ThemedColor = VIEWPORT_STYLES.operations.default,
): ThemedColor {
	if (operation === 'cut') return VIEWPORT_STYLES.operations.cut;
	if (operation === 'intersect') return VIEWPORT_STYLES.operations.intersect;
	return fallback;
}

export function applyUiCssStyles(root: HTMLElement): void {
	root.style.setProperty('--inspector-control-height', `${UI_STYLES.inspector.controlHeightPx}px`);
}

export function applyViewportCssStyles(host: HTMLElement, theme: Theme): void {
	const { axisOverlay, svg } = VIEWPORT_STYLES.gizmos;
	const { operations } = VIEWPORT_STYLES;
	const vars: Record<string, string> = {
		'--gizmo-axis-stroke': resolveColor(axisOverlay.stroke, theme),
		'--gizmo-axis-width': String(axisOverlay.strokeWidth),
		'--gizmo-axis-dash': axisOverlay.dashArray,
		'--gizmo-accent': resolveColor(svg.accentColor, theme),
		'--gizmo-cut': resolveColor(svg.cutColor, theme),
		'--gizmo-intersect': resolveColor(svg.intersectColor, theme),
		'--gizmo-halo': resolveColor(svg.haloColor, theme),
		'--gizmo-track': resolveColor(svg.trackColor, theme),
		'--gizmo-tick-major': resolveColor(svg.tickMajorColor, theme),
		'--gizmo-handle-fill': resolveColor(svg.handleFill, theme),
		'--gizmo-pill-fill': resolveColor(svg.pillFill, theme),
		'--gizmo-pill-fill-opacity': String(svg.pillFillOpacity),
		'--gizmo-pill-stroke': resolveColor(svg.pillStroke, theme),
		'--gizmo-pill-stroke-width': String(svg.pillStrokeWidth),
		'--gizmo-pill-text': resolveColor(svg.pillTextColor, theme),
		'--gizmo-pill-font-size': `${svg.pillFontSizePx}px`,
	};
	for (const [key, value] of Object.entries(vars)) {
		host.style.setProperty(key, value);
	}
	const root = host.ownerDocument?.documentElement;
	if (root) {
		applyUiCssStyles(root);
		root.style.setProperty('--op-join', resolveColor(operations.join, theme));
		root.style.setProperty('--op-cut', resolveColor(operations.cut, theme));
		root.style.setProperty('--op-intersect', resolveColor(operations.intersect, theme));
	}
}
