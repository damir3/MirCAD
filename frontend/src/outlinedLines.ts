import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { VIEWPORT_STYLES } from './styles';

export interface OutlinedLineStyle {
	/** The whole width in pixels, the outline included. */
	linewidth: number;
	opacity: number;
	depthTest: boolean;
	alphaToCoverage: boolean;
}

function material(linewidth: number, style: OutlinedLineStyle): LineMaterial {
	return new LineMaterial({
		linewidth, opacity: style.opacity, depthTest: style.depthTest, alphaToCoverage: style.alphaToCoverage,
		transparent: true, depthWrite: false, toneMapped: false,
	});
}

/**
 * Segments drawn in colour down the middle of a wider outline line, so they show on any face: the
 * outline shows along both sides. The outline is a child with its own render order, so it shows
 * and hides with the colour; give every outline an order below every colour and, where lines meet
 * or cross, the outline never covers the colour.
 */
export class OutlinedLineSegments extends LineSegments2 {
	readonly outline: LineSegments2;

	constructor(style: OutlinedLineStyle, renderOrder: number, outlineRenderOrder: number) {
		const outline = VIEWPORT_STYLES.edges.outline;
		super(new LineSegmentsGeometry(), material(Math.max(0, style.linewidth - outline.widthPx), style));
		this.renderOrder = renderOrder;
		this.outline = new LineSegments2(this.geometry, material(style.linewidth, style));
		this.outline.renderOrder = outlineRenderOrder;
		this.add(this.outline);
	}

	/** Show these segments, given as pairs of points; none hides them. */
	setPositions(positions: number[]): void {
		this.visible = positions.length > 0;
		if (!this.visible) return;
		this.geometry.dispose();
		this.geometry = this.outline.geometry = new LineSegmentsGeometry().setPositions(positions);
	}

	/** The colour down the middle and the outline's, resolved for the theme. */
	setColors(color: string, outline: string): void {
		this.material.color.set(color);
		this.outline.material.color.set(outline);
	}

	setOpacity(opacity: number): void {
		this.material.opacity = this.outline.material.opacity = opacity;
	}
}
