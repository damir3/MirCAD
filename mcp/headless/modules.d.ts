/** The sketcher and its kernel. The build of the embedded sketcher checks their own types. */
declare module 'mircad:sketcher' {
	export function headlessSketcher(start: () => Promise<unknown>): import('../../frontend/src/automation/headless').SketchSolver;
}
declare module 'mircad:sketcher-kernel' {
	export default function start(options: { module_or_path: Uint8Array }): Promise<unknown>;
}
