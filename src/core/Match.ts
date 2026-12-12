import * as THREE from 'three';
import { freeScene } from '../render/dispose';
import { BOTS, CONFIG, GRENADES, PICKUPS, REWARDS, RIVALS, TACTICAL, TEAMS, WEAPONS, type DamageSource } from '../config';
import { audio } from '../audio/AudioEngine';
import { music } from '../audio/Music';
import { BotDebugView } from '../bots/BotDebugView';
import { BotManager } from '../bots/BotManager';
import { Effects } from '../effects/Effects';
import { TargetDummy } from '../entities/TargetDummy';
import { Breakables } from '../entities/Breakables';
import { Killstreaks } from './Killstreaks';
import { Knives } from '../weapons/Knives';
import { vision } from './vision';
import { KillCam } from './KillCam';
import { juice } from './juice';
import { MASTERY_GUNS, masteryLevel, masteryProgress, masteryReward } from './Cosmetics';
import { rivals } from './Rivals';
import { currentQuality } from '../render/quality';
import { buildMap, defaultSky, type BuiltMap } from '../map/MapBuilder';
import { env, fogFor, skyFor } from './environment';
import { WeatherFx } from '../effects/Weather';
import { getMap } from '../map/maps';
import type { PickupType, SpawnPoint } from '../map/MapTypes';
import { BattleRoyale } from '../modes/BattleRoyale';
import { CaptureTheFlag } from '../modes/CaptureTheFlag';
import { Control } from '../modes/Control';
import { Deathmatch } from '../modes/Deathmatch';
import type { BotObjective, Combatant, GameMode, Marker, MatchConfig, ModeContext } from '../modes/GameMode';
import { KingOfTheHill } from '../modes/KingOfTheHill';
import { teamSides } from '../modes/objectives';
import { Survival } from '../modes/Survival';
import { TeamDeathmatch } from '../modes/TeamDeathmatch';
import { GunGame } from '../modes/GunGame';
import { KillConfirmed } from '../modes/KillConfirmed';
import { Infected } from '../modes/Infected';
import { OneInTheChamber } from '../modes/OneInTheChamber';
import { Headhunter } from '../modes/Headhunter';
import { Juggernaut } from '../modes/Juggernaut';
import { Hardpoint } from '../modes/Hardpoint';
import { SearchAndDestroy } from '../modes/SearchAndDestroy';
import { Escort } from '../modes/Escort';
import { PropHunt } from '../modes/PropHunt';
import { OneWeapon } from '../modes/OneWeapon';
import { Daily } from '../modes/Daily';
import { BossFight } from '../modes/BossFight';
import { TrainingCourse } from '../modes/TrainingCourse';
import { HordeDefense } from '../modes/HordeDefense';
import { Zombies } from '../modes/Zombies';
import { ArenaLadder } from '../modes/ArenaLadder';
import { Pickups, type Collector } from '../pickups/Pickups';
import { findWater, waterAt, waterCrossing, type WaterArea } from '../map/water';
import { Player } from '../player/Player';
import { PlayerController } from '../player/PlayerController';
import type { Hud } from '../ui/Hud';
import type { RadarBlip } from '../ui/Minimap';
import type { Viewmodel } from '../weapons/Viewmodel';
import { Grenades, type GrenadeVictim } from '../weapons/Grenades';
import { WeaponSystem } from '../weapons/WeaponSystem';
import { events } from './events';
import { resetRules } from './MatchRules';
import { ChallengeTracker, type ChallengeStatus, type MatchView } from './Challenges';
import { progress } from './Progress';
import { Rewards } from './Rewards';
import type { Damageable } from './Hitbox';
import type { Input } from './Input';

export interface MatchDeps {
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  input: Input;
  hud: Hud;
  viewmodel: Viewmodel;
}

/**
 * One match: its own scene, map, player, bots, pickups, and game mode.
 * Thrown away when the match ends, and a new one is made for the next.
 */
export class Match {
  readonly scene = new THREE.Scene();
  readonly map: BuiltMap;
  readonly controller: PlayerController;
  readonly player: Player;
  readonly effects: Effects;
  readonly weapons: WeaponSystem;
  readonly bots: BotManager;
  readonly botDebug: BotDebugView;
  readonly pickups: Pickups;
  readonly mode: GameMode;
  readonly dummies: TargetDummy[] = [];
  /** Your score, medals and streaks this match. */
  readonly rewards: Rewards;
  /** Live grenades (yours and the bots'). */
  readonly grenades: Grenades;
  /** Today's daily challenges, tracked live. */
  readonly challenges: ChallengeTracker;
  /** Your career when the match started (the end screen animates from here). */
  readonly careerAtStart = structuredClone(progress.get());
  private challengeTimer = 0;
  /** How intense the fighting around you is (for the music): level, and when it last flared. */
  private heat = 0;
  private heatAt = -99;

  readonly kills = new Map<string, number>();
  readonly deaths = new Map<string, number>();
  readonly assists = new Map<string, number>();
  /** The map's water (lakes, rivers, the sea), for splashes. */
  private water: WaterArea[] = [];
  private _splash = new THREE.Vector3();
  /** People wading: seconds until their next ripple, and whether they were above the water last frame. */
  private wading = new Map<string, { next: number; above: boolean }>();
  /** Recent damage to each fighter, by attacker (for assists). */
  private hurtBy = new Map<string, Map<string, { damage: number; at: number }>>();
  /** Seconds of play so far. */
  time = 0;
  /** Player shooting stats. */
  shotsFired = 0;
  shotsHit = 0;

  private unsubscribers: (() => void)[] = [];
  /** When each combatant last fired (for the radar). */
  private lastShotAt = new Map<string, number>();
  private radarTimer = 0;
  private radarVisible = new Set<string>();
  private _targets: Damageable[] = [];
  private nemesisAnnounced = false;

  /** Orders for your bot teammates (team modes, J cycles them). */
  squadOrder: 'free' | 'follow' | 'hold' | 'push' = 'free';
  private holdPos = new THREE.Vector3();

  /** J: cycle your squad's orders (Follow me → Hold there → Push → back to normal). */
  private updateSquad(): void {
    if (!this.mode.teams || !this.d.input.wasPressed('KeyJ') || !this.player.isAlive()) return;
    const next = { free: 'follow', follow: 'hold', hold: 'push', push: 'free' } as const;
    this.squadOrder = next[this.squadOrder];
    if (this.squadOrder === 'hold') {
      // Hold where you're looking (or where you stand).
      const cam = this.d.camera;
      const o = cam.getWorldPosition(new THREE.Vector3()), dir = cam.getWorldDirection(new THREE.Vector3());
      const hit = this.map.world.raycast(o.x, o.y, o.z, dir.x, dir.y, dir.z, 40);
      const at = hit ? o.clone().addScaledVector(dir, Math.max(0, hit.distance - 0.6)) : this.player.position.clone();
      const node = this.bots.nav.nearestNode(at);
      this.holdPos.set(node?.x ?? at.x, node?.y ?? at.y, node?.z ?? at.z);
    }
    const line = { follow: 'Squad, follow me!', hold: 'Hold that position!', push: 'Push! Go get them!', free: 'As you were.' }[this.squadOrder];
    this.d.hud.chat('You', line, TEAMS.css[this.player.team ?? 0]);
    audio.play('objective_info', { volume: 0.6 });
    // A teammate acknowledges.
    const mate = this.bots.bots.find((b) => b.isAlive() && b.team === this.player.team);
    if (mate) setTimeout(() => this.d.hud.chat(mate.name, ['On it.', 'Copy that.', 'Roger.', 'Moving.'][Math.floor(Math.random() * 4)], TEAMS.css[mate.team!]), 700);
  }

  /** Where a teammate should be under your current order (null = do what the mode wants). */
  private squadObjective(bot: BotManager['bots'][number]): BotObjective | null {
    if (!this.mode.teams || bot.team !== this.player.team || this.squadOrder === 'free') return null;
    // Strayed too far from where you want them: come back now (shooting on the way); close by, fight as usual.
    const far = (p: THREE.Vector3, d: number) => bot.position.distanceTo(p) > d;
    if (this.squadOrder === 'follow') return this.player.isAlive() ? { pos: this.player.position, radius: 5, run: true, urgent: far(this.player.position, 9) } : null;
    if (this.squadOrder === 'hold') return { pos: this.holdPos, radius: 3, run: true, urgent: far(this.holdPos, 6) };
    // Push: at the enemy nearest to you.
    let best: THREE.Vector3 | null = null, bestD = Infinity;
    for (const e of this.bots.bots) {
      if (!e.isAlive() || e.team === this.player.team) continue;
      const d = e.position.distanceTo(this.player.position);
      if (d < bestD) [best, bestD] = [e.position, d];
    }
    return best ? { pos: best, radius: 6, run: true, urgent: true } : null;
  }

  /**
   * Named bots remember you: your record against each is saved, they taunt
   * you when they get you (and grumble when you get them), and killing your
   * nemesis (a bot that's beaten you far more than you've beaten it) is worth a bonus.
   */
  private onRivalKill(killer: string, victim: string): void {
    // (Zombies are just zombies.)
    if (this.config.mode === 'zombies') return;
    const me = this.player.name;
    const practice = REWARDS.xpMultiplier[this.config.difficulty] === 0;
    const color = (name: string) => {
      const b = this.bots.bots.find((x) => x.name === name);
      return b?.team !== null && b?.team !== undefined ? TEAMS.css[b.team] : '#ff8a7e';
    };
    const say = (name: string, lines: string[], chance: number) => {
      if (lines.length && Math.random() < chance) this.d.hud.chat(name, lines[Math.floor(Math.random() * lines.length)], color(name));
    };
    if (victim === me && RIVALS[killer]) {
      const nemesis = rivals.isNemesis(killer);
      if (!practice) rivals.add(killer, 'deaths');
      say(killer, RIVALS[killer].taunts, nemesis ? 1 : 0.6);
    } else if (killer === me && RIVALS[victim]) {
      if (rivals.isNemesis(victim)) {
        this.rewards.objective(`Took down your nemesis, ${victim}`, 150);
        this.d.hud.chat(victim, 'You got lucky this time.', color(victim));
      } else {
        say(victim, RIVALS[victim].groans, 0.35);
      }
      if (!practice) rivals.add(victim, 'kills');
    }
  }

  /** At the start: a heads-up if your nemesis is in this match. */
  private announceNemesis(): void {
    if (this.nemesisAnnounced || this.time < 2.5) return;
    this.nemesisAnnounced = true;
    if (this.config.mode === 'zombies') return;
    const enemy = this.bots.bots.find((b) => (b.team === null || b.team !== this.player.team) && rivals.isNemesis(b.name));
    if (!enemy) return;
    const r = rivals.get(enemy.name);
    this.d.hud.announce(`Nemesis: ${enemy.name}`, `${RIVALS[enemy.name].title} · they lead you ${r.deaths} – ${r.kills}. Take them down for a bonus.`, 3);
    this.d.hud.chat(enemy.name, RIVALS[enemy.name].taunts[0], '#ff8a7e');
  }
  breakables!: Breakables;
  private weatherFx: WeatherFx;
  /** Your flashlight (L), on by default at night. */
  private flashlight: THREE.SpotLight;

  /**
   * Things that follow the camera each frame: the flashlight (L toggles it)
   * and the rain or snow around you.
   */
  /**
   * Game feel when one of your hits lands: a little FOV nudge on every hit;
   * on a kill, a slow-motion hit-stop, a FOV snap, a kick of shake, a burst of
   * particles and a deep thump, all bigger for headshots and kill combos.
   * (Runs before the kill sound plays, so that sound can follow the combo's pitch.)
   */
  private confirmHit(point: THREE.Vector3, damage: number, head: boolean, killed: boolean): void {
    const J = CONFIG.juice;
    if (!killed) {
      this.controller.punchFov(-Math.min(1, damage * J.hitFovPunchPerDamage) * (head ? 1.5 : 1));
      return;
    }
    const combo = juice.registerKill();
    const extra = Math.min(3, combo - 1);
    juice.hitStop(J.hitStopKill + (head ? J.hitStopHeadshot : 0) + extra * J.hitStopPerCombo);
    this.controller.punchFov(-(J.killFovPunch * (head ? 1.3 : 1) + extra * 0.6));
    this.controller.addShake(J.killShake + extra * 0.06);
    this.effects.killBurst(point, head);
    audio.play('kill_thump', { volume: 0.8 + extra * 0.1 });
    if (combo >= 2) audio.play('combo_sting', { volume: 0.55, pitch: juice.killPitch() });
  }

  /** Your kills with each gun this match (for the mastery progress card). */
  private gunKills = new Map<string, number>();

  /** After each of your kills with a gun that has camos: how close its next one is. */
  private showMastery(weapon: string): void {
    if (!(MASTERY_GUNS as string[]).includes(weapon)) return;
    if (REWARDS.xpMultiplier[this.config.difficulty] === 0) return; // practice: nothing counts
    const n = (this.gunKills.get(weapon) ?? 0) + 1;
    this.gunKills.set(weapon, n);
    const kills = (this.careerAtStart.weaponKills[weapon] ?? 0) + n;
    const name = WEAPONS[weapon as keyof typeof WEAPONS].name;
    const leveled = masteryLevel(kills) > masteryLevel(kills - 1);
    if (leveled) {
      this.d.hud.fx.mastery(name, kills, 0, 1, '', `${masteryReward(masteryLevel(kills))}`);
      audio.play('mastery_up');
      return;
    }
    const next = masteryProgress(kills);
    if (next) this.d.hud.fx.mastery(name, kills, next.from, next.to, next.reward, null);
  }

  updateView(dt: number, camera: THREE.Camera, canToggle: boolean): void {
    if (canToggle && this.d.input.wasPressed('KeyL')) {
      env.flashlight = !env.flashlight;
      audio.play('ui_click', { volume: 0.5 });
    }
    const on = env.flashlight && this.player.isAlive();
    // (Added to the scene the first time it's used: an unused light would still cost every pixel.)
    if (on && !this.flashlight.parent) this.scene.add(this.flashlight, this.flashlight.target);
    this.flashlight.intensity = on ? (env.night ? 60 : 25) : 0;
    if (on) {
      camera.getWorldPosition(this.flashlight.position);
      const dir = camera.getWorldDirection(new THREE.Vector3());
      // Held a little to the right and below the eyes, like a light on the gun.
      this.flashlight.position.addScaledVector(new THREE.Vector3(-dir.z, 0, dir.x).normalize(), 0.15).y -= 0.12;
      this.flashlight.target.position.copy(this.flashlight.position).addScaledVector(dir, 10);
    }
    this.weatherFx.update(dt, camera);
  }
  knives!: Knives;
  /** Killstreak rewards (null in modes without them). */
  killstreaks: Killstreaks | null = null;
  /** Replays your death from your killer's eyes. */
  killcam!: KillCam;
  private replayTracer!: (from: THREE.Vector3, to: THREE.Vector3) => void;

  /**
   * A blast (a barrel, or a mode's explosion): fire and smoke, a bang, and
   * damage to everyone and every barrel within `radius` (less further out,
   * none through walls), and glass nearby shatters.
   */
  /**
   * A flashbang went off: everyone who can see it is blinded, the more the
   * closer they are and the more directly they're looking at it.
   */
  flashbang(at: THREE.Vector3): void {
    const F = TACTICAL.flash;
    const w = this.map.world;
    const blindness = (eye: THREE.Vector3, yaw: number, pitch: number) => {
      const dist = eye.distanceTo(at);
      if (dist > F.range || !w.hasLineOfSight(eye.x, eye.y, eye.z, at.x, at.y, at.z)) return 0;
      if (vision.blocked(eye.x, eye.y, eye.z, at.x, at.y, at.z)) return 0;
      const look = new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
      const facing = Math.max(0, look.dot(at.clone().sub(eye).normalize()));
      return (0.3 + 0.7 * facing) * Math.sqrt(1 - dist / F.range);
    };
    if (this.player.isAlive()) {
      const c = this.controller;
      const k = blindness(c.getEyePosition(new THREE.Vector3()), c.yaw, c.pitch);
      if (k > 0.1) {
        this.d.hud.flashBlind(Math.min(1, k * 1.5), F.blind * k + 0.4);
        audio.play('ear_ring', { volume: Math.min(1, k * 1.3) });
        music.duck(0.9, F.blind * k);
      }
    }
    for (const b of this.bots.bots) {
      if (!b.isAlive()) continue;
      const eye = b.position.clone().setY(b.position.y + BOTS.eyeHeight);
      const k = blindness(eye, b.aim.yaw, b.aim.pitch);
      if (k > 0.1) b.blind = Math.max(b.blind, F.blind * k);
    }
  }

  explode(at: THREE.Vector3, radius: number, damage: number, attacker: string, weapon: DamageSource): void {
    this.effects.explosion(at);
    audio.play('explosion', { position: at });
    const d = at.distanceTo(this.player.position);
    if (d < 50) this.controller.addShake(1.4 * (1 - d / 50) ** 2);
    music.duck(0.8, 2);
    this.flare(1);
    this.breakables?.blast(at, radius * 0.8);
    const w = this.map.world;
    // Killstreak rewards never hurt you or your teammates.
    const friendly = weapon === 'airstrike' || weapon === 'dog';
    for (const v of [...this.combatants(), ...(this.breakables?.barrels ?? [])] as (Damageable & { team?: number | null })[]) {
      if (!v.isAlive()) continue;
      if (friendly && (v.name === attacker || (this.player.team !== null && v.team === this.player.team))) continue;
      const hb = v.hitbox;
      const cy = hb.y + hb.height * 0.5;
      const dist = Math.hypot(hb.x - at.x, cy - at.y, hb.z - at.z);
      if (dist >= radius) continue;
      if (!w.hasLineOfSight(at.x, at.y, at.z, hb.x, cy, hb.z) && !w.hasLineOfSight(at.x, at.y, at.z, hb.x, hb.headY, hb.z)) continue;
      // Your own rocket hurts you less (like your own grenade).
      const amount = damage * (1 - (dist / radius) ** 2) * (weapon === 'rocket' && v.name === attacker ? GRENADES.selfDamage : 1);
      const killed = v.takeDamage({ amount, part: 'body', attacker, weapon, from: at.clone() });
      if (attacker === this.player.name && !v.isProp && v.name !== this.player.name) {
        const at2 = new THREE.Vector3(hb.x, cy, hb.z);
        this.d.hud.fx.damageNumber(at2, amount, false, killed);
        this.confirmHit(at2, amount, false, killed);
        this.d.hud.showHitmarker(killed ? 'kill' : 'hit', amount);
      }
    }
  }
  private collectors: Collector[] = [];
  /** Team modes: each team's spawn points. */
  private sides: [SpawnPoint[], SpawnPoint[]];

  constructor(
    readonly config: MatchConfig,
    private d: MatchDeps,
  ) {
    const { hud } = d;
    resetRules();
    // Time of day and weather (from the match setup).
    env.night = !!config.night;
    env.weather = config.weather ?? 'clear';
    env.flashlight = env.night;
    env.playerName = 'You';
    const mapDef = getMap(config.map);
    const plain = !config.night && env.weather === 'clear';
    this.map = buildMap(mapDef, this.scene, plain ? {} : {
      sky: skyFor(mapDef.sky ?? defaultSky(mapDef), env.night, env.weather),
      fog: fogFor(mapDef.fogNear, mapDef.fogFar, env.night, env.weather),
    });
    this.weatherFx = new WeatherFx(this.scene, this.map.world, env.weather, this.map.playBounds.max.y);
    this.flashlight = new THREE.SpotLight(0xfff2dc, 0, 40, 0.42, 0.55, 1.4);
    this.controller = new PlayerController(this.map.world, d.camera);
    this.player = new Player(this.controller);
    this.effects = new Effects(this.scene);
    this.pickups = new Pickups(this.scene, this.map.def.pickups ?? []);
    this.water = findWater(this.map.def);
    (this.map.def.practiceTargets ?? []).forEach((t, i) => this.dummies.push(new TargetDummy(`Dummy ${i + 1}`, t, this.scene)));

    this.sides = teamSides(this.map.def);
    this.grenades = new Grenades({
      scene: this.scene,
      world: this.map.world,
      effects: this.effects,
      victims: () => [...this.combatants(), ...this.dummies, ...(this.breakables?.barrels ?? [])] as GrenadeVictim[],
      onFlash: (at) => this.flashbang(at),
      onExplode: (at) => {
        this.breakables?.blast(at, GRENADES.radius * 0.7);
        // The closer the blast, the harder the shake (and the music ducks under it).
        const d = at.distanceTo(this.player.position);
        if (d < 30) this.controller.addShake(1.1 * (1 - d / 30) ** 2);
        if (d < 40) {
          music.duck(0.7 * (1 - d / 40), 1.4);
          this.flare(1);
        }
      },
      onHit: (thrower, point, damage, killed) => {
        if (thrower !== this.player.name) return;
        hud.fx.damageNumber(point, damage, false, killed);
        this.confirmHit(point, damage, false, killed);
        hud.showHitmarker(killed ? 'kill' : 'hit', damage);
        audio.play(killed ? 'kill' : 'hit', { pitch: killed ? juice.killPitch() : 1 });
      },
    });

    // The mode needs a view of the match; build it before the bots.
    const self = this;
    const ctx: ModeContext = {
      config,
      get bots() { return self.bots; },
      player: this.player,
      combatants: () => this.combatants(),
      kills: this.kills,
      deaths: this.deaths,
      assists: this.assists,
      get time() { return self.time; },
      scene: this.scene,
      world: this.map.world,
      get nav() { return self.bots.nav; },
      map: this.map.def,
      playBounds: this.map.playBounds,
      sides: this.sides,
      announce: (t, s, sec) => hud.announce(t, s, sec),
      get weapons() { return self.weapons; },
      award: (label, points) => self.rewards.objective(label, points),
      hud,
      input: d.input,
      loadout: (c, guns, opts = {}) => {
        if (c === (this.player as Combatant)) {
          this.weapons.setLoadout(guns, opts);
          return;
        }
        const bot = c as BotManager['bots'][number];
        bot.ammoOverride = opts.ammo !== undefined ? { ammo: opts.ammo, reserve: opts.reserve ?? 0 } : null;
        bot.grenadesPerLife = opts.grenades ?? 1;
        if (bot.isAlive()) bot.grenades = Math.min(bot.grenades, bot.grenadesPerLife);
        if (guns) bot.setGun(guns[0]);
        else bot.refillAmmo();
      },
      refreshTeams: () => this.bots.refreshTeams(),
      explode: (at, radius, damage, attacker) => this.explode(at, radius, damage, attacker, 'grenade'),
      playerYaw: () => this.controller.yaw,
      tracer: (from, to) => this.effects.tracer(from, to),
      addTarget: (def) => {
        const t = new TargetDummy(`Target ${this.dummies.length + 1}`, def, this.scene);
        t.stayDown = true;
        this.dummies.push(t);
        return t;
      },
      removeTarget: (t) => {
        t.model.root.removeFromParent();
        const i = this.dummies.indexOf(t);
        if (i >= 0) this.dummies.splice(i, 1);
      },
      respawn: (c) => {
        if (c === (this.player as Combatant)) {
          this.player.respawn(this.pickPlayerSpawn());
          this.weapons.resetAmmo();
          return;
        }
        const i = this.bots.bots.indexOf(c as BotManager['bots'][number]);
        if (i >= 0) this.bots.revive(i, this.bots.bots[i].skill);
      },
      cue: (kind) => audio.play(kind === 'good' ? 'objective_good' : kind === 'bad' ? 'objective_bad' : 'objective_info'),
    };
    this.mode = createMode(ctx);
    // Teams: you're on Blue. The bots are split as evenly as possible (Blue gets you plus half, rounded down).
    if (this.mode.teams) this.player.team = 0;
    const blueBots = Math.floor(this.mode.initialBots / 2);

    this.bots = new BotManager({
      grenades: this.grenades,
      scene: this.scene,
      map: this.map,
      effects: this.effects,
      player: this.player,
      freeForAll: this.mode.freeForAll,
      autoRespawn: this.mode.botsRespawn,
      teams: this.mode.teams,
      sides: this.sides,
      // Your squad's orders (team modes) come first for your teammates; otherwise the mode's objective.
      objective: (bot) => this.squadObjective(bot) ?? this.mode.botObjective?.(bot) ?? null,
      findHealth: (from) => this.pickups.nearest('health', from, 40),
      onBulletPath: (o, dir, dist) => this.breakables?.shot(o, dir, dist),
      findAmmo: (from, maxDist, includeTaken) => this.pickups.nearest('ammo', from, maxDist, includeTaken),
    });
    this.bots.spawnBots(this.mode.initialBots, config.difficulty, this.mode.teams ? (i) => this.mode.teamOf?.(i) ?? (i < blueBots ? 0 : 1) : undefined);
    this.botDebug = new BotDebugView(this.bots, this.scene);
    this.breakables = new Breakables({
      scene: this.scene,
      world: this.map.world,
      map: this.map.def,
      panes: this.map.panes,
      nav: this.bots.nav,
      quality: currentQuality().materials,
      explode: (at, radius, damage, attacker, weapon) => this.explode(at, radius, damage, attacker, weapon),
    });
    // The katana blocks bullets, knives and claws from the front (never blasts).
    this.player.shield = (info) => {
      const w = info.weapon;
      if (w === 'grenade' || w === 'barrel' || w === 'airstrike' || w === 'dog' || w === 'zone' || w === 'katana') return false;
      if (!this.weapons.blocks(info.from)) return false;
      this.effects.impact(this.controller.getEyePosition(new THREE.Vector3()).addScaledVector(info.from.clone().sub(this.player.position).setY(0).normalize(), 0.7), info.from.clone().sub(this.player.position).normalize());
      return true;
    };
    this.knives = new Knives({
      scene: this.scene,
      world: this.map.world,
      effects: this.effects,
      targets: () => this.targets(),
      onRocket: (at, thrower) => this.explode(at, WEAPONS.rocket.blastRadius, WEAPONS.rocket.damage, thrower, 'rocket'),
      onHit: (thrower, point, damage, killed) => {
        if (thrower !== this.player.name) return;
        hud.fx.damageNumber(point, damage, false, killed);
        this.confirmHit(point, damage, false, killed);
        hud.showHitmarker(killed ? 'kill' : 'hit', damage);
        audio.play(killed ? 'kill' : 'hit', { pitch: killed ? juice.killPitch() : 1 });
      },
    });
    this.killcam = new KillCam(this.scene, this.mode.teams ? TEAMS.colors[0] : 0x3a7bd5);
    // Every tracer is remembered for the kill-cam (which shows them again).
    const tracer = this.effects.tracer.bind(this.effects);
    this.replayTracer = tracer;
    this.effects.tracer = (from, to) => {
      this.killcam.recordTracer(from, to);
      tracer(from, to);
      // A bullet going into the water: a little splash where it goes in.
      const at = waterCrossing(this.water, from, to, this._splash);
      if (at) {
        this.effects.splash(at);
        if (at.distanceTo(this.player.position) < 30) audio.play('splash', { position: at, volume: 0.45 });
      }
    };
    if (!this.mode.noKillstreaks) {
      this.killstreaks = new Killstreaks({
        scene: this.scene,
        world: this.map.world,
        nav: () => this.bots.nav,
        input: d.input,
        camera: d.camera,
        player: this.player,
        enemies: () => this.bots.bots.filter((b) => b.team === null || b.team !== this.player.team),
        explode: (at, radius, damage, attacker, weapon) => this.explode(at, radius, damage, attacker, weapon),
        announce: (t, s) => hud.announce(t, s, 2.2),
      });
    }

    this.weapons = new WeaponSystem({
      world: this.map.world,
      player: this.controller,
      camera: d.camera,
      effects: this.effects,
      hud,
      getTargets: () => this.targets(),
      ownerName: this.player.name,
      viewmodel: d.viewmodel,
      onHit: (point, damage, head, killed) => {
        hud.fx.damageNumber(point, damage, head, killed);
        this.confirmHit(point, damage, head, killed);
      },
      throwGrenade: (from, vel, kind) => this.grenades.throw(from, vel, this.player.name, this.player.team, kind),
      throwKnife: (from, vel) => this.knives.throw(from, vel, this.player.name),
      fireProjectile: (kind, from, vel, stats) =>
        this.knives.throw(from, vel, this.player.name, kind, { damage: stats.damage, headshotMultiplier: stats.headshotMultiplier, gravity: stats.projectileGravity ?? 0, weapon: kind === 'bolt' ? 'crossbow' : 'rocket' }),
      onBulletPath: (o, dir, dist) => this.breakables.shot(o, dir, dist),
    });
    this.rewards = new Rewards({
      player: this.player,
      combatants: () => this.combatants(),
      teams: !!this.mode.teams,
      time: () => this.time,
      display: hud.fx,
    });
    // Daily challenges (nothing counts on practice difficulties).
    this.challenges = new ChallengeTracker(REWARDS.xpMultiplier[config.difficulty] === 0, (s) => {
      hud.challenges.complete(s);
      progress.challengeDone();
      music.duck(0.5, 2);
      audio.play('challenge');
    });

    this.player.respawn(this.pickPlayerSpawn());
    this.effects.precompile(d.renderer, d.camera);

    // ---- Scorekeeping and feedback --------------------------------------
    this.controller.onStep = () => audio.play('step', { volume: this.controller.sprinting ? 0.55 : 0.4 });
    this.controller.onSlide = () => audio.play('slide');
    this.controller.onMantle = () => audio.play('mantle');
    this.controller.onLand = (speed) => {
      audio.play('land', { volume: Math.min(1, speed / 10) });
      this.controller.addShake(Math.min(0.35, speed * 0.025));
    };
    this.player.onHurt = (info, armorHit) => {
      hud.showDamage(info.from.x, info.from.z, info.amount);
      this.controller.addShake(0.15 + info.amount * CONFIG.camera.shakePerDamage + (this.player.isAlive() ? 0 : 0.4));
      audio.play(armorHit ? 'armor_hit' : 'hurt', { volume: 0.9 });
    };
    this.unsubscribers.push(
      events.on('damage', (e) => this.noteDamage(e.attacker, e.victim, e.amount)),
      events.on('kill', (e) => {
        if (e.killer !== e.victim) this.kills.set(e.killer, (this.kills.get(e.killer) ?? 0) + 1);
        this.deaths.set(e.victim, (this.deaths.get(e.victim) ?? 0) + 1);
        const helpers = this.assistsFor(e.victim, e.killer);
        hud.addKill(e.killer, e.victim, e.weapon, e.headshot, this.teamColor(e.killer), this.teamColor(e.victim), helpers[0]?.who, helpers.length > 1 ? helpers.length - 1 : 0);
        for (const h of helpers) {
          this.assists.set(h.who, (this.assists.get(h.who) ?? 0) + 1);
          events.emit('assist', { who: h.who, victim: e.victim, killer: e.killer, damage: h.damage });
        }
        if (e.killer === this.player.name && e.victim !== this.player.name) this.showMastery(e.weapon);
        if (e.victim === this.player.name) audio.play('death');
      }),
      events.on('kill', () => this.updateChallenges()),
      events.on('shot', (e) => {
        if (e.shooter === this.player.name) this.shotsFired++;
        // Gunfire: yours, or close to you.
        if (e.shooter === this.player.name) this.flare(0.75);
        else if (e.position.distanceTo(this.player.position) < 35) this.flare(0.55);
        this.lastShotAt.set(e.shooter, this.time);
      }),
      events.on('damage', (e) => {
        if (e.attacker === this.player.name || e.victim === this.player.name) this.flare(1);
        if (e.attacker === this.player.name) this.shotsHit++;
      }),
      () => this.bots.dispose(),
      () => this.rewards.dispose(),
      () => this.grenades.dispose(),
      () => this.breakables.dispose(),
      () => this.weatherFx.dispose(),
      () => env.reset(),
      () => this.knives.dispose(),
      () => this.killstreaks?.dispose(),
      () => this.killcam.dispose(),
      events.on('kill', (e) => {
        if (e.victim === this.player.name && this.bots.bots.some((b) => b.name === e.killer)) this.killcam.start(e.killer);
        this.onRivalKill(e.killer, e.victim);
      }),
    );

    // Who can grab pickups.
    this.collectors.push({
      name: this.player.name,
      position: this.player.position,
      isAlive: () => this.player.isAlive(),
      tryCollect: (type) => this.playerCollect(type),
    });
    for (const bot of this.bots.bots) this.addBotCollector(bot);
    if (this.mode.removePickups) this.pickups.remove(this.mode.removePickups);

    this.mode.start();
  }

  private flare(level: number): void {
    // A fresh flare-up counts fully; otherwise keep whatever is higher right now.
    this.heat = Math.max(level, this.combatIntensity());
    this.heatAt = this.time;
  }

  /** 0 (calm) .. 1 (in a firefight): holds for a few seconds after the action, then fades. */
  combatIntensity(): number {
    const since = this.time - this.heatAt;
    return since < 5 ? this.heat : Math.max(0, this.heat * (1 - (since - 5) / 9));
  }

  /** How the match is going, for daily challenges. */
  view(finished = false, win = false): MatchView {
    return {
      summary: this.rewards.summary, finished, win,
      mode: this.config.mode, map: this.config.map, difficulty: this.config.difficulty,
      accuracy: this.shotsFired ? (100 * this.shotsHit) / this.shotsFired : 0,
    };
  }

  /** Update daily challenge progress (and the HUD's tracker). */
  updateChallenges(finished = false, win = false): ChallengeStatus[] {
    const s = this.challenges.update(this.view(finished, win));
    this.d.hud.challenges.set(s, this.challenges.practice);
    return s;
  }

  /** Player + bots. */
  combatants(): Combatant[] {
    return [this.player, ...this.bots.bots];
  }

  /** Team color (CSS) for a name in team modes, else undefined. */
  private teamColor(name: string): string | undefined {
    if (!this.mode.teams) return undefined;
    const c = this.combatants().find((x) => x.name === name);
    return c && c.team !== null ? TEAMS.css[c.team] : undefined;
  }

  private addBotCollector(bot: BotManager['bots'][number]): void {
    this.collectors.push({
      name: bot.name,
      position: bot.position,
      isAlive: () => bot.isAlive(),
      // Bots use health and ammo pickups (same amounts as the player). They don't wear armor.
      tryCollect: (type) => {
        if (type === 'ammo') return bot.addAmmo(PICKUPS.ammo.magazines);
        if (type !== 'health' || bot.health >= 100) return false;
        bot.heal(PICKUPS.health.amount);
        return true;
      },
    });
  }

  private playerCollect(type: PickupType): boolean {
    const pl = this.player;
    const hud = this.d.hud;
    switch (type) {
      case 'health':
        if (pl.health >= 100) return false;
        pl.heal(PICKUPS.health.amount);
        hud.pickupMessage(`+${PICKUPS.health.amount} Health`, 'health');
        return true;
      case 'armor':
        if (pl.armor >= 100) return false;
        pl.addArmor(PICKUPS.armor.amount);
        hud.pickupMessage(`+${PICKUPS.armor.amount} Armor`, 'armor');
        return true;
      case 'ammo':
        if (!this.weapons.addAmmo(PICKUPS.ammo.magazines)) return false;
        hud.pickupMessage('+Ammo', 'ammo');
        return true;
    }
  }

  /** Ripples (and splashy steps) around anyone walking through water; a big splash when someone drops in. */
  private updateWading(dt: number): void {
    if (!this.water.length) return;
    const people: { name: string; position: THREE.Vector3; velocity: THREE.Vector3; alive: boolean }[] = [
      { name: this.player.name, position: this.player.position, velocity: this.controller.velocity, alive: this.player.isAlive() },
      ...this.bots.bots.map((b) => ({ name: b.name, position: b.position, velocity: b.velocity, alive: b.isAlive() })),
    ];
    for (const p of people) {
      const top = p.alive ? waterAt(this.water, p.position.x, p.position.z) : null;
      let w = this.wading.get(p.name);
      if (!w) this.wading.set(p.name, (w = { next: 0, above: true }));
      // In the water: feet below the surface, but not swimming deep under it.
      const inWater = top !== null && p.position.y < top && p.position.y > top - 2.2;
      if (!inWater) {
        w.above = true;
        continue;
      }
      const at = this._splash.set(p.position.x, top!, p.position.z);
      const near = at.distanceTo(this.player.position) < 25;
      if (w.above && p.velocity.y < -3) {
        // Dropped in from above.
        this.effects.splash(at, true);
        if (near) audio.play('splash', { position: at, volume: 1 });
      }
      w.above = false;
      const speed = Math.hypot(p.velocity.x, p.velocity.z);
      w.next -= dt;
      if (w.next <= 0) {
        if (speed > 0.6) {
          this.effects.ripple(at, 0.9 + speed * 0.08, 1.0);
          if (near) audio.play('splash', { position: at, volume: p.name === this.player.name ? 0.35 : 0.2 });
          w.next = Math.max(0.22, 0.5 - speed * 0.04);
        } else {
          // Standing still: slow, gentle rings.
          this.effects.ripple(at, 0.7, 1.6);
          w.next = 1.3;
        }
      }
    }
  }

  /** Remember who hurt whom (for assists). */
  private noteDamage(attacker: string, victim: string, amount: number): void {
    if (attacker === victim || amount <= 0) return;
    let by = this.hurtBy.get(victim);
    if (!by) this.hurtBy.set(victim, (by = new Map()));
    const prev = by.get(attacker);
    // Damage older than the assist window doesn't count any more.
    const fresh = prev && this.time - prev.at <= REWARDS.assist.window;
    by.set(attacker, { damage: (fresh ? prev.damage : 0) + amount, at: this.time });
  }

  /** Who gets an assist for this kill (most damage first). Clears the victim's damage list. */
  private assistsFor(victim: string, killer: string): { who: string; damage: number }[] {
    const by = this.hurtBy.get(victim);
    this.hurtBy.delete(victim);
    if (!by) return [];
    const A = REWARDS.assist;
    const out: { who: string; damage: number }[] = [];
    for (const [who, h] of by) {
      if (who === killer || who === victim || this.time - h.at > A.window || h.damage < A.minDamage) continue;
      // Only people who could actually fight them (not their own teammates).
      const w = this.combatants().find((c) => c.name === who), v = this.combatants().find((c) => c.name === victim);
      if (!w || (w.team !== null && v && w.team === v.team)) continue;
      out.push({ who, damage: Math.round(h.damage) });
    }
    return out.sort((a, b) => b.damage - a.damage);
  }

  /** Everything the player's bullets can hit. */
  private targets(): readonly Damageable[] {
    this._targets.length = 0;
    for (const d of this.dummies) this._targets.push(d);
    for (const b of this.breakables.barrels) if (b.isAlive()) this._targets.push(b);
    // No friendly fire: your shots pass through teammates.
    for (const b of this.bots.bots) if (b.team === null || b.team !== this.player.team) this._targets.push(b);
    return this._targets;
  }

  /** Fixed-rate physics for everyone. */
  physicsStep(dt: number): void {
    this.controller.step(dt, this.d.input);
    this.bots.physicsStep(dt);
  }

  /** Once per frame, after physics. */
  update(dt: number): void {
    this.time += dt;
    // Survival creates bots as waves start: let them grab pickups too.
    while (this.collectors.length < this.bots.bots.length + 1) this.addBotCollector(this.bots.bots[this.collectors.length - 1]);

    this.player.syncHitbox();
    this.bots.update(dt);
    for (const dm of this.dummies) dm.update(dt);
    this.pickups.update(dt, this.collectors);
    this.grenades.update(dt);
    this.breakables.update(dt);
    this.announceNemesis();
    this.updateSquad();
    this.d.hud.setSquad(this.mode.teams ? this.squadOrder : null);
    this.knives.update(dt);
    if (this.player.isAlive() && this.weapons.knives < TACTICAL.knife.perLife) {
      const n = this.knives.collect(this.player.name, this.player.position, this.player.height);
      if (n) this.weapons.addKnives(n);
    }
    this.killcam.record(dt, [
      { name: this.player.name, position: this.controller.position, yaw: this.controller.yaw, pitch: this.controller.pitch, alive: this.player.isAlive() },
      ...this.bots.bots.map((b) => ({ name: b.name, position: b.position, yaw: b.aim.yaw, pitch: b.aim.pitch, alive: b.isAlive() })),
    ]);
    if (this.player.isAlive()) this.killcam.stop();
    this.killcam.update(dt, this.replayTracer);
    this.killstreaks?.update(dt, this.player.isAlive());
    this.updateWading(dt);
    this.effects.update(dt);
    this.challengeTimer -= dt;
    if (this.challengeTimer <= 0) {
      this.challengeTimer = 0.5;
      this.updateChallenges();
    }
    this.updateDeath(dt);
    this.mode.update(dt);
    this.botDebug.update();
  }

  /** While dead: death camera, countdown, then respawn (if the mode allows). */
  private updateDeath(dt: number): void {
    const pl = this.player;
    const hud = this.d.hud;
    if (pl.isAlive()) {
      hud.setDeath(null);
      return;
    }
    this.controller.deathCam = Math.min(1, this.controller.deathCam + dt * 2);
    if (!this.mode.playerRespawns) {
      hud.setDeath({ killer: pl.killedBy, seconds: -1, note: this.mode.noRespawnNote });
      return;
    }
    pl.respawnTimer -= dt;
    hud.setDeath({ killer: pl.killedBy, seconds: pl.respawnTimer });
    if (pl.respawnTimer <= 0) {
      pl.respawn(this.pickPlayerSpawn());
      this.weapons.resetAmmo();
      hud.setDeath(null);
    }
  }

  /** The player spawn point farthest from any living enemy (team modes: on Blue's side). */
  private pickPlayerSpawn(): SpawnPoint {
    const team = this.player.team;
    const spawns = team !== null ? this.sides[team] : this.map.def.playerSpawns;
    let best = spawns[0];
    let bestScore = -Infinity;
    for (const s of spawns) {
      let nearest = 60;
      for (const b of this.bots.bots) {
        if (team !== null && b.team === team) continue;
        if (b.isAlive()) nearest = Math.min(nearest, Math.hypot(b.position.x - s.x, b.position.z - s.z));
      }
      const score = nearest + Math.random() * 3;
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    return best;
  }

  /**
   * Things to show on the radar: pickups, and enemies you can see
   * (line of sight) or that fired in the last 2 seconds.
   */
  radarBlips(dt: number): RadarBlip[] {
    const blips: RadarBlip[] = [];
    for (const it of this.pickups.items) {
      if (it.active) blips.push({ x: it.def.x, y: it.def.y, z: it.def.z, kind: it.def.type });
    }
    const eye = this.player.position;
    this.radarTimer -= dt;
    if (this.radarTimer <= 0) {
      this.radarTimer = 0.1;
      this.radarVisible.clear();
      for (const b of this.bots.bots) {
        if (!b.isAlive()) continue;
        const p = b.position;
        if (this.map.world.hasLineOfSight(eye.x, eye.y + this.player.height - 0.1, eye.z, p.x, p.y + 1.2, p.z)) this.radarVisible.add(b.name);
      }
    }
    for (const b of this.bots.bots) {
      if (!b.isAlive()) continue;
      // Teammates always show (in blue).
      if (b.team !== null && b.team === this.player.team) {
        blips.push({ x: b.position.x, y: b.position.y, z: b.position.z, kind: 'ally' });
        continue;
      }
      const fired = this.time - (this.lastShotAt.get(b.name) ?? -99) < 2;
      if (fired || this.radarVisible.has(b.name) || this.killstreaks?.uavActive) blips.push({ x: b.position.x, y: b.position.y, z: b.position.z, kind: 'enemy' });
    }
    // Hills, zones, flags.
    if (this.squadOrder === 'hold' && this.mode.teams) blips.push({ x: this.holdPos.x, y: this.holdPos.y, z: this.holdPos.z, kind: 'mark', color: TEAMS.css[this.player.team ?? 0], label: 'H' });
    for (const mk of this.mode.markers?.() ?? []) blips.push({ x: mk.x, y: mk.y, z: mk.z, kind: 'mark', color: mk.color, label: mk.label, radius: mk.radius });
    return blips;
  }

  /** Things to point out on screen: objectives, and teammates (team modes). */
  screenMarkers(): (Marker & { ally?: boolean })[] {
    const out: (Marker & { ally?: boolean })[] = (this.mode.markers?.() ?? []).filter((m) => m.label);
    if (this.squadOrder === 'hold' && this.mode.teams) out.push({ x: this.holdPos.x, y: this.holdPos.y + 0.3, z: this.holdPos.z, label: 'HOLD', color: TEAMS.css[this.player.team ?? 0] });
    // Warn about live grenades close by.
    for (const g of this.grenades.positions()) {
      if (g.distanceTo(this.player.position) < GRENADES.radius + 4) out.push({ x: g.x, y: g.y - 0.9, z: g.z, label: '!', color: '#ff5040' });
    }
    if (this.player.team !== null) {
      for (const b of this.bots.bots) {
        if (b.isAlive() && b.team === this.player.team) out.push({ x: b.position.x, y: b.position.y + 2.15, z: b.position.z, label: b.name, color: TEAMS.css[b.team], ally: true });
      }
    }
    return out;
  }

  /** Free GPU memory and stop listening to events. */
  dispose(): void {
    // First, while everything is still in the scene (the cleanups below take
    // things out of it, and those would otherwise never be freed).
    freeScene(this.scene);
    for (const u of this.unsubscribers) u();
    this.mode.dispose?.();
    this.weapons.setLoadout(null);
    resetRules();
  }
}

/** The game mode for a match config. */
function createMode(ctx: ModeContext): GameMode {
  switch (ctx.config.mode) {
    case 'survival': return new Survival(ctx);
    case 'tdm': return new TeamDeathmatch(ctx);
    case 'koh': return new KingOfTheHill(ctx, false);
    case 'coh': return new KingOfTheHill(ctx, true);
    case 'ctf': return new CaptureTheFlag(ctx);
    case 'control': return new Control(ctx);
    case 'br': return new BattleRoyale(ctx);
    case 'gungame': return new GunGame(ctx);
    case 'killconfirmed': return new KillConfirmed(ctx);
    case 'infected': return new Infected(ctx);
    case 'oitc': return new OneInTheChamber(ctx);
    case 'headhunter': return new Headhunter(ctx);
    case 'juggernaut': return new Juggernaut(ctx);
    case 'hardpoint': return new Hardpoint(ctx);
    case 'snd': return new SearchAndDestroy(ctx);
    case 'escort': return new Escort(ctx);
    case 'prophunt': return new PropHunt(ctx);
    case 'zombies': return new Zombies(ctx);
    case 'ladder': return new ArenaLadder(ctx);
    case 'snipers':
    case 'shotguns':
    case 'blades': return new OneWeapon(ctx, ctx.config.mode);
    case 'daily': return new Daily(ctx);
    case 'boss': return new BossFight(ctx);
    case 'course': return new TrainingCourse(ctx);
    case 'horde': return new HordeDefense(ctx);
    default: return new Deathmatch(ctx);
  }
}
