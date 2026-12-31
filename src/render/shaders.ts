import * as THREE from 'three';

/**
 * Small additions to Three.js's built-in materials (instead of whole custom
 * shaders, so lighting, shadows, and fog keep working). Each addition has a
 * fixed "program cache key" so every material using it shares ONE compiled
 * shader program: compiling is the expensive part.
 */

/**
 * Map surfaces: lighting baked when the map loads.
 * - vertex colors darken corners and contact areas (ambient occlusion)
 * - `aLight` adds the light from lamp fixtures
 */
export function addBakedLighting(mat: THREE.MeshStandardMaterial | THREE.MeshLambertMaterial, sameBothSides = false): void {
  mat.vertexColors = true;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uPatches = { value: patchNoise() };
    // Leaf and grass cards: the back is lit like the front (their normals point out of the whole plant).
    if (sameBothSides) shader.fragmentShader = shader.fragmentShader.replace('#include <normal_fragment_begin>', THREE.ShaderChunk.normal_fragment_begin.replace(/normal \*= faceDirection;/g, ''));
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 aLight;\nvarying vec3 vLight;\nvarying vec3 vWorld;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vLight = aLight;
vec4 surfWorld = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
surfWorld = instanceMatrix * surfWorld;
#endif
vWorld = (modelMatrix * surfWorld).xyz;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vLight;\nvarying vec3 vWorld;\n${SURFACE_NOISE}\n${SURFACE_PATCHES}`)
      // Large, soft patches of lighter/darker and warmer/cooler color, so a
      // repeated texture doesn't show the same tile over and over.
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= surfaceVariation(vWorld);')
      // Lamp light lights the surface color (diffuseColor already includes the texture and AO).
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += diffuseColor.rgb * vLight;');
  };
  mat.customProgramCacheKey = () => `baked-light-${mat.type}${sameBothSides ? '-2s' : ''}`;
}

/** The water's clock (seconds), shared by every water surface. Set by animateMaterials. */
export const waterTime = { value: 0 };

/**
 * Turns a baked-light material into water: moving waves (several swells plus
 * fine ripples, by world position, calmer in the distance so it doesn't
 * shimmer), strong reflections of the sky, sharp sun glints, and more
 * see-through and greener when you look straight down into it.
 */
export function addWaterSurface(mat: THREE.MeshStandardMaterial): void {
  addBakedLighting(mat);
  const base = mat.onBeforeCompile;
  mat.defines = { ...(mat.defines ?? {}), WATER: '' };
  mat.onBeforeCompile = (shader, renderer) => {
    base.call(mat, shader, renderer);
    shader.uniforms.uWaterTime = waterTime;
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', `uniform float uWaterTime;\n${WATER_WAVES}\nvoid main() {`)
      .replace(
        'diffuseColor.rgb *= surfaceVariation(vWorld);',
        `{
  // Looking straight down: you see into it (greener, clearer). At a low angle: darker, more solid.
  float facing = abs(normalize(cameraPosition - vWorld).y);
  diffuseColor.rgb = mix(vec3(0.016, 0.07, 0.085), vec3(0.06, 0.2, 0.19), facing);
  diffuseColor.a *= mix(0.97, 0.86, facing);
}`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
{
  vec3 faceN = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
  if (abs(faceN.y) > 0.7) {
    vec2 g = waterSlope(vWorld.xz, length(vWorld - cameraPosition));
    vec3 nW = normalize(vec3(-g.x, 1.0, -g.y));
    normal = normalize((viewMatrix * vec4(nW, 0.0)).xyz);
  }
}`,
      )
      // Brighter reflections of the sky than other surfaces get.
      .replace('#include <lights_fragment_maps>', '#include <lights_fragment_maps>\n#if defined( RE_IndirectSpecular )\nradiance *= 3.5;\n#endif');
  };
  mat.customProgramCacheKey = () => `water-${mat.type}`;
}

/** GLSL: the water's slope (for its normal) at a point, from moving waves. */
const WATER_WAVES = `
vec2 waveSlope(vec2 p, vec2 d, float k, float w, float a) {
  return d * (k * a * cos(dot(d, p) * k + uWaterTime * w));
}
vec2 waterSlope(vec2 p, float dist) {
  vec2 g = vec2(0.0);
  // Swells crossing at different angles and speeds.
  g += waveSlope(p, vec2(0.8, 0.6), 0.7, 1.1, 0.1);
  g += waveSlope(p, vec2(-0.55, 0.83), 1.5, 1.7, 0.055);
  g += waveSlope(p, vec2(0.2, -0.98), 2.9, 2.4, 0.03);
  g += waveSlope(p, vec2(-0.96, -0.28), 5.1, 3.3, 0.016);
  // Fine wind ripples (noise, drifting), only up close.
  float near = clamp(1.0 - dist / 45.0, 0.0, 1.0);
  if (near > 0.0) {
    vec3 q = vec3(p * 2.4 + vec2(uWaterTime * 0.4, uWaterTime * 0.25), uWaterTime * 0.35);
    float e = 0.12;
    float n0 = svNoise(q);
    g += vec2(svNoise(q + vec3(e * 2.4, 0.0, 0.0)) - n0, svNoise(q + vec3(0.0, e * 2.4, 0.0)) - n0) / e * 0.05 * near;
  }
  // Calmer far away (no shimmering).
  return g / (1.0 + dist * 0.035);
}
`;

/** GLSL: smooth random values by position (value noise). */
const SURFACE_NOISE = `
float svHash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float svNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(svHash(i), svHash(i + vec3(1, 0, 0)), f.x), mix(svHash(i + vec3(0, 1, 0)), svHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(svHash(i + vec3(0, 0, 1)), svHash(i + vec3(1, 0, 1)), f.x), mix(svHash(i + vec3(0, 1, 1)), svHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
`;

/**
 * GLSL: smooth random patches by world position (two sizes). The same noise
 * as above, but with its random values looked up in a small 3D picture
 * (patchNoise) instead of worked out: every pixel of the map needs 24 of them,
 * and the graphics card reads and blends 8 at a time.
 */
const SURFACE_PATCHES = `
uniform highp sampler3D uPatches;
float patchAt(vec3 x) {
  vec3 i = floor(x);
  vec3 f = x - i;
  return textureLod(uPatches, (i + f * f * (3.0 - 2.0 * f) + 0.5) / vec3(textureSize(uPatches, 0)), 0.0).r;
}
vec3 surfaceVariation(vec3 w) {
  float big = patchAt(w * 0.11);
  float mid = patchAt(w * 0.37 + 11.3);
  float v = (big - 0.5) * 0.16 + (mid - 0.5) * 0.12;
  float warm = (patchAt(w * 0.07 + 31.7) - 0.5) * 0.06;
  return vec3(1.0 + v + warm, 1.0 + v, 1.0 + v - warm);
}
`;

let patches: THREE.Data3DTexture | null = null;
/** The random values svHash gives around the middle of the map (repeating every 128 steps: 350 m or more). */
function patchNoise(): THREE.Data3DTexture {
  if (patches) return patches;
  const X = 128, Y = 64, Z = 128;
  const data = new Uint8Array(X * Y * Z);
  // Same arithmetic as the graphics card's (single precision).
  const f = Math.fround, fract = (v: number) => f(v - Math.floor(v));
  const axis = (n: number) => Array.from({ length: n }, (_, k) => f(fract(f(f((k < n / 2 ? k : k - n) * f(0.3183099)) + f(0.1))) * 17));
  const ax = axis(X), ay = axis(Y), az = axis(Z);
  let o = 0;
  for (const z of az) for (const y of ay) for (const x of ax) data[o++] = Math.round(fract(f(f(f(x * y) * z) * f(f(x + y) + z))) * 255);
  patches = new THREE.Data3DTexture(data, X, Y, Z);
  patches.format = THREE.RedFormat;
  patches.minFilter = patches.magFilter = THREE.LinearFilter;
  patches.wrapS = patches.wrapT = patches.wrapR = THREE.RepeatWrapping;
  patches.needsUpdate = true;
  return patches;
}

/**
 * GLSL for the soldiers' surfaces (by the body's rest position, so patterns
 * stay put on the body as it moves). Surface ids match SURF in characterModel.ts:
 * 1 cloth, 2 nylon, 3 skin, 4 hard plastic, 5 rubber, 6 metal.
 */
const CHARACTER_SURFACES = `
// Light-to-dark camo blotches on the uniform, a fine pattern on everything.
vec3 surfaceTone(vec3 p, float s) {
  if (s < 0.5) return vec3(1.0);
  float fine = svNoise(p * 90.0);
  if (s < 1.5) {
    float n = svNoise(p * 7.0) * 0.6 + svNoise(p * 16.0 + 7.0) * 0.4;
    float tone = mix(0.76, 1.0, smoothstep(0.4, 0.45, n));
    tone = mix(tone, 1.16, smoothstep(0.57, 0.62, n));
    return vec3(tone * (0.95 + fine * 0.1));
  }
  if (s < 2.5) return vec3(0.9 + fine * 0.18);
  if (s < 3.5) {
    // Skin: a little redder in places, a touch of stubble shadow low on the face.
    float blush = svNoise(p * 25.0);
    return vec3(1.0 + blush * 0.06, 0.97 + fine * 0.04, 0.95 + fine * 0.04);
  }
  if (s < 4.5) {
    // Hard plastic: worn lighter on edges and scuffs.
    float scuff = smoothstep(0.7, 0.8, svNoise(p * 40.0));
    return vec3(0.96 + scuff * 0.25);
  }
  if (s < 5.5) return vec3(0.92 + fine * 0.14);
  return vec3(1.0 + fine * 0.1);
}
float surfaceRoughness(float s) {
  if (s < 0.5) return 0.72;
  if (s < 1.5) return 0.92;
  if (s < 2.5) return 0.8;
  if (s < 3.5) return 0.55;
  if (s < 4.5) return 0.42;
  if (s < 5.5) return 0.88;
  return 0.35;
}
// Tiny bumps (meters): woven fabric, nylon weave, grain on rubber and skin.
float surfaceHeight(vec3 p, float s) {
  if (s < 0.5 || s > 5.5) return 0.0;
  float fade = 1.0 - smoothstep(0.004, 0.012, length(fwidth(p)));
  if (s < 1.5) return (sin(p.x * 900.0 + p.y * 900.0) * sin(p.y * 900.0 - p.z * 900.0)) * 0.00012 * fade + svNoise(p * 60.0) * 0.0015;
  if (s < 2.5) return (sin(p.x * 1300.0) + sin(p.y * 1300.0) + sin(p.z * 1300.0)) * 0.00008 * fade + svNoise(p * 50.0) * 0.001;
  if (s < 3.5) return svNoise(p * 220.0) * 0.0003 * fade;
  if (s < 4.5) return svNoise(p * 30.0) * 0.0012;
  return svNoise(p * 160.0) * 0.0005 * fade;
}
`;

/**
 * Characters: per-vertex glow (visors, lights) and a per-character "lamp
 * light" tint, so characters pick up the colored light of nearby lamps
 * without any real (expensive) lights in the scene.
 */
export type CharacterMaterial = (THREE.MeshStandardMaterial | THREE.MeshLambertMaterial) & { lampLight: THREE.Color };

export function makeCharacterMaterial(kind: 'standard' | 'lambert' = 'standard', surfaces = false): CharacterMaterial {
  const mat = (
    kind === 'lambert'
      ? new THREE.MeshLambertMaterial({ vertexColors: true })
      : new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.05 })
  ) as CharacterMaterial;
  mat.lampLight = new THREE.Color(0, 0, 0);
  if (surfaces) mat.defines = { CHAR_SURFACES: '' };
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uLamp = { value: mat.lampLight };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;\n#ifdef CHAR_SURFACES\nattribute float aSurf;\nvarying float vSurf;\nvarying vec3 vRest;\n#endif')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;\n#ifdef CHAR_SURFACES\nvSurf = aSurf;\nvRest = position;\n#endif');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform vec3 uLamp;\nvarying float vGlow;\n#ifdef CHAR_SURFACES\nvarying float vSurf;\nvarying vec3 vRest;\n${SURFACE_NOISE}\n${CHARACTER_SURFACES}\n#endif`)
      .replace('#include <color_fragment>', '#include <color_fragment>\n#ifdef CHAR_SURFACES\ndiffuseColor.rgb *= surfaceTone(vRest, vSurf);\n#endif')
      .replace(
        '#include <roughnessmap_fragment>',
        '#include <roughnessmap_fragment>\n#ifdef CHAR_SURFACES\nroughnessFactor = surfaceRoughness(vSurf);\n#endif',
      )
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\n#ifdef CHAR_SURFACES\nmetalnessFactor = vSurf > 5.5 ? 0.8 : 0.03;\n#endif')
      // Fine relief (fabric weave, scuffs) by bending the surface normal; fades out with distance.
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
#ifdef CHAR_SURFACES
{
  float hgt = surfaceHeight(vRest, vSurf);
  vec3 dpdx = dFdx(-vViewPosition), dpdy = dFdy(-vViewPosition);
  float dhx = dFdx(hgt), dhy = dFdy(hgt);
  vec3 r1 = cross(dpdy, normal), r2 = cross(normal, dpdx);
  float det = dot(dpdx, r1);
  vec3 grad = sign(det) * (dhx * r1 + dhy * r2);
  normal = normalize(abs(det) * normal - grad);
}
#endif`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vColor.rgb * vGlow + diffuseColor.rgb * uLamp;',
      );
  };
  mat.customProgramCacheKey = () => `character-${mat.type}${surfaces ? '-surf' : ''}`;
  return mat;
}

/**
 * First-person gun surfaces, so they read as real finished parts instead of
 * flat colored blocks (worked out in the shader from each part's own shape,
 * so no texture coordinates are needed):
 * - metal: fine brushed lines along the gun, light speckled wear
 * - dark (polymer): a stippled, grippy texture
 * - wood: grain along the gun
 * - every edge is worn a little brighter and smoother (paint rubbed off), which
 *   catches the light and outlines each part.
 * Camos and glove colors keep working: this only adds detail on top.
 */
export type GunSurface = 'metal' | 'dark' | 'wood';
const GUN_NOISE = /* glsl */ `
varying vec3 vGunPos;
float gunHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float gunNoise(vec3 x) {
  vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(gunHash(i), gunHash(i + vec3(1,0,0)), f.x), mix(gunHash(i + vec3(0,1,0)), gunHash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(gunHash(i + vec3(0,0,1)), gunHash(i + vec3(1,0,1)), f.x), mix(gunHash(i + vec3(0,1,1)), gunHash(i + vec3(1,1,1)), f.x), f.y), f.z);
}
`;
export function addGunSurface(mat: THREE.MeshStandardMaterial, kind: GunSurface): void {
  const prev = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, renderer) => {
    prev?.call(mat, shader, renderer);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGunPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGunPos = position;');
    const height =
      kind === 'metal'
        ? // Brushed: long streaks along the barrel (z), plus a little grain.
          'gunNoise(vGunPos * vec3(420.0, 420.0, 9.0)) * 0.75 + gunNoise(vGunPos * 260.0) * 0.25'
        : kind === 'wood'
          ? // Grain: wavy stripes along the stock.
            'sin(vGunPos.y * 320.0 + gunNoise(vGunPos * vec3(30.0, 30.0, 5.0)) * 7.0) * 0.5 + 0.5'
          : // Stippled polymer.
            'gunNoise(vGunPos * 520.0) * 0.6 + gunNoise(vGunPos * 90.0) * 0.4';
    const bump = kind === 'metal' ? 0.00012 : kind === 'wood' ? 0.0002 : 0.00018;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${GUN_NOISE}`)
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
{
  float h = ${height};
  // Bump from screen-space slopes (works on any shape, no tangents needed).
  vec3 dpx = dFdx(-vViewPosition), dpy = dFdy(-vViewPosition);
  float dhx = dFdx(h), dhy = dFdy(h);
  vec3 r1 = cross(dpy, normal), r2 = cross(normal, dpx);
  float det = dot(dpx, r1);
  vec3 grad = sign(det) * (dhx * r1 + dhy * r2) * ${bump.toFixed(4)};
  normal = normalize(abs(det) * normal - grad);
  // Worn edges: where the surface bends sharply (the rounded corners).
  float edge = clamp(length(fwidth(nonPerturbedNormal)) * 1.2 - 0.3, 0.0, 1.0);
  float wear = edge * (0.5 + 0.5 * gunNoise(vGunPos * 160.0));
  // A gentle color variation (worn, handled surfaces are never one flat color).
  diffuseColor.rgb *= ${kind === 'wood' ? '0.8 + 0.3 * h' : '0.93 + 0.14 * h'};
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 1.35 + 0.015, wear * ${kind === 'wood' ? '0.3' : '0.45'});
  roughnessFactor = clamp(roughnessFactor * (0.85 + 0.3 * h) - wear * 0.2, 0.05, 1.0);
  ${kind === 'metal' ? 'metalnessFactor = clamp(metalnessFactor + wear * 0.35, 0.0, 1.0);' : ''}
}`,
      );
  };
  mat.customProgramCacheKey = () => `gun-${kind}-${mat.map ? 'map' : 'nomap'}`;
  mat.needsUpdate = true;
}
