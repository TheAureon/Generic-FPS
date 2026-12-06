import * as THREE from 'three';
import { LOOT } from '../config';
import { audio } from '../audio/AudioEngine';
import { Parts } from '../assets/parts';
import { makeCharacterMaterial } from '../render/shaders';
import type { NavGraph } from '../bots/NavGraph';

/**
 * Loot crates: mystery boxes at random spots on the map. Walk into one and
 * it pops open with a random reward; a colored beam shows how rare it was
 * (white common, blue rare, purple epic, gold legendary). A while later a
 * new crate turns up somewhere else. Settings are in `LOOT` (config.ts).
 */

export type Rarity = 'common' | 'rare' | 'epic' | 'legendary';
export const RARITY_NAMES: Record<Rarity, string> = { common: 'Common', rare: 'Rare', epic: 'Epic', legendary: 'Legendary' };

/** Pick a rarity using the odds in the config. */
export function rollRarity(rand = Math.random): Rarity {
  const odds = LOOT.odds;
  const total = odds.common + odds.rare + odds.epic + odds.legendary;
  let r = rand() * total;
  for (const k of ['legendary', 'epic', 'rare', 'common'] as Rarity[]) {
    r -= odds[k];
    if (r < 0) return k;
  }
  return 'common';
}

interface Crate {
  root: THREE.Group;
  body: THREE.Object3D;
  lid: THREE.Object3D;
  ring: THREE.Mesh;
  beam: THREE.Mesh | null;
  at: THREE.Vector3;
  state: 'closed' | 'opening' | 'gone';
  /** Seconds into the opening, or until the next crate appears. */
  t: number;
  phase: number;
}

/** Shared between matches (built once). */
let shared: { body: THREE.BufferGeometry; lid: THREE.BufferGeometry; mat: THREE.Material; ring: THREE.RingGeometry; beam: THREE.CylinderGeometry } | null = null;

function sharedParts() {
  if (shared) return shared;
  const steel = 0x2b3038, edge = 0x14171b, gold = 0xffc23a, glowG = 0.12;
  // The box: dark steel with reinforced corners and glowing gold stripes.
  const b = new Parts();
  b.box(0.8, 0.46, 0.56, steel, { y: 0.23, glow: glowG });
  for (const x of [-0.39, 0.39]) for (const z of [-0.27, 0.27]) b.box(0.06, 0.48, 0.06, edge, { x, y: 0.24, z });
  for (const z of [-0.283, 0.283]) {
    b.box(0.66, 0.05, 0.01, gold, { y: 0.31, z, glow: 0.9 });
    b.box(0.66, 0.05, 0.01, gold, { y: 0.13, z, glow: 0.9 });
  }
  for (const x of [-0.403, 0.403]) b.box(0.01, 0.05, 0.42, gold, { x, y: 0.22, glow: 0.9 });
  b.box(0.84, 0.04, 0.6, edge, { y: 0.02 }); // base
  // The lid (pivots at its back edge so it can flip open).
  const l = new Parts();
  l.box(0.84, 0.09, 0.6, steel, { y: 0.045, z: 0.3, glow: glowG });
  l.box(0.86, 0.02, 0.62, edge, { y: 0.0, z: 0.3 });
  // A glowing star badge on top.
  l.box(0.2, 0.012, 0.06, gold, { y: 0.096, z: 0.3, glow: 1 });
  l.box(0.06, 0.012, 0.2, gold, { y: 0.096, z: 0.3, glow: 1 });
  l.box(0.16, 0.012, 0.05, gold, { y: 0.096, z: 0.3, ry: Math.PI / 4, glow: 1 });
  l.box(0.16, 0.012, 0.05, gold, { y: 0.096, z: 0.3, ry: -Math.PI / 4, glow: 1 });
  l.box(0.07, 0.05, 0.03, edge, { y: 0.0, z: 0.6 }); // latch
  const body = b.build();
  const lid = l.build();
  const ring = new THREE.RingGeometry(0.62, 0.78, 40);
  const beam = new THREE.CylinderGeometry(0.2, 0.36, 9, 20, 1, true);
  beam.translate(0, 4.5, 0);
  for (const g of [body, lid, ring, beam]) g.userData.cached = true; // kept between matches
  shared = { body, lid, mat: makeCharacterMaterial(), ring, beam };
  return shared;
}

export class LootCrates {
  readonly crates: Crate[] = [];
  private time = 0;

  constructor(
    private scene: THREE.Scene,
    private nav: () => NavGraph,
    /** Spots to keep crates away from (e.g. your spawn points). */
    private avoid: readonly { x: number; z: number }[],
    /** You opened a crate: give the reward. */
    private onOpen: (rarity: Rarity, at: THREE.Vector3) => void,
  ) {
    for (let i = 0; i < LOOT.count; i++) {
      const c = this.makeCrate();
      this.crates.push(c);
      this.place(c);
    }
  }

  private makeCrate(): Crate {
    const s = sharedParts();
    const root = new THREE.Group();
    const body = new THREE.Mesh(s.body, s.mat);
    body.castShadow = true;
    const lidPivot = new THREE.Group();
    lidPivot.position.set(0, 0.46, -0.3);
    const lid = new THREE.Mesh(s.lid, s.mat);
    lid.castShadow = true;
    lidPivot.add(lid);
    const ring = new THREE.Mesh(s.ring, new THREE.MeshBasicMaterial({ color: LOOT.colors.legendary, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.03;
    root.add(body, lidPivot, ring);
    this.scene.add(root);
    return { root, body, lid: lidPivot, ring, beam: null, at: new THREE.Vector3(), state: 'closed', t: 0, phase: Math.random() * Math.PI * 2 };
  }

  /** Put a crate at a fresh random spot, away from the others and the spawns. */
  private place(c: Crate): void {
    const nav = this.nav();
    if (!nav.nodes.length) {
      c.root.visible = false;
      c.state = 'gone';
      c.t = LOOT.respawnTime;
      return;
    }
    const far = (x: number, z: number, d: number) =>
      this.avoid.every((p) => Math.hypot(p.x - x, p.z - z) > d) &&
      this.crates.every((o) => o === c || o.state === 'gone' || Math.hypot(o.at.x - x, o.at.z - z) > d);
    // Try for a well-spaced spot; settle for a closer one if the map is small.
    let node = nav.randomNode();
    for (let tries = 0; tries < 60; tries++) {
      const n = nav.randomNode();
      const need = tries < 40 ? LOOT.spacing : LOOT.spacing / 2;
      if (!nav.blocked.has(n.id) && far(n.x, n.z, need)) {
        node = n;
        break;
      }
    }
    c.at.set(node.x, node.y, node.z);
    c.root.position.copy(c.at);
    c.root.rotation.y = Math.random() * Math.PI * 2;
    c.lid.rotation.set(0, 0, 0);
    c.lid.position.y = 0.46;
    c.ring.visible = true;
    c.root.visible = true;
    c.state = 'closed';
    c.t = 0;
  }

  /**
   * Each frame. `who` is the player (only they open crates): position and
   * whether they're alive.
   */
  update(dt: number, who: { position: THREE.Vector3; alive: boolean }): void {
    this.time += dt;
    for (const c of this.crates) {
      if (c.state === 'gone') {
        c.t -= dt;
        if (c.t <= 0) this.place(c);
        continue;
      }
      if (c.state === 'opening') {
        this.animateOpening(c, dt);
        continue;
      }
      // Closed: the ring pulses and the lid rattles now and then.
      const pulse = 0.5 + 0.5 * Math.sin(this.time * 3 + c.phase);
      (c.ring.material as THREE.MeshBasicMaterial).opacity = 0.3 + 0.4 * pulse;
      const rattle = Math.max(0, Math.sin(this.time * 1.3 + c.phase) - 0.92) * 12;
      c.lid.rotation.x = -Math.sin(this.time * 40) * 0.04 * rattle;
      const p = who.position;
      if (who.alive && Math.hypot(p.x - c.at.x, p.z - c.at.z) < LOOT.radius && Math.abs(p.y - c.at.y) < 1.5) this.open(c);
    }
  }

  private open(c: Crate): void {
    const rarity = rollRarity();
    c.state = 'opening';
    c.t = 0;
    c.ring.visible = false;
    const s = sharedParts();
    const color = LOOT.colors[rarity];
    c.beam = new THREE.Mesh(s.beam, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
    c.beam.position.y = 0.3;
    c.root.add(c.beam);
    audio.play('pickup', { position: c.at, volume: 1 });
    audio.play(rarity === 'legendary' || rarity === 'epic' ? 'levelup' : 'streak_ready', { position: c.at, volume: 0.8 });
    this.onOpen(rarity, c.at.clone());
  }

  private animateOpening(c: Crate, dt: number): void {
    c.t += dt;
    const t = c.t;
    // The lid flips open, the beam shoots up and fades, then the crate sinks away.
    c.lid.rotation.x = -Math.min(1, t / 0.25) * 1.9;
    const beam = c.beam!;
    const mat = beam.material as THREE.MeshBasicMaterial;
    beam.scale.set(1, Math.min(1, t / 0.3), 1);
    mat.opacity = t < 0.3 ? 0.45 : Math.max(0, 0.45 * (1 - (t - 0.3) / 1.6));
    beam.rotation.y += dt * 2;
    const sink = Math.max(0, t - 1.4);
    c.root.position.y = c.at.y - sink * 0.8;
    if (t > 2.2) {
      beam.removeFromParent();
      mat.dispose();
      c.beam = null;
      c.root.visible = false;
      c.root.position.y = c.at.y;
      c.state = 'gone';
      c.t = LOOT.respawnTime;
    }
  }

  /** Crates to show on the minimap. */
  spots(): THREE.Vector3[] {
    return this.crates.filter((c) => c.state === 'closed').map((c) => c.at);
  }

  dispose(): void {
    for (const c of this.crates) {
      (c.ring.material as THREE.Material).dispose();
      if (c.beam) (c.beam.material as THREE.Material).dispose();
      c.root.removeFromParent();
    }
    this.crates.length = 0;
  }
}
