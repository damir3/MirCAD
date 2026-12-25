import type { Feature } from './project';

/** A build makes the operations first, each body of an import as one, and then the meshes of the bodies. */
export type BuildStage = 'operations' | 'meshes';

/** Hears how much of a stage is done. */
export type BuildProgress = (stage: BuildStage, done: number, total: number) => void;

/** The share of a build that its operations take; the meshes take the rest. */
const operationShare = 0.8;

/** How many operations the features come to, before their steps are known. */
export function timelineSize(features: readonly Feature[]): number {
	return features.reduce((size, feature) => size + (feature.kind === 'step_import' ? feature.records.length : 1), 0);
}

export function buildPercent(stage: BuildStage, done: number, total: number): number {
	const share = Math.min(1, done / total);
	return Math.floor(100 * (stage === 'operations' ? operationShare * share : operationShare + (1 - operationShare) * share));
}
