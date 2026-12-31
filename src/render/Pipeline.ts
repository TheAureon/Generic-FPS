import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { CONFIG } from '../config';
import { updateDrawOrder } from './drawOrder';
import { useFastShadows } from './fastShading';
import { currentQuality, type QualityProfile } from './quality';
import type { Sky } from './Sky';

/**
 * How the world gets drawn, depending on the Graphics setting:
 * - Low: plain rendering, cheaper materials, no shadows
 * - Medium: shadows, soft reflections of the surroundings, and color grading
 *   (warm light, cool shadows, a gentle vignette)
 * - High: all of that, plus ambient occlusion (soft shading where things
 *   meet: corners, under furniture, around characters' feet), sharper
 *   soft-edged shadows, and a "bloom" glow around lamps, visors and flashes
 */
export class RenderPipeline {
  private env: THREE.Texture;
  private pmrem: THREE.PMREMGenerator;
  private post: Post | null = null;
  private postKey = '';
  private dirty = false;
  private size = new THREE.Vector2();

  constructor(private renderer: THREE.WebGLRenderer) {
    useFastShadows(renderer);
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.env = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  }

  /** Graphics setting changed: shadows and materials need new shaders. */
  qualityChanged(): void {
    const q = currentQuality();
    this.renderer.shadowMap.type = q.softShadows ? THREE.PCFSoftShadowMap : THREE.PCFShadowMap;
    this.renderer.shadowMap.enabled = CONFIG.render.shadows && q.shadows;
    this.dirty = true;
  }

  /** Draw a scene to the screen (the gun is drawn on top afterwards). */
  render(scene: THREE.Scene, camera: THREE.Camera, extraScenes: THREE.Scene[] = []): void {
    const q = currentQuality();
    const r = this.renderer;
    // Reflections: of the scene's own sky if it has one (made once per
    // scene), otherwise a soft studio-like light. Kept faint so the baked
    // lighting stays in charge.
    let env: THREE.Texture | null = null;
    if (q.envMap) {
      const sky = scene.userData.sky as Sky | undefined;
      // (Kept on the scene, and freed with it: see freeScene in render/dispose.ts.)
      if (sky) {
        if (!scene.userData.skyEnvTarget) {
          // The sky is captured once from a throwaway scene, which is freed straight after.
          const capture = sky.reflectionScene();
          scene.userData.skyEnvTarget = this.pmrem.fromScene(capture, 0, 0.1, 500);
          capture.traverse((o) => {
            if (o instanceof THREE.Mesh) {
              o.geometry.dispose();
              (o.material as THREE.Material).dispose();
            }
          });
        }
        env = (scene.userData.skyEnvTarget as THREE.WebGLRenderTarget).texture;
      }
      else env = this.env;
    }
    if (scene.environment !== env) {
      scene.environment = env;
      scene.environmentIntensity = scene.userData.sky ? 0.35 : 0.2;
    }
    if (this.dirty) {
      this.dirty = false;
      for (const s of [scene, ...extraScenes]) {
        s.traverse((o) => {
          const m = (o as THREE.Mesh).material;
          if (Array.isArray(m)) m.forEach((x) => (x.needsUpdate = true));
          else if (m) m.needsUpdate = true;
        });
      }
    }

    updateDrawOrder(scene, camera);

    // Low: straight to the screen.
    if (!q.bloom && !q.grade) {
      r.clear();
      r.render(scene, camera);
      return;
    }
    const post = this.ensurePost(q);
    post.render(scene, camera);
  }

  private ensurePost(q: QualityProfile): Post {
    const key = `${q.bloom}|${q.ao}|${q.grade}`;
    if (this.post && this.postKey !== key) {
      this.post.dispose();
      this.post = null;
    }
    if (!this.post) {
      this.postKey = key;
      this.post = new Post(this.renderer, q);
    }
    const r = this.renderer;
    r.getSize(this.size);
    const ratio = r.getPixelRatio();
    this.post.setSize(Math.floor(this.size.x * ratio), Math.floor(this.size.y * ratio));
    return this.post;
  }
}

/**
 * Medium and High: the scene is drawn into an off-screen picture (with
 * smoothed edges), then finished in as few full-screen steps as possible.
 *
 * The finishing used to be a chain of separate full-screen steps (copy,
 * shade the corners, tame bright pixels, add the glow, color-grade, then
 * tone-map to the screen), each one reading and writing the whole picture,
 * and each into an edge-smoothed picture that has 4 values per pixel. Now
 * the corner shading, glow and grading are worked out the same way, but all
 * put together in one last step straight to the screen. Same math, same
 * resolution, same picture; far less reading and writing per frame.
 */
class Post {
  private target: THREE.WebGLRenderTarget;
  private gtao: GTAOPass | null = null;
  private bloom: UnrealBloomPass | null = null;
  private highPass: THREE.ShaderMaterial | null = null;
  private finish: THREE.ShaderMaterial;
  private quad: FullScreenQuad;
  private gradeKey: unknown = undefined;
  private width = 0;
  private height = 0;
  private outputKey = '';
  private clearColor = new THREE.Color();

  constructor(private renderer: THREE.WebGLRenderer, q: QualityProfile) {
    this.target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
    // The ambient occlusion reads the depth of the scene as it was drawn.
    if (q.ao) this.target.depthTexture = new THREE.DepthTexture(1, 1);

    const defines: Record<string, string> = {};
    if (q.ao) {
      defines.USE_AO = '';
      // Ambient occlusion, worked out at half resolution (it's soft anyway).
      const gtao = new GTAOPass(new THREE.Scene(), new THREE.PerspectiveCamera(), 2, 2);
      // Work from the depth of the picture just drawn, instead of drawing the
      // whole scene a second time (every wall, prop and soldier) just for this.
      // The surface directions it needs are worked out from that depth.
      gtao.setGBuffer(this.target.depthTexture!);
      (gtao as unknown as { normalRenderTarget: THREE.WebGLRenderTarget }).normalRenderTarget.dispose(); // (its own extra drawing went into this: not needed now)
      gtao.updateGtaoMaterial({ radius: 0.55, distanceExponent: 1.4, thickness: 1.2, scale: 1.1, samples: 12 });
      shareNormals(gtao);
      // Only work out the shading here; it's applied in the last step.
      gtao.output = GTAOPass.OUTPUT.Off;
      gtao.blendIntensity = 0.85;
      this.gtao = gtao;
    }
    // Only really bright things glow (lamp panels, visors, flashes, sparks).
    if (q.bloom) {
      defines.USE_BLOOM = '';
      this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.45, 0.5, 1.0);
      // What glows is picked from the finished scene (with the corner shading,
      // and impossibly bright pixels tamed first, as before).
      const hp = this.bloom.materialHighPassFilter;
      this.highPass = new THREE.ShaderMaterial({
        defines: { ...defines },
        uniforms: {
          tDiffuse: { value: null },
          tAO: { value: null },
          aoIntensity: { value: 0 },
          luminosityThreshold: hp.uniforms.luminosityThreshold,
          smoothWidth: hp.uniforms.smoothWidth,
          defaultColor: hp.uniforms.defaultColor,
          defaultOpacity: hp.uniforms.defaultOpacity,
        },
        vertexShader: QUAD_VERTEX,
        fragmentShader: HIGH_PASS_FRAGMENT,
      });
    }
    if (q.grade) defines.USE_GRADE = '';
    this.finish = new THREE.ShaderMaterial({
      name: 'FinishShader',
      defines,
      uniforms: {
        tDiffuse: { value: null },
        tAO: { value: null },
        aoIntensity: { value: 0 },
        tBloom: { value: null },
        toneMappingExposure: { value: 1 },
        ...THREE.UniformsUtils.clone(GRADE_UNIFORMS),
      },
      vertexShader: QUAD_VERTEX,
      fragmentShader: FINISH_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      // (Tone mapping is done in the shader itself, as in three.js's OutputPass.)
      toneMapped: false,
    });
    this.quad = new FullScreenQuad(this.finish);
  }

  setSize(w: number, h: number): void {
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.target.setSize(w, h);
    // (Both take the full size and work at half of it inside, as before.)
    this.gtao?.setSize(Math.max(1, Math.floor(w / 2)), Math.max(1, Math.floor(h / 2)));
    this.bloom?.setSize(w, h);
  }

  render(scene: THREE.Scene, camera: THREE.Camera): void {
    const r = this.renderer;
    // 1. The scene, with smoothed edges.
    r.setRenderTarget(this.target);
    r.clear();
    r.render(scene, camera);

    // 2. Soft shading where things meet (worked out, not yet applied).
    const fin = this.finish.uniforms;
    if (this.gtao) {
      this.gtao.scene = scene;
      this.gtao.camera = camera;
      this.gtao.render(r, this.target, this.target, 0, false);
      fin.tAO.value = this.gtao.pdRenderTarget.texture;
      fin.aoIntensity.value = this.gtao.blendIntensity;
    }

    // 3. The glow around bright things (worked out, not yet applied).
    if (this.bloom && this.highPass) {
      const hp = this.highPass.uniforms;
      hp.tDiffuse.value = this.target.texture;
      hp.tAO.value = fin.tAO.value;
      hp.aoIntensity.value = fin.aoIntensity.value;
      fin.tBloom.value = renderBloom(r, this.bloom, this.highPass, this.clearColor);
    }

    // 4. Put it all together, color-grade and tone-map, straight to the screen.
    this.updateGrade(scene);
    this.updateOutput();
    fin.tDiffuse.value = this.target.texture;
    fin.toneMappingExposure.value = r.toneMappingExposure;
    r.setRenderTarget(null);
    this.quad.material = this.finish;
    this.quad.render(r);
  }

  /** Tone mapping and color space, as the renderer is set up (like three.js's OutputPass). */
  private updateOutput(): void {
    const r = this.renderer;
    const key = `${r.toneMapping}|${r.outputColorSpace}`;
    if (key === this.outputKey) return;
    this.outputKey = key;
    const d = this.finish.defines;
    for (const k of Object.values(TONE_DEFINES)) delete d[k];
    delete d.SRGB_TRANSFER;
    if (THREE.ColorManagement.getTransfer(r.outputColorSpace) === THREE.SRGBTransfer) d.SRGB_TRANSFER = '';
    const tm = TONE_DEFINES[r.toneMapping];
    if (tm) d[tm] = '';
    this.finish.needsUpdate = true;
  }

  /** Color grading follows the map's light: highlights take the sun's color, shadows the sky's. */
  private updateGrade(scene: THREE.Scene): void {
    if (!('USE_GRADE' in this.finish.defines)) return;
    const sky = scene.userData.sky as Sky | undefined;
    const key = sky ? sky.def : null;
    if (this.gradeKey === key) return;
    this.gradeKey = key;
    const u = this.finish.uniforms;
    const sun = new THREE.Color(sky?.def.sunColor ?? 0xfff1dd);
    const zen = new THREE.Color(sky?.def.zenith ?? 0x4a7fbf);
    const norm = (c: THREE.Color) => c.multiplyScalar(3 / (c.r + c.g + c.b + 1e-3));
    u.highlightTint.value.copy(norm(new THREE.Color(1, 1, 1).lerp(sun, 0.4)));
    // Shadows only slightly cool (a warm room shouldn't turn blue).
    u.shadowTint.value.copy(norm(new THREE.Color(1, 0.99, 0.97).lerp(zen, 0.1)));
  }

  dispose(): void {
    this.target.depthTexture?.dispose();
    this.target.dispose();
    this.gtao?.dispose();
    this.bloom?.dispose();
    this.highPass?.dispose();
    this.finish.dispose();
    this.quad.dispose();
  }
}

/**
 * The corner shading has two steps: work out the shading, then smooth it. The
 * smoothing compares each spot with 16 around it, and used to work out which
 * way the surface faces at every one of them from scratch (9 depth reads
 * each). The first step already works that out once per spot, so now it keeps
 * the answer in a second picture for the smoothing to read.
 */
function shareNormals(gtao: GTAOPass): void {
  const old = gtao.gtaoRenderTarget;
  const target = new THREE.WebGLRenderTarget(old.width, old.height, { type: THREE.HalfFloatType, count: 2 });
  // (Directions are read as they are, not blended between spots.)
  target.textures[1].minFilter = target.textures[1].magFilter = THREE.NearestFilter;
  old.dispose();
  gtao.gtaoRenderTarget = target;
  const ao = gtao.gtaoMaterial, smooth = gtao.pdMaterial;
  ao.fragmentShader = ao.fragmentShader
    .replace('varying vec2 vUv;', 'varying vec2 vUv;\nlayout(location = 1) out vec4 outNormal;')
    .replace('gl_FragColor = FRAGMENT_OUTPUT;', 'gl_FragColor = FRAGMENT_OUTPUT;\noutNormal = vec4(viewNormal, 1.0);');
  smooth.uniforms.tDiffuse.value = target.textures[0];
  smooth.uniforms.tNormal.value = target.textures[1];
  smooth.fragmentShader = smooth.fragmentShader.replace('vec3 sampleNormal = getViewNormal(sampleUv);', 'vec3 sampleNormal = textureLod(tNormal, sampleUv, 0.0).xyz;');
}

const TONE_DEFINES: Partial<Record<THREE.ToneMapping, string>> = {
  [THREE.LinearToneMapping]: 'LINEAR_TONE_MAPPING',
  [THREE.ReinhardToneMapping]: 'REINHARD_TONE_MAPPING',
  [THREE.CineonToneMapping]: 'CINEON_TONE_MAPPING',
  [THREE.ACESFilmicToneMapping]: 'ACES_FILMIC_TONE_MAPPING',
  [THREE.AgXToneMapping]: 'AGX_TONE_MAPPING',
  [THREE.NeutralToneMapping]: 'NEUTRAL_TONE_MAPPING',
};

/**
 * The glow, as three.js's UnrealBloomPass works it out (same steps, sizes
 * and blur), except that it's left in its own picture for the last step to
 * add, instead of being added onto the full-size scene in a step of its own.
 */
function renderBloom(r: THREE.WebGLRenderer, b: UnrealBloomPass, highPass: THREE.ShaderMaterial, oldClear: THREE.Color): THREE.Texture {
  r.getClearColor(oldClear);
  const oldAlpha = r.getClearAlpha();
  const oldAutoClear = r.autoClear;
  r.autoClear = false;
  r.setClearColor(b.clearColor, 0);
  const quad = b.fsQuad;
  // 1. The bright parts.
  highPass.uniforms.luminosityThreshold.value = b.threshold;
  quad.material = highPass;
  r.setRenderTarget(b.renderTargetBright);
  r.clear();
  quad.render(r);
  // 2. Blur them, at smaller and smaller sizes.
  let input = b.renderTargetBright;
  for (let i = 0; i < b.nMips; i++) {
    const m = b.separableBlurMaterials[i];
    quad.material = m;
    m.uniforms.colorTexture.value = input.texture;
    m.uniforms.direction.value = BLUR.BlurDirectionX;
    r.setRenderTarget(b.renderTargetsHorizontal[i]);
    r.clear();
    quad.render(r);
    m.uniforms.colorTexture.value = b.renderTargetsHorizontal[i].texture;
    m.uniforms.direction.value = BLUR.BlurDirectionY;
    r.setRenderTarget(b.renderTargetsVertical[i]);
    r.clear();
    quad.render(r);
    input = b.renderTargetsVertical[i];
  }
  // 3. Combine the blurs into the glow.
  const c = b.compositeMaterial;
  quad.material = c;
  c.uniforms.bloomStrength.value = b.strength;
  c.uniforms.bloomRadius.value = b.radius;
  c.uniforms.bloomTintColors.value = b.bloomTintColors;
  r.setRenderTarget(b.renderTargetsHorizontal[0]);
  r.clear();
  quad.render(r);
  r.setClearColor(oldClear, oldAlpha);
  r.autoClear = oldAutoClear;
  return b.renderTargetsHorizontal[0].texture;
}

const BLUR = UnrealBloomPass as unknown as { BlurDirectionX: THREE.Vector2; BlurDirectionY: THREE.Vector2 };

const QUAD_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;

/**
 * The scene as the earlier steps left it: with the corner shading applied
 * (GTAOPass's blend: multiply by mix(1, ao, intensity)) and, when there's a
 * glow, impossibly bright or broken pixels tamed first (the glow would turn
 * them into a white fog).
 */
const SCENE_COLOR = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform sampler2D tAO;
  uniform float aoIntensity;
  vec3 sceneTexel(vec3 c, vec2 uv) {
    #ifdef USE_AO
      c *= mix(vec3(1.0), texture2D(tAO, uv).rgb, aoIntensity);
    #endif
    #ifdef USE_BLOOM
      if (any(isnan(c)) || any(isinf(c))) c = vec3(0.0);
      c = clamp(c, 0.0, 12.0);
    #endif
    return c;
  }
  /** At a pixel of the full-size picture. */
  vec3 sceneColor(vec2 uv) {
    return sceneTexel(texture2D(tDiffuse, uv).rgb, uv);
  }
  /**
   * Read from a smaller picture (the glow's): the full-size pixels around
   * the spot, each finished as above and then blended, exactly like reading
   * the finished full-size picture used to.
   */
  vec3 sceneColorSmooth(vec2 uv) {
    vec2 size = vec2(textureSize(tDiffuse, 0));
    vec2 f = uv * size - 0.5;
    vec2 base = floor(f);
    vec2 w = f - base;
    ivec2 p = ivec2(base);
    ivec2 hi = ivec2(size) - 1;
    vec3 c[4];
    for (int i = 0; i < 4; i++) {
      ivec2 q = clamp(p + ivec2(i & 1, i >> 1), ivec2(0), hi);
      c[i] = sceneTexel(texelFetch(tDiffuse, q, 0).rgb, (vec2(q) + 0.5) / size);
    }
    return mix(mix(c[0], c[1], w.x), mix(c[2], c[3], w.x), w.y);
  }
`;

/** Picks out the bright parts for the glow (three.js's LuminosityHighPassShader, on the scene above). */
const HIGH_PASS_FRAGMENT = /* glsl */ `
  ${SCENE_COLOR}
  uniform vec3 defaultColor;
  uniform float defaultOpacity;
  uniform float luminosityThreshold;
  uniform float smoothWidth;
  varying vec2 vUv;
  void main() {
    vec4 texel = vec4(sceneColorSmooth(vUv), 1.0);
    float v = luminance(texel.xyz);
    vec4 outputColor = vec4(defaultColor.rgb, defaultOpacity);
    float alpha = smoothstep(luminosityThreshold, luminosityThreshold + smoothWidth, v);
    gl_FragColor = mix(outputColor, texel, alpha);
  }
`;

/**
 * The last step: scene (with corner shading) + glow, then color grading
 * (in linear light: a touch more color, warm highlights and cool shadows
 * from the sky, a gentle S-curve and a soft vignette), then tone mapping
 * and conversion for the screen.
 */
const GRADE_UNIFORMS = {
  saturation: { value: 1.12 },
  contrast: { value: 1.08 },
  vignette: { value: 0.32 },
  highlightTint: { value: new THREE.Color(1.03, 1.0, 0.95) },
  shadowTint: { value: new THREE.Color(0.95, 0.99, 1.06) },
};

const FINISH_FRAGMENT = /* glsl */ `
  ${SCENE_COLOR}
  uniform sampler2D tBloom;
  uniform float saturation, contrast, vignette;
  uniform vec3 highlightTint, shadowTint;
  varying vec2 vUv;
  #include <tonemapping_pars_fragment>
  void main() {
    vec3 c = sceneColor(vUv);
    #ifdef USE_BLOOM
      // (Added as UnrealBloomPass adds it: weighted by its own alpha.)
      vec4 glow = texture2D(tBloom, vUv);
      c += glow.rgb * glow.a;
    #endif
    #ifdef USE_GRADE
      c = max(c, vec3(0.0));
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(l), c, saturation);
      float t = l / (l + 0.35);
      c *= mix(shadowTint, highlightTint, t);
      // Contrast around middle grey (keeps blacks black, highlights bright).
      c = 0.18 * pow(c / 0.18 + 1e-5, vec3(contrast));
      vec2 d = vUv - 0.5;
      c *= 1.0 - vignette * smoothstep(0.15, 0.75, dot(d, d) * 2.0);
    #endif
    gl_FragColor = vec4(c, 1.0);
    #if defined( LINEAR_TONE_MAPPING )
      gl_FragColor.rgb = LinearToneMapping( gl_FragColor.rgb );
    #elif defined( REINHARD_TONE_MAPPING )
      gl_FragColor.rgb = ReinhardToneMapping( gl_FragColor.rgb );
    #elif defined( CINEON_TONE_MAPPING )
      gl_FragColor.rgb = CineonToneMapping( gl_FragColor.rgb );
    #elif defined( ACES_FILMIC_TONE_MAPPING )
      gl_FragColor.rgb = ACESFilmicToneMapping( gl_FragColor.rgb );
    #elif defined( AGX_TONE_MAPPING )
      gl_FragColor.rgb = AgXToneMapping( gl_FragColor.rgb );
    #elif defined( NEUTRAL_TONE_MAPPING )
      gl_FragColor.rgb = NeutralToneMapping( gl_FragColor.rgb );
    #endif
    #ifdef SRGB_TRANSFER
      gl_FragColor = sRGBTransferOETF( gl_FragColor );
    #endif
  }
`;
