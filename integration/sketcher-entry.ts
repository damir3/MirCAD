import { startSketcher } from './app';
import { connectMirCAD, reportGridVisibility } from './mircad-embed';

void startSketcher({
	useFileNameAsSketchName: false,
	onReady: connectMirCAD,
	onGridVisibilityChange: reportGridVisibility,
});
