import initCam from '../../../web/pkg/mircad_cam.js';
import camUrl from '../../../web/pkg/mircad_cam_bg.wasm?url';

/** Loads the milling module into the worker that calls this. */
export const loadCam = (): ReturnType<typeof initCam> => initCam({ module_or_path: camUrl });
