import type { BodyPick, BodySummary } from './modelProtocol';
import type { Feature } from './project';

type FeatureBodies = readonly Pick<BodySummary, 'id' | 'faceKeys' | 'kind'>[];

export function patternableFeatureIds(features: readonly Feature[], activeCount: number, bodies: FeatureBodies, editing?: Feature): Set<number> {
	const end = Math.min(activeCount, editing ? features.indexOf(editing) : features.length);
	const available = new Set<number>();
	for (const body of bodies) {
		// Faces are cut from solids and joined to them, not to surfaces.
		if (body.kind === 'surface') continue;
		for (const key of body.faceKeys) if (key) available.add(key.feature);
	}
	const ids = new Set<number>();
	for (let i = 0; i < end; i++) {
		if (!features[i].suppressed && available.has(features[i].id)) ids.add(features[i].id);
	}
	return ids;
}

export function resolveFeatureFaces(bodies: FeatureBodies, ids: readonly number[]) {
	const faces: BodyPick[] = [];
	const selected = new Set(ids);
	const missing = new Set(ids);
	if (selected.size) {
		for (const body of bodies) {
			body.faceKeys.forEach((key, face) => {
				if (key && selected.has(key.feature)) {
					faces.push({ body: body.id, face });
					missing.delete(key.feature);
				}
			});
		}
	}
	return { faces, missing };
}
