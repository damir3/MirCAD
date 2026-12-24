import { DataTexture, FloatType, RGBAFormat, type MeshPhysicalMaterial } from 'three';
import type { ThreadGuide } from './modelProtocol';

const reliefShader = /* glsl */ `
uniform sampler2D uThreadGuides;
uniform int uThreadCount;
uniform float uThreadChord;
varying vec3 vThreadPosition;
varying vec3 vThreadNormal;

vec3 cosmeticThreadGradient(vec3 viewPosition, vec3 viewNormal) {
	vec3 dx = dFdx(vThreadPosition);
	vec3 dy = dFdy(vThreadPosition);
	vec3 viewDx = dFdx(viewPosition);
	vec3 viewDy = dFdy(viewPosition);
	vec3 tangentX = cross(viewDy, viewNormal);
	vec3 tangentY = cross(viewNormal, viewDx);
	float determinant = dot(viewDx, tangentX);
	if (abs(determinant) < 1e-10) return vec3(0.0);

	int guidesPerRow = textureSize(uThreadGuides, 0).x / 4;
	vec3 baseNormal = normalize(vThreadNormal);
	// Prefer a newer Thread feature when two guides cover the same wall.
	for (int i = uThreadCount - 1; i >= 0; --i) {
		ivec2 texel = ivec2((i % guidesPerRow) * 4, i / guidesPerRow);
		vec4 start = texelFetch(uThreadGuides, texel, 0);
		vec4 axis = texelFetch(uThreadGuides, texel + ivec2(1, 0), 0);
		vec4 radial = texelFetch(uThreadGuides, texel + ivec2(2, 0), 0);
		vec3 profile = texelFetch(uThreadGuides, texel + ivec2(3, 0), 0).xyz;
		vec3 delta = vThreadPosition - start.xyz;
		float z = dot(delta, axis.xyz);
		if (z < 0.0 || z > start.w) continue;

		vec3 across = delta - axis.xyz * z;
		float radius = length(across);
		float crest = axis.w + profile.x * z;
		// Display triangles sit slightly inside the analytic cylindrical or conical wall.
		float tolerance = max(0.002, min(0.03 * crest, 1.75 * uThreadChord));
		if (radius < 1e-6 || abs(radius - crest) > tolerance) continue;
		vec3 radialDirection = across / radius;
		vec3 wallNormal = profile.z * normalize(radialDirection - profile.x * axis.xyz);
		if (dot(baseNormal, wallNormal) < 0.92) continue;

		vec3 tangent = cross(axis.xyz, radial.xyz);
		float angle = atan(dot(across, tangent), dot(across, radial.xyz));
		float phase = z / radial.w - profile.y * angle / 6.28318530718;
		float groove = fract(phase + 0.5) - 0.5;
		float flank = sign(groove) * smoothstep(0.03, 0.12, abs(groove))
			* (1.0 - smoothstep(0.28, 0.43, abs(groove)));
		// Use the analytic gradient so filtering does not pick up atan's branch cut.
		vec3 phaseGradient = axis.xyz / radial.w
			- profile.y * cross(axis.xyz, radialDirection) / (6.28318530718 * radius);
		vec2 phasePerPixel = vec2(dot(phaseGradient, dx), dot(phaseGradient, dy));
		float footprint = abs(phasePerPixel.x) + abs(phasePerPixel.y);
		float visible = (1.0 - smoothstep(0.18, 0.60, footprint))
			* smoothstep(0.0, radial.w * 0.12, min(z, start.w - z));
		vec2 heightDerivative = flank * radial.w * 0.85 * visible * phasePerPixel;
		return (heightDerivative.x * tangentX + heightDerivative.y * tangentY) / determinant;
	}
	return vec3(0.0);
}
`;

export function attachThreadNormals(material: MeshPhysicalMaterial) {
	let guides: readonly ThreadGuide[] | undefined;
	let texture: DataTexture | undefined;
	const uniforms = {
		uThreadGuides: { value: null as DataTexture | null },
		uThreadCount: { value: 0 },
		uThreadChord: { value: 0.001 },
	};
	const compile = material.onBeforeCompile;
	const cacheKey = material.customProgramCacheKey();
	material.customProgramCacheKey = () => `${cacheKey}|mircad-thread-normals`;
	material.onBeforeCompile = (shader, renderer) => {
		compile.call(material, shader, renderer);
		Object.assign(shader.uniforms, uniforms);
		shader.vertexShader = shader.vertexShader
			.replace('#include <common>', `#include <common>
varying vec3 vThreadPosition;
varying vec3 vThreadNormal;`)
			.replace('#include <begin_vertex>', `#include <begin_vertex>
vThreadPosition = position;
vThreadNormal = objectNormal;`);
		shader.fragmentShader = shader.fragmentShader
			.replace('#include <common>', `#include <common>
${reliefShader}`)
			.replace('#include <clearcoat_normal_fragment_begin>', `
vec3 threadGradient = cosmeticThreadGradient(-vViewPosition, nonPerturbedNormal);
#ifdef DOUBLE_SIDED
	threadGradient *= faceDirection;
#endif
normal = normalize(normal - threadGradient);
nonPerturbedNormal = normalize(nonPerturbedNormal - threadGradient);
#include <clearcoat_normal_fragment_begin>`);
	};
	material.addEventListener('dispose', () => texture?.dispose());
	return (next: readonly ThreadGuide[], chord: number): void => {
		uniforms.uThreadChord.value = chord;
		if (guides === next) return;
		guides = next;
		const perRow = Math.max(1, Math.ceil(Math.sqrt(guides.length)));
		const height = Math.max(1, Math.ceil(guides.length / perRow));
		const data = new Float32Array(perRow * height * 16);
		guides.forEach((guide, index) => data.set([
			...guide.start, guide.length,
			...guide.axis, guide.crestRadius,
			...guide.radial, guide.pitch,
			guide.slope, (guide.left ? -1 : 1) * guide.starts, guide.internal ? -1 : 1, 0,
		], index * 16));
		texture?.dispose();
		texture = new DataTexture(data, perRow * 4, height, RGBAFormat, FloatType);
		texture.needsUpdate = true;
		uniforms.uThreadGuides.value = texture;
		uniforms.uThreadCount.value = guides.length;
	};
}
