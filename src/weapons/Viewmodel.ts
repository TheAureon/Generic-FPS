import * as THREE from 'three';
import { WEAPONS, type WeaponId } from '../config';
import type { SkyDef } from '../map/MapTypes';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { getFlashTexture } from '../assets/textures';
import { camoTextures } from '../assets/camos';
import { createWeaponModel, markerPosition, mats } from '../assets/weaponModels';
import { CAMOS, GLOVES, type Loadout } from '../core/Cosmetics';
import { AIM_POSE, BOLT, EJECT_PORT, HIP_ADJUST, HIP_POSE, PUMP, RELOADS, SIGHT_DISTANCE, smoothstep, window01 } from './animations';
import { KatanaView } from './Katana';
import { ViewmodelArms } from './ViewmodelArms';
import { addGunSurface } from '../render/shaders';

/**
 * The gun you see in your hands. It lives in its own little scene with its
 * own camera and is drawn on top of the world, so it never clips into walls
 * and isn't affected by your field-of-view setting.
 */

interface Casing {
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  spin: THREE.Vector3;
  life: number;
}

export interface ViewmodelState {
  /** 0 = hip, 1 = fully aimed. */
  ads: number;
  /** 0..1 how much we're sprinting. */
  sprint: number;
  /** 0..1 how fast we're moving (for bobbing). */
  move: number;
  /** Mouse movement this frame (for sway). */
  lookDX: number;
  lookDY: number;
  /** 0 = gun fully up, 1 = fully lowered (switching weapons). */
  lowered: number;
  /** 0..1 through the current reload (or current shell), -1 if not reloading. */
  reloadProgress: number;
  onGround: boolean;
  /** Minigun barrels spinning (0..1). */
  spin?: number;
}

export class Viewmodel {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(62, 1, 0.01, 10);
  /** Moves with sway/bob/recoil. */
  private rig = new THREE.Group();
  private models = new Map<WeaponId, THREE.Group>();
  private flashes = new Map<WeaponId, THREE.Object3D>();
  /** Per gun: aiming position and shell ejection point (from defaults or a custom model's markers). */
  private aimPose = new Map<WeaponId, THREE.Vector3>();
  private ejectPort = new Map<WeaponId, THREE.Vector3>();
  private current: WeaponId = 'pistol';

  private kickBack = 0;
  private kickUp = 0;
  private swayX = 0;
  private swayY = 0;
  private bobT = 0;
  private reloadBlend = 0;
  /** Seconds since the last shotgun shot (drives the pump action). */
  private pumpT = 99;
  /** Seconds since the last sniper shot (drives the bolt action). */
  private boltT = 99;
  private bolt = { reach: 0, lift: 0, back: 0 };
  private arms: ViewmodelArms;
  private katana: KatanaView;
  private flashTimer = 0;
  private time = 0;
  /** Seconds since a grenade throw started (99 = not throwing). */
  private throwT = 99;
  private grenade: THREE.Group;
  /** Each gun's own body materials (for camos), with the original each was copied from. */
  private paint = new Map<WeaponId, { mat: THREE.MeshStandardMaterial; orig: THREE.MeshStandardMaterial; role: PaintRole }[]>();
  private casings: Casing[] = [];
  private nextCasing = 0;
  visible = true;
  /** No gun in your hands (Blades Only): only the katana shows. */
  gunHidden = false;
  private hemi = new THREE.HemisphereLight(0xdde8ff, 0x4a4036, 0.8);
  private sun = new THREE.DirectionalLight(0xfff1dd, 2.4);
  /** A cool light from behind and to the side, outlining the gun's edges (like a studio rim light). */
  private rim = new THREE.DirectionalLight(0xcfe0ff, 1.2);
  /** Extra light matching nearby lamps (starts dark). */
  private lampAmbient = new THREE.AmbientLight(0x000000, 1);

  constructor() {
    this.scene.add(this.lampAmbient);
    this.scene.add(this.camera);
    this.camera.add(this.rig);
    this.scene.add(this.hemi);
    const sun = this.sun;
    sun.position.set(0.5, 1, 0.3);
    this.scene.add(sun);
    this.rim.position.set(-0.8, 0.6, -1);
    this.scene.add(this.rim);

    const flashTex = getFlashTexture();
    const finished = new Set<THREE.Material>();
    for (const id of Object.keys(WEAPONS) as WeaponId[]) {
      const model = createWeaponModel(id);
      model.visible = false;
      // Each gun gets its own copies of the body materials, so each can wear its own camo.
      const own = new Map<THREE.Material, THREE.MeshStandardMaterial>();
      const paint: { mat: THREE.MeshStandardMaterial; orig: THREE.MeshStandardMaterial; role: PaintRole }[] = [];
      model.traverse((o) => {
        // Draw the gun on top of everything in this scene.
        if (!(o instanceof THREE.Mesh)) return;
        o.renderOrder = 1;
        const m = o.material as THREE.MeshStandardMaterial;
        const role = paintRole(m, !!model.userData.custom);
        if (!role) {
          // Other built-in parts (brass ammo box, warhead): the same finish, minus camos.
          if (!model.userData.custom && m instanceof THREE.MeshStandardMaterial && m !== mats.lens && !finished.has(m)) {
            finished.add(m);
            addGunSurface(m, m.metalness > 0.3 ? 'metal' : 'dark');
          }
          return;
        }
        if (!own.has(m)) {
          const copy = m.clone();
          // Detailed models bring their own surface textures; the simple ones get a finish.
          if (!m.normalMap) addGunSurface(copy, role);
          own.set(m, copy);
          paint.push({ mat: own.get(m)!, orig: m, role });
        }
        o.material = own.get(m)!;
      });
      this.paint.set(id, paint);
      this.rig.add(model);
      this.models.set(id, model);
      // A custom model can mark its sight and ejection port.
      const sight = markerPosition(model, 'sight');
      this.aimPose.set(id, sight ? new THREE.Vector3(-sight.x, -sight.y, -SIGHT_DISTANCE - sight.z) : AIM_POSE[id].clone());
      this.ejectPort.set(id, markerPosition(model, 'eject') ?? EJECT_PORT[id].clone());

      const flash = makeFlash(flashTex, id === 'shotgun' || id === 'sniper' || id === 'rocket' ? 1.5 : id === 'lmg' || id === 'revolver' ? 1.25 : id === 'smg' || id === 'minigun' ? 0.85 : id === 'crossbow' ? 0.01 : 1);
      model.getObjectByName('muzzle')!.add(flash);
      this.flashes.set(id, flash);
    }
    this.arms = new ViewmodelArms(this.rig);
    this.katana = new KatanaView(this.camera, this.arms.makeRightArm());

    // The grenade you throw: swung up from low on the left and lobbed forward.
    this.grenade = new THREE.Group();
    const gBody = new THREE.Mesh(new THREE.SphereGeometry(0.03, 12, 10).scale(1, 1.15, 1), new THREE.MeshStandardMaterial({ color: 0x4b5a3a, roughness: 0.6, metalness: 0.2 }));
    const gCap = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.014, 0.02, 8), new THREE.MeshStandardMaterial({ color: 0x8a8f96, roughness: 0.35, metalness: 0.8 }));
    gCap.position.y = 0.04;
    this.grenade.add(gBody, gCap);
    this.grenade.traverse((o) => { if (o instanceof THREE.Mesh) o.renderOrder = 1; });
    this.grenade.visible = false;
    this.camera.add(this.grenade);
    this.setWeapon('pistol');

    // Pool of spent shell casings (brass; the shotgun's are red).
    const brass = new THREE.MeshStandardMaterial({ color: 0xd9a63a, metalness: 0.8, roughness: 0.3 });
    const geo = new THREE.CylinderGeometry(0.0045, 0.0045, 0.02, 8);
    for (let i = 0; i < 14; i++) {
      const mesh = new THREE.Mesh(geo, brass.clone());
      mesh.visible = false;
      mesh.renderOrder = 1;
      this.camera.add(mesh);
      this.casings.push({ mesh, vel: new THREE.Vector3(), spin: new THREE.Vector3(), life: 0 });
    }
  }

  /** Pop a spent shell out of the gun's ejection port. */
  private ejectCasing(): void {
    const c = this.casings[this.nextCasing];
    this.nextCasing = (this.nextCasing + 1) % this.casings.length;
    const model = this.models.get(this.current)!;
    model.updateMatrixWorld(true);
    // The camera sits at the origin of this little scene, so world = camera space.
    c.mesh.position.copy(this.ejectPort.get(this.current)!).applyMatrix4(model.matrixWorld);
    c.mesh.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
    const shotgun = this.current === 'shotgun';
    c.mesh.scale.set(shotgun ? 2.2 : 1, shotgun ? 2 : 1, shotgun ? 2.2 : 1);
    (c.mesh.material as THREE.MeshStandardMaterial).color.set(shotgun ? 0xb3302a : 0xd9a63a);
    c.vel.set(0.9 + Math.random() * 0.5, 0.9 + Math.random() * 0.5, 0.1 + Math.random() * 0.3);
    c.spin.set(Math.random() * 30, Math.random() * 30, Math.random() * 30);
    c.life = 0.6;
    c.mesh.visible = true;
  }

  /** Gives the guns something to reflect so metal doesn't look black. */
  initEnvironment(renderer: THREE.WebGLRenderer): void {
    const pmrem = new THREE.PMREMGenerator(renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.9;
    pmrem.dispose();
  }

  /**
   * Prepares every gun's shaders up front, so the first switch to each
   * weapon doesn't stutter.
   */
  precompile(renderer: THREE.WebGLRenderer): void {
    const saved = [...this.models.values()].map((m) => m.visible);
    for (const m of this.models.values()) m.visible = true;
    for (const f of this.flashes.values()) f.visible = true;
    for (const c of this.casings) c.mesh.visible = true;
    this.katana.showForCompile(true);
    renderer.compile(this.scene, this.camera);
    this.katana.showForCompile(false);
    for (const c of this.casings) c.mesh.visible = false;
    [...this.models.values()].forEach((m, i) => (m.visible = saved[i]));
    for (const f of this.flashes.values()) f.visible = false;
  }

  setWeapon(id: WeaponId): void {
    this.models.get(this.current)!.visible = false;
    this.current = id;
    this.pumpT = 99;
    this.boltT = 99;
    this.models.get(id)!.visible = true;
    this.arms.setWeapon(id, this.models.get(id)!);
  }

  /** Light the gun like the map: the sun's color and the sky's tint. */
  matchLighting(sky: SkyDef): void {
    this.sun.color.set(sky.sunColor);
    // Darker days (and nights) light the gun less too (but never so dark you can't see it).
    this.rim.intensity = 1.2 * Math.max(0.3, Math.min(1, (sky.sunIntensity ?? 2.4) / 2.4));
    this.sun.intensity = 2.4 * Math.max(0.25, Math.min(1, (sky.sunIntensity ?? 2.4) / 2.4));
    this.hemi.intensity = 0.8 * Math.max(0.35, Math.min(1, sky.skyLight ?? 1));
    this.hemi.color.set(sky.zenith).lerp(new THREE.Color(0xffffff), 0.6);
    this.hemi.groundColor.set(sky.ground ?? 0x4a4036);
  }

  /** Blend the gun's extra light toward the lamp light around the player. */
  tintLamp(color: THREE.Color, dt: number): void {
    this.lampAmbient.color.lerp(color, 1 - Math.exp(-dt * 5));
  }

  /** The sniper's bolt is being worked: the scope is unusable until it's done. */
  get cyclingBolt(): boolean {
    return this.current === 'sniper' && boltBusy(this.boltT);
  }

  setAspect(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  /** Called when a shot is fired. */
  kick(strength: number): void {
    this.kickBack += 0.035 * strength;
    this.kickUp += 0.06 * strength;
    this.flashTimer = 0.05;
    // The shotgun's shell comes out when it's pumped, not when it fires.
    // Same for the sniper: the case comes out when the bolt is pulled back.
    if (this.current === 'shotgun') this.pumpT = 0;
    else if (this.current === 'sniper') this.boltT = 0;
    else if (!(WEAPONS[this.current] as { noCasings?: boolean }).noCasings) this.ejectCasing();
    const f = this.flashes.get(this.current)!;
    f.rotation.z = Math.random() * Math.PI;
    f.scale.setScalar(0.8 + Math.random() * 0.5);
  }

  /**
   * Apply the equipped camos (one per gun) and glove color. Camos cover the
   * body (metal and dark parts); the plain-metal finishes (Gold, Cobalt...)
   * cover the wood too, for that solid look.
   */
  applyCosmetics(l: Loadout): void {
    for (const [id, list] of this.paint) {
      const camo = CAMOS.find((c) => c.id === (l.camo[id] ?? 'factory')) ?? CAMOS[0];
      const factory = camo.id === 'factory';
      const tex = factory ? null : camoTextures(camo);
      const solid = !factory && !camo.pattern;
      for (const { mat: m, orig, role } of list) {
        // Camos cover the body (a shade darker on the dark parts, so the gun
        // still reads in pieces); wood only takes the solid finishes.
        const shade = role === 'metal' ? 1 : role === 'dark' ? 0.72 : 0.85;
        if (!tex || (role === 'wood' && !solid)) {
          // Back to the gun's own finish.
          m.color.copy(orig.color);
          m.metalness = orig.metalness;
          m.roughness = orig.roughness;
          m.map = orig.map;
          m.emissiveMap = orig.emissiveMap;
          m.emissive.copy(orig.emissive);
          m.emissiveIntensity = orig.emissiveIntensity;
        } else {
          m.color.set(tex.map ? '#ffffff' : camo.color).multiplyScalar(shade);
          m.metalness = camo.metalness;
          m.roughness = camo.roughness;
          m.map = tex.map;
          m.emissiveMap = tex.glow;
          m.emissive.set(camo.emissive && tex.glow ? camo.emissive : 0x000000);
          m.emissiveIntensity = 0.8;
        }
        m.needsUpdate = true;
      }
    }
    this.arms.setGloveColor(GLOVES.find((g) => g.id === l.gloves)?.value ?? GLOVES[0].value);
  }

  /** Hold the katana up to block (or lower it). */
  setBlocking(on: boolean): void {
    this.katana.blocking = on;
  }

  /** A bullet glanced off the blocking katana. */
  blockHit(): void {
    this.katana.clang();
  }

  /** Seconds into a weapon inspect (99 = not inspecting). */
  private inspectT = 99;

  /** Turn the gun over to admire it (I). Anything else you do stops it. */
  inspect(): void {
    this.inspectT = 0;
  }

  stopInspect(): void {
    if (this.inspectT < INSPECT_TIME) this.inspectT = Math.max(this.inspectT, INSPECT_TIME - 0.3);
  }

  /** Slash with the katana (the gun dips out of the way meanwhile). */
  slash(): void {
    this.katana.slash();
  }

  /** Start the grenade throw animation (the gun dips while the grenade is lobbed). */
  throwGrenade(): void {
    this.throwT = 0;
  }

  update(dt: number, s: ViewmodelState): void {
    this.time += dt;
    const model = this.models.get(this.current)!;
    // Grenade throw: the gun dips out of the way, the grenade swings up and flies off.
    this.throwT += dt;
    this.katana.update(dt);
    const dip = Math.max(window01(this.throwT, [0, 0.1], [0.32, 0.55]), this.katana.gunDip * 2.2);
    const gt = this.throwT / 0.3;
    this.grenade.visible = gt < 1;
    if (gt < 1) {
      const e = gt * gt;
      this.grenade.position.set(-0.16 + 0.2 * e, -0.2 + 0.3 * Math.sin(gt * Math.PI * 0.8), -0.32 - 0.6 * e);
      this.grenade.rotation.set(gt * 6, gt * 2, 0);
    }

    // Recoil springs back.
    this.kickBack *= Math.exp(-dt * 14);
    this.kickUp *= Math.exp(-dt * 12);

    // Sway: the gun lags behind mouse movement a little.
    const swayScale = 1 - s.ads * 0.8;
    this.swayX += (-s.lookDX * 0.0004 * swayScale - this.swayX) * Math.min(1, dt * 10);
    this.swayY += (s.lookDY * 0.0004 * swayScale - this.swayY) * Math.min(1, dt * 10);
    this.swayX = THREE.MathUtils.clamp(this.swayX, -0.04, 0.04);
    this.swayY = THREE.MathUtils.clamp(this.swayY, -0.04, 0.04);

    // Bob while walking, gentle breathing while standing.
    if (s.onGround) this.bobT += dt * (6 + s.sprint * 4) * s.move;
    const bobAmt = (0.008 + s.sprint * 0.012) * s.move * (1 - s.ads * 0.85);
    const bobX = Math.sin(this.bobT) * bobAmt;
    const bobY = -Math.abs(Math.cos(this.bobT)) * bobAmt;
    const breathe = Math.sin(this.time * 1.6) * 0.002 * (1 - s.ads);

    this.reloadBlend += ((s.reloadProgress >= 0 ? 1 : 0) - this.reloadBlend) * Math.min(1, dt * 10);
    // Reloads tilt the gun to show the magazine well (shell loading tilts it less).
    const anim = RELOADS[this.current];
    const rl = this.reloadBlend * anim.tilt;

    // Shotgun pump: shortly after a shot, rack the pump back (spent shell pops
    // out) and push it forward again, well before the next shot is ready.
    const prevPumpT = this.pumpT;
    this.pumpT += dt;
    const u = this.pumpT - PUMP.start;
    let rack = 0;
    if (u > 0 && u < PUMP.back) rack = smoothstep(u / PUMP.back);
    else if (u >= PUMP.back && u < PUMP.back + PUMP.forward) rack = 1 - smoothstep((u - PUMP.back) / PUMP.forward);
    const pump = rack * PUMP.travel;

    // Pistol reload ends with racking the slide: the gun is pushed out and
    // turned to show its left side, where the left hand grabs the slide.
    const rp = s.reloadProgress;
    const slideRack = anim.slide && rp >= 0 ? window01(rp, anim.slide.poseIn, anim.slide.poseOut) : 0;
    if (prevPumpT - PUMP.start < PUMP.back && u >= PUMP.back) this.ejectCasing();

    // Sniper bolt action: right hand to the bolt, turn it up, pull it back
    // (the case flies out), push it forward, turn it down, hand back to the grip.
    const prevBoltT = this.boltT;
    this.boltT += dt;
    const bk = boltKeys(this.boltT, this.bolt);
    if (prevBoltT < BOLT_EJECT && this.boltT >= BOLT_EJECT) this.ejectCasing();
    // A small jolt when the new magazine is slapped in.
    const seat = rp >= 0 && anim.seatAt !== undefined ? Math.exp(-Math.pow((rp - anim.seatAt) * 18, 2)) : 0;

    // Inspect: bring the gun in and show its left side, then tip it to show the right side.
    this.inspectT += dt;
    const insA = window01(this.inspectT, [0, 0.35], [1.15, 1.5]);
    const insB = window01(this.inspectT, [1.15, 1.5], [INSPECT_TIME - 0.4, INSPECT_TIME]);

    // Blend hip -> aim pose.
    const pos = model.position.lerpVectors(HIP_POSE, this.aimPose.get(this.current)!, s.ads);
    const adj = HIP_ADJUST[this.current];
    const hip = 1 - s.ads;
    if (adj) pos.addScaledVector(adj.offset, hip);
    // Reloading brings the gun in toward the middle, canted so you see the magazine.
    pos.x += bobX + this.swayX - rl * 0.06;
    pos.y += bobY + breathe + this.swayY - s.lowered * 0.35 + rl * 0.045 + seat * 0.012 - s.sprint * 0.04 - dip * 0.22;
    pos.z += this.kickBack + rl * 0.06 + rack * 0.015 - slideRack * 0.1;
    pos.x -= slideRack * 0.06;
    pos.y += slideRack * 0.02;
    // Working the bolt: the gun cants to show its right side and moves out a
    // little, so you can see the bolt and the hand doesn't fill the screen.
    pos.x -= bk * 0.02;
    pos.y -= bk * 0.02;
    pos.z -= bk * 0.05;
    pos.x -= (insA + insB) * 0.07;
    pos.y += insA * 0.035 + insB * 0.02;
    pos.z += insA * 0.03 - insB * 0.02;

    model.rotation.set(
      this.kickUp - s.lowered * 0.9 + rl * 0.12 + seat * 0.05 - s.sprint * 0.35 - dip * 0.6,
      this.swayX * 2 + rl * 0.3 - slideRack * 1.1 + s.sprint * 0.6,
      rl * 0.6 + rack * 0.12 + bk * 0.4 - slideRack * 0.6 + s.sprint * 0.25,
    );
    model.rotation.x += insB * 0.35;
    model.rotation.y += insA * 1.05 - insB * 0.75;
    model.rotation.z += -insA * 0.35 + insB * 0.55;
    if (adj) {
      model.rotation.x += adj.turn.x * hip;
      model.rotation.y += adj.turn.y * hip;
      model.rotation.z += adj.turn.z * hip;
    }
    this.arms.update(dt, model, s.reloadProgress, pump, this.bolt);
    this.rig.visible = !this.gunHidden;
    // Minigun barrels turn (fast when spun up).
    const spinner = model.getObjectByName('spin');
    if (spinner) spinner.rotation.z += (s.spin ?? 0) * dt * 40;

    for (const c of this.casings) {
      if (c.life <= 0) continue;
      c.life -= dt;
      c.vel.y -= 6 * dt;
      c.mesh.position.addScaledVector(c.vel, dt);
      c.mesh.rotation.x += c.spin.x * dt;
      c.mesh.rotation.y += c.spin.y * dt;
      c.mesh.rotation.z += c.spin.z * dt;
      if (c.life <= 0) c.mesh.visible = false;
    }

    this.flashTimer -= dt;
    this.flashes.get(this.current)!.visible = this.flashTimer > 0;
  }

  /** World position of the muzzle as seen from `mainCamera` (for tracers). */
  muzzleWorldPosition(mainCamera: THREE.Camera, out: THREE.Vector3): THREE.Vector3 {
    const muzzle = this.models.get(this.current)!.getObjectByName('muzzle')!;
    this.camera.updateMatrixWorld();
    muzzle.getWorldPosition(out); // relative to the viewmodel camera at the origin
    return out.applyMatrix4(mainCamera.matrixWorld);
  }

  render(renderer: THREE.WebGLRenderer): void {
    if (!this.visible) return;
    renderer.clearDepth();
    renderer.render(this.scene, this.camera);
  }
}

type PaintRole = 'metal' | 'dark' | 'wood';

/**
 * Which camo role a gun material has: the built-in guns' shared metal/dark/
 * wood materials, or a custom model's materials named 'metal:…', 'dark:…' or
 * 'wood:…' (see scripts/bake-real-weapons.page.js). Anything else keeps its look.
 */
function paintRole(m: THREE.Material, custom: boolean): PaintRole | null {
  if (!(m instanceof THREE.MeshStandardMaterial)) return null;
  if (!custom) return m === mats.metal ? 'metal' : m === mats.dark ? 'dark' : m === mats.wood ? 'wood' : null;
  const role = m.name.split(':')[0];
  return role === 'metal' || role === 'dark' || role === 'wood' ? role : null;
}

/** How long a weapon inspect takes (seconds). */
const INSPECT_TIME = 2.8;

/** When the bolt is at the back of its pull (the case ejects then), and when it's all done. */
const BOLT_EJECT = BOLT.start + BOLT.reach + BOLT.lift + BOLT.back;
const BOLT_END = BOLT_EJECT + BOLT.forward + BOLT.down + BOLT.ret;

/** Fills in the bolt pose for time `t`; returns how "busy" the hand is (0..1). */
function boltKeys(t: number, out: { reach: number; lift: number; back: number }): number {
  let u = t - BOLT.start;
  out.reach = out.lift = out.back = 0;
  if (u <= 0 || t >= BOLT_END) return 0;
  const seg = (len: number) => {
    const k = Math.min(1, Math.max(0, u / len));
    u -= len;
    return smoothstep(k);
  };
  const reach = seg(BOLT.reach);
  const lift = seg(BOLT.lift);
  const back = seg(BOLT.back);
  const fwd = seg(BOLT.forward);
  const down = seg(BOLT.down);
  const ret = seg(BOLT.ret);
  out.reach = reach * (1 - ret);
  out.lift = lift * (1 - down);
  out.back = back * (1 - fwd) * BOLT.travel;
  return out.reach;
}

/** True while the sniper's bolt is being worked (you can't use the scope then). */
export function boltBusy(t: number): boolean {
  return t > BOLT.start && t < BOLT_END - BOLT.ret * 0.5;
}

function makeFlash(tex: THREE.Texture, size: number): THREE.Object3D {
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const g = new THREE.Group();
  // Facing the camera...
  const front = new THREE.Mesh(new THREE.PlaneGeometry(0.16 * size, 0.16 * size), mat);
  // ...and two side-on planes so it looks like a flame cone from the side.
  const side1 = new THREE.Mesh(new THREE.PlaneGeometry(0.1 * size, 0.24 * size), mat);
  side1.rotation.set(Math.PI / 2, 0, 0);
  side1.position.z = -0.08 * size;
  const side2 = new THREE.Mesh(new THREE.PlaneGeometry(0.24 * size, 0.1 * size), mat);
  side2.rotation.y = Math.PI / 2;
  side2.position.z = -0.08 * size;
  g.add(front, side1, side2);
  for (const m of [front, side1, side2]) m.renderOrder = 2;
  g.visible = false;
  return g;
}
