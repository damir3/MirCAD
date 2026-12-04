import type { BodyPick, FaceKey, SketchPlane } from './modelProtocol';
import type { Profile, Region } from './sketchProtocol';

export type ProfileSelectionItem =
	| { kind: 'profile'; sketchId: number; regionIndex: number; plane: SketchPlane; region: Region }
	| { kind: 'face'; face: FaceKey; bodyId: number; pick?: BodyPick; plane: SketchPlane; profile: Profile };
