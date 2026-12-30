import { startSketcher } from './app';
import { connectMirCAD, projectionHost, reportGridVisibility } from './mircad-embed';

void startSketcher({
	svgAction: 'export',
	useFileNameAsSketchName: false,
	annotations: false,
	onReady: connectMirCAD,
	onGridVisibilityChange: reportGridVisibility,
	projectionHost: parent === window ? undefined : projectionHost,
});
