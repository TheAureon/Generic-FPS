import * as THREE from 'three';
import type { WeaponId } from '../config';
import { customWeaponModel } from './customModels';
import { mergeMeshes } from './mergeMeshes';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

/**
 * Low-poly gun models built from boxes and cylinders.
 * Convention: the gun points down -Z, and has a child object named 'muzzle'
 * at the tip of the barrel (used for muzzle flash and tracers).
 *
 * Real 3D models: put a .glb file in src/assets/models/weapons/ (see the
 * README there) and it's used instead of these, automatically.
 */

/** The built-in guns' materials (the first-person view paints copies of metal/dark/wood with camos). */
export const mats = {
  metal: new THREE.MeshStandardMaterial({ color: 0x555b63, metalness: 0.75, roughness: 0.3 }),
  dark: new THREE.MeshStandardMaterial({ color: 0x26282b, metalness: 0.2, roughness: 0.48 }),
  wood: new THREE.MeshStandardMaterial({ color: 0x7a4e28, metalness: 0, roughness: 0.7 }),
  accent: new THREE.MeshStandardMaterial({ color: 0x8a6a2a, metalness: 0.5, roughness: 0.5 }),
  lens: new THREE.MeshStandardMaterial({ color: 0x223355, metalness: 0.9, roughness: 0.1, emissive: 0x0a1428 }),
};

/** A block with softly rounded edges (they catch the light, so parts read as machined, not as boxes). */
function box(w: number, h: number, d: number, m: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const r = Math.min(Math.min(w, h, d) * 0.22, 0.007);
  const geo = r > 0.0012 ? new RoundedBoxGeometry(w, h, d, 2, r) : new THREE.BoxGeometry(w, h, d);
  const mesh = new THREE.Mesh(geo, m);
  mesh.position.set(x, y, z);
  return mesh;
}

/** Cylinder lying along Z. */
function tube(r: number, len: number, m: THREE.Material, x = 0, y = 0, z = 0, sides = 18): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, sides), m);
  mesh.rotation.x = Math.PI / 2;
  mesh.position.set(x, y, z);
  return mesh;
}

/** An invisible marker (hand grips, used by bots' hands and the first-person arms). */
function marker(name: string, x: number, y: number, z: number): THREE.Object3D {
  const o = new THREE.Object3D();
  o.name = name;
  o.position.set(x, y, z);
  return o;
}

function muzzle(z: number, y = 0): THREE.Object3D {
  const o = new THREE.Object3D();
  o.name = 'muzzle';
  o.position.set(0, y, z);
  return o;
}

/** Trigger guard (a thin loop under the gun) and the trigger inside it. */
function trigger(g: THREE.Group, y: number, z: number, len = 0.06): void {
  g.add(
    box(0.006, 0.005, len, mats.metal, 0, y - 0.028, z), // bottom of the guard
    box(0.006, 0.03, 0.005, mats.metal, 0, y - 0.014, z - len / 2), // front of the guard
    box(0.005, 0.022, 0.007, mats.metal, 0, y - 0.012, z - len * 0.1), // trigger
  );
}

/** Teeth along a top rail (Picatinny style). */
function railTeeth(g: THREE.Group, y: number, z0: number, z1: number, w = 0.016): void {
  for (let z = z0; z <= z1; z += 0.012) g.add(box(w, 0.004, 0.006, mats.dark, 0, y, z));
}

/** Rows of slots in a handguard (one row each side). */
function vents(g: THREE.Group, halfW: number, y: number, z0: number, n: number, gap = 0.04): void {
  for (let i = 0; i < n; i++)
    for (const side of [-1, 1]) g.add(box(0.003, 0.012, 0.026, mats.metal, side * halfW, y, z0 - i * gap));
}

const builders: Record<WeaponId, () => THREE.Group> = {
  pistol: () => {
    const g = new THREE.Group();
    // The slide (with its sights) is racked back at the end of a reload.
    const slide = new THREE.Group();
    slide.name = 'slide';
    slide.add(
      box(0.034, 0.038, 0.19, mats.metal, 0, 0.03, -0.03), // slide
      box(0.006, 0.01, 0.006, mats.dark, 0, 0.053, -0.115), // front sight
      box(0.016, 0.01, 0.006, mats.dark, 0, 0.053, 0.055), // rear sight
      box(0.0025, 0.016, 0.034, mats.dark, 0.0175, 0.036, -0.03), // ejection port
    );
    // Grip serrations at the back of the slide.
    for (let i = 0; i < 5; i++) for (const side of [-1, 1]) slide.add(box(0.002, 0.026, 0.003, mats.dark, side * 0.0175, 0.028, 0.035 + i * 0.008));
    g.add(
      slide,
      box(0.03, 0.025, 0.15, mats.dark, 0, 0.002, -0.015), // frame
      tube(0.008, 0.03, mats.metal, 0, 0.03, -0.13), // barrel tip
      box(0.012, 0.014, 0.01, mats.metal, 0, 0.045, 0.062), // hammer
      box(0.032, 0.008, 0.05, mats.dark, 0, -0.008, -0.07), // accessory rail
    );
    trigger(g, 0.004, 0.0, 0.05);
    const grip = box(0.03, 0.1, 0.048, mats.dark, 0, -0.045, 0.04);
    grip.rotation.x = -0.25;
    // Magazine base sticking out of the grip (comes out when reloading).
    const mag = box(0.026, 0.03, 0.042, mats.metal, 0, -0.098, 0.055);
    mag.rotation.x = -0.25;
    mag.name = 'mag';
    g.add(grip, mag, muzzle(-0.15, 0.03));
    return g;
  },
  rifle: () => {
    const g = new THREE.Group();
    g.add(
      box(0.048, 0.07, 0.34, mats.metal, 0, 0.0, 0), // receiver
      box(0.056, 0.056, 0.2, mats.dark, 0, 0.0, -0.26), // handguard
      tube(0.011, 0.2, mats.metal, 0, 0.005, -0.44), // barrel
      tube(0.016, 0.05, mats.dark, 0, 0.005, -0.55), // muzzle brake
      box(0.04, 0.065, 0.22, mats.dark, 0, -0.012, 0.27), // stock
      box(0.012, 0.03, 0.18, mats.dark, 0, 0.05, -0.02), // top rail
      // Rear sight: two posts with a gap to look through.
      box(0.008, 0.024, 0.012, mats.metal, -0.011, 0.077, 0.05),
      box(0.008, 0.024, 0.012, mats.metal, 0.011, 0.077, 0.05),
      box(0.012, 0.012, 0.03, mats.metal, 0, 0.034, -0.32), // front sight base
      box(0.004, 0.038, 0.004, mats.dark, 0, 0.0585, -0.32), // front sight post
      box(0.003, 0.024, 0.07, mats.dark, 0.0245, 0.012, 0.01), // ejection port
      box(0.006, 0.012, 0.03, mats.metal, 0.027, 0.0, 0.07), // forward assist
      box(0.03, 0.012, 0.03, mats.dark, 0, 0.04, 0.16), // charging handle
      box(0.052, 0.05, 0.03, mats.metal, 0, -0.002, -0.155), // handguard end cap
      box(0.044, 0.075, 0.02, mats.dark, 0, -0.012, 0.385), // rubber butt pad
      box(0.008, 0.02, 0.02, mats.metal, -0.022, -0.035, 0.32), // sling loop
      box(0.05, 0.02, 0.06, mats.metal, 0, -0.04, -0.06), // magazine well
    );
    railTeeth(g, 0.067, -0.1, 0.06);
    vents(g, 0.0285, 0.004, -0.2, 4);
    trigger(g, -0.035, 0.04, 0.065);
    const mag = box(0.03, 0.13, 0.055, mats.dark, 0, -0.09, -0.06);
    mag.rotation.x = 0.25;
    mag.name = 'mag';
    // Ribs along the magazine's sides.
    for (const side of [-1, 1]) mag.add(box(0.002, 0.11, 0.008, mats.dark, side * 0.0155, -0.005, 0.0));
    const grip = box(0.03, 0.09, 0.045, mats.dark, 0, -0.07, 0.09);
    grip.rotation.x = -0.3;
    g.add(mag, grip, muzzle(-0.58, 0.005));
    return g;
  },
  shotgun: () => {
    const g = new THREE.Group();
    g.add(
      box(0.05, 0.065, 0.24, mats.metal, 0, 0, 0), // receiver
      tube(0.016, 0.5, mats.metal, 0, 0.012, -0.36), // barrel
      tube(0.013, 0.4, mats.metal, 0, -0.022, -0.31), // magazine tube
      box(0.045, 0.075, 0.28, mats.wood, 0, -0.02, 0.24), // stock
      box(0.008, 0.012, 0.008, mats.accent, 0, 0.033, -0.6), // bead sight
      box(0.003, 0.03, 0.08, mats.dark, 0.0255, 0.008, 0.0), // loading port
      box(0.012, 0.006, 0.2, mats.dark, 0, 0.036, -0.02), // vent rib on top
      box(0.046, 0.08, 0.018, mats.dark, 0, -0.02, 0.385), // recoil pad
      tube(0.018, 0.01, mats.metal, 0, -0.022, -0.512), // magazine cap
    );
    trigger(g, -0.032, 0.05, 0.06);
    const pump = box(0.05, 0.05, 0.16, mats.wood, 0, -0.022, -0.3); // slides back after each shot
    pump.name = 'pump';
    // Grip grooves on the pump.
    for (let i = 0; i < 6; i++) for (const side of [-1, 1]) pump.add(box(0.003, 0.03, 0.006, mats.dark, side * 0.025, 0, -0.06 + i * 0.024));
    const grip = box(0.032, 0.08, 0.05, mats.wood, 0, -0.065, 0.1);
    grip.rotation.x = -0.35;
    g.add(pump, grip, muzzle(-0.62, 0.012));
    return g;
  },
  sniper: () => {
    const g = new THREE.Group();
    g.add(
      box(0.05, 0.06, 0.32, mats.metal, 0, 0, 0), // receiver
      tube(0.012, 0.62, mats.metal, 0, 0.008, -0.47), // barrel
      tube(0.018, 0.06, mats.dark, 0, 0.008, -0.79), // suppressor-ish tip
      box(0.05, 0.07, 0.36, mats.wood, 0, -0.025, 0.3), // stock
      box(0.04, 0.04, 0.12, mats.wood, 0, 0.03, 0.27), // cheek rest
      tube(0.026, 0.28, mats.dark, 0, 0.085, -0.02), // scope body
      tube(0.033, 0.05, mats.dark, 0, 0.085, -0.17), // scope front bell
      tube(0.03, 0.04, mats.dark, 0, 0.085, 0.13), // scope eyepiece
      box(0.015, 0.04, 0.015, mats.metal, 0, 0.05, -0.08), // scope mount
      box(0.015, 0.04, 0.015, mats.metal, 0, 0.05, 0.06), // scope mount
      tube(0.03, 0.012, mats.metal, 0, 0.085, -0.08), // scope rings
      tube(0.03, 0.012, mats.metal, 0, 0.085, 0.06),
      box(0.014, 0.02, 0.02, mats.metal, 0, 0.118, -0.02), // elevation turret
      box(0.02, 0.014, 0.02, mats.metal, 0.034, 0.085, -0.02), // windage turret
      box(0.046, 0.075, 0.018, mats.dark, 0, -0.025, 0.487), // recoil pad
    );
    trigger(g, -0.03, 0.08, 0.06);
    // Bolt: turns up, slides back and forward again after each shot.
    // Its pivot is on the bore line, so turning it swings the handle up.
    const bolt = new THREE.Group();
    bolt.name = 'bolt';
    bolt.position.set(0, 0.015, 0.08);
    bolt.add(
      box(0.03, 0.022, 0.06, mats.metal, 0, 0.0, 0.0), // bolt body (shows when pulled back)
      box(0.04, 0.012, 0.012, mats.metal, 0.035, 0, 0), // handle
      box(0.02, 0.02, 0.02, mats.dark, 0.06, 0, 0), // knob
    );
    g.add(bolt);
    const lens = tube(0.03, 0.002, mats.lens, 0, 0.085, -0.196);
    const mag = box(0.03, 0.06, 0.07, mats.dark, 0, -0.055, -0.03);
    mag.name = 'mag';
    const grip = box(0.032, 0.08, 0.05, mats.wood, 0, -0.07, 0.12);
    grip.rotation.x = -0.35;
    g.add(lens, mag, grip, muzzle(-0.83, 0.008));
    return g;
  },
  smg: () => {
    // Compact: short receiver, stubby barrel, folding wire stock, straight magazine, front grip.
    const g = new THREE.Group();
    g.add(
      box(0.044, 0.06, 0.24, mats.metal, 0, 0, 0), // receiver
      box(0.04, 0.046, 0.12, mats.dark, 0, -0.002, -0.18), // barrel shroud
      tube(0.009, 0.08, mats.metal, 0, 0.004, -0.28), // barrel
      tube(0.014, 0.04, mats.dark, 0, 0.004, -0.33), // muzzle cap
      box(0.012, 0.012, 0.16, mats.dark, 0, 0.036, -0.04), // top rail
      // Wire stock: two rods and a butt plate.
      box(0.008, 0.008, 0.2, mats.metal, 0, 0.02, 0.21),
      box(0.008, 0.008, 0.2, mats.metal, 0, -0.022, 0.21),
      box(0.034, 0.075, 0.014, mats.dark, 0, -0.002, 0.31),
      // Sights: rear posts and a front post, tops level for aiming.
      box(0.007, 0.02, 0.01, mats.metal, -0.009, 0.05, 0.07),
      box(0.007, 0.02, 0.01, mats.metal, 0.009, 0.05, 0.07),
      box(0.012, 0.014, 0.02, mats.metal, 0, 0.03, -0.21),
      box(0.004, 0.026, 0.004, mats.dark, 0, 0.047, -0.21),
      box(0.008, 0.012, 0.03, mats.metal, 0.025, 0.012, -0.04), // charging handle
      box(0.003, 0.02, 0.05, mats.dark, 0.0225, 0.008, 0.02), // ejection port
    );
    railTeeth(g, 0.044, -0.11, 0.03, 0.014);
    vents(g, 0.0205, 0.0, -0.15, 3, 0.03);
    trigger(g, -0.03, 0.03, 0.05);
    const mag = box(0.026, 0.15, 0.034, mats.dark, 0, -0.1, -0.06);
    mag.rotation.x = 0.1;
    mag.name = 'mag';
    const grip = box(0.028, 0.085, 0.042, mats.dark, 0, -0.065, 0.07);
    grip.rotation.x = -0.3;
    const fore = box(0.024, 0.07, 0.026, mats.dark, 0, -0.058, -0.17); // front grip
    g.add(mag, grip, fore, muzzle(-0.355, 0.004),
      marker('grip_right', 0, -0.075, 0.075), marker('grip_left', 0, -0.075, -0.17), marker('grip_reload', 0, -0.13, -0.065));
    return g;
  },
  lmg: () => {
    // Heavy: long receiver, feed cover, carry handle, folded bipod, and a big ammo box under it.
    const g = new THREE.Group();
    g.add(
      box(0.06, 0.08, 0.36, mats.metal, 0, 0, 0), // receiver
      box(0.064, 0.02, 0.17, mats.dark, 0, 0.05, -0.01), // feed cover
      box(0.066, 0.052, 0.18, mats.dark, 0, -0.016, -0.27), // handguard
      tube(0.013, 0.5, mats.metal, 0, 0.004, -0.46), // barrel
      box(0.03, 0.022, 0.3, mats.dark, 0, 0.026, -0.38), // heat shield
      tube(0.019, 0.07, mats.dark, 0, 0.004, -0.74), // flash hider
      box(0.05, 0.08, 0.25, mats.dark, 0, -0.012, 0.3), // stock
      box(0.04, 0.03, 0.08, mats.dark, 0, 0.035, 0.29), // cheek riser
      // Carry handle above the barrel.
      box(0.012, 0.012, 0.13, mats.metal, 0, 0.095, -0.22),
      box(0.012, 0.05, 0.012, mats.metal, 0, 0.068, -0.16),
      box(0.012, 0.05, 0.012, mats.metal, 0, 0.068, -0.28),
      // Folded bipod legs under the barrel.
      box(0.008, 0.008, 0.26, mats.metal, -0.018, -0.03, -0.5),
      box(0.008, 0.008, 0.26, mats.metal, 0.018, -0.03, -0.5),
      // Sights (tops level for aiming): rear posts on the feed cover, front post on the barrel.
      box(0.008, 0.016, 0.01, mats.metal, -0.011, 0.066, 0.06),
      box(0.008, 0.016, 0.01, mats.metal, 0.011, 0.066, 0.06),
      box(0.012, 0.03, 0.02, mats.metal, 0, 0.032, -0.62),
      box(0.004, 0.026, 0.004, mats.dark, 0, 0.061, -0.62),
    );
    // The ammo box (comes off when reloading), with the belt feeding up into the side.
    const mag = new THREE.Group();
    mag.name = 'mag';
    mag.position.set(-0.004, -0.095, -0.04);
    mag.add(
      box(0.075, 0.1, 0.13, mats.accent, 0, 0, 0),
      box(0.079, 0.012, 0.134, mats.dark, 0, 0.044, 0), // lid
      box(0.02, 0.05, 0.03, mats.accent, -0.03, 0.065, 0.02), // belt
    );
    const grip = box(0.032, 0.09, 0.048, mats.dark, 0, -0.078, 0.11);
    grip.rotation.x = -0.3;
    g.add(mag, grip, muzzle(-0.775, 0.004),
      marker('grip_right', 0, -0.085, 0.11), marker('grip_left', 0, -0.045, -0.28), marker('grip_reload', 0, -0.1, -0.04));
    return g;
  },
  revolver: () => {
    const g = new THREE.Group();
    // Frame, a six-shot cylinder, a long barrel with a top rib, hammer and a wooden grip.
    const cyl = new THREE.Group();
    cyl.name = 'mag';
    cyl.add(tube(0.022, 0.046, mats.metal, 0, 0.02, -0.012, 12));
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      cyl.add(tube(0.006, 0.047, mats.dark, Math.cos(a) * 0.013, 0.02 + Math.sin(a) * 0.013, -0.012, 6));
    }
    g.add(
      cyl,
      box(0.026, 0.05, 0.11, mats.metal, 0, 0.018, 0.012), // frame
      tube(0.009, 0.15, mats.metal, 0, 0.03, -0.11), // barrel
      box(0.012, 0.012, 0.15, mats.metal, 0, 0.043, -0.11), // top rib
      box(0.004, 0.012, 0.006, mats.dark, 0, 0.054, -0.18), // front sight
      box(0.014, 0.008, 0.008, mats.dark, 0, 0.05, 0.045), // rear notch
      box(0.01, 0.02, 0.016, mats.dark, 0, 0.045, 0.062), // hammer
      box(0.006, 0.02, 0.012, mats.dark, 0, -0.012, 0.012), // trigger
    );
    const grip = box(0.03, 0.1, 0.044, mats.wood, 0, -0.045, 0.06);
    grip.rotation.x = -0.35;
    g.add(grip, muzzle(-0.19, 0.03),
      marker('sight', 0, 0.052, 0.045), marker('grip_right', 0, -0.06, 0.065), marker('grip_left', -0.03, -0.075, 0.045), marker('grip_reload', 0, 0.0, -0.02));
    return g;
  },
  crossbow: () => {
    const g = new THREE.Group();
    // Stock and rail, a pistol grip, a small scope, and the bow at the front.
    g.add(
      box(0.042, 0.05, 0.46, mats.wood, 0, -0.005, 0.03), // stock
      box(0.024, 0.014, 0.42, mats.metal, 0, 0.027, -0.12), // rail
      box(0.05, 0.06, 0.14, mats.wood, 0, -0.01, 0.26), // butt
      tube(0.016, 0.12, mats.dark, 0, 0.065, 0.0), // scope
      box(0.012, 0.03, 0.012, mats.metal, 0, 0.045, 0.03), // scope mount
      box(0.04, 0.03, 0.05, mats.metal, 0, 0.0, -0.32), // bow mount
    );
    for (const side of [-1, 1]) {
      const limb = box(0.24, 0.016, 0.026, mats.dark, side * 0.13, 0.0, -0.31);
      limb.rotation.y = side * -0.3;
      const string = box(0.003, 0.003, 0.29, mats.accent, side * 0.115, 0.028, -0.2);
      string.rotation.y = side * 0.93;
      g.add(limb, string);
    }
    // The loaded bolt (picked up and laid on the rail when reloading).
    const bolt = new THREE.Group();
    bolt.name = 'mag';
    bolt.add(tube(0.004, 0.32, mats.metal, 0, 0.038, -0.2, 6), box(0.002, 0.012, 0.03, mats.accent, 0, 0.044, -0.05));
    const grip = box(0.03, 0.09, 0.045, mats.dark, 0, -0.07, 0.1);
    grip.rotation.x = -0.3;
    g.add(bolt, grip, muzzle(-0.36, 0.038),
      marker('sight', 0, 0.065, 0.06), marker('grip_right', 0, -0.085, 0.115), marker('grip_left', 0, -0.035, -0.2), marker('grip_reload', 0, 0.05, -0.1));
    return g;
  },
  minigun: () => {
    const g = new THREE.Group();
    // A big motor housing, six barrels that spin, an ammo box on the side, handles.
    g.add(
      box(0.085, 0.085, 0.24, mats.dark, 0, 0, 0.03), // housing
      tube(0.05, 0.06, mats.metal, 0, 0, -0.14, 14), // barrel clamp
      box(0.02, 0.05, 0.16, mats.metal, 0, 0.08, -0.02), // carry handle posts
      box(0.02, 0.016, 0.2, mats.metal, 0, 0.105, -0.02), // carry handle
      box(0.012, 0.022, 0.012, mats.metal, 0, 0.066, 0.12), // rear sight
    );
    const spin = new THREE.Group();
    spin.name = 'spin';
    spin.position.set(0, 0, -0.38);
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      spin.add(tube(0.009, 0.46, mats.metal, Math.cos(a) * 0.028, Math.sin(a) * 0.028, 0, 8));
    }
    spin.add(tube(0.045, 0.02, mats.dark, 0, 0, -0.08, 14), tube(0.045, 0.02, mats.dark, 0, 0, 0.12, 14));
    const ammo = box(0.06, 0.09, 0.13, mats.metal, -0.08, -0.04, 0.04);
    ammo.name = 'mag';
    const grip = box(0.032, 0.1, 0.045, mats.dark, 0, -0.1, 0.13);
    grip.rotation.x = -0.2;
    const fore = box(0.03, 0.09, 0.04, mats.dark, 0, -0.09, -0.12);
    g.add(spin, ammo, grip, fore, muzzle(-0.62, 0),
      marker('sight', 0, 0.15, 0.12), marker('grip_right', 0, -0.12, 0.14), marker('grip_left', 0, -0.11, -0.12), marker('grip_reload', -0.08, -0.04, 0.04));
    return g;
  },
  rocket: () => {
    const g = new THREE.Group();
    // A launch tube with flared ends, grips underneath, a sight on top, and the warhead sticking out the front.
    const olive = new THREE.MeshStandardMaterial({ color: 0x4b5a3a, roughness: 0.65, metalness: 0.15 });
    g.add(
      tube(0.042, 0.9, mats.dark, 0, 0.05, -0.05, 16), // tube
      tube(0.05, 0.08, mats.metal, 0, 0.05, -0.47, 16), // front ring
      tube(0.056, 0.1, mats.metal, 0, 0.05, 0.42, 16), // rear flare
      box(0.07, 0.03, 0.2, mats.dark, 0, 0.0, 0.18), // shoulder pad
      box(0.016, 0.05, 0.03, mats.metal, 0, 0.115, 0.08), // sight
      box(0.03, 0.012, 0.03, mats.metal, 0, 0.14, 0.08),
    );
    const warhead = new THREE.Group();
    warhead.name = 'mag';
    const cone = new THREE.Mesh(new THREE.ConeGeometry(0.038, 0.16, 12), olive);
    cone.rotation.x = -Math.PI / 2;
    cone.position.set(0, 0.05, -0.6);
    warhead.add(cone, tube(0.038, 0.06, olive, 0, 0.05, -0.5, 12));
    const grip = box(0.03, 0.1, 0.045, mats.dark, 0, -0.05, 0.08);
    grip.rotation.x = -0.25;
    const fore = box(0.03, 0.09, 0.04, mats.dark, 0, -0.04, -0.15);
    g.add(warhead, grip, fore, muzzle(-0.68, 0.05),
      marker('sight', 0, 0.15, 0.08), marker('grip_right', 0, -0.07, 0.09), marker('grip_left', 0, -0.07, -0.15), marker('grip_reload', 0, 0.05, -0.55));
    return g;
  },
};

/** A gun model: the custom model file if there is one, otherwise the built-in one. */
export function createWeaponModel(id: WeaponId): THREE.Group {
  const g = customWeaponModel(id) ?? builders[id]();
  g.name = `weapon:${id}`;
  return g;
}

/**
 * A gun for characters in the world (bots, menu background). Built-in guns
 * are merged into one mesh (cheaper to draw); custom models are used as-is
 * so they keep their textures.
 */
export function createWorldWeaponModel(id: WeaponId): THREE.Group {
  const g = createWeaponModel(id);
  if (!g.userData.custom) mergeMeshes(g, (worldGunMaterial ??= new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.3 })));
  return g;
}
/** One material for every built-in gun in the world (their colors are in the shapes). */
let worldGunMaterial: THREE.MeshStandardMaterial | null = null;

/** Where a named marker inside a gun model is, in the gun's own coordinates (or null). */
export function markerPosition(model: THREE.Object3D, name: string): THREE.Vector3 | null {
  const node = model.getObjectByName(name);
  if (!node || node === model) return null;
  model.updateMatrixWorld(true);
  return node.getWorldPosition(new THREE.Vector3()).applyMatrix4(new THREE.Matrix4().copy(model.matrixWorld).invert());
}
