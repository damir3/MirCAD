import type { BodyPick, FaceKey, SketchPlane } from './modelProtocol';
import type { Profile, Region } from './sketchProtocol';

export type ProfileSelectionItem =
	| { kind: 'profile'; sketchId: number; regionIndex: number; plane: SketchPlane; region: Region }
	| { kind: 'face'; face: FaceKey; bodyId: number; pick?: BodyPick; plane: SketchPlane; profile: Profile };

/** How many profiles are chosen: the parts of one text are one. */
export function countProfiles(items: readonly ProfileSelectionItem[]): number {
	return new Set(items.map((item, index) => item.kind === 'profile' && item.region.text ? `${item.sketchId}:${item.region.text}` : index)).size;
}
