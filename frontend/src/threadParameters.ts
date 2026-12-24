import type { ThreadReference, ThreadStep } from './modelProtocol';
import type { ThreadFeature } from './project';
import { profileForFit, threadCatalogVersion, threadEntryForWall, threadFits, type ThreadFit } from './threadCatalog';

export interface ThreadSettings {
	catalog: typeof threadCatalogVersion;
	designation: string;
	fit: ThreadFit;
	diameterOffset?: number;
	modeled: boolean;
	left: boolean;
	offset: number;
	length: number | null;
	flipStart?: boolean;
}

export function readThreadSettings(raw: Record<string, unknown>): ThreadSettings {
	const { catalog, designation, fit = 'basic', diameterOffset, modeled, left, offset, length, flipStart } = raw;
	if (catalog !== threadCatalogVersion || typeof designation !== 'string'
		|| typeof modeled !== 'boolean' || typeof left !== 'boolean'
		|| (diameterOffset !== undefined && typeof diameterOffset !== 'number')
		|| (flipStart !== undefined && typeof flipStart !== 'boolean')
		|| typeof fit !== 'string' || typeof offset !== 'number' || (length !== null && typeof length !== 'number')) {
		throw new Error('Invalid Thread settings.');
	}
	return { catalog, designation, fit: fit as ThreadFit,
		...(fit === 'custom' ? { diameterOffset } : {}), modeled, left, offset, length, ...(flipStart ? { flipStart } : {}) };
}

export function threadError(settings: ThreadSettings, faces: readonly ThreadReference[]): string | undefined {
	if (!faces.length) return 'Select at least one wall for Thread.';
	const { designation, fit, diameterOffset = NaN } = settings;
	if (fit === 'custom' && (!Number.isFinite(diameterOffset) || diameterOffset < 0)) return 'Enter a nonnegative diameter offset.';
	const mixed = faces.some(face => face.internal !== faces[0].internal);
	for (const face of faces) {
		const definition = threadEntryForWall(designation, face.internal);
		if (!definition) return 'Choose a designation that fits the selected thread walls.';
		if (!threadFits(definition.series, face.internal, mixed).includes(fit)) return 'Choose a class for all selected thread walls.';
		const { crestDiameter, depth, raised } = definition.profile;
		if (fit === 'custom' && !face.internal && diameterOffset >= crestDiameter - (raised ? 0 : 2 * depth)) {
			return 'The diameter offset is too large for this external thread.';
		}
	}
	if (!Number.isFinite(settings.offset) || settings.offset < 0) return 'Thread start offset must be nonnegative.';
	if (settings.length !== null && (!Number.isFinite(settings.length) || settings.length <= 0)) return 'Thread length must be positive.';
}

export function threadStep(feature: ThreadFeature): ThreadStep | undefined {
	const { kind, id, faces, settings } = feature;
	if (threadError(settings, faces)) return;
	const { modeled, left, offset, length } = settings;
	const targets = faces.map(({ body, ...face }) => ({ ...face, target: body,
		profile: profileForFit(threadEntryForWall(settings.designation, face.internal)!, settings.fit, settings.diameterOffset) }));
	return { kind, id, targets, modeled, left, offset, length };
}
