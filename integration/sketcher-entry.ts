import { startSketcher } from './app';
import { connectMirCAD } from './mircad-embed';

void startSketcher({
  useFileNameAsSketchName: false,
  onReady: connectMirCAD,
});
