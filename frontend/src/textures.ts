import { DataTexture, MathUtils, Matrix2, MeshPhysicalMaterial, NoColorSpace, RepeatWrapping, SRGBColorSpace, Texture, TextureLoader } from 'three';
import { bodyTextureInfo, DEFAULT_TEXTURE_ANGLE, DEFAULT_TEXTURE_SCALE, type BodyMaterial, type BodyTextureId } from './materials';
import { VIEWPORT_STYLES } from './styles';

import oakWoodDiffUrl from './assets/textures/oak_wood_diff.webp?url';
import oakWoodRoughUrl from './assets/textures/oak_wood_rough.webp?url';
import oakWoodNormalUrl from './assets/textures/oak_wood_nor_gl.webp?url';

import pineWoodDiffUrl from './assets/textures/pine_wood_diff.webp?url';
import pineWoodRoughUrl from './assets/textures/pine_wood_rough.webp?url';
import pineWoodNormalUrl from './assets/textures/pine_wood_nor_gl.webp?url';

import mapleWoodDiffUrl from './assets/textures/maple_wood_diff.webp?url';
import mapleWoodRoughUrl from './assets/textures/maple_wood_rough.webp?url';
import mapleWoodNormalUrl from './assets/textures/maple_wood_nor_gl.webp?url';

import walnutWoodDiffUrl from './assets/textures/walnut_wood_diff.webp?url';
import walnutWoodRoughUrl from './assets/textures/walnut_wood_rough.webp?url';
import walnutWoodNormalUrl from './assets/textures/walnut_wood_nor_gl.webp?url';

import wengeWoodDiffUrl from './assets/textures/wenge_wood_diff.webp?url';
import wengeWoodRoughUrl from './assets/textures/wenge_wood_rough.webp?url';
import wengeWoodNormalUrl from './assets/textures/wenge_wood_nor_gl.webp?url';

import plywoodDiffUrl from './assets/textures/plywood_diff.webp?url';
import plywoodRoughUrl from './assets/textures/plywood_rough.webp?url';
import plywoodNormalUrl from './assets/textures/plywood_nor_gl.webp?url';

import carbonFiberDiffUrl from './assets/textures/carbon_fiber_diff.webp?url';
import carbonFiberRoughUrl from './assets/textures/carbon_fiber_rough.webp?url';
import carbonFiberNormalUrl from './assets/textures/carbon_fiber_nor_gl.webp?url';

import graniteDiffUrl from './assets/textures/granite_diff.webp?url';
import graniteRoughUrl from './assets/textures/granite_rough.webp?url';
import graniteNormalUrl from './assets/textures/granite_nor_gl.webp?url';

import concreteDiffUrl from './assets/textures/concrete_diff.webp?url';
import concreteRoughUrl from './assets/textures/concrete_rough.webp?url';
import concreteNormalUrl from './assets/textures/concrete_nor_gl.webp?url';

import diamondPlateDiffUrl from './assets/textures/diamond_plate_diff.webp?url';
import diamondPlateRoughUrl from './assets/textures/diamond_plate_rough.webp?url';
import diamondPlateNormalUrl from './assets/textures/diamond_plate_nor_gl.webp?url';

import brushedSteelDiffUrl from './assets/textures/brushed_steel_diff.webp?url';
import brushedSteelRoughUrl from './assets/textures/brushed_steel_rough.webp?url';
import brushedSteelNormalUrl from './assets/textures/brushed_steel_nor_gl.webp?url';

import brushedAluminumDiffUrl from './assets/textures/brushed_aluminum_diff.webp?url';
import brushedAluminumRoughUrl from './assets/textures/brushed_aluminum_rough.webp?url';
import brushedAluminumNormalUrl from './assets/textures/brushed_aluminum_nor_gl.webp?url';

import brushedCopperDiffUrl from './assets/textures/brushed_copper_diff.webp?url';
import brushedCopperRoughUrl from './assets/textures/brushed_copper_rough.webp?url';
import brushedCopperNormalUrl from './assets/textures/brushed_copper_nor_gl.webp?url';

import zincCoatedIronDiffUrl from './assets/textures/zinc_coated_iron_diff.webp?url';
import zincCoatedIronRoughUrl from './assets/textures/zinc_coated_iron_rough.webp?url';
import zincCoatedIronNormalUrl from './assets/textures/zinc_coated_iron_nor_gl.webp?url';

import powderPaintedIronDiffUrl from './assets/textures/powder_painted_iron_diff.webp?url';
import powderPaintedIronRoughUrl from './assets/textures/powder_painted_iron_rough.webp?url';
import powderPaintedIronNormalUrl from './assets/textures/powder_painted_iron_nor_gl.webp?url';

import speckledIronDiffUrl from './assets/textures/powder_painted_iron_speckled_diff.webp?url';
import speckledIronRoughUrl from './assets/textures/powder_painted_iron_speckled_rough.webp?url';
import speckledIronNormalUrl from './assets/textures/powder_painted_iron_speckled_nor_gl.webp?url';

import hammeredDiffUrl from './assets/textures/powder_hammered_diff.webp?url';
import hammeredRoughUrl from './assets/textures/powder_hammered_rough.webp?url';
import hammeredNormalUrl from './assets/textures/powder_hammered_nor_gl.webp?url';

import leatherDiffUrl from './assets/textures/leather_diff.webp?url';
import leatherRoughUrl from './assets/textures/leather_rough.webp?url';
import leatherNormalUrl from './assets/textures/leather_nor_gl.webp?url';

interface TextureUrls {
	diff: string;
	rough: string;
	normal: string;
}

const fineGrainMaps = { diff: powderPaintedIronDiffUrl, rough: powderPaintedIronRoughUrl, normal: powderPaintedIronNormalUrl };

const TEXTURE_URLS: Record<BodyTextureId, TextureUrls> = {
	'oak-wood': { diff: oakWoodDiffUrl, rough: oakWoodRoughUrl, normal: oakWoodNormalUrl },
	'pine-wood': { diff: pineWoodDiffUrl, rough: pineWoodRoughUrl, normal: pineWoodNormalUrl },
	'maple-wood': { diff: mapleWoodDiffUrl, rough: mapleWoodRoughUrl, normal: mapleWoodNormalUrl },
	'walnut-wood': { diff: walnutWoodDiffUrl, rough: walnutWoodRoughUrl, normal: walnutWoodNormalUrl },
	'wenge-wood': { diff: wengeWoodDiffUrl, rough: wengeWoodRoughUrl, normal: wengeWoodNormalUrl },
	'plywood': { diff: plywoodDiffUrl, rough: plywoodRoughUrl, normal: plywoodNormalUrl },
	'carbon-fiber': { diff: carbonFiberDiffUrl, rough: carbonFiberRoughUrl, normal: carbonFiberNormalUrl },
	'granite': { diff: graniteDiffUrl, rough: graniteRoughUrl, normal: graniteNormalUrl },
	'concrete': { diff: concreteDiffUrl, rough: concreteRoughUrl, normal: concreteNormalUrl },
	'diamond-plate': { diff: diamondPlateDiffUrl, rough: diamondPlateRoughUrl, normal: diamondPlateNormalUrl },
	'brushed-steel': { diff: brushedSteelDiffUrl, rough: brushedSteelRoughUrl, normal: brushedSteelNormalUrl },
	'brushed-aluminum': { diff: brushedAluminumDiffUrl, rough: brushedAluminumRoughUrl, normal: brushedAluminumNormalUrl },
	'brushed-copper': { diff: brushedCopperDiffUrl, rough: brushedCopperRoughUrl, normal: brushedCopperNormalUrl },
	'zinc-coated-iron': { diff: zincCoatedIronDiffUrl, rough: zincCoatedIronRoughUrl, normal: zincCoatedIronNormalUrl },
	'anodized-aluminum': fineGrainMaps,
	'powder-satin': fineGrainMaps,
	'powder-metallic': fineGrainMaps,
	'powder-hammered': { diff: hammeredDiffUrl, rough: hammeredRoughUrl, normal: hammeredNormalUrl },
	'powder-painted-iron-black': fineGrainMaps,
	'powder-painted-iron': fineGrainMaps,
	'powder-painted-iron-speckled': { diff: speckledIronDiffUrl, rough: speckledIronRoughUrl, normal: speckledIronNormalUrl },
	'leather': { diff: leatherDiffUrl, rough: leatherRoughUrl, normal: leatherNormalUrl },
};

interface TextureSet {
	diff: Texture;
	rough: Texture;
	normal: Texture;
}

export interface TriplanarUniforms {
	uTriDiffMap: { value: Texture };
	uTriRoughMap: { value: Texture };
	uTriNormalMap: { value: Texture };
	/** From millimeters on a side to texture coordinates, without the scale. */
	uTriRotation: { value: Matrix2 };
	uTriScale: { value: number };
	uTriNormalStrength: { value: number };
	uPreserveChroma: { value: boolean };
}

function makeSolidTexture(rgba: [number, number, number, number], srgb: boolean): DataTexture {
	const tex = new DataTexture(new Uint8Array(rgba), 1, 1);
	tex.wrapS = RepeatWrapping;
	tex.wrapT = RepeatWrapping;
	tex.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
	tex.needsUpdate = true;
	return tex;
}

export class TriplanarTextureManager {
	private readonly loader = new TextureLoader();
	private readonly anisotropy: number;
	private readonly listeners = new Set<() => void>();
	private readonly fallbacks: TextureSet;
	private readonly cache = new Map<BodyTextureId, TextureSet>();

	constructor(maxAnisotropy: number, onTextureLoaded: () => void) {
		this.anisotropy = Math.min(8, Math.max(1, maxAnisotropy));
		this.listeners.add(onTextureLoaded);
		this.fallbacks = {
			diff: makeSolidTexture([255, 255, 255, 255], true),
			rough: makeSolidTexture([255, 255, 255, 255], false),
			normal: makeSolidTexture([128, 128, 255, 255], false),
		};
	}

	private getSet(id: BodyTextureId): TextureSet {
		const existing = this.cache.get(id);
		if (existing) return existing;

		const urls = TEXTURE_URLS[id];
		const entry: TextureSet = {
			diff: this.fallbacks.diff,
			rough: this.fallbacks.rough,
			normal: this.fallbacks.normal,
		};
		this.cache.set(id, entry);

		const loadMap = (url: string, key: keyof TextureSet, srgb: boolean) => {
			this.loader.load(
				url,
				loaded => {
					loaded.wrapS = RepeatWrapping;
					loaded.wrapT = RepeatWrapping;
					loaded.anisotropy = this.anisotropy;
					loaded.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
					loaded.needsUpdate = true;
					entry[key] = loaded;
					for (const listener of this.listeners) listener();
				},
				undefined,
				error => console.warn(`Could not load texture "${id}" (${key})`, error),
			);
		};

		loadMap(urls.diff, 'diff', true);
		loadMap(urls.rough, 'rough', false);
		loadMap(urls.normal, 'normal', false);
		return entry;
	}

	/** Calls `listener` whenever a texture finishes loading; returns a call that stops it. */
	onTextureLoaded(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	createMaterial(): { material: MeshPhysicalMaterial; uniforms: TriplanarUniforms } {
		const uniforms: TriplanarUniforms = {
			uTriDiffMap: { value: this.fallbacks.diff },
			uTriRoughMap: { value: this.fallbacks.rough },
			uTriNormalMap: { value: this.fallbacks.normal },
			uTriRotation: { value: new Matrix2() },
			uTriScale: { value: 0.01 },
			uTriNormalStrength: { value: 0.8 },
			uPreserveChroma: { value: false },
		};
		const material = new MeshPhysicalMaterial({ ...VIEWPORT_STYLES.solidMaterial });
		material.customProgramCacheKey = () => 'mircad-triplanar-v2';
		material.onBeforeCompile = shader => {
			Object.assign(shader.uniforms, uniforms);
			shader.vertexShader = shader.vertexShader
				.replace(
					'#include <common>',
					`#include <common>
varying vec3 vTriPos;
varying vec3 vTriNormal;`,
				)
				.replace(
					'#include <begin_vertex>',
					`#include <begin_vertex>
vTriPos = position;
vTriNormal = normalize( objectNormal );`,
				);

			shader.fragmentShader = shader.fragmentShader
				.replace(
					'#include <common>',
					`#include <common>
#ifndef USE_NORMALMAP_OBJECTSPACE
uniform mat3 normalMatrix;
#endif
uniform sampler2D uTriDiffMap;
uniform sampler2D uTriRoughMap;
uniform sampler2D uTriNormalMap;
uniform mat2 uTriRotation;
uniform float uTriScale;
uniform float uTriNormalStrength;
uniform bool uPreserveChroma;
varying vec3 vTriPos;
varying vec3 vTriNormal;

vec3 triplanarWeights( vec3 n ) {
	vec3 w = pow( abs( n ), vec3( 6.0 ) );
	return w / max( w.x + w.y + w.z, 1e-5 );
}

vec4 sampleTriplanar( sampler2D tex, vec3 pos, vec3 n, vec3 w, float scale ) {
	float sx = n.x >= 0.0 ? 1.0 : -1.0;
	float sy = n.y >= 0.0 ? 1.0 : -1.0;
	float sz = n.z >= 0.0 ? 1.0 : -1.0;
	vec2 uvX = uTriRotation * vec2( sx * pos.y, pos.z ) * scale;
	vec2 uvY = uTriRotation * vec2( -sy * pos.x, pos.z ) * scale;
	vec2 uvZ = uTriRotation * vec2( sz * pos.x, pos.y ) * scale;
	return texture2D( tex, uvX ) * w.x
		+ texture2D( tex, uvY ) * w.y
		+ texture2D( tex, uvZ ) * w.z;
}`,
				)
				.replace(
					'#include <map_fragment>',
					`#include <map_fragment>
vec3 triN = normalize( vTriNormal );
vec3 triW = triplanarWeights( triN );
diffuseColor.rgb *= sampleTriplanar( uTriDiffMap, vTriPos, triN, triW, uTriScale ).rgb;`,
				)
				.replace(
					'#include <tonemapping_fragment>',
					`#ifdef TONE_MAPPING
// AgX softens saturated pigments. Keep its shadow detail for near-neutral finishes.
if ( uPreserveChroma ) {
	float chroma = max( diffuse.r, max( diffuse.g, diffuse.b ) ) - min( diffuse.r, min( diffuse.g, diffuse.b ) );
	vec3 lit = gl_FragColor.rgb;
	gl_FragColor.rgb = mix( toneMapping( lit ), NeutralToneMapping( lit ), smoothstep( 0.03, 0.24, chroma ) );
} else {
	#include <tonemapping_fragment>
}
#endif`,
				)
				.replace(
					'#include <roughnessmap_fragment>',
					`#include <roughnessmap_fragment>
roughnessFactor *= sampleTriplanar( uTriRoughMap, vTriPos, triN, triW, uTriScale ).g;`,
				)
				.replace(
					'#include <normal_fragment_maps>',
					`#include <normal_fragment_maps>
{
	float sx = triN.x >= 0.0 ? 1.0 : -1.0;
	float sy = triN.y >= 0.0 ? 1.0 : -1.0;
	float sz = triN.z >= 0.0 ? 1.0 : -1.0;
	vec2 uvX = uTriRotation * vec2( sx * vTriPos.y, vTriPos.z ) * uTriScale;
	vec2 uvY = uTriRotation * vec2( -sy * vTriPos.x, vTriPos.z ) * uTriScale;
	vec2 uvZ = uTriRotation * vec2( sz * vTriPos.x, vTriPos.y ) * uTriScale;
	vec3 tX = texture2D( uTriNormalMap, uvX ).xyz * 2.0 - 1.0;
	vec3 tY = texture2D( uTriNormalMap, uvY ).xyz * 2.0 - 1.0;
	vec3 tZ = texture2D( uTriNormalMap, uvZ ).xyz * 2.0 - 1.0;
	// A vector times the matrix turns the other way: from the texture back to the side.
	tX.xy = tX.xy * uTriRotation * uTriNormalStrength;
	tY.xy = tY.xy * uTriRotation * uTriNormalStrength;
	tZ.xy = tZ.xy * uTriRotation * uTriNormalStrength;
	vec3 nX = vec3( tX.z * triN.x, tX.x * sx + triN.y, tX.y + triN.z );
	vec3 nY = vec3( -tY.x * sy + triN.x, tY.z * triN.y, tY.y + triN.z );
	vec3 nZ = vec3( tZ.x * sz + triN.x, tZ.y + triN.y, tZ.z * triN.z );
	vec3 triObjNormal = normalize( nX * triW.x + nY * triW.y + nZ * triW.z );
	normal = normalize( normalMatrix * triObjNormal );
	#ifdef DOUBLE_SIDED
		normal *= faceDirection;
	#endif
}`,
				);
		};
		return { material, uniforms };
	}

	applyUniforms(uniforms: TriplanarUniforms, spec: BodyMaterial): void {
		if (!spec.texture) return;
		const info = bodyTextureInfo(spec.texture);
		const set = this.getSet(spec.texture);
		const scale = spec.textureScale ?? DEFAULT_TEXTURE_SCALE;
		uniforms.uTriDiffMap.value = set.diff;
		uniforms.uTriRoughMap.value = set.rough;
		uniforms.uTriNormalMap.value = set.normal;
		const angle = MathUtils.degToRad(spec.textureAngle ?? DEFAULT_TEXTURE_ANGLE);
		const cos = Math.cos(angle);
		const sin = Math.sin(angle);
		uniforms.uTriRotation.value.set(cos, sin, -sin, cos);
		uniforms.uTriScale.value = 1 / (info.defaultTileMm * scale);
		uniforms.uTriNormalStrength.value = info.normalStrength;
		uniforms.uPreserveChroma.value = spec.texture === 'anodized-aluminum' || 'texture' in info;
	}
}
