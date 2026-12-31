import * as THREE from 'three';
import type { SurfaceId } from '../assets/materials';

/**
 * Draws the map nearest-first. The graphics card skips a pixel when something
 * nearer is already there, but the map's pieces all share one position, so
 * three.js can't tell which is nearest: walls and ground were fully lit and
 * then painted over by whatever stood in front of them (nearly half the work
 * on some maps). The picture is the same in any order.
 */

/**
 * Surfaces in the order they're drawn; within each, the nearest piece first.
 * Big walls hide the most, so they go early; what they mostly cover goes late.
 *
 * Where two surfaces lie exactly on top of each other (or so close that, far
 * away, the graphics card can't tell which is in front), the first one drawn
 * stays, except that trim (door and window frames, sills) goes over the walls.
 * The order between surfaces is fixed for that reason: if it changed with
 * distance, such spots would flicker as you walk.
 */
const WALLS: SurfaceId[] = ['brick', 'panel', 'stone', 'ruin', 'timber', 'barnwood', 'wall', 'concrete', 'concreteWall', 'drywall', 'rock', 'container', 'corrugated', 'crate'];
// (Everything not listed goes here, by name.)
const TRIM: SurfaceId[] = ['planks', 'marble', 'chrome', 'paint'];
/** Cut-out leaves and grass. */
const CUTOUTS: SurfaceId[] = ['needleCard', 'leafCard', 'grassCard'];
/** The flat surface right behind raised bricks, panels and boards. */
const BACKING: SurfaceId[] = ['mortar', 'seam'];
/** Ground: seen at a low angle, with nearly everything else standing in front of it. */
const GROUND: SurfaceId[] = ['tile', 'carpet', 'floor', 'asphalt', 'dirt', 'snow', 'grass', 'forest'];

const LAST = [...TRIM, ...CUTOUTS, ...BACKING, ...GROUND];

/** Steps between surfaces; far bigger than any distance on a map. (The skyline and sky come after: see Sky.ts.) */
const STEP = 10_000;
export const SKYLINE_ORDER = STEP * 1000;
export const SKY_ORDER = STEP * 1001;

interface Piece {
  mesh: THREE.Mesh;
  box: THREE.Box3;
  /** Where its surface comes in the order. */
  place: number;
}

const eye = new THREE.Vector3();

/** Remember the scene's map pieces (solid ones only: see-through ones have their own order). */
export function trackDrawOrder(scene: THREE.Scene, meshes: THREE.Mesh[]): void {
  const solid = meshes.filter((m) => !(m.material as THREE.Material).transparent);
  const names = [...new Set(solid.map((m) => m.userData.mapSurface as SurfaceId))];
  const others = names.filter((n) => !WALLS.includes(n) && !LAST.includes(n)).sort();
  const order = [...others, ...WALLS, ...LAST];
  scene.userData.drawOrder = solid.map((mesh): Piece => {
    const name = mesh.userData.mapSurface as SurfaceId, mat = mesh.material as THREE.Material;
    mat.depthFunc = TRIM.includes(name) || CUTOUTS.includes(name) ? THREE.LessEqualDepth : THREE.LessDepth;
    // What's behind or under other things: pushed back by the smallest step there is, so it never wins over them.
    mat.polygonOffset = BACKING.includes(name) || GROUND.includes(name);
    mat.polygonOffsetUnits = 1;
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    return { mesh, box: mesh.geometry.boundingBox!, place: order.indexOf(name) + 1 };
  });
}

/** Call before drawing the scene: nearest pieces first, within each surface. */
export function updateDrawOrder(scene: THREE.Scene, camera: THREE.Camera): void {
  const pieces = scene.userData.drawOrder as Piece[] | undefined;
  if (!pieces) return;
  camera.updateMatrixWorld();
  eye.setFromMatrixPosition(camera.matrixWorld);
  for (const p of pieces) p.mesh.renderOrder = p.place * STEP + p.box.distanceToPoint(eye);
}
