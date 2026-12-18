import {
	BufferAttribute,
	BufferGeometry,
	Color,
	DataTexture,
	DoubleSide,
	FloatType,
	GLSL3,
	LinearFilter,
	Matrix4,
	Mesh,
	MeshPhysicalMaterial,
	NearestFilter,
	NoBlending,
	NoToneMapping,
	Object3D,
	OrthographicCamera,
	PerspectiveCamera,
	Plane,
	RawShaderMaterial,
	RGBAFormat,
	Scene,
	UnsignedByteType,
	Vector2,
	Vector4,
	WebGLRenderer,
	WebGLRenderTarget,
} from 'three';
import type { ViewportCamera } from './camera';
import { VIEWPORT_STYLES } from './styles';

interface GtaoSharedUniforms {
	uGtaoMap: { value: DataTexture | WebGLRenderTarget['texture'] };
	uGtaoInvResolution: { value: Vector2 };
	uGtaoIntensity: { value: number };
}

const FULLSCREEN_VERTEX_SHADER = /* glsl */ `
precision highp float;

in vec3 position;
out vec2 vUv;

void main() {
	vUv = position.xy * 0.5 + 0.5;
	gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const MAX_GTAO_CLIP_PLANES = 16;

// Single RGBA32F G-buffer: rgb = view-space unit normal, a = linear view-space Z (< 0 for solids, 0 for sky).
const GBUFFER_VERTEX_SHADER = /* glsl */ `
precision highp float;

in vec3 position;
in vec3 normal;

uniform mat4 modelMatrix;
uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
uniform mat3 normalMatrix;

out vec3 vWorldPos;
out vec3 vViewNormal;
out float vViewZ;

void main() {
	vec4 worldPos = modelMatrix * vec4( position, 1.0 );
	vWorldPos = worldPos.xyz;
	vec4 viewPos = modelViewMatrix * vec4( position, 1.0 );
	vViewZ = viewPos.z;
	vViewNormal = normalMatrix * normal;
	gl_Position = projectionMatrix * viewPos;
}
`;

const GBUFFER_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform int uClipPlaneCount;
uniform vec4 uClipPlanes[${MAX_GTAO_CLIP_PLANES}];

in vec3 vWorldPos;
in vec3 vViewNormal;
in float vViewZ;
out vec4 fragColor;

void main() {
	for ( int i = 0; i < ${MAX_GTAO_CLIP_PLANES}; i++ ) {
		if ( i >= uClipPlaneCount ) break;
		if ( dot( uClipPlanes[i].xyz, vWorldPos ) + uClipPlanes[i].w < 0.0 ) discard;
	}
	float lenSq = dot( vViewNormal, vViewNormal );
	vec3 n = lenSq > 1e-10 ? vViewNormal * inversesqrt( lenSq ) : vec3( 0.0, 0.0, 1.0 );
	if ( !gl_FrontFacing ) n = -n;
	fragColor = vec4( n, vViewZ );
}
`;

// Ground Truth Ambient Occlusion (Jimenez et al., SIGGRAPH 2016)
// Exact for both Orthographic and Perspective cameras (including off-center view offsets),
// using full 32-bit linear viewZ, Jimenez 4x4 stratified spatial noise, smooth distance falloff,
// and self-normalized slice integration for clean, noise-free grazing CAD faces.
const GTAO_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform highp sampler2D tGbuffer;
uniform vec2 uResolution;
uniform vec2 uInvResolution;
uniform mat4 uProjection;
uniform mat4 uInvProjection;
uniform float uIsPerspective;
uniform float uWorldRadius;
uniform float uMinScreenRadius;
uniform float uMaxScreenRadius;
uniform float uPower;

const float PI = 3.14159265359;
const float HALF_PI = 1.57079632679;
const int NUM_SLICES = 3;
const int STEPS_PER_SIDE = 6;

vec3 reconstructViewPos( vec2 uv, float viewZ ) {
	vec2 ndc = uv * 2.0 - 1.0;
	if ( uIsPerspective > 0.5 ) {
		vec4 ray = uInvProjection * vec4( ndc, -1.0, 1.0 );
		vec3 rayNear = ray.xyz / ray.w;
		return rayNear * ( viewZ / rayNear.z );
	}
	vec4 p = uInvProjection * vec4( ndc, 0.0, 1.0 );
	return vec3( p.xy, viewZ );
}

float integrateArc( float h1, float h2, float gamma, float cosN, float sinN ) {
	return 0.25 * (
		-cos( 2.0 * h1 - gamma ) + cosN + 2.0 * h1 * sinN
		- cos( 2.0 * h2 - gamma ) + cosN + 2.0 * h2 * sinN
	);
}

void main() {
	vec4 gbuf = texture( tGbuffer, vUv );
	float viewZ = gbuf.a;
	if ( viewZ >= -1e-6 ) {
		fragColor = vec4( 1.0 );
		return;
	}

	vec3 viewPos = reconstructViewPos( vUv, viewZ );
	vec3 viewNormal = normalize( gbuf.rgb );
	vec3 viewDir = uIsPerspective > 0.5 ? normalize( -viewPos ) : vec3( 0.0, 0.0, 1.0 );

	float ndotv = dot( viewNormal, viewDir );
	if ( ndotv < 0.0 ) {
		viewNormal = normalize( viewNormal - viewDir * ( ndotv - 0.001 ) );
	}

	float projScaleY = abs( uProjection[1][1] );
	float pxPerWorld = uIsPerspective > 0.5
		? ( 0.5 * uResolution.y * projScaleY ) / max( -viewZ, 1e-4 )
		: ( 0.5 * uResolution.y * projScaleY );

	float rawScreenRadius = uWorldRadius * pxPerWorld;
	if ( rawScreenRadius < uMinScreenRadius ) {
		fragColor = vec4( 1.0 );
		return;
	}

	float screenRadius = min( rawScreenRadius, uMaxScreenRadius );
	float effectiveWorldRadius = screenRadius / max( pxPerWorld, 1e-6 );
	float invRadius = 1.0 / max( effectiveWorldRadius, 1e-6 );
	float minDistSq = ( effectiveWorldRadius * 0.002 ) * ( effectiveWorldRadius * 0.002 );

	// Jimenez et al. (2016) §3.5 4x4 stratified spatial noise
	ivec2 px = ivec2( gl_FragCoord.xy );
	float sliceNoise = ( 1.0 / 16.0 ) * float( ( ( ( px.x + px.y ) & 3 ) << 2 ) + ( px.x & 3 ) );
	float stepJitter = 0.25 * float( ( px.y - px.x ) & 3 );

	vec3 sampleOrigin = viewPos + viewNormal * ( effectiveWorldRadius * 0.003 );

	float visibilitySum = 0.0;
	float weightSum = 0.0;

	for ( int slice = 0; slice < NUM_SLICES; slice++ ) {
		float phi = ( float( slice ) + sliceNoise ) * ( PI / float( NUM_SLICES ) );
		vec2 omega = vec2( cos( phi ), sin( phi ) );
		vec3 dir = vec3( omega.x, omega.y, 0.0 );

		// Orthonormal basis in slice plane: viewDir (up) and sliceTangent (+omega side)
		vec3 axisVec = normalize( cross( viewDir, dir ) );
		vec3 sliceTangent = cross( axisVec, viewDir );

		vec3 projNormal = viewNormal - axisVec * dot( viewNormal, axisVec );
		float projNormalLen = length( projNormal );
		if ( projNormalLen < 1e-5 ) continue;

		vec3 nUnit = projNormal / projNormalLen;
		float cosN = clamp( dot( nUnit, viewDir ), -1.0, 1.0 );
		float sinN = dot( nUnit, sliceTangent );
		float gamma = atan( sinN, cosN );

		// Initial horizon cosines at the tangent plane: cos(gamma - PI/2) = sinN, cos(gamma + PI/2) = -sinN
		float lowCos1 = sinN;
		float lowCos2 = -sinN;
		float cosH1 = lowCos1;
		float cosH2 = lowCos2;

		for ( int s = 0; s < STEPS_PER_SIDE; s++ ) {
			float frac = ( float( s ) + 0.2 + stepJitter * 0.8 ) / float( STEPS_PER_SIDE );
			float sampleRadiusPx = max( 1.0, frac * frac * screenRadius );
			vec2 uvOffset = omega * sampleRadiusPx * uInvResolution;

			// Negative side (-omega -> h1)
			vec2 uv1 = vUv - uvOffset;
			if ( uv1.x >= 0.0 && uv1.x <= 1.0 && uv1.y >= 0.0 && uv1.y <= 1.0 ) {
				float z1 = texture( tGbuffer, uv1 ).a;
				if ( z1 < -1e-6 ) {
					vec3 delta1 = reconstructViewPos( uv1, z1 ) - sampleOrigin;
					float distSq1 = dot( delta1, delta1 );
					if ( distSq1 > minDistSq ) {
						float dist1 = sqrt( distSq1 );
						float falloff1 = smoothstep( 1.0, 0.2, dist1 * invRadius );
						if ( falloff1 > 0.0 ) {
							float hCos1 = dot( delta1 / dist1, viewDir );
							cosH1 = max( cosH1, mix( lowCos1, hCos1, falloff1 ) );
						}
					}
				}
			}

			// Positive side (+omega -> h2)
			vec2 uv2 = vUv + uvOffset;
			if ( uv2.x >= 0.0 && uv2.x <= 1.0 && uv2.y >= 0.0 && uv2.y <= 1.0 ) {
				float z2 = texture( tGbuffer, uv2 ).a;
				if ( z2 < -1e-6 ) {
					vec3 delta2 = reconstructViewPos( uv2, z2 ) - sampleOrigin;
					float distSq2 = dot( delta2, delta2 );
					if ( distSq2 > minDistSq ) {
						float dist2 = sqrt( distSq2 );
						float falloff2 = smoothstep( 1.0, 0.2, dist2 * invRadius );
						if ( falloff2 > 0.0 ) {
							float hCos2 = dot( delta2 / dist2, viewDir );
							cosH2 = max( cosH2, mix( lowCos2, hCos2, falloff2 ) );
						}
					}
				}
			}
		}

		float h1 = -acos( clamp( cosH1, -1.0, 1.0 ) );
		float h2 = acos( clamp( cosH2, -1.0, 1.0 ) );
		h1 = gamma + max( h1 - gamma, -HALF_PI );
		h2 = gamma + min( h2 - gamma, HALF_PI );

		float vis = integrateArc( h1, h2, gamma, cosN, sinN );
		float fullVis = integrateArc( gamma - HALF_PI, gamma + HALF_PI, gamma, cosN, sinN );
		visibilitySum += projNormalLen * max( vis, 0.0 );
		weightSum += projNormalLen * max( fullVis, 1e-5 );
	}

	float ao = weightSum > 1e-5 ? clamp( visibilitySum / weightSum, 0.0, 1.0 ) : 1.0;
	float radiusFade = smoothstep( uMinScreenRadius, uMinScreenRadius * 2.5, rawScreenRadius );
	ao = mix( 1.0, pow( ao, uPower ), radiusFade );
	fragColor = vec4( ao, ao, ao, 1.0 );
}
`;

// 2-pass separable depth-plane and normal-aware bilateral filter tailored to the 4x4 GTAO noise.
const DENOISE_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform highp sampler2D tAo;
uniform highp sampler2D tGbuffer;
uniform vec2 uDirection;
uniform vec2 uResolution;
uniform mat4 uProjection;
uniform mat4 uInvProjection;
uniform float uIsPerspective;
uniform float uWorldRadius;
uniform float uMaxScreenRadius;

vec3 reconstructViewPos( vec2 uv, float viewZ ) {
	vec2 ndc = uv * 2.0 - 1.0;
	if ( uIsPerspective > 0.5 ) {
		vec4 ray = uInvProjection * vec4( ndc, -1.0, 1.0 );
		vec3 rayNear = ray.xyz / ray.w;
		return rayNear * ( viewZ / rayNear.z );
	}
	vec4 p = uInvProjection * vec4( ndc, 0.0, 1.0 );
	return vec3( p.xy, viewZ );
}

void main() {
	vec4 centerGbuf = texture( tGbuffer, vUv );
	float centerZ = centerGbuf.a;
	if ( centerZ >= -1e-6 ) {
		fragColor = vec4( 1.0 );
		return;
	}

	vec3 centerPos = reconstructViewPos( vUv, centerZ );
	vec3 centerNormal = normalize( centerGbuf.rgb );
	float centerAo = texture( tAo, vUv ).r;

	float projScaleY = abs( uProjection[1][1] );
	float pxPerWorld = uIsPerspective > 0.5
		? ( 0.5 * uResolution.y * projScaleY ) / max( -centerZ, 1e-4 )
		: ( 0.5 * uResolution.y * projScaleY );
	float effectiveWorldRadius = min( uWorldRadius * pxPerWorld, uMaxScreenRadius ) / max( pxPerWorld, 1e-6 );
	float depthSigma = max( effectiveWorldRadius * 0.035, 1e-4 );
	float invTwoSigmaSq = 0.5 / ( depthSigma * depthSigma );

	float sum = centerAo * 0.28;
	float weightSum = 0.28;

	const float spatialWeights[2] = float[2]( 0.24, 0.12 );
	for ( int step = 1; step <= 2; step++ ) {
		float sw = spatialWeights[step - 1];
		for ( int dirSign = -1; dirSign <= 1; dirSign += 2 ) {
			vec2 sampleUv = vUv + uDirection * float( step * dirSign );
			if ( sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0 ) continue;
			vec4 sampleGbuf = texture( tGbuffer, sampleUv );
			if ( sampleGbuf.a >= -1e-6 ) continue;

			vec3 sampleNormal = normalize( sampleGbuf.rgb );
			float ndot = max( dot( centerNormal, sampleNormal ), 0.0 );
			float nw = ndot * ndot;
			nw = nw * nw * nw * nw;

			vec3 samplePos = reconstructViewPos( sampleUv, sampleGbuf.a );
			float planeDist = abs( dot( samplePos - centerPos, centerNormal ) );
			float dw = exp( -( planeDist * planeDist ) * invTwoSigmaSq );

			float w = sw * nw * dw;
			sum += texture( tAo, sampleUv ).r * w;
			weightSum += w;
		}
	}

	float denoised = sum / weightSum;
	fragColor = vec4( denoised, denoised, denoised, 1.0 );
}
`;

const PBR_GTAO_PARS_SNIPPET = /* glsl */ `
#include <common>
uniform sampler2D uGtaoMap;
uniform vec2 uGtaoInvResolution;
uniform float uGtaoIntensity;

vec3 mircadGtaoMultiBounce( float visibility, vec3 albedo ) {
	vec3 a = 2.0404 * albedo - 0.3324;
	vec3 b = -4.7951 * albedo + 0.6417;
	vec3 c = 2.7552 * albedo + 0.6903;
	return max( vec3( visibility ), ( ( visibility * a + b ) * visibility + c ) * visibility );
}
`;

const PBR_GTAO_FRAGMENT_SNIPPET = /* glsl */ `
#include <aomap_fragment>
if ( uGtaoIntensity > 0.0 && opacity >= 0.999 ) {
	float rawGtao = texture2D( uGtaoMap, gl_FragCoord.xy * uGtaoInvResolution ).r;
	float gtao = mix( 1.0, rawGtao, uGtaoIntensity );
	vec3 diffuseBounceAo = mix( vec3( gtao ), mircadGtaoMultiBounce( gtao, diffuseColor.rgb ), 0.4 );
	reflectedLight.indirectDiffuse *= diffuseBounceAo;
	#if defined( USE_ENVMAP ) && defined( STANDARD )
		float gtaoDotNV = saturate( dot( geometryNormal, geometryViewDir ) );
		float specOcc = computeSpecularOcclusion( gtaoDotNV, gtao, material.roughness );
		vec3 specBounceAo = mix( vec3( specOcc ), mircadGtaoMultiBounce( specOcc, material.specularColor ), 0.35 );
		reflectedLight.indirectSpecular *= specBounceAo;
	#else
		reflectedLight.indirectSpecular *= gtao;
	#endif
}
`;

function isOpaqueSolidMesh(object: Object3D): object is Mesh<BufferGeometry, MeshPhysicalMaterial> {
	if (!(object instanceof Mesh)) return false;
	const mat = object.material;
	if (!(mat instanceof MeshPhysicalMaterial)) return false;
	return !mat.transparent && mat.opacity >= 0.999 && mat.depthTest && mat.depthWrite;
}

function isRenderableLeaf(object: Object3D): boolean {
	const candidate = object as Object3D & { isMesh?: boolean; isLine?: boolean; isPoints?: boolean; isSprite?: boolean };
	return Boolean(candidate.isMesh || candidate.isLine || candidate.isPoints || candidate.isSprite);
}

export class GtaoPipeline {
	private readonly supported: boolean;
	private enabled = true;
	private targetWidth = 0;
	private targetHeight = 0;
	private readonly drawingSize = new Vector2();
	private readonly prevClearColor = new Color();
	private readonly hookedMaterials = new WeakSet<MeshPhysicalMaterial>();

	private readonly whiteTexture: DataTexture;
	private readonly sharedUniforms: GtaoSharedUniforms;

	private readonly gbufferTarget: WebGLRenderTarget;
	private readonly gtaoTarget: WebGLRenderTarget;
	private readonly denoiseTargetA: WebGLRenderTarget;
	private readonly denoiseTargetB: WebGLRenderTarget;

	private readonly quadGeometry: BufferGeometry;
	private readonly quadMesh: Mesh<BufferGeometry, RawShaderMaterial>;
	private readonly quadScene: Scene;
	private readonly quadCamera: OrthographicCamera;

	private readonly gbufferMaterial: RawShaderMaterial;
	private readonly gtaoMaterial: RawShaderMaterial;
	private readonly denoiseMaterial: RawShaderMaterial;

	constructor(renderer: WebGLRenderer, initialEnabled = true) {
		this.supported = renderer.capabilities.isWebGL2 && renderer.extensions.has('EXT_color_buffer_float');
		this.enabled = initialEnabled;
		this.whiteTexture = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
		this.whiteTexture.needsUpdate = true;

		this.sharedUniforms = {
			uGtaoMap: { value: this.whiteTexture },
			uGtaoInvResolution: { value: new Vector2(1, 1) },
			uGtaoIntensity: { value: 0 },
		};

		this.gbufferTarget = new WebGLRenderTarget(1, 1, {
			format: RGBAFormat,
			type: this.supported ? FloatType : UnsignedByteType,
			minFilter: NearestFilter,
			magFilter: NearestFilter,
			depthBuffer: true,
		});

		this.gtaoTarget = new WebGLRenderTarget(1, 1, {
			format: RGBAFormat,
			type: UnsignedByteType,
			minFilter: NearestFilter,
			magFilter: NearestFilter,
			depthBuffer: false,
		});

		this.denoiseTargetA = new WebGLRenderTarget(1, 1, {
			format: RGBAFormat,
			type: UnsignedByteType,
			minFilter: NearestFilter,
			magFilter: NearestFilter,
			depthBuffer: false,
		});

		this.denoiseTargetB = new WebGLRenderTarget(1, 1, {
			format: RGBAFormat,
			type: UnsignedByteType,
			minFilter: LinearFilter,
			magFilter: LinearFilter,
			depthBuffer: false,
		});

		// Fullscreen triangle covering NDC [-1, 1]^2 without diagonal seam
		this.quadGeometry = new BufferGeometry();
		this.quadGeometry.setAttribute('position', new BufferAttribute(new Float32Array([
			-1, -1, 0,
			3, -1, 0,
			-1, 3, 0,
		]), 3));

		this.gbufferMaterial = new RawShaderMaterial({
			glslVersion: GLSL3,
			vertexShader: GBUFFER_VERTEX_SHADER,
			fragmentShader: GBUFFER_FRAGMENT_SHADER,
			uniforms: {
				uClipPlaneCount: { value: 0 },
				uClipPlanes: { value: Array.from({ length: MAX_GTAO_CLIP_PLANES }, () => new Vector4()) },
			},
			side: DoubleSide,
			blending: NoBlending,
		});

		this.gtaoMaterial = new RawShaderMaterial({
			glslVersion: GLSL3,
			vertexShader: FULLSCREEN_VERTEX_SHADER,
			fragmentShader: GTAO_FRAGMENT_SHADER,
			uniforms: {
				tGbuffer: { value: this.gbufferTarget.texture },
				uResolution: { value: new Vector2(1, 1) },
				uInvResolution: { value: new Vector2(1, 1) },
				uProjection: { value: new Matrix4() },
				uInvProjection: { value: new Matrix4() },
				uIsPerspective: { value: 0 },
				uWorldRadius: { value: 24 },
				uMinScreenRadius: { value: VIEWPORT_STYLES.gtao.minScreenRadiusCssPx },
				uMaxScreenRadius: { value: VIEWPORT_STYLES.gtao.maxScreenRadiusCssPx },
				uPower: { value: VIEWPORT_STYLES.gtao.power },
			},
			depthTest: false,
			depthWrite: false,
			blending: NoBlending,
		});

		this.denoiseMaterial = new RawShaderMaterial({
			glslVersion: GLSL3,
			vertexShader: FULLSCREEN_VERTEX_SHADER,
			fragmentShader: DENOISE_FRAGMENT_SHADER,
			uniforms: {
				tAo: { value: this.gtaoTarget.texture },
				tGbuffer: { value: this.gbufferTarget.texture },
				uDirection: { value: new Vector2(1, 0) },
				uResolution: { value: new Vector2(1, 1) },
				uProjection: { value: new Matrix4() },
				uInvProjection: { value: new Matrix4() },
				uIsPerspective: { value: 0 },
				uWorldRadius: { value: 24 },
				uMaxScreenRadius: { value: VIEWPORT_STYLES.gtao.maxScreenRadiusCssPx },
			},
			depthTest: false,
			depthWrite: false,
			blending: NoBlending,
		});

		this.quadMesh = new Mesh(this.quadGeometry, this.gtaoMaterial);
		this.quadMesh.frustumCulled = false;
		this.quadScene = new Scene();
		this.quadScene.add(this.quadMesh);
		this.quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
	}

	isEnabled(): boolean {
		return this.enabled;
	}

	setEnabled(value: boolean): void {
		this.enabled = value;
		if (!value) this.disableForFrame();
	}

	setClippingPlanes(planes: readonly Plane[]): void {
		const count = Math.min(planes.length, MAX_GTAO_CLIP_PLANES);
		this.gbufferMaterial.uniforms.uClipPlaneCount.value = count;
		const uniformPlanes = this.gbufferMaterial.uniforms.uClipPlanes.value as Vector4[];
		for (let i = 0; i < count; i++) {
			const plane = planes[i];
			uniformPlanes[i].set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
		}
	}

	private disableForFrame(): void {
		this.sharedUniforms.uGtaoMap.value = this.whiteTexture;
		this.sharedUniforms.uGtaoIntensity.value = 0;
	}

	private ensureMaterialHooked(material: MeshPhysicalMaterial): void {
		if (this.hookedMaterials.has(material)) return;
		this.hookedMaterials.add(material);
		const prevCompile = material.onBeforeCompile;
		const prevCacheKey = material.customProgramCacheKey;
		const shared = this.sharedUniforms;
		material.customProgramCacheKey = function () {
			const key = prevCacheKey.call(this);
			return key.endsWith('|mircad-gtao-v1') ? key : `${key}|mircad-gtao-v1`;
		};
		material.onBeforeCompile = function (shader, renderer) {
			prevCompile.call(this, shader, renderer);
			Object.assign(shader.uniforms, shared);
			// A clone that took another material's hook along has the snippets already.
			if (shader.fragmentShader.includes('mircadGtaoMultiBounce')) return;
			shader.fragmentShader = shader.fragmentShader
				.replace('#include <common>', PBR_GTAO_PARS_SNIPPET)
				.replace('#include <aomap_fragment>', PBR_GTAO_FRAGMENT_SNIPPET);
		};
		material.needsUpdate = true;
	}

	private syncSize(renderer: WebGLRenderer, cssWidth: number): number {
		renderer.getDrawingBufferSize(this.drawingSize);
		const drawingWidth = Math.max(1, Math.round(this.drawingSize.x));
		const drawingHeight = Math.max(1, Math.round(this.drawingSize.y));
		this.sharedUniforms.uGtaoInvResolution.value.set(1 / drawingWidth, 1 / drawingHeight);

		const totalPixels = drawingWidth * drawingHeight;
		const maxPixels = VIEWPORT_STYLES.gtao.maxPixels;
		const scale = totalPixels > maxPixels ? Math.sqrt(maxPixels / totalPixels) : 1;
		const nextWidth = Math.max(1, Math.round(drawingWidth * scale));
		const nextHeight = Math.max(1, Math.round(drawingHeight * scale));

		if (nextWidth !== this.targetWidth || nextHeight !== this.targetHeight) {
			this.targetWidth = nextWidth;
			this.targetHeight = nextHeight;
			this.gbufferTarget.setSize(nextWidth, nextHeight);
			this.gtaoTarget.setSize(nextWidth, nextHeight);
			this.denoiseTargetA.setSize(nextWidth, nextHeight);
			this.denoiseTargetB.setSize(nextWidth, nextHeight);
			this.gtaoMaterial.uniforms.uResolution.value.set(nextWidth, nextHeight);
			this.gtaoMaterial.uniforms.uInvResolution.value.set(1 / nextWidth, 1 / nextHeight);
			this.denoiseMaterial.uniforms.uResolution.value.set(nextWidth, nextHeight);
		}

		return cssWidth > 0 ? nextWidth / cssWidth : 1;
	}

	prepareFrame(renderer: WebGLRenderer, scene: Scene, camera: ViewportCamera, sceneExtent: number, cssWidth: number): void {
		if (!this.enabled || !this.supported) {
			this.disableForFrame();
			return;
		}

		const hidden: Object3D[] = [];
		let opaqueSolidCount = 0;

		const inspect = (object: Object3D) => {
			if (!object.visible) return;
			if (object instanceof Mesh && object.material instanceof MeshPhysicalMaterial) {
				this.ensureMaterialHooked(object.material);
			}
			if (isRenderableLeaf(object)) {
				if (isOpaqueSolidMesh(object)) {
					opaqueSolidCount++;
				} else {
					object.visible = false;
					hidden.push(object);
				}
			}
			for (const child of object.children) inspect(child);
		};
		inspect(scene);

		if (opaqueSolidCount === 0) {
			for (const object of hidden) object.visible = true;
			this.disableForFrame();
			return;
		}

		const gtaoPixelRatio = this.syncSize(renderer, cssWidth);
		const cfg = VIEWPORT_STYLES.gtao;
		const worldRadius = Math.min(cfg.maxWorldRadius, Math.max(cfg.minWorldRadius, sceneExtent * cfg.radiusScale));
		const isPerspective = camera instanceof PerspectiveCamera ? 1 : 0;

		camera.updateMatrixWorld();
		const gtaoUniforms = this.gtaoMaterial.uniforms;
		gtaoUniforms.uProjection.value.copy(camera.projectionMatrix);
		gtaoUniforms.uInvProjection.value.copy(camera.projectionMatrix).invert();
		gtaoUniforms.uIsPerspective.value = isPerspective;
		gtaoUniforms.uWorldRadius.value = worldRadius;
		gtaoUniforms.uMinScreenRadius.value = cfg.minScreenRadiusCssPx * gtaoPixelRatio;
		gtaoUniforms.uMaxScreenRadius.value = cfg.maxScreenRadiusCssPx * gtaoPixelRatio;
		gtaoUniforms.uPower.value = cfg.power;

		const denoiseUniforms = this.denoiseMaterial.uniforms;
		denoiseUniforms.uProjection.value.copy(camera.projectionMatrix);
		denoiseUniforms.uInvProjection.value.copy(gtaoUniforms.uInvProjection.value);
		denoiseUniforms.uIsPerspective.value = isPerspective;
		denoiseUniforms.uWorldRadius.value = worldRadius;
		denoiseUniforms.uMaxScreenRadius.value = cfg.maxScreenRadiusCssPx * gtaoPixelRatio;

		const prevTarget = renderer.getRenderTarget();
		const prevAutoClear = renderer.autoClear;
		const prevToneMapping = renderer.toneMapping;
		renderer.getClearColor(this.prevClearColor);
		const prevClearAlpha = renderer.getClearAlpha();
		const prevOverride = scene.overrideMaterial;

		try {
			renderer.autoClear = false;
			renderer.toneMapping = NoToneMapping;

			// 1. G-Buffer: view-space normals + linear 32-bit float viewZ of opaque solids only
			renderer.setRenderTarget(this.gbufferTarget);
			renderer.setClearColor(0x000000, 0);
			renderer.clear(true, true, false);
			scene.overrideMaterial = this.gbufferMaterial;
			renderer.render(scene, camera);
			scene.overrideMaterial = prevOverride;

			// 2. Ground Truth Ambient Occlusion horizon integration
			this.quadMesh.material = this.gtaoMaterial;
			renderer.setRenderTarget(this.gtaoTarget);
			renderer.render(this.quadScene, this.quadCamera);

			// 3. Edge-preserving separable bilateral denoise (Horizontal -> Vertical)
			this.quadMesh.material = this.denoiseMaterial;
			denoiseUniforms.tAo.value = this.gtaoTarget.texture;
			denoiseUniforms.uDirection.value.set(1 / this.targetWidth, 0);
			renderer.setRenderTarget(this.denoiseTargetA);
			renderer.render(this.quadScene, this.quadCamera);

			denoiseUniforms.tAo.value = this.denoiseTargetA.texture;
			denoiseUniforms.uDirection.value.set(0, 1 / this.targetHeight);
			renderer.setRenderTarget(this.denoiseTargetB);
			renderer.render(this.quadScene, this.quadCamera);

			this.sharedUniforms.uGtaoMap.value = this.denoiseTargetB.texture;
			this.sharedUniforms.uGtaoIntensity.value = cfg.intensity;
		} finally {
			scene.overrideMaterial = prevOverride;
			for (const object of hidden) object.visible = true;
			renderer.setRenderTarget(prevTarget);
			renderer.setClearColor(this.prevClearColor, prevClearAlpha);
			renderer.autoClear = prevAutoClear;
			renderer.toneMapping = prevToneMapping;
		}
	}

	dispose(): void {
		this.whiteTexture.dispose();
		this.gbufferTarget.dispose();
		this.gtaoTarget.dispose();
		this.denoiseTargetA.dispose();
		this.denoiseTargetB.dispose();
		this.quadGeometry.dispose();
		this.gbufferMaterial.dispose();
		this.gtaoMaterial.dispose();
		this.denoiseMaterial.dispose();
	}
}
