import * as THREE from 'three';

/**
 * The same lighting as three.js's, with the wasted work left out. Lighting is
 * worked out for every pixel, so on a sharp (Retina) screen this is where
 * nearly all of the frame time goes. Nothing here changes the picture:
 *
 * - Lights that are off are skipped. The muzzle flash and explosion lights are
 *   always in the scene (adding one mid-match would freeze the game while
 *   every shader is rebuilt), and three.js works them out in full for every
 *   pixel even at zero brightness.
 * - Surfaces facing away from a light don't look up its shadow (they get no
 *   light from it anyway).
 * - High's soft shadows blend 16 shadow-map pixels. The graphics card can
 *   compare and blend 4 of them in one read, so 4 reads give the same blend.
 * - The map's own shadows are kept from frame to frame (see useFastShadows).
 */

/** Replace a piece of a three.js shader; complains if a three.js update has changed it. */
function patch(chunk: keyof typeof THREE.ShaderChunk, edits: [string, string][]): void {
  let src = THREE.ShaderChunk[chunk] as string;
  for (const [from, to] of edits) {
    const next = src.replace(from, () => to);
    if (next === src) throw new Error(`fastShading: ${chunk} is not as expected (has three.js been updated?)`);
    src = next;
  }
  (THREE.ShaderChunk as Record<string, string>)[chunk] = src;
}

const RE_DIRECT = 'RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );';
const SUN_SHADOW = 'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ]';

const POINT = 'getPointLightInfo( pointLight, geometryPosition, directLight );';
const SPOT = 'getSpotLightInfo( spotLight, geometryPosition, directLight );';

/** The RE_Direct call that follows `after`, wrapped. */
function wrapNext(after: string, before: string, end: string): void {
  const src = THREE.ShaderChunk.lights_fragment_begin;
  const a = src.indexOf(after), at = a < 0 ? -1 : src.indexOf(RE_DIRECT, a);
  if (at < 0) throw new Error('fastShading: lights_fragment_begin is not as expected (has three.js been updated?)');
  THREE.ShaderChunk.lights_fragment_begin = src.slice(0, at) + before + RE_DIRECT + end + src.slice(at + RE_DIRECT.length);
}

// Point lights: nothing to do while the light is off, or out of its reach.
wrapNext(POINT, 'if ( directLight.visible ) { ', ' }\n\t\t}');
patch('lights_fragment_begin', [[POINT, `if ( pointLight.color != vec3( 0.0 ) ) {\n\t\t${POINT}`]]);
// Spot lights (the flashlight): only inside the beam.
wrapNext(SPOT, 'if ( directLight.visible ) { ', ' }');
// The sun: no shadow lookup on surfaces facing away from it.
patch('lights_fragment_begin', [[SUN_SHADOW, SUN_SHADOW.replace('receiveShadow )', 'receiveShadow && dot( geometryNormal, directLight.direction ) > 0.0 )')]]);

// Soft shadows (High): the 4 x 4 shadow-map pixels around the spot, weighted
// (1 - f, 1, 1, f) / 3 each way, in 4 reads that each compare and blend 2 x 2.
patch('shadowmap_pars_fragment', [
  ['uniform sampler2D directionalShadowMap[ NUM_DIR_LIGHT_SHADOWS ];', `
		#ifdef SHADOWMAP_TYPE_PCF_SOFT
			uniform sampler2DShadow directionalShadowMap[ NUM_DIR_LIGHT_SHADOWS ];
		#else
			uniform sampler2D directionalShadowMap[ NUM_DIR_LIGHT_SHADOWS ];
		#endif`],
  ['float getShadow( sampler2D shadowMap,', `
	#ifdef SHADOWMAP_TYPE_PCF_SOFT
	float getShadow( sampler2DShadow shadowMap, vec2 shadowMapSize, float shadowIntensity, float shadowBias, float shadowRadius, vec4 shadowCoord ) {
		shadowCoord.xyz /= shadowCoord.w;
		shadowCoord.z += shadowBias;
		if ( shadowCoord.x < 0.0 || shadowCoord.x > 1.0 || shadowCoord.y < 0.0 || shadowCoord.y > 1.0 || shadowCoord.z > 1.0 ) return 1.0;
		vec2 texelSize = vec2( 1.0 ) / shadowMapSize;
		vec2 at = shadowCoord.xy * shadowMapSize + 0.5;
		vec2 f = fract( at );
		// (The center of the pixel at the middle of the 4 x 4, up and left of the spot.)
		vec2 base = floor( at ) - 0.5;
		vec2 w0 = 2.0 - f, w1 = 1.0 + f;
		vec2 p0 = ( base - 1.0 + 1.0 / w0 ) * texelSize, p1 = ( base + 1.0 + f / w1 ) * texelSize;
		float shadow =
			w0.x * w0.y * textureLod( shadowMap, vec3( p0, shadowCoord.z ), 0.0 ) +
			w1.x * w0.y * textureLod( shadowMap, vec3( p1.x, p0.y, shadowCoord.z ), 0.0 ) +
			w0.x * w1.y * textureLod( shadowMap, vec3( p0.x, p1.y, shadowCoord.z ), 0.0 ) +
			w1.x * w1.y * textureLod( shadowMap, vec3( p1, shadowCoord.z ), 0.0 );
		return mix( 1.0, shadow / 9.0, shadowIntensity );
	}
	#endif

	float getShadow( sampler2D shadowMap,`],
]);

/** Part of a shadow map, in its pixels. */
type Rect = [x0: number, y0: number, x1: number, y1: number];

/**
 * A shadow map whose depth can be read with the graphics card's own shadow
 * comparison. three.js 0.170 draws depth twice (as colors, and as real depth
 * it then throws away) and only offers the colors to materials; this keeps the
 * real depth and offers that instead while the scene is drawn.
 */
class DepthShadowMap extends THREE.WebGLRenderTarget {
  private readonly colors: THREE.Texture;
  private readonly depths: THREE.DepthTexture;
  /** The same map with only the scenery in it, which doesn't move. */
  scenery: DepthShadowMap | null = null;
  /** The sun's place and the scenery that `scenery` was drawn for. */
  drawnFor = new THREE.Matrix4();
  drawnMeshes: THREE.Mesh[] | null = null;
  /** Where moving things were drawn last frame. */
  touched: Rect[] = [];

  constructor(width: number, height: number) {
    // (The colors aren't used: as small as they come.)
    super(width, height, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, format: THREE.RedFormat });
    this.colors = this.texture;
    const d = new THREE.DepthTexture(width, height, THREE.UnsignedIntType);
    d.minFilter = d.magFilter = THREE.LinearFilter;
    d.compareFunction = THREE.LessEqualCompare;
    this.depths = this.depthTexture = d;
  }

  /** What `texture` is: the depth (for materials to read) or the colors (while it's being drawn). */
  offerDepth(on: boolean): void {
    this.texture = on ? this.depths : this.colors;
  }

  override dispose(): void {
    this.offerDepth(false);
    super.dispose();
    this.depths.dispose();
    this.scenery?.dispose();
    this.scenery = null;
    this.drawnMeshes = null;
  }
}

/**
 * Makes a renderer's soft shadows (High) use the maps above. Call once, before
 * anything is drawn.
 *
 * Trees, walls and the rest of the scenery don't move, but their shadows were
 * drawn again every frame (in the forest that was half of all the work). Now
 * they're drawn once and kept, and again only when the shadowed area has moved
 * along with you. Each frame, the spots where something moving was last frame
 * are put back from the kept copy, and what moves is drawn on top.
 */
export function useFastShadows(renderer: THREE.WebGLRenderer): void {
  type Draw = (lights: THREE.Light[], scene: THREE.Scene, camera: THREE.Camera) => void;
  const shadows = renderer.shadowMap as THREE.WebGLShadowMap & { render: Draw };
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const draw = shadows.render;
  const moving: THREE.Mesh[] = [];

  /** Copy these parts of the kept scenery shadows into the map in use. */
  const restore = (map: DepthShadowMap, rects: Rect[]): void => {
    if (!rects.length) return;
    const fb = (t: THREE.WebGLRenderTarget) => (renderer.properties.get(t) as { __webglFramebuffer: WebGLFramebuffer }).__webglFramebuffer;
    const before = renderer.getRenderTarget();
    renderer.setRenderTarget(map);
    renderer.state.setScissorTest(false);
    renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, fb(map.scenery!));
    renderer.state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb(map));
    for (const [x0, y0, x1, y1] of rects) gl.blitFramebuffer(x0, y0, x1, y1, x0, y0, x1, y1, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    renderer.setRenderTarget(before);
  };

  shadows.render = (lights, scene, camera) => {
    if (!shadows.enabled) return;
    const soft = shadows.type === THREE.PCFSoftShadowMap;
    for (const l of lights) {
      const s = l.shadow;
      if (!s || !(l instanceof THREE.DirectionalLight)) continue;
      if (s.map instanceof DepthShadowMap && soft) s.map.offerDepth(false);
      else if (soft || s.map instanceof DepthShadowMap) {
        // (Graphics setting changed: the other kind of map is needed. three.js makes its own if there's none.)
        s.map?.dispose();
        s.map = null as unknown as THREE.WebGLRenderTarget;
        if (!soft) continue;
        // (No bigger than the graphics card allows, as three.js does.)
        const max = renderer.capabilities.maxTextureSize;
        s.mapSize.set(Math.min(s.mapSize.x, max), Math.min(s.mapSize.y, max));
        s.map = new DepthShadowMap(s.mapSize.x, s.mapSize.y);
        (s.camera as THREE.OrthographicCamera).updateProjectionMatrix();
      }
    }

    const scenery = scene.userData.scenery as THREE.Mesh[] | undefined;
    const sun = lights[0];
    const map = sun?.shadow?.map;
    if (soft && scenery && lights.length === 1 && sun instanceof THREE.DirectionalLight && map instanceof DepthShadowMap) drawKeeping(sun, map, scenery, scene, camera);
    else draw.call(shadows, lights, scene, camera);
    if (soft) for (const l of lights) if (l.shadow?.map instanceof DepthShadowMap) l.shadow.map.offerDepth(true);
  };

  function drawKeeping(sun: THREE.DirectionalLight, map: DepthShadowMap, scenery: THREE.Mesh[], scene: THREE.Scene, camera: THREE.Camera): void {
    const s = sun.shadow, all: Rect = [0, 0, map.width, map.height];
    s.updateMatrices(sun);
    const view = s.camera.matrixWorld;
    const isScenery = sceneryOf(scenery);
    moving.length = 0;
    scene.traverseVisible((o) => {
      // (Things that are drawn: the sun itself also says it casts shadows.)
      if (o.castShadow && (o as THREE.Mesh).geometry && !isScenery.has(o)) moving.push(o as THREE.Mesh);
    });

    if (map.drawnMeshes !== scenery || !map.drawnFor.equals(view)) {
      // The scenery, on its own, into the copy that's kept.
      const kept = (map.scenery ??= new DepthShadowMap(map.width, map.height));
      for (const o of moving) o.castShadow = false;
      s.map = kept;
      try {
        draw.call(shadows, [sun], scene, camera);
      } finally {
        s.map = map;
        for (const o of moving) o.castShadow = true;
      }
      map.drawnMeshes = scenery;
      map.drawnFor.copy(view);
      renderer.initRenderTarget(map);
      restore(map, [all]);
    } else restore(map, map.touched);

    // What moves, on top (without wiping the map first).
    map.touched = moving.map((o) => shadowRect(o, s.camera, map) ?? all);
    const clear = renderer.clear;
    for (const o of scenery) o.castShadow = false;
    renderer.clear = () => {};
    try {
      draw.call(shadows, [sun], scene, camera);
    } finally {
      renderer.clear = clear;
      for (const o of scenery) o.castShadow = true;
    }
  }
}

const sets = new WeakMap<THREE.Mesh[], Set<THREE.Object3D>>();
function sceneryOf(list: THREE.Mesh[]): Set<THREE.Object3D> {
  let set = sets.get(list);
  if (!set) sets.set(list, (set = new Set(list)));
  return set;
}

const ball = new THREE.Sphere(), centre = new THREE.Vector3();
/** The part of the shadow map an object can touch, or null if that isn't known (then: all of it). */
function shadowRect(o: THREE.Mesh, camera: THREE.Camera, map: THREE.WebGLRenderTarget): Rect | null {
  // (Same bounds three.js uses to skip objects out of view; it can't have been drawn outside them.)
  if (!o.frustumCulled) return null;
  const own = (o as unknown as { boundingSphere?: THREE.Sphere | null }).boundingSphere;
  if (own === undefined) {
    if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
    ball.copy(o.geometry.boundingSphere!);
  } else {
    // Soldiers and groups of copies.
    if (own === null) (o as THREE.SkinnedMesh).computeBoundingSphere();
    ball.copy((o as THREE.SkinnedMesh).boundingSphere!);
  }
  ball.applyMatrix4(o.matrixWorld);
  const cam = camera as THREE.OrthographicCamera;
  const rx = (ball.radius / (cam.right - cam.left)) * map.width + 2, ry = (ball.radius / (cam.top - cam.bottom)) * map.height + 2;
  centre.copy(ball.center).project(camera);
  const x = (centre.x * 0.5 + 0.5) * map.width, y = (centre.y * 0.5 + 0.5) * map.height;
  const clampX = (v: number) => Math.min(map.width, Math.max(0, v)), clampY = (v: number) => Math.min(map.height, Math.max(0, v));
  return [clampX(Math.floor(x - rx)), clampY(Math.floor(y - ry)), clampX(Math.ceil(x + rx)), clampY(Math.ceil(y + ry))];
}
