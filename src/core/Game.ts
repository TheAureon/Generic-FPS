import * as THREE from 'three';
import { CONFIG, DIFFICULTIES, MATCH, REWARDS } from '../config';
import { progress } from './Progress';
import { sendScoreToUsForge } from './usforge';
import { BACKDROPS, CROSSHAIR_COLORS, isUnlocked, loadout, MASTERY_GUNS, masteryLevel, unlockedIds, type Loadout } from './Cosmetics';
import { audio } from '../audio/AudioEngine';
import { music } from '../audio/Music';
import { getMap } from '../map/maps';
import type { MatchConfig } from '../modes/GameMode';
import { animateMaterials } from '../assets/materials';
import { Hud } from '../ui/Hud';
import { MenuBackdrop } from '../ui/MenuBackdrop';
import { Menus, modeName } from '../ui/Menus';
import { Viewmodel } from '../weapons/Viewmodel';
import { Input } from './Input';
import { RenderPipeline } from '../render/Pipeline';
import { Match } from './Match';
import { juice } from './juice';
import { PhotoMode } from './PhotoMode';
import { dailyConfig } from '../modes/Daily';
import { settings } from './Settings';
import { FramePacer } from './FramePacer';
import { LoadingScreen } from '../ui/LoadingScreen';
import { TouchControls } from '../ui/TouchControls';
import { IS_TOUCH } from './device';

/** Physics runs at a fixed rate so movement feels the same at any frame rate. */
const PHYSICS_HZ = 120;
const PHYSICS_DT = 1 / PHYSICS_HZ;
const MAX_FRAME_DT = 0.1;

/**
 * menu    → main menu / match setup (arena slowly orbiting behind)
 * playing → in a match, mouse captured
 * paused  → in a match, pause menu (or waiting for the mouse to be captured)
 * ended   → match over, end screen with scores
 */
type State = 'menu' | 'loading' | 'playing' | 'paused' | 'ended';

/** Owns the renderer, the menus, the main loop, and the current match. */
export class Game {
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: THREE.PerspectiveCamera;
  readonly input: Input;
  readonly hud: Hud;
  readonly menus: Menus;
  private loading: LoadingScreen;
  /** Counts match loads, so an older load that's overtaken stops. */
  private loadId = 0;
  readonly viewmodel = new Viewmodel();
  match: Match | null = null;

  private state: State = 'menu';
  private clock = new THREE.Clock();
  /** Keeps the frame rate even (Settings → Frame rate). */
  private pacer = new FramePacer(() => settings.get().frameRate ?? 'auto');
  private accumulator = 0;
  private lastConfig: MatchConfig | null = null;
  private backdrop: MenuBackdrop | null = null;
  private backdropId = '';
  private backdropStale = false;
  private readonly pipeline: RenderPipeline;
  private lampTimer = 0;
  private lampColor = new THREE.Color();
  private _eye = new THREE.Vector3();
  private _mk = new THREE.Vector3();
  /** Testing aid: lets automated checks play without pointer lock. */
  private forcePlay = false;
  /** Phones and tablets: on-screen controls instead of the mouse (see core/device.ts). */
  readonly touch: TouchControls | null = null;

  constructor(gameRoot: HTMLElement, uiRoot: HTMLElement) {
    // Edge smoothing is set when the game opens (it can't be changed later), from the Graphics setting.
    const startQuality = CONFIG.quality[settings.get().quality] ?? CONFIG.quality.high;
    this.renderer = new THREE.WebGLRenderer({ antialias: startQuality.antialias, powerPreference: 'high-performance' });
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.pipeline = new RenderPipeline(this.renderer);
    this.applyQuality();
    settings.onChange(() => this.applyQuality());
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    // We draw the world, then the gun on top, so clear manually.
    this.renderer.autoClear = false;
    gameRoot.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(settings.get().fov, window.innerWidth / window.innerHeight, 0.05, 500);
    this.input = new Input(this.renderer.domElement);

    this.viewmodel.setAspect(this.camera.aspect);
    this.viewmodel.initEnvironment(this.renderer);
    this.viewmodel.precompile(this.renderer);

    this.hud = new Hud(uiRoot);
    this.hud.setVisible(false);
    // Your look: camos, gloves, crosshair, and the menu backdrop (rebuilt when it changes).
    const applyLook = (l: Loadout) => {
      this.viewmodel.applyCosmetics(l);
      this.hud.setCrosshairLook(l.crosshair, CROSSHAIR_COLORS.find((c) => c.id === l.crosshairColor)?.value ?? '#ffffff');
      if (this.backdrop && this.backdropId !== l.backdrop) this.backdropStale = true;
    };
    applyLook(loadout.get());
    loadout.onChange(applyLook);
    this.menus = new Menus(uiRoot, {
      startMatch: (cfg) => void this.loadMatch(cfg),
      resume: () => this.resume(),
      restart: () => this.lastConfig && void this.loadMatch(this.lastConfig),
      quitToMenu: () => this.quitToMenu(),
      photo: () => {
        this.wantPhoto = true;
        this.resume();
      },
    });
    this.menus.show('title');
    this.loading = new LoadingScreen(uiRoot);
    if (IS_TOUCH) {
      this.touch = new TouchControls(uiRoot, this.input, () => this.pause());
      // Switching apps or locking the phone pauses the match.
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) this.pause();
      });
      // A "turn your phone sideways" card, shown over a match in portrait.
      const rotate = document.createElement('div');
      rotate.className = 'rotate-hint';
      rotate.innerHTML = '<div class="rotate-phone"></div><div>Turn your phone sideways to play</div>';
      uiRoot.appendChild(rotate);
    }

    document.addEventListener('pointerlockchange', () => this.onPointerLockChange());
    window.addEventListener('resize', () => this.onResize());
  }

  /** Resolution and shadows from the Graphics quality setting. */
  private applyQuality(): void {
    const q = CONFIG.quality[settings.get().quality] ?? CONFIG.quality.high;
    const ratio = Math.min(window.devicePixelRatio, q.pixelRatio);
    if (this.renderer.getPixelRatio() !== ratio) {
      this.renderer.setPixelRatio(ratio);
      this.stillDrawn = false;
    }
    if (q !== this.appliedQuality) {
      this.appliedQuality = q;
      this.pipeline.qualityChanged();
      this.pacer.reset();
    }
  }
  private appliedQuality: unknown = null;

  start(): void {
    this.clock.start();
    this.renderer.setAnimationLoop((t) => {
      if (this.pacer.tick(t)) this.frame();
    });
  }

  // ---- Flow between screens -------------------------------------------------

  /**
   * Start a match from the menus, behind a loading screen: build the map,
   * then get the graphics card ready (so the first seconds of play don't
   * stutter), then go.
   */
  async loadMatch(cfg: MatchConfig): Promise<void> {
    if (cfg.mode === 'daily') cfg = dailyConfig(cfg);
    const id = ++this.loadId;
    // Capture the mouse now: browsers only allow it right after a click (like the one on Start).
    if (this.touch) enterFullscreen();
    else if (!this.forcePlay) this.input.requestLock();
    this.leaveMatch();
    this.setPhoto(false);
    this.match?.dispose();
    this.match = null;
    this.state = 'loading';
    this.menus.hide();
    this.hud.setVisible(false);
    this.loading.show(getMap(cfg.map).name, modeName(cfg.mode));
    await nextPaint();
    if (id !== this.loadId) return;
    this.loading.progress(0.2, 'Building the map');
    await nextPaint();
    if (id !== this.loadId) return;
    this.startMatch(cfg, false);
    const m = this.match!;
    this.state = 'loading';
    this.loading.progress(0.6, 'Preparing graphics');
    await nextPaint();
    if (id !== this.loadId) return;
    await this.warmUp(m);
    if (id !== this.loadId || this.match !== m) return;
    this.loading.hide();
    this.clock.getDelta(); // (Don't count the loading time as a game frame.)
    this.pacer.reset(); // (A new map: Auto tries the full frame rate again.)
    this.state = 'paused';
    if (this.input.locked || this.forcePlay || this.touch) {
      this.state = 'playing';
      this.menus.hide();
    } else {
      this.capturePointer();
    }
  }

  /**
   * Get the graphics card ready for this match: prepare its shaders (in the
   * background where the browser can), then draw one frame behind the
   * loading screen, which prepares the rest (shadows, effects, the gun).
   */
  private async warmUp(m: Match): Promise<void> {
    m.controller.updateCamera();
    m.updateView(0, this.camera, false);
    try {
      await this.renderer.compileAsync(m.scene, this.camera);
    } catch {
      // (Not supported: the frame below prepares everything anyway.)
    }
    if (this.match !== m) return;
    this.loading.progress(0.9, 'Almost ready');
    await nextPaint();
    if (this.match !== m) return;
    this.pipeline.render(m.scene, this.camera, [this.viewmodel.scene]);
    this.viewmodel.render(this.renderer);
  }

  /** Build a match right away (no loading screen). `capture`: grab the mouse and play. */
  startMatch(cfg: MatchConfig, capture = true): void {
    // The Daily Challenge picks its own map, difficulty and weather from the date.
    if (cfg.mode === 'daily') cfg = dailyConfig(cfg);
    this.leaveMatch();
    this.match?.dispose();
    this.lastConfig = cfg;
    juice.reset();
    this.finaleT = -1;
    this.match = new Match(cfg, {
      camera: this.camera,
      renderer: this.renderer,
      input: this.input,
      hud: this.hud,
      viewmodel: this.viewmodel,
    });
    this.viewmodel.matchLighting(this.match.map.sky.def);
    this.accumulator = 0;
    this.hud.reset();
    this.hud.minimap.setMap(this.match.map.def, this.match.map.playBounds);
    this.hud.setVisible(true);
    this.touch?.setContext({ mode: cfg.mode, teams: !!this.match.mode.teams, killstreaks: !!this.match.killstreaks });
    this.menus.hide();
    // Wait for the mouse to be captured before play begins.
    this.state = 'paused';
    if (capture) this.capturePointer();
  }

  private resume(): void {
    if (!this.match) return;
    this.menus.hide();
    this.capturePointer();
  }

  /** Touch screens: the Pause button (and leaving the app) opens the pause menu. */
  pause(): void {
    if (this.state !== 'playing' || this.forcePlay) return;
    this.setPhoto(false);
    this.state = 'paused';
    this.touch?.releaseAll();
    this.menus.show('pause');
  }

  /** Capture the mouse; if the browser refuses, show the pause menu again. */
  private capturePointer(): void {
    if (this.forcePlay || this.touch) {
      if (this.touch) enterFullscreen();
      this.state = 'playing';
      this.menus.hide();
      return;
    }
    this.input.requestLock();
    setTimeout(() => {
      if (this.state === 'paused' && !this.input.locked && this.menus.current === null) {
        this.menus.show('pause', 'The mouse could not be captured. Click Resume to continue.');
      }
    }, 600);
  }

  /** Leaving a match before it ends: keep daily challenge progress (and XP from any completed). */
  private leaveMatch(): void {
    const m = this.match;
    if (!m || this.state === 'ended') return;
    m.challenges.save(m.updateChallenges());
    if (m.challenges.xpEarned > 0) progress.addXp(m.challenges.xpEarned);
  }

  /** Photo mode (frozen match, free camera), or null. */
  private photo: PhotoMode | null = null;
  /** Start photo mode once the mouse is captured again (from the pause menu). */
  private wantPhoto = false;

  private setPhoto(on: boolean): void {
    if (on === !!this.photo) return;
    if (on) {
      this.photo = new PhotoMode(this.camera);
      this.hud.setVisible(false);
    } else {
      this.photo!.dispose();
      this.photo = null;
      if (this.match) this.hud.setVisible(true);
    }
  }

  private quitToMenu(): void {
    this.setPhoto(false);
    this.leaveMatch();
    this.match?.dispose();
    this.match = null;
    this.state = 'menu';
    this.hud.setVisible(false);
    this.input.exitLock();
    this.menus.show('main');
  }

  private endMatch(): void {
    this.setPhoto(false);
    const m = this.match!;
    this.state = 'ended';
    this.input.exitLock();
    this.hud.setVisible(false);
    const result = m.mode.result!;
    audio.play(result.win ? 'win' : 'lose');
    music.stinger(result.win);
    const accuracy = m.shotsFired ? Math.round((100 * m.shotsHit) / m.shotsFired) : 0;
    // XP: everything you scored, plus a bonus for finishing (and more for winning).
    const s = m.rewards.summary;
    const xpLines: [string, number][] = [
      ['Kills', s.breakdown.kills],
      ['Headshots', s.breakdown.headshots],
      ...(s.breakdown.assists ? [['Assists', s.breakdown.assists] as [string, number]] : []),
      ['Medals & streaks', s.breakdown.medals],
      ...(s.breakdown.objective ? [['Objective', s.breakdown.objective] as [string, number]] : []),
      ['Match completed', REWARDS.points.finish],
    ];
    if (result.win) xpLines.push(['Victory', REWARDS.points.win]);
    const baseXp = xpLines.reduce((a, [, v]) => a + v, 0);
    // Harder bots, more XP (none on the two easiest levels).
    const multiplier = REWARDS.xpMultiplier[m.config.difficulty] ?? 1;
    // Daily challenges completed this match: their XP isn't multiplied.
    const challenges = m.updateChallenges(true, result.win);
    m.challenges.save(challenges);
    const xp = Math.round(baseXp * multiplier) + m.challenges.xpEarned;
    const difficulty = DIFFICULTIES.find((d) => d.id === m.config.difficulty)?.name ?? m.config.difficulty;
    // Novice and Beginner are practice: nothing goes on your career (no XP, no stats).
    const record = multiplier > 0
      ? progress.record({
        xp, win: result.win, kills: s.kills, deaths: s.deaths, assists: s.assists, headshots: s.headshots, bestStreak: s.bestStreak, bestMulti: s.bestMulti,
        longestKill: s.longestKill, damage: s.damage, score: s.score, accuracy, medals: s.medals, weaponKills: s.weaponKills as Record<string, number>,
        mode: m.config.mode, map: m.config.map, difficulty: m.config.difficulty, wavesCleared: result.wavesCleared,
      })
      : null;
    const career = record ?? { after: structuredClone(progress.get()) };
    // UsForge leaderboard: your total career XP, sent once here as a match ends. Total XP
    // already adds up every mode, so any finished match that earns XP posts it. Not from
    // practice difficulties (no XP) or automated test runs (forcePlay).
    // (Lifetime XP: it never goes down, even when you prestige.)
    if (!this.forcePlay && multiplier > 0) sendScoreToUsForge(career.after.lifetimeXp);
    this.menus.showEnd(result, m.mode.scoreboard(), { scoreLabel: m.mode.scoreLabel, teamScores: m.mode.teamScores?.() }, {
      summary: s, accuracy, xpLines, xp: xp + (record?.achievementXp ?? 0), baseXp, multiplier, difficulty, before: m.careerAtStart, after: career.after, record,
      challenges, challengeXp: m.challenges.xpEarned,
      // What this match unlocked (by level, mastery or achievements), and mastery level-ups.
      unlocks: record ? [...unlockedIds(record.after)].filter((id) => !unlockedIds(record.before).has(id)) : [],
      mastery: record ? MASTERY_GUNS.map((g) => [g, masteryLevel(record.before.weaponKills[g] ?? 0), masteryLevel(record.after.weaponKills[g] ?? 0)] as [string, number, number]).filter(([, a, b]) => b > a) : [], mode: m.mode.name, map: m.map.def.name, time: m.time,
    });
  }

  private onPointerLockChange(): void {
    if (this.input.locked) {
      if (this.match && (this.state === 'paused' || this.state === 'playing')) {
        this.state = 'playing';
        this.menus.hide();
      }
    } else if (this.state === 'playing' && !this.forcePlay) {
      this.setPhoto(false);
      this.state = 'paused';
      this.menus.show('pause');
    }
  }

  private onResize(): void {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.viewmodel.setAspect(this.camera.aspect);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.stillDrawn = false; // (Resizing clears the picture.)
    // Phones: turning to portrait mid-match pauses it (the game asks you to turn back).
    if (this.touch && window.innerHeight > window.innerWidth && window.innerWidth <= 700) this.pause();
  }

  // ---- Main loop ---------------------------------------------------------------

  /**
   * One frame. If anything goes wrong in it, the error is logged and the game
   * keeps running (an error that escaped would stop the animation loop, which
   * looks like the game freezing).
   */
  private frame(): void {
    try {
      this.frameInner();
    } catch (e) {
      if (this.frameErrors++ < 5) console.error('Frame error (the game keeps running):', e);
      this.input.endFrame();
    }
  }
  private frameErrors = 0;
  /** The frozen picture behind the pause / end menu has been drawn. */
  private stillDrawn = false;

  private frameInner(): void {
    const dt = Math.min(this.clock.getDelta(), MAX_FRAME_DT);
    this.touch?.setVisible(this.state === 'playing' && !this.photo);
    // Music: the menu theme in menus, match music during a match (building with the
    // fighting, quieter while paused), and silence on the end screen after its stinger.
    const inMatch = !!this.match && (this.state === 'playing' || this.state === 'paused');
    music.update(dt, inMatch ? (settings.get().matchMusic ? 'match' : null) : this.state === 'ended' ? null : 'menu', {
      intensity: inMatch ? this.match!.combatIntensity() : 0,
      paused: this.state === 'paused',
    });
    // Loading a match: the loading screen covers everything, so there's nothing to draw.
    if (this.state === 'loading') {
      this.input.endFrame();
      return;
    }
    animateMaterials(this.clock.elapsedTime);
    const m = this.match;

    if (m && this.state !== 'menu') {
      this.updateMatch(dt, m);
      // Paused or on the end screen (and not in photo mode): the picture behind the menu
      // doesn't change, so draw it once and then leave it (saves the graphics card).
      const still = (this.state === 'paused' || this.state === 'ended') && !this.photo;
      if (still && this.stillDrawn) {
        this.input.endFrame();
        return;
      }
      this.stillDrawn = still;
      // Kill-cam: draw the replay from the killer's eyes (no gun in your hands).
      const replay = m.killcam.beginRender(this.camera, m.bots.bots.map((b) => ({ name: b.name, root: b.model.root })), m.player.name);
      this.hud.setKillcam(replay ? m.killcam.killer : null);
      this.pipeline.render(m.scene, this.camera, [this.viewmodel.scene]);
      if (this.photo?.wantShot) this.photo.saveShot(this.renderer.domElement);
      if (replay) m.killcam.endRender();
      else if (this.state === 'playing' || this.state === 'paused') this.viewmodel.render(this.renderer);
    } else {
      this.renderMenuBackdrop(dt);
    }
    this.input.endFrame();
  }

  private updateMatch(dt: number, m: Match): void {
    const playing = this.state === 'playing';
    const alive = m.player.isAlive();

    // Debug toggles (F-keys need fn on a Mac, so there are letter alternatives).
    if (this.input.wasPressed('F3') || this.input.wasPressed('Backquote')) this.hud.showDebug = !this.hud.showDebug;
    if (this.input.wasPressed('F4') || this.input.wasPressed('KeyB')) m.botDebug.visible = !m.botDebug.visible;

    // Photo mode: P toggles it; while it's on the match is frozen and the camera flies free.
    if (playing && (this.input.wasPressed('KeyP') || this.wantPhoto)) this.setPhoto(!this.photo || this.wantPhoto);
    this.wantPhoto = false;
    if (this.photo) {
      this.photo.update(dt, this.input);
      m.updateView(dt, this.camera, false);
      this.viewmodel.visible = false;
      m.map.updateShadows(this.camera.position);
      audio.updateListener(this.camera);
      return;
    }

    if (playing) {
      m.controller.inputEnabled = alive;
      if (alive) m.controller.applyLook(this.input);
      else this.input.consumeMouseDelta();
      // Hit-stop: right after a kill the world runs in slow motion for a moment
      // (your aim, gun and HUD stay at full speed).
      const worldDt = dt * juice.worldScale(dt);
      this.accumulator += worldDt;
      while (this.accumulator >= PHYSICS_DT) {
        m.physicsStep(PHYSICS_DT);
        this.accumulator -= PHYSICS_DT;
      }
      m.update(worldDt);
    }
    m.controller.updateCamera();
    m.updateView(dt, this.camera, playing);
    m.map.updateShadows(this.camera.position);
    // Weapons after the camera moves, so shots go exactly where you see.
    m.weapons.update(playing ? dt : 0, this.input, playing && alive);
    this.viewmodel.visible = this.viewmodel.visible && alive;

    // HUD.
    this.hud.updateVitals(m.player.health, m.player.armor);
    this.hud.updateStreaks(m.killstreaks?.view() ?? null);
    this.hud.update(playing ? dt : 0, m.player.position.x, m.player.position.z, m.controller.yaw);
    this.hud.fx.update(playing ? dt : 0, this.camera);
    this.hud.challenges.update(playing ? dt : 0);
    this.hud.setStatus(m.mode.status());
    this.hud.minimap.draw(m.player.position.x, m.player.position.y, m.player.position.z, m.controller.yaw, m.radarBlips(dt));
    this.hud.showScoreboard(playing && this.input.isDown('Tab') ? m.mode.scoreboard() : null, m.mode.name, { scoreLabel: m.mode.scoreLabel, teamScores: m.mode.teamScores?.() });
    this.hud.setObjective(m.mode.progress?.() ?? null);
    this.updateMarkers(m);
    audio.updateListener(this.camera);

    // The gun in your hands picks up the color of nearby lamps.
    this.lampTimer -= dt;
    if (this.lampTimer <= 0) {
      this.lampTimer = 0.2;
      m.map.sampleLampLight(this.camera.getWorldPosition(this._eye), this.lampColor);
    }
    this.viewmodel.tintLamp(this.lampColor, dt);

    const p = m.controller;
    this.hud.updateDebug(dt, () => [
      `pos ${p.position.x.toFixed(1)} ${p.position.y.toFixed(2)} ${p.position.z.toFixed(1)}`,
      `speed ${Math.hypot(p.velocity.x, p.velocity.z).toFixed(1)} m/s${p.sprinting ? ' (sprint)' : ''}${p.crouching ? ' (crouch)' : ''}`,
      ...m.bots.brains.map((br) => `${br.bot.name}: ${br.state} hp ${Math.ceil(br.bot.health)}${br.target && br.bot.perception.canSee ? ' → ' + br.target.name : ''}`),
      `draw calls ${this.renderer.info.render.calls}`,
      '` (or F3) hides this · B (or F4) shows bot paths',
    ]);

    if (playing && m.mode.result) {
      // Won it with a kill: let the final kill play out in slow motion first.
      if (this.finaleT === -1 && m.mode.result.win && juice.sinceLastKill() < 0.5 && !this.forcePlay) {
        this.finaleT = CONFIG.juice.finaleSeconds;
        juice.hitStop(this.finaleT, CONFIG.juice.finaleScale, true);
        this.hud.announce('Final kill', '', this.finaleT);
        music.duck(0.3, this.finaleT + 0.5);
      }
      if (this.finaleT > 0) this.finaleT = Math.max(0, this.finaleT - dt);
      if (this.finaleT <= 0) this.endMatch();
    }
  }
  /** Seconds left of the match-winning slow motion (-1: none yet this match). */
  private finaleT = -1;

  /** Objectives and teammates, projected onto the screen. Objectives off screen stick to the edge. */
  private updateMarkers(m: Match): void {
    const W = window.innerWidth, H = window.innerHeight, margin = 48;
    const camPos = this.camera.getWorldPosition(this._eye);
    const out: Parameters<Hud['setMarkers']>[0] = [];
    for (const mk of m.screenMarkers()) {
      const v = this._mk.set(mk.x, mk.y + (mk.ally ? 0 : 1.2), mk.z);
      const dist = v.distanceTo(camPos);
      v.project(this.camera);
      const behind = v.z > 1;
      if (behind) { v.x = -v.x; v.y = -v.y; }
      let sx = ((v.x + 1) / 2) * W, sy = ((1 - v.y) / 2) * H;
      const onScreen = !behind && sx > margin && sx < W - margin && sy > margin && sy < H - margin;
      if (mk.ally) {
        if (onScreen && dist < 70) out.push({ sx, sy, label: mk.label, sub: '', color: mk.color, ally: true });
        continue;
      }
      if (!onScreen) {
        // Pin to the screen edge, in the marker's direction.
        const dx = sx - W / 2, dy = sy - H / 2;
        const k = Math.min((W / 2 - margin) / Math.max(1e-3, Math.abs(dx)), (H / 2 - margin) / Math.max(1e-3, Math.abs(dy)));
        sx = W / 2 + dx * (behind ? Math.max(k, 1) : Math.min(k, 1));
        sy = H / 2 + dy * (behind ? Math.max(k, 1) : Math.min(k, 1));
        sx = Math.min(W - margin, Math.max(margin, sx));
        sy = Math.min(H - margin, Math.max(margin, sy));
      }
      out.push({ sx, sy, label: mk.label, sub: `${Math.round(dist)} m`, color: mk.color, edge: !onScreen });
    }
    this.hud.setMarkers(out);
  }

  /** Behind the title screen and menus: the arena at dusk with a slow camera. */
  private renderMenuBackdrop(dt: number): void {
    if (this.backdropStale && this.backdrop) {
      this.backdrop.dispose();
      this.backdrop = null;
      this.backdropStale = false;
    }
    if (!this.backdrop) {
      // The equipped backdrop, if it's unlocked (otherwise the default dusk).
      const c = progress.get();
      const pick = BACKDROPS.find((b) => b.id === loadout.get().backdrop && isUnlocked(b.unlock, c)) ?? BACKDROPS[0];
      this.backdropId = pick.id;
      this.backdrop = new MenuBackdrop(getMap(MATCH.defaultMap), pick);
    }
    this.backdrop.update(dt, this.camera, this.menus.current !== 'title');
    this.pipeline.render(this.backdrop.scene, this.camera);
  }

  // ---- Testing aids (used by automated checks) ---------------------------------

  get controller() { return this.match!.controller; }
  get player() { return this.match!.player; }
  get bots() { return this.match!.bots; }
  get weapons() { return this.match!.weapons; }
  get map() { return this.match!.map; }
  get effects() { return this.match!.effects; }

  /** Start a match and play without needing the mouse captured. */
  debugStartPlaying(cfg?: Partial<MatchConfig>): void {
    this.forcePlay = true;
    if (!this.match || cfg) {
      this.startMatch({
        mode: 'deathmatch', map: MATCH.defaultMap, difficulty: 'medium', botCount: 4, killLimit: 20,
        ...this.lastConfig, ...cfg,
      });
    }
    this.state = 'playing';
    this.menus.hide();
  }

  /** Run the player's physics for exactly `seconds` of game time. */
  debugSimulate(seconds: number): void {
    const m = this.match!;
    for (let t = 0; t < seconds; t += PHYSICS_DT) m.controller.step(PHYSICS_DT, this.input);
    m.controller.updateCamera();
  }

  /** Run the whole match for `seconds` without rendering. */
  debugRun(seconds: number): void {
    const m = this.match!;
    for (let t = 0; t < seconds; t += PHYSICS_DT) {
      m.physicsStep(PHYSICS_DT);
      m.update(PHYSICS_DT);
      m.controller.updateCamera();
      m.weapons.update(PHYSICS_DT, this.input, m.player.isAlive());
      this.input.endFrame();
      if (m.mode.result) break;
    }
  }
}

/**
 * Phones: go full screen and turn sideways where the browser allows it
 * (Android; iPhones ignore it). Must be called from a tap.
 */
function enterFullscreen(): void {
  try {
    const doc = document.documentElement;
    if (!document.fullscreenElement && doc.requestFullscreen) {
      doc.requestFullscreen({ navigationUI: 'hide' })
        .then(() => (screen.orientation as unknown as { lock?: (o: string) => Promise<void> })?.lock?.('landscape').catch(() => {}))
        .catch(() => {});
    }
  } catch {
    // (Not supported: play in the browser window.)
  }
}

/** Waits until the browser has drawn the page (so a change to the loading screen shows). */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
}
