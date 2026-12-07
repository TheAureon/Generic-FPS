import * as THREE from 'three';
import { settings } from '../core/Settings';
import { COMBAT, CONFIG, GRENADES, MELEE, TACTICAL, WEAPONS, type WeaponId, type WeaponStats } from '../config';
import { audio } from '../audio/AudioEngine';
import type { SoundId } from '../audio/sounds';
import type { CollisionWorld } from '../core/CollisionWorld';
import type { Damageable, HitPart } from '../core/Hitbox';
import type { Input } from '../core/Input';
import { events } from '../core/events';
import { juice } from '../core/juice';
import { rules } from '../core/MatchRules';
import type { Effects } from '../effects/Effects';
import type { PlayerController } from '../player/PlayerController';
import type { Hud } from '../ui/Hud';
import { applySpread, shotDamage, traceShot } from './hitscan';
import type { Viewmodel } from './Viewmodel';
import { Weapon } from './Weapon';

const DEG = Math.PI / 180;
/** Time to lower the old weapon before raising the new one. */
const LOWER_TIME = 0.15;
/** A click this soon before the gun is ready still fires (feels responsive). */
const TRIGGER_BUFFER = 0.12;

export interface WeaponSystemDeps {
  world: CollisionWorld;
  player: PlayerController;
  camera: THREE.PerspectiveCamera;
  effects: Effects;
  hud: Hud;
  /** Everything that can be shot (bots, dummies). */
  getTargets: () => readonly Damageable[];
  /** Name used in the kill feed / events. */
  ownerName: string;
  /** The first-person gun view (shared between matches). */
  viewmodel: Viewmodel;
  /** Called for each target hit by a shot (where, how much, head, killed), for damage numbers. */
  onHit?: (point: THREE.Vector3, damage: number, head: boolean, killed: boolean) => void;
  /** Throw a grenade from `from` with `velocity`. */
  throwGrenade?: (from: THREE.Vector3, velocity: THREE.Vector3, kind?: 'frag' | 'flash' | 'smoke') => void;
  /** Fire a crossbow bolt or rocket from `from` with `velocity`. */
  fireProjectile?: (kind: 'bolt' | 'rocket', from: THREE.Vector3, velocity: THREE.Vector3, stats: WeaponStats) => void;
  /** Throw a knife from `from` with `velocity`. */
  throwKnife?: (from: THREE.Vector3, velocity: THREE.Vector3) => void;
  /** Each bullet's path (and the katana's reach): breaks glass along it. */
  onBulletPath?: (origin: THREE.Vector3, dir: THREE.Vector3, dist: number) => void;
}

/** The player's guns: input, firing, reloading, switching, aiming. */
export class WeaponSystem {
  readonly weapons: Weapon[];
  readonly viewmodel: Viewmodel;
  private index = 0;
  private lastIndex = 1;
  /** Weapon we're switching to, or -1. */
  private switchTo = -1;
  private switchTimer = 0;
  /** Seconds left raising the current weapon. */
  private raiseTimer = 0;
  private ads = 0;
  private triggerBuffer = 0;
  private sprintBlockTimer = 0;
  private sprintBlend = 0;
  /** Frag grenades carried, and seconds until the next throw. */
  grenades = GRENADES.start;
  private grenadeCooldown = 0;
  /** Throwing knives, flashbangs and smoke grenades carried. */
  knives = TACTICAL.knife.perLife;
  flashes = TACTICAL.flash.perLife;
  smokes = TACTICAL.smoke.perLife;
  private knifeCooldown = 0;
  /** Seconds since the last katana slash started (99 = none yet). */
  private meleeT = 99;
  private climbBlend = 0;
  /** Minigun barrels: 0 = still, 1 = spun up (fires only then). */
  private spin = 0;
  /** Holding the katana up to block; how long it's been up; rest needed before the next block. */
  blocking = false;
  private blockUsed = 0;
  private blockRest = 0;

  private _origin = new THREE.Vector3();
  private _dir = new THREE.Vector3();
  private _pellet = new THREE.Vector3();
  private _muzzle = new THREE.Vector3();

  constructor(private d: WeaponSystemDeps) {
    this.viewmodel = d.viewmodel;
    this.weapons = (Object.keys(WEAPONS) as WeaponId[])
      .sort((a, b) => WEAPONS[a].slot - WEAPONS[b].slot)
      .map((id) => new Weapon(id));
    this.equipImmediately(1); // start with the rifle
  }

  get current(): Weapon {
    return this.weapons[this.index];
  }

  /** Aim-down-sights amount 0..1. */
  get aimAmount(): number {
    return this.ads;
  }

  get scoped(): boolean {
    return this.current.stats.scope && this.ads > 0.9;
  }

  equipImmediately(i: number): void {
    this.index = i;
    this.switchTo = -1;
    this.raiseTimer = 0;
    this.viewmodel.setWeapon(this.current.id);
  }

  /** Ammo pickup: add spare magazines to every weapon (and a grenade). Returns false if all are full. */
  addAmmo(magazines: number): boolean {
    let used = false;
    if (this.grenades < GRENADES.max) {
      this.grenades = Math.min(GRENADES.max, this.grenades + GRENADES.fromAmmoPickup);
      used = true;
    }
    for (const w of this.weapons) {
      if (w.reserve < w.stats.maxReserve) {
        w.addReserve(w.stats.magazineSize * magazines);
        used = true;
      }
    }
    return used;
  }

  /**
   * Does the raised katana stop a hit from `from`? (Only while blocking, and
   * only from in front.) A stopped hit uses up some of the block.
   */
  blocks(from: THREE.Vector3): boolean {
    if (!this.blocking) return false;
    const p = this.d.player;
    const dx = from.x - p.position.x, dz = from.z - p.position.z;
    const len = Math.hypot(dx, dz);
    if (len < 1e-3) return false;
    const fx = -Math.sin(p.yaw), fz = -Math.cos(p.yaw);
    if ((dx * fx + dz * fz) / len < Math.cos(MELEE.blockAngle * DEG)) return false;
    this.blockUsed += MELEE.blockCostPerHit;
    this.viewmodel.blockHit();
    audio.play('katana_clang', { volume: 0.8 });
    return true;
  }

  /** Mid katana slash (no shooting, aiming or reloading until it's done). */
  get slashing(): boolean {
    return this.meleeT < MELEE.swingTime;
  }

  /** Restore full ammo on every weapon (e.g. on respawn). */
  resetAmmo(): void {
    this.meleeT = 99;
    this.grenades = this.grenadeOverride ?? GRENADES.start;
    this.knives = TACTICAL.knife.perLife;
    this.flashes = this.grenadeOverride === 0 ? 0 : TACTICAL.flash.perLife;
    this.smokes = this.grenadeOverride === 0 ? 0 : TACTICAL.smoke.perLife;
    this.grenadeCooldown = 0;
    for (const w of this.weapons) {
      w.ammo = this.ammoOverride ? this.ammoOverride.ammo : w.stats.magazineSize;
      w.reserve = this.ammoOverride ? this.ammoOverride.reserve : w.stats.startingReserve;
      w.cancelReload();
      w.bloom = 0;
    }
  }

  /**
   * A mode's loadout (Gun Game, One in the Chamber...): only these guns can be
   * used (the first is equipped right away), with these ammo amounts instead
   * of the normal ones, and this many grenades. null = back to everything.
   */
  setLoadout(guns: WeaponId[] | null, opts: { ammo?: number; reserve?: number; grenades?: number } = {}): void {
    this.allowed = guns ? new Set(guns) : null;
    this.d.hud.setAllowedWeapons(guns);
    this.ammoOverride = opts.ammo !== undefined ? { ammo: opts.ammo, reserve: opts.reserve ?? 0 } : null;
    this.grenadeOverride = opts.grenades ?? null;
    this.resetAmmo();
    if (guns) {
      const i = this.weapons.findIndex((w) => w.id === guns[0]);
      if (i !== this.index || this.switchTo >= 0) {
        this.lastIndex = i;
        this.equipImmediately(i);
        this.raiseTimer = this.current.stats.equipTime;
      }
    }
  }

  /** May this gun be used (in this mode)? */
  allows(id: WeaponId): boolean {
    return !this.allowed || this.allowed.has(id);
  }

  /** Guns put away (Prop Hunt while hiding): no gun on screen, no shooting. */
  holstered = false;
  /** Blades Only: no guns, just the katana and throwing knives. */
  meleeOnly = false;
  private allowed: Set<WeaponId> | null = null;
  private ammoOverride: { ammo: number; reserve: number } | null = null;
  private grenadeOverride: number | null = null;

  private requestSwitch(i: number): void {
    if (i < 0 || i >= this.weapons.length) return;
    if (!this.allows(this.weapons[i].id)) return;
    const target = this.switchTo >= 0 ? this.switchTo : this.index;
    if (i === target) return;
    this.current.cancelReload();
    this.lastIndex = this.index;
    this.switchTo = i;
    this.switchTimer = LOWER_TIME;
    audio.play('weapon_switch', { volume: 0.7 });
  }

  update(dt: number, input: Input, canAct: boolean): void {
    const w = this.current;
    const { player } = this.d;

    if (canAct && !this.holstered) {
      if (this.meleeOnly) this.handleMeleeOnly(input);
      else this.handleInput(dt, input);
    }
    if (this.holstered) this.ads = 0;

    // ---- Switching ---------------------------------------------------------
    let lowered = 0;
    if (this.switchTo >= 0) {
      this.switchTimer -= dt;
      lowered = 1 - Math.max(0, this.switchTimer) / LOWER_TIME;
      if (this.switchTimer <= 0) {
        this.index = this.switchTo;
        this.switchTo = -1;
        this.raiseTimer = this.current.stats.equipTime;
        this.viewmodel.setWeapon(this.current.id);
      }
    } else if (this.raiseTimer > 0) {
      this.raiseTimer = Math.max(0, this.raiseTimer - dt);
      lowered = this.raiseTimer / this.current.stats.equipTime;
    }

    // Climbing onto a ledge: the gun dips out of the way (hands on the ledge).
    this.climbBlend += ((player.mantling ? 1 : 0) - this.climbBlend) * Math.min(1, dt * 16);
    lowered = Math.max(lowered, this.climbBlend * 0.8);

    // ---- Timers (reload, cooldown, spread recovery) ----------------------
    const wasShell = w.reloading && w.stats.reloadStyle === 'perShell';
    if (w.update(dt) === 'reloaded') audio.play(wasShell && w.reloading ? 'shell_insert' : 'reload_end');
    this.triggerBuffer = Math.max(0, this.triggerBuffer - dt);
    this.grenadeCooldown = Math.max(0, this.grenadeCooldown - dt);
    this.knifeCooldown = Math.max(0, this.knifeCooldown - dt);
    this.sprintBlockTimer = Math.max(0, this.sprintBlockTimer - dt);
    // Katana block: hold V after a slash (until it runs out).
    this.blockRest = Math.max(0, this.blockRest - dt);
    const wantBlock = canAct && !this.holstered && input.isDown('KeyV') && this.meleeT >= MELEE.hitAt && this.blockRest <= 0;
    if (wantBlock && this.blockUsed < MELEE.blockTime) {
      this.blocking = true;
      this.blockUsed += dt;
    } else if (this.blocking || this.blockUsed > 0) {
      this.blocking = false;
      if (this.blockUsed > 0.3) this.blockRest = MELEE.blockCooldown;
      if (!input.isDown('KeyV')) this.blockUsed = 0;
    }
    this.viewmodel.setBlocking(this.blocking);
    const prevMelee = this.meleeT;
    this.meleeT += dt;
    if (prevMelee < MELEE.hitAt && this.meleeT >= MELEE.hitAt) this.meleeHit();

    // ---- Tell the player about aiming effects ------------------------------
    const s = this.current.stats;
    player.zoom = 1 + (s.aimZoom - 1) * this.ads;
    player.speedMultiplier = (1 + (COMBAT.aimMoveSpeedMultiplier - 1) * this.ads) * (s.moveSpeed ?? 1) * rules.speed(this.d.ownerName) * (this.blocking ? MELEE.blockSpeed : 1);
    player.sprintBlocked = this.ads > 0.05 || this.sprintBlockTimer > 0;
    player.recoilRecovery = s.recoilRecovery * DEG;

    // ---- Viewmodel ---------------------------------------------------------
    this.sprintBlend += ((player.sprinting ? 1 : 0) - this.sprintBlend) * Math.min(1, dt * 8);
    this.viewmodel.visible = !this.scoped && !this.holstered;
    this.viewmodel.gunHidden = this.meleeOnly;
    this.viewmodel.update(dt, {
      ads: this.ads,
      sprint: this.sprintBlend,
      move: player.moveFactor,
      lookDX: player.lastLookDX,
      lookDY: player.lastLookDY,
      lowered,
      spin: this.spin,
      reloadProgress: this.current.reloading ? this.current.reloadProgress : -1,
      onGround: player.onGround,
    });

    // ---- HUD ---------------------------------------------------------------
    const cur = this.current;
    this.d.hud.updateAmmo({
      weapon: cur.id,
      ammo: cur.ammo,
      magazine: cur.stats.magazineSize,
      reserve: cur.reserve,
      reloadProgress: cur.reloading ? Math.max(0.01, cur.reloadProgress) : 0,
      grenades: this.grenades,
      knives: this.knives,
      flashes: this.flashes,
      smokes: this.smokes,
    });
    const spreadDeg = this.currentSpread();
    const cam = this.d.camera;
    const gapPx = (Math.tan(spreadDeg * DEG) / Math.tan((cam.fov * DEG) / 2)) * (window.innerHeight / 2);
    this.d.hud.updateCrosshair(4 + gapPx, cur.stats.scope ? 0 : this.ads, this.scoped);
  }

  private handleInput(dt: number, input: Input): void {
    // Weapon switching: number keys, mouse wheel, Q for last weapon.
    for (let i = 0; i < this.weapons.length; i++) {
      if (input.wasPressed(`Digit${this.weapons[i].stats.slot % 10}`)) this.requestSwitch(i);
    }
    const wheel = input.consumeWheel();
    if (wheel !== 0) {
      const from = this.switchTo >= 0 ? this.switchTo : this.index;
      const n = this.weapons.length;
      // The next gun this mode allows.
      for (let k = 1; k < n; k++) {
        const i = (from + (wheel > 0 ? k : -k) + n * k) % n;
        if (this.allows(this.weapons[i].id)) {
          this.requestSwitch(i);
          break;
        }
      }
    }
    // E: back to the last weapon.
    if (input.wasPressed('KeyE')) this.requestSwitch(this.lastIndex);

    const w = this.current;
    // V: slash with the katana (any time, whatever gun is out).
    if (input.wasPressed('KeyV') && this.meleeT >= MELEE.swingTime + MELEE.cooldown) this.slash();

    const busy = this.switchTo >= 0 || this.raiseTimer > 0 || this.slashing || this.blocking || this.d.player.mantling;
    // I: inspect the gun (stops as soon as you do anything else).
    if (input.wasPressed('KeyI') && !busy && !w.reloading && this.ads < 0.05) this.viewmodel.inspect();
    if (input.isMouseDown(0) || input.isMouseDown(2) || input.isDown('KeyQ') || input.wasPressed('KeyR') || this.slashing || busy) this.viewmodel.stopInspect();

    // Aim down sights: hold right mouse and/or Q (Settings → Aim / scope).
    // (The sniper also comes off the scope while its bolt is being worked.)
    const aimKey = settings.get().aimKey;
    const aimHeld = (aimKey !== 'q' && input.isMouseDown(2)) || (aimKey !== 'mouse' && input.isDown('KeyQ'));
    const wantAds =
      aimHeld && !busy && !(w.reloading && w.stats.reloadStyle === 'magazine') && !this.viewmodel.cyclingBolt;
    const aimRate = COMBAT.aimSpeed * dt;
    this.ads = wantAds ? Math.min(1, this.ads + aimRate) : Math.max(0, this.ads - aimRate);

    if (input.wasPressed('KeyR') && !busy && w.startReload()) audio.play('reload_start');

    // G: throw a grenade.
    const canThrow = !this.slashing && this.grenadeCooldown <= 0 && !!this.d.throwGrenade && rules.grenades(this.d.ownerName);
    if (input.wasPressed('KeyG') && canThrow && this.grenades > 0) {
      this.grenades--;
      this.throwGrenadeNow('frag');
      return;
    }
    // Z: flashbang. H: smoke grenade.
    if (input.wasPressed('KeyZ') && canThrow && this.flashes > 0) {
      this.flashes--;
      this.throwGrenadeNow('flash');
      return;
    }
    if (input.wasPressed('KeyH') && canThrow && this.smokes > 0) {
      this.smokes--;
      this.throwGrenadeNow('smoke');
      return;
    }
    // T: throwing knife.
    if (input.wasPressed('KeyT') && !this.slashing && this.knives > 0 && this.knifeCooldown <= 0 && this.d.throwKnife) {
      this.throwKnifeNow();
      return;
    }

    if (busy) return;

    // Trigger.
    if (input.wasMousePressed(0)) this.triggerBuffer = TRIGGER_BUFFER;
    const wantsFire = w.stats.automatic ? input.isMouseDown(0) || this.triggerBuffer > 0 : this.triggerBuffer > 0;
    // Minigun: the barrels must spin up first (they wind down when you let go).
    const spinUp = w.stats.spinUp;
    if (spinUp) {
      const was = this.spin;
      this.spin = wantsFire && (w.ammo > 0 || w.reloading) ? Math.min(1, this.spin + dt / spinUp) : Math.max(0, this.spin - dt / (spinUp * 1.6));
      if (was === 0 && this.spin > 0) audio.play('minigun_spin', { volume: 0.7 });
      if (wantsFire && this.spin < 1) return;
    }
    if (!wantsFire) return;

    if (w.canFire()) {
      this.triggerBuffer = 0;
      this.fire(w);
    } else if (w.ammo === 0 && !w.reloading && input.wasMousePressed(0)) {
      this.triggerBuffer = 0;
      if (w.startReload()) audio.play('reload_start');
      else audio.play('dry_fire');
    }
  }

  /** Blades Only: just the katana (slash and block) and throwing knives. */
  private handleMeleeOnly(input: Input): void {
    this.ads = 0;
    if (input.wasPressed('KeyV') || input.wasMousePressed(0)) {
      if (this.meleeT >= MELEE.swingTime + MELEE.cooldown) this.slash();
    }
    if (input.wasPressed('KeyT') && !this.slashing && this.knives > 0 && this.knifeCooldown <= 0 && this.d.throwKnife) this.throwKnifeNow();
  }

  private slash(): void {
    this.meleeT = 0;
    this.ads = 0;
    this.triggerBuffer = 0;
    this.sprintBlockTimer = MELEE.swingTime;
    this.current.cancelReload();
    this.viewmodel.slash();
    audio.play('katana_swing');
  }

  /**
   * The blade connects: whoever you're looking at within reach, or else the
   * nearest enemy close to your crosshair (you don't need pinpoint aim up close).
   */
  private meleeHit(): void {
    const { camera, world, effects, hud } = this.d;
    camera.updateMatrixWorld();
    const o = camera.getWorldPosition(this._origin);
    const dir = camera.getWorldDirection(this._dir);
    const targets = this.d.getTargets();
    let best: Damageable | null = null;
    let part: HitPart = 'body';
    const point = new THREE.Vector3();

    this.d.onBulletPath?.(o, dir, MELEE.range);
    const r = traceShot(world, targets, o, dir, MELEE.range + 0.3);
    if (r.target && r.part) {
      best = r.target;
      part = r.part;
      point.copy(r.point);
    } else {
      const cosMax = Math.cos(MELEE.assistAngle * DEG);
      let bestCos = cosMax;
      for (const t of targets) {
        if (!t.isAlive() || t.isProp) continue;
        const h = t.hitbox;
        const flat = Math.hypot(h.x - o.x, h.z - o.z);
        // Nearest point of their body to your eyes (height-wise).
        const y = THREE.MathUtils.clamp(o.y, h.y + 0.2, h.y + h.height - 0.1);
        if (flat - h.radius > MELEE.range || Math.abs(y - o.y) > MELEE.range) continue;
        const to = this._pellet.set(h.x - o.x, y - o.y, h.z - o.z);
        const len = to.length();
        if (len < 1e-3) continue;
        const cos = to.dot(dir) / len;
        // Right on top of them always connects; otherwise they must be near the crosshair.
        if ((cos > bestCos || (flat < h.radius + 0.4 && cos > 0)) && world.hasLineOfSight(o.x, o.y, o.z, h.x, y, h.z)) {
          bestCos = Math.max(cos, bestCos);
          best = t;
          point.set(h.x, y, h.z).addScaledVector(to, -h.radius / len);
        }
      }
    }

    if (best?.isProp) {
      best.takeDamage({ amount: MELEE.damage, part: 'body', attacker: this.d.ownerName, weapon: 'katana', from: o.clone() });
      audio.play('impact', { position: point, volume: 0.8 });
      return;
    }
    if (best) {
      const killed = best.takeDamage({ amount: MELEE.damage, part, attacker: this.d.ownerName, weapon: 'katana', from: o.clone() });
      this.d.onHit?.(point, MELEE.damage, part === 'head', killed);
      effects.bloodPuff(point, dir);
      hud.showHitmarker(killed ? 'kill' : part === 'head' ? 'head' : 'hit', MELEE.damage);
      audio.play('katana_hit');
      if (killed) audio.play('kill', { pitch: juice.killPitch() });
      this.d.player.addShake(1.2);
      return;
    }
    const wall = world.raycast(o.x, o.y, o.z, dir.x, dir.y, dir.z, MELEE.range);
    if (wall) {
      point.copy(o).addScaledVector(dir, wall.distance);
      effects.impact(point, new THREE.Vector3(wall.nx, wall.ny, wall.nz));
      audio.play('impact', { position: point, volume: 0.8 });
    }
  }

  /** Loot crate: every gun's spare ammo full, and all grenades and throwing knives back. */
  refillAll(): void {
    for (const w of this.weapons) w.addReserve(w.stats.maxReserve);
    this.grenades = GRENADES.max;
    this.knives = TACTICAL.knife.perLife;
    this.flashes = TACTICAL.flash.perLife;
    this.smokes = TACTICAL.smoke.perLife;
  }

  /** Picked up one of your knives again. */
  addKnives(n: number): void {
    this.knives = Math.min(TACTICAL.knife.perLife, this.knives + n);
    audio.play('pickup', { volume: 0.5 });
  }

  private throwKnifeNow(): void {
    const { camera, player } = this.d;
    this.knives--;
    this.knifeCooldown = TACTICAL.knife.cooldown;
    this.sprintBlockTimer = 0.3;
    this.viewmodel.throwGrenade();
    camera.updateMatrixWorld();
    camera.getWorldPosition(this._origin);
    camera.getWorldDirection(this._dir);
    // Leaves from just right of your eyes, straight along your aim.
    const right = this._pellet.set(-this._dir.z, 0, this._dir.x).normalize();
    const from = this._origin.clone().addScaledVector(right, 0.08).setY(this._origin.y - 0.05);
    if (!this.d.world.hasLineOfSight(this._origin.x, this._origin.y, this._origin.z, from.x, from.y, from.z)) from.copy(this._origin);
    const vel = this._dir.clone().multiplyScalar(TACTICAL.knife.speed);
    vel.x += player.velocity.x * 0.3;
    vel.z += player.velocity.z * 0.3;
    this.d.throwKnife!(from, vel);
  }

  private throwGrenadeNow(kind: 'frag' | 'flash' | 'smoke'): void {
    const { camera, player } = this.d;
    this.grenadeCooldown = GRENADES.cooldown;
    this.sprintBlockTimer = 0.5;
    this.ads = 0;
    this.viewmodel.throwGrenade();
    camera.updateMatrixWorld();
    camera.getWorldPosition(this._origin);
    camera.getWorldDirection(this._dir);
    // Leaves from just in front of you (a bit low and to the left), lobbed along your aim.
    const right = this._pellet.set(-this._dir.z, 0, this._dir.x).normalize();
    const from = this._origin.clone().addScaledVector(this._dir, 0.45).addScaledVector(right, -0.12).setY(this._origin.y - 0.12);
    // Don't start it inside a wall you're standing against.
    if (!this.d.world.hasLineOfSight(this._origin.x, this._origin.y, this._origin.z, from.x, from.y, from.z)) from.copy(this._origin);
    const vel = this._dir.clone().multiplyScalar(GRENADES.throwSpeed);
    vel.y += GRENADES.throwLift;
    vel.x += player.velocity.x * 0.5;
    vel.z += player.velocity.z * 0.5;
    this.d.throwGrenade!(from, vel, kind);
  }

  /** Total spread right now, in degrees. */
  currentSpread(): number {
    const { player } = this.d;
    const s = this.current.stats;
    const aimMult = 1 + (s.aimSpreadMultiplier - 1) * this.ads;
    let spread = (s.baseSpread + this.current.bloom) * aimMult;
    spread += s.moveSpread * player.moveFactor * (1 - 0.5 * this.ads);
    if (!player.onGround) spread += s.airSpread;
    if (player.crouching && player.onGround) spread *= COMBAT.crouchSpreadMultiplier;
    return spread;
  }

  private fire(w: Weapon): void {
    const { player, camera, world, effects, hud } = this.d;
    const spread = this.currentSpread();
    w.fire();
    this.sprintBlockTimer = COMBAT.sprintBlockAfterShot;

    camera.updateMatrixWorld();
    camera.getWorldPosition(this._origin);
    camera.getWorldDirection(this._dir);
    this.viewmodel.muzzleWorldPosition(camera, this._muzzle);

    // Crossbow bolts and rockets fly as objects you can see.
    if (w.stats.projectile && this.d.fireProjectile) {
      applySpread(this._dir, spread, this._pellet);
      // Aim it at what's under the crosshair, launched from just in front of you.
      const from = this._origin.clone().addScaledVector(this._pellet, 0.5);
      if (!world.hasLineOfSight(this._origin.x, this._origin.y, this._origin.z, from.x, from.y, from.z)) from.copy(this._origin);
      this.d.fireProjectile(w.stats.projectile, from, this._pellet.clone().multiplyScalar(w.stats.projectileSpeed ?? 40), w.stats);
      player.addRecoil(w.stats.recoilPitch, (Math.random() * 2 - 1) * w.stats.recoilYaw);
      player.addShake(w.stats.recoilPitch * CONFIG.camera.shakePerShot);
      this.viewmodel.kick(Math.min(2.5, 0.6 + w.stats.recoilPitch * 0.35));
      effects.muzzleLight(this._muzzle);
      audio.play(`shot_${w.id}` as SoundId);
      events.emit('shot', { shooter: this.d.ownerName, weapon: w.id, position: this._origin.clone(), hearingRange: w.stats.hearingRange });
      return;
    }

    // Add up damage per target so a shotgun blast shows one hit marker.
    const hits = new Map<Damageable, { damage: number; part: HitPart; point: THREE.Vector3 }>();
    const targets = this.d.getTargets();
    for (let p = 0; p < w.stats.pellets; p++) {
      applySpread(this._dir, spread, this._pellet);
      const r = traceShot(world, targets, this._origin, this._pellet, w.stats.range);
      // Tracers: every bullet, but only a few shotgun pellets to avoid clutter.
      if (p < 3) effects.tracer(this._muzzle, r.point);
      this.d.onBulletPath?.(this._origin, this._pellet, r.distance);
      if (r.target?.isProp) {
        // A barrel: no hit marker or damage number, it just takes the hit.
        r.target.takeDamage({ amount: shotDamage(w.stats, r.distance, 'body'), part: 'body', attacker: this.d.ownerName, weapon: w.id, from: this._origin.clone() });
        effects.impact(r.point, this._pellet.clone().negate());
        continue;
      }
      if (r.target && r.part) {
        const h = hits.get(r.target) ?? { damage: 0, part: 'body' as HitPart, point: r.point.clone() };
        h.damage += shotDamage(w.stats, r.distance, r.part);
        if (r.part === 'head') h.part = 'head';
        hits.set(r.target, h);
        effects.bloodPuff(r.point, this._pellet);
      } else if (r.normal) {
        effects.impact(r.point, r.normal);
        if (p === 0) audio.play('impact', { position: r.point, volume: 0.6 });
      }
    }

    let marker: 'hit' | 'head' | 'kill' | null = null;
    let dealt = 0;
    for (const [target, h] of hits) {
      const killed = target.takeDamage({
        amount: h.damage,
        part: h.part,
        attacker: this.d.ownerName,
        weapon: w.id,
        from: this._origin.clone(),
      });
      this.d.onHit?.(h.point, h.damage, h.part === 'head', killed);
      dealt += h.damage;
      const kind = killed ? 'kill' : h.part === 'head' ? 'head' : 'hit';
      if (!marker || kind === 'kill' || (kind === 'head' && marker === 'hit')) marker = kind;
    }
    if (marker) {
      hud.showHitmarker(marker, dealt);
      audio.play(marker === 'kill' ? 'kill' : marker === 'head' ? 'hit_head' : 'hit', { pitch: marker === 'kill' ? juice.killPitch() : 1 });
      // A headshot kill gets the headshot ding on top of the kill sound.
      if (marker === 'kill' && [...hits.values()].some((h) => h.part === 'head')) audio.play('hit_head', { volume: 0.7 });
    }

    // Nearly empty: a dry tick that climbs as the magazine runs out.
    const mag = w.stats.magazineSize;
    if (mag > 2 && w.ammo > 0 && w.ammo <= Math.ceil(mag * CONFIG.juice.lowAmmoShare)) {
      audio.play('low_ammo', { volume: 0.8, pitch: 1 + (1 - w.ammo / Math.ceil(mag * CONFIG.juice.lowAmmoShare)) * 0.5 });
    }

    // Recoil, visual kick, sound, and let everyone (bots) hear it.
    player.addRecoil(w.stats.recoilPitch, (Math.random() * 2 - 1) * w.stats.recoilYaw);
    player.addShake(w.stats.recoilPitch * CONFIG.camera.shakePerShot);
    this.viewmodel.kick(Math.min(2.5, 0.6 + w.stats.recoilPitch * 0.35));
    effects.muzzleLight(this._muzzle);
    audio.play(`shot_${w.id}` as SoundId);
    events.emit('shot', {
      shooter: this.d.ownerName,
      weapon: w.id,
      position: this._origin.clone(),
      hearingRange: w.stats.hearingRange,
    });
  }
}
