import { startSketcher } from './app';
import { connectMirCAD, reportGridVisibility } from './mircad-embed';

void startSketcher({
	svgAction: 'export',
	useFileNameAsSketchName: false,
	onReady: connectMirCAD,
	onGridVisibilityChange: reportGridVisibility,
});
