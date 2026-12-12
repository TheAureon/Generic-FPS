import * as THREE from 'three';
import type { MapDef } from './MapTypes';

/**
 * Where the water is on a map (lakes, rivers, streams, the sea), so the game
 * can make splashes: bullets crossing the surface, and people wading through.
 */

export interface WaterArea {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** Height of the surface at a point (rivers on ramps slope). */
  top(x: number, z: number): number;
}

/** All the water surfaces of a map (boxes and ramps made of 'water'). */
export function findWater(def: MapDef): WaterArea[] {
  const out: WaterArea[] = [];
  for (const b of def.boxes) {
    if (b.material !== 'water' || b.model) continue;
    const y = b.y + b.h;
    out.push({ minX: b.x - b.w / 2, maxX: b.x + b.w / 2, minZ: b.z - b.d / 2, maxZ: b.z + b.d / 2, top: () => y });
  }
  for (const r of def.ramps) {
    if (r.material !== 'water') continue;
    const minX = r.x - r.w / 2, maxX = r.x + r.w / 2, minZ = r.z - r.d / 2, maxZ = r.z + r.d / 2;
    const top = (x: number, z: number) => {
      let t: number;
      switch (r.dir) {
        case '+x': t = (x - minX) / (maxX - minX); break;
        case '-x': t = (maxX - x) / (maxX - minX); break;
        case '+z': t = (z - minZ) / (maxZ - minZ); break;
        case '-z': t = (maxZ - z) / (maxZ - minZ); break;
      }
      return r.low + (r.high - r.low) * Math.min(1, Math.max(0, t));
    };
    out.push({ minX, maxX, minZ, maxZ, top });
  }
  return out;
}

/** The water surface height right here, or null if there's no water. */
export function waterAt(areas: readonly WaterArea[], x: number, z: number): number | null {
  let best: number | null = null;
  for (const a of areas) {
    if (x < a.minX || x > a.maxX || z < a.minZ || z > a.maxZ) continue;
    const y = a.top(x, z);
    if (best === null || y > best) best = y;
  }
  return best;
}

/**
 * Where a straight line (a bullet's path) first goes down through the water
 * surface, or null. Checks points along the path (fine enough for splashes).
 */
export function waterCrossing(areas: readonly WaterArea[], from: THREE.Vector3, to: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 | null {
  if (!areas.length) return null;
  // Quick out: the whole path is above the highest water.
  let maxTop = -Infinity;
  for (const a of areas) maxTop = Math.max(maxTop, a.top(a.minX, a.minZ), a.top(a.maxX, a.maxZ));
  if (Math.min(from.y, to.y) > maxTop) return null;
  const len = from.distanceTo(to);
  const steps = Math.min(400, Math.ceil(len / 0.5));
  let prevAbove = true;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = from.x + (to.x - from.x) * t, y = from.y + (to.y - from.y) * t, z = from.z + (to.z - from.z) * t;
    const top = waterAt(areas, x, z);
    const above = top === null || y > top;
    if (!above && prevAbove && i > 0 && top !== null) return out.set(x, top, z);
    prevAbove = above;
  }
  return null;
}
