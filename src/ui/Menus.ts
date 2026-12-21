import { IS_TOUCH } from '../core/device';
import { DIFFICULTIES, MATCH, MODES, PARTY_MODES, REWARDS } from '../config';
import { audio } from '../audio/AudioEngine';
import { settings } from '../core/Settings';
import { MAPS } from '../map/maps';
import { dailyBlurb } from '../modes/Daily';
import { KILL_LIMIT_MODES, modeLimit, type MatchConfig, type MatchResult, type ModeId, type ScoreRow } from '../modes/GameMode';
import { dailyCard, matchReport, playerCard, type EndReport } from './Career';
import { buildCareer, type CareerTab } from './CareerScreen';
import { scoreTableHtml, type ScoreExtras } from './Hud';
import { progress } from '../core/Progress';
import { starCount } from '../core/Achievements';

export interface MenuActions {
  startMatch(config: MatchConfig): void;
  resume(): void;
  restart(): void;
  quitToMenu(): void;
  /** Back to the match in photo mode. */
  photo(): void;
}

type Screen = 'title' | 'main' | 'controls' | 'setup' | 'pause' | 'settings' | 'end' | 'career' | null;

const CONFIG_KEY = 'generic-fps-match';

/** The match menu's mode cards: name, description, icon, and what the "to win" setting means. */
type ModeGroup = 'classic' | 'party' | 'objective' | 'coop' | 'playlists';
const MODE_GROUPS: [ModeGroup, string][] = [['classic', 'Classic'], ['party', 'Party'], ['objective', 'Objective'], ['coop', 'Co-op & solo'], ['playlists', 'Playlists']];
const MODE_LIST: { id: ModeId; group: ModeGroup; name: string; info: string; icon: keyof typeof ICONS; limit?: string }[] = [
  { id: 'deathmatch', group: 'classic', name: 'Free for All', info: 'Everyone for themselves. First to the kill limit wins. Everyone respawns.', icon: 'crosshair', limit: 'Kill limit' },
  { id: 'tdm', group: 'classic', name: 'Team Deathmatch', info: 'You and your bots (Blue) against Red. First team to the kill limit wins.', icon: 'team', limit: 'Team kills' },
  { id: 'koh', group: 'objective', name: 'King of the Hill', info: 'Stand in the hill alone to score a point a second. The hill moves every minute. Free for all.', icon: 'crown', limit: 'Seconds to win' },
  { id: 'coh', group: 'objective', name: 'Court of the Hill', info: 'King of the Hill in teams: your team scores while only your team is in the hill.', icon: 'hill', limit: 'Team seconds' },
  { id: 'ctf', group: 'objective', name: 'Capture the Flag', info: 'Grab the Red flag and bring it to your base while yours is safe at home.', icon: 'flag', limit: 'Captures' },
  { id: 'control', group: 'objective', name: 'Control', info: 'Capture zones A, B and C. Each zone your team holds scores a point a second.', icon: 'zones', limit: 'Points' },
  { id: 'br', group: 'classic', name: 'Battle Royale', info: 'One life each, a shrinking safe zone. Last one standing wins.', icon: 'circle' },
  { id: 'survival', group: 'coop', name: 'Survival', info: 'Waves of bots hunt you, each wave bigger and tougher. One life. Clearing a wave heals you a bit.', icon: 'waves' },
  // Party modes.
  { id: 'gungame', group: 'party', name: 'Gun Game', info: 'Every kill gives you the next gun: SMG, rifle, shotgun, LMG, sniper, pistol. A kill with the pistol wins. Grenade deaths knock you back.', icon: 'ladder', limit: 'Kills per gun' },
  { id: 'killconfirmed', group: 'party', name: 'Kill Confirmed', info: 'Teams. Kills drop dog tags: grab enemy tags to score, grab your team’s to deny them.', icon: 'tag', limit: 'Confirmed kills' },
  { id: 'infected', group: 'party', name: 'Infected', info: 'One bot turns, and everyone it kills turns too. The infected are fast with shotguns. Survive the clock.', icon: 'bio', limit: 'Minutes to survive' },
  { id: 'oitc', group: 'party', name: 'One in the Chamber', info: 'A pistol with one bullet, every hit kills, a kill gives the bullet back. Last one with lives left wins.', icon: 'bullet', limit: 'Lives' },
  { id: 'headhunter', group: 'party', name: 'Headhunter', info: 'Free for all where only headshot kills score. The bots go for heads too.', icon: 'target', limit: 'Headshot kills' },
  { id: 'zombies', group: 'coop', name: 'Zombies', info: 'You and two bot allies against endless zombie waves. Kills earn points: buy guns and perks at stations with F.', icon: 'skull' },
  { id: 'ladder', group: 'coop', name: 'Arena Ladder', info: '1v1 duels against seven ever-tougher bots, from Rookie to Champion. Lose a duel and your run ends.', icon: 'stairs', limit: 'Kills per duel' },
  { id: 'hardpoint', group: 'objective', name: 'Hardpoint', info: 'Teams. One zone at a time, moving every minute. Capture it, then score while no enemy stands in it.', icon: 'zones', limit: 'Points' },
  { id: 'snd', group: 'objective', name: 'Search & Destroy', info: 'Teams, rounds, one life. Plant the bomb at A or B, or stop the plant and defuse. Sides swap each round.', icon: 'bomb', limit: 'Rounds to win' },
  { id: 'escort', group: 'objective', name: 'Escort', info: 'Teams. Push the cart along its route to the enemy side before time runs out. Checkpoints add time.', icon: 'cart', limit: 'Minutes' },
  { id: 'prophunt', group: 'party', name: 'Prop Hunt', info: 'Round 1: hide as a prop while the bots seek. Round 2: the bots hide among decoy props and you hunt them.', icon: 'box' },
  { id: 'horde', group: 'coop', name: 'Horde Defense', info: 'Guard the generator from waves of bots. Kills earn money for walls (F) and auto-turrets (Y). Lose the generator and it’s over.', icon: 'fort', limit: 'Waves' },
  { id: 'course', group: 'coop', name: 'Training Course', info: 'A timed run through 8 checkpoints, shooting the targets on the way. Gold, silver and bronze times; your best on each map is saved.', icon: 'stopwatch' },
  { id: 'boss', group: 'coop', name: 'Boss Fight', info: 'A giant armored Titan with a health bar. It calls in minions and gets angrier as it weakens. You have three lives.', icon: 'titan' },
  { id: 'daily', group: 'playlists', name: 'Daily Challenge', info: dailyBlurb(), icon: 'calendar' },
  { id: 'snipers', group: 'playlists', name: 'Snipers Only', info: 'Free for all with sniper rifles only. Patience and headshots.', icon: 'scope', limit: 'Kill limit' },
  { id: 'shotguns', group: 'playlists', name: 'Shotguns Only', info: 'Free for all with shotguns only. Close and chaotic.', icon: 'shells', limit: 'Kill limit' },
  { id: 'blades', group: 'playlists', name: 'Blades Only', info: 'No guns: katanas and throwing knives. The bots charge with blades, and one hit kills either way.', icon: 'sword', limit: 'Kill limit' },
  { id: 'juggernaut', group: 'party', name: 'Juggernaut', info: 'One armored Juggernaut with an LMG; kill it to become it. Seconds as the Juggernaut win.', icon: 'jugg', limit: 'Seconds to win' },
];
const TEAM_MODES: ModeId[] = ['tdm', 'coh', 'ctf', 'control', 'killconfirmed', 'hardpoint', 'snd', 'escort'];

/** A mode's name as shown in the menus. */
export function modeName(id: ModeId): string {
  return MODE_LIST.find((m) => m.id === id)?.name ?? id;
}

/** All the menu screens (plain HTML on top of the game). */
export class Menus {
  private root: HTMLDivElement;
  private screen: Screen = null;
  /** Where "Back" in settings goes. */
  private settingsReturn: Screen = 'main';
  private config: MatchConfig;
  private lastResult: { result: MatchResult; rows: ScoreRow[]; extra: ScoreExtras; report?: EndReport } | null = null;
  /** Stops the end screen's animation when leaving it. */
  private stopReport: (() => void) | null = null;
  /** Shown on the pause screen, e.g. when the mouse couldn't be captured. */
  private pauseHint = '';
  /** The match menu's open mode group (tab). */
  private modeGroup: ModeGroup | null = null;
  /** The Career screen's open tab. */
  private careerTab: CareerTab = 'armory';

  constructor(parent: HTMLElement, private actions: MenuActions) {
    this.root = document.createElement('div');
    this.root.className = 'menu-root';
    parent.appendChild(this.root);
    this.config = this.loadConfig();

    // Any click in a menu also unlocks audio (browsers require a click first).
    this.root.addEventListener('pointerdown', () => audio.unlock());

    // Film grain for the title screen and main menu (a small noise image, tiled).
    const g = document.createElement('canvas');
    g.width = g.height = 160;
    const ctx = g.getContext('2d')!;
    const img = ctx.createImageData(160, 160);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.random() * 255;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
      img.data[i + 3] = 22;
    }
    ctx.putImageData(img, 0, 0);
    this.root.style.setProperty('--grain', `url(${g.toDataURL()})`);

    // On the title screen, any key or click starts.
    window.addEventListener('keydown', (e) => {
      if (this.screen === 'title' && !e.repeat) this.leaveTitle();
    });
  }

  private leaveTitle(): void {
    if (this.screen !== 'title' || this.root.classList.contains('leaving')) return;
    audio.unlock();
    audio.play('title_start');
    this.root.classList.add('leaving');
    setTimeout(() => this.show('main'), 450);
  }

  get current(): Screen {
    return this.screen;
  }

  private loadConfig(): MatchConfig {
    const def: MatchConfig = {
      mode: MATCH.defaultMode,
      map: MATCH.defaultMap,
      difficulty: MATCH.defaultDifficulty,
      botCount: MATCH.defaultBotCount,
      killLimit: MATCH.defaultKillLimit,
    };
    try {
      const saved = JSON.parse(localStorage.getItem(CONFIG_KEY) ?? 'null');
      if (!saved) return def;
      // Older saves used 'normal' for what's now 'medium'.
      if (saved.difficulty === 'normal') saved.difficulty = 'medium';
      if (!DIFFICULTIES.some((d) => d.id === saved.difficulty)) delete saved.difficulty;
      if (!MODE_LIST.some((m) => m.id === saved.mode)) delete saved.mode;
      return { ...def, ...saved };
    } catch {
      return def;
    }
  }

  private saveConfig(): void {
    try {
      localStorage.setItem(CONFIG_KEY, JSON.stringify(this.config));
    } catch {
      // Not saved; fine.
    }
  }

  hide(): void {
    this.stopReport?.();
    this.stopReport = null;
    this.screen = null;
    this.root.innerHTML = '';
    this.root.style.display = 'none';
  }

  show(screen: Exclude<Screen, null>, hint = ''): void {
    if (screen === 'pause') this.pauseHint = hint;
    this.stopReport?.();
    this.stopReport = null;
    this.screen = screen;
    this.root.style.display = 'flex';
    const cinematic = screen === 'title' || screen === 'main';
    // Screens over a match (pause, end) blur the game behind; the others show the dusk arena.
    const overGame = screen === 'pause' || screen === 'end' || (screen === 'settings' && this.settingsReturn === 'pause');
    this.root.className = `menu-root ${cinematic ? `cinematic ${screen}` : overGame ? 'over-game' : 'backdrop'}`;
    this.root.innerHTML = '';
    if (cinematic) {
      div('grain', this.root);
      if (screen === 'title') this.buildTitle();
      else this.buildMain();
      return;
    }
    const panel = div(`menu-panel ${screen}`, this.root);
    switch (screen) {
      case 'controls': this.buildControls(panel); break;
      case 'career':
        head(panel, 'Your progress', 'Career');
        buildCareer(panel, this.careerTab, (t) => {
          this.careerTab = t;
          this.show('career');
        });
        button(div('menu-buttons row', panel), 'Back', () => this.show('main'), 'primary');
        break;
      case 'setup': this.buildSetup(panel); break;
      case 'pause': this.buildPause(panel); break;
      case 'settings': this.buildSettings(panel); break;
      case 'end': this.buildEnd(panel); break;
    }
  }

  showEnd(result: MatchResult, rows: ScoreRow[], extra: ScoreExtras = {}, report?: EndReport): void {
    this.lastResult = { result, rows, extra, report };
    this.show('end');
  }

  // ---- Screens -------------------------------------------------------------

  private buildTitle(): void {
    const wrap = div('title-screen', this.root);
    const center = div('title-center', wrap);
    center.appendChild(logo('big'));
    div('title-tagline', center).textContent = 'Outthink them. Outaim them. Outlast them.';
    div('title-prompt', wrap).textContent = IS_TOUCH ? 'Tap to start' : 'Click or press any key to start';
    const foot = div('title-footer', wrap);
    foot.innerHTML = `<span>Singleplayer · AI bots · ${MODE_LIST.length} game modes</span><span>v1.2 · Rank Up</span>`;
    wrap.addEventListener('click', () => this.leaveTitle());
  }

  private buildMain(): void {
    const wrap = div('main-layout', this.root);
    const left = div('main-left', wrap);
    left.appendChild(logo('small'));
    const nav = div('main-nav', left);
    const item = (label: string, hint: string, onClick: () => void, featured = false) => {
      const b = button(nav, '', onClick, `nav-item ${featured ? 'featured' : ''}`);
      b.innerHTML = `<span class="nav-label">${label}</span><span class="nav-hint">${hint}</span>`;
    };
    item('Play', 'Free for all, team modes, objectives, Battle Royale', () => this.show('setup'), true);
    const crates = progress.get().crates;
    item('Career', crates > 0 ? `${crates} crate${crates > 1 ? 's' : ''} to open · unlocks, mastery, prestige` : 'Unlocks, weapon mastery, prestige', () => this.show('career'));
    item('How to play', 'Controls and tips', () => this.show('controls'));
    item('Settings', IS_TOUCH ? 'Look speed, field of view, sound, graphics' : 'Mouse, field of view, sound, graphics', () => this.openSettings('main'));
    // Career and today's challenges, on the right.
    const side = div('main-side', wrap);
    side.append(playerCard(), dailyCard());
    const aim = { both: 'right click or Q', mouse: 'right click', q: 'Q' }[settings.get().aimKey] ?? 'right click';
    div('main-foot', left).textContent = IS_TOUCH
      ? 'Tip: tap Aim to aim down sights — bots miss more when you keep moving.'
      : `Tip: hold ${aim} to aim down sights — bots miss more when you keep moving.`;
  }

  private buildControls(p: HTMLElement): void {
    head(p, 'Field manual', 'How to play');
    const aimKeys = { both: 'Right click / Q', mouse: 'Right click', q: 'Q' }[settings.get().aimKey] ?? 'Right click';
    const groups: [string, [string, string][]][] = IS_TOUCH ? [
      ['Movement', [['Left side', 'Drag to move'], ['Push to the edge', 'Sprint'], ['Right side', 'Drag to look'], ['Jump', 'Jump (at a ledge: climb)'], ['Crouch', 'Crouch (while sprinting: slide)']]],
      ['Shooting', [['Fire', 'Shoot (drag to aim too)'], ['Aim', 'Aim / scope (tap on, tap off)'], ['Reload', 'Reload'], ['Swap', 'Next gun']]],
      ['Gear', [['Katana', 'Slash (hold to block)'], ['Frag', 'Grenade'], ['Knife', 'Throwing knife'], ['Flash', 'Flashbang'], ['Smoke', 'Smoke'], ['Light', 'Flashlight']]],
      ['Other', [['Scores', 'Scoreboard'], ['Pause', 'Pause'], ['Use', 'Buy, build, repair (some modes)'], ['Squad', 'Squad orders (teams)'], ['Streak', 'Killstreak reward']]],
    ] : [
      ['Movement', [['W A S D', 'Move'], ['Mouse', 'Look around'], ['Space', 'Jump'], ['Shift', 'Sprint'], ['C', 'Crouch'], ['Shift + C', 'Slide'], ['Space at a ledge', 'Climb up']]],
      ['Shooting', [['Left click', 'Shoot'], [aimKeys, 'Aim / scope'], ['R', 'Reload'], ['1 – 9, 0 / Wheel', 'Switch gun'], ['E', 'Last gun'], ['I', 'Inspect gun']]],
      ['Gear', [['V', 'Katana (hold to block)'], ['G', 'Grenade'], ['T', 'Throwing knife'], ['Z', 'Flashbang'], ['H', 'Smoke'], ['X', 'Killstreak reward']]],
      ['Other', [['Tab', 'Scoreboard'], ['Esc', 'Pause'], ['J', 'Squad orders'], ['L', 'Flashlight'], ['P', 'Photo mode']]],
    ];
    const cols = div('controls-cols', p);
    for (const [title, rows] of groups) {
      const col = div('controls-group', cols);
      div('section-title', col).textContent = title;
      for (const [k, v] of rows) {
        const row = div('control-row', col);
        div('controls-action', row).textContent = v;
        div('controls-key', row).innerHTML = (IS_TOUCH ? [k] : k.split(' / ')).map((x) => `<kbd>${x}</kbd>`).join('');
      }
    }
    const tips = div('tip-cards', p);
    const tip = (icon: string, cls: string, title: string, text: string) => {
      const c = div('tip-card', tips);
      c.innerHTML = `<span class="tip-icon ${cls}">${icon}</span><span class="tip-title">${title}</span><span class="tip-text">${text}</span>`;
    };
    tip(ICONS.health, 't-health', 'Pickups', 'Health, armor (on the roof) and ammo come back a while after they’re taken. Bots grab them too.');
    tip(ICONS.ear, 't-ammo', 'Bots listen', 'Gunshots bring bots to look. Hurt bots run for cover or health; empty ones go for ammo.');
    tip(ICONS.target, 't-armor', 'Aim high', 'Headshots do double damage, more with the sniper rifle. Moving makes you harder to hit.');
    const row = div('menu-buttons row', p);
    button(row, 'Back', () => this.show('main'), 'primary');
  }

  private buildSetup(p: HTMLElement): void {
    const c = this.config;
    head(p, 'Ready up', 'New match');

    div('section-title', p).textContent = 'Mode';
    // Modes come in groups (tabs); the tab of the chosen mode opens first.
    this.modeGroup ??= MODE_LIST.find((m) => m.id === c.mode)?.group ?? 'classic';
    segmented(div('mode-groups', p), MODE_GROUPS, this.modeGroup, (v) => {
      this.modeGroup = v as ModeGroup;
      this.show('setup');
    });
    const shown = MODE_LIST.filter((m) => m.group === this.modeGroup);
    // (The Daily Challenge's card shows today's challenge and your best today.)
    choiceCards(p, shown.map((m) => [m.id, m.name, m.id === 'daily' ? dailyBlurb() : m.info, ICONS[m.icon]] as [string, string, string, string]), c.mode, (v) => {
      c.mode = v as MatchConfig['mode'];
      this.show('setup');
    }, 'small modes');

    if (c.mode === 'daily') div('menu-note hint', p).textContent = 'The Daily Challenge picks its own map, difficulty, time and weather for today (the choices below are ignored).';
    div('section-title', p).textContent = 'Map';
    // Each map shows its stars (★ win, ★★ win on Hard+, ★★★ win on Master or Insane) and, in Survival, your best wave.
    const career = progress.get();
    const mapName = (id: string, name: string) => {
      if (id === 'test-room') return name;
      const n = starCount(career.mapStars[id]);
      const wave = c.mode === 'survival' && career.survivalBest[id] ? `<span class="map-record">best: wave ${career.survivalBest[id]}</span>` : '';
      return `${name}<span class="map-stars">${'★'.repeat(n)}<span>${'★'.repeat(3 - n)}</span></span>${wave}`;
    };
    // Compact map tiles (name and stars); the chosen map's description shows underneath.
    choiceCards(p, MAPS.map((m) => [m.id, mapName(m.id, m.name), '', ICONS.map] as [string, string, string, string]), c.map, (v) => {
      c.map = v;
      mapInfo.textContent = MAPS.find((m) => m.id === v)?.description ?? '';
    }, 'small maps');
    const mapInfo = div('map-info', p);
    mapInfo.textContent = MAPS.find((m) => m.id === c.map)?.description ?? '';

    div('section-title', p).textContent = 'Difficulty';
    const diffWrap = div('difficulty', p);
    const meter = div('diff-meter', diffWrap);
    const bars = DIFFICULTIES.map(() => div('diff-bar', meter));
    const diffInfo = div('diff-info', diffWrap);
    const refresh = () => {
      const i = DIFFICULTIES.findIndex((d) => d.id === c.difficulty);
      bars.forEach((b, k) => b.classList.toggle('on', k <= i));
      meter.dataset.level = String(i);
      // How much XP this difficulty gives.
      const mult = REWARDS.xpMultiplier[c.difficulty] ?? 1;
      diffInfo.innerHTML = '';
      const xp = document.createElement('span');
      xp.className = `diff-xp ${mult === 0 ? 'none' : mult > 1 ? 'more' : ''}`;
      xp.textContent = mult === 0 ? 'No XP' : `XP ×${mult}`;
      diffInfo.append(xp, DIFFICULTIES[i]?.info ?? '');
    };
    segmented(diffWrap, DIFFICULTIES.map((d) => [d.id, d.name] as [string, string]), c.difficulty, (v) => {
      c.difficulty = v as MatchConfig['difficulty'];
      refresh();
    });
    diffWrap.appendChild(meter);
    diffWrap.appendChild(diffInfo);
    refresh();

    // Time of day and weather.
    const tw = div('field-pair', p);
    const time = div('pair-item', tw);
    div('section-title', time).textContent = 'Time';
    segmented(div('menu-control', time), [['day', 'Day'], ['night', 'Night']], c.night ? 'night' : 'day', (v) => (c.night = v === 'night'));
    const weather = div('pair-item', tw);
    div('section-title', weather).textContent = 'Weather';
    segmented(div('menu-control', weather), [['clear', 'Clear'], ['rain', 'Rain'], ['snow', 'Snow'], ['fog', 'Fog']], c.weather ?? 'clear', (v) => (c.weather = v as MatchConfig['weather']));

    const pair = div('field-pair', p);
    const bots = div('pair-item', pair);
    const team = TEAM_MODES.includes(c.mode);
    div('section-title', bots).textContent = c.mode === 'survival' ? 'Bots in wave 1' : c.mode === 'zombies' ? 'Zombies in wave 1' : 'Bots';
    if (c.mode === 'ladder' || c.mode === 'boss' || c.mode === 'daily' || c.mode === 'course' || c.mode === 'horde') bots.style.display = 'none';
    // Team modes: you're on Blue with half the bots (rounded down); Red gets the rest.
    const split = (n: number) => `${n}  ·  you + ${Math.floor(n / 2)} vs ${n - Math.floor(n / 2)}`;
    slider(div('menu-control', bots), MATCH.minBots, MATCH.maxBots, 1, c.botCount, (v) => (team ? split(v) : String(v)), (v) => {
      c.botCount = v;
    });
    const mode = MODE_LIST.find((m) => m.id === c.mode)!;
    if (mode.limit) {
      const kl = div('pair-item', pair);
      div('section-title', kl).textContent = mode.limit;
      const limits = { ...MODES, ...PARTY_MODES } as Record<string, { limits?: number[] }>;
      const choices = KILL_LIMIT_MODES.includes(c.mode) ? MATCH.killLimits : limits[c.mode]?.limits ?? [];
      segmented(div('menu-control', kl), choices.map((k) => [String(k), String(k)] as [string, string]), String(modeLimit(c)), (v) => {
        if (KILL_LIMIT_MODES.includes(c.mode)) c.killLimit = Number(v);
        else c.limits = { ...c.limits, [c.mode]: Number(v) };
      });
    }

    const row = div('menu-buttons row', p);
    button(row, 'Back', () => this.show('main'));
    button(row, '🎲 Random', () => {
      this.randomize();
      this.show('setup');
      this.root.querySelector('.menu-panel')?.classList.add('rolled');
    });
    button(row, 'Start match', () => {
      this.saveConfig();
      this.actions.startMatch({ ...c });
    }, 'primary start');
  }

  /** The Random button: a random mode, map, time of day and weather (difficulty and bots stay yours). */
  private randomize(): void {
    const c = this.config;
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)];
    // Not the Daily Challenge (it picks its own setup).
    const mode = pick(MODE_LIST.filter((m) => m.id !== 'daily' && m.id !== c.mode));
    c.mode = mode.id;
    this.modeGroup = mode.group;
    c.map = pick(MAPS.filter((m) => m.id !== 'test-room' && m.id !== c.map)).id;
    c.night = Math.random() < 0.35;
    // Clear weather a bit more often than the others.
    c.weather = pick(['clear', 'clear', 'rain', 'snow', 'fog'] as const);
    audio.play('ui_click');
  }

  private buildPause(p: HTMLElement): void {
    head(p, 'Match on hold', 'Paused');
    if (this.pauseHint) div('menu-note hint', p).textContent = this.pauseHint;
    const nav = div('main-nav pause-nav', p);
    const item = (label: string, hint: string, onClick: () => void, featured = false) => {
      const b = button(nav, '', onClick, `nav-item ${featured ? 'featured' : ''}`);
      b.innerHTML = `<span class="nav-label">${label}</span><span class="nav-hint">${hint}</span>`;
    };
    item('Resume', 'Back to the fight', () => this.actions.resume(), true);
    item('Restart', 'Same settings, fresh start', () => this.actions.restart());
    // (Photo mode flies the camera with the keyboard and mouse.)
    if (!IS_TOUCH) item('Photo mode', 'Freeze the action and fly the camera around', () => this.actions.photo());
    item('Settings', IS_TOUCH ? 'Look speed, graphics, HUD size, sound' : 'Mouse, aim key, graphics, HUD size, sound', () => this.openSettings('pause'));
    item('Quit', 'Back to the main menu', () => this.actions.quitToMenu());
  }

  private openSettings(from: Screen): void {
    this.settingsReturn = from;
    this.show('settings');
  }

  private buildSettings(p: HTMLElement): void {
    head(p, 'Make it yours', 'Settings');
    const s = settings.get();

    div('section-title', p).textContent = 'Controls';
    if (IS_TOUCH) slider(field(p, 'Look speed', 'How fast dragging on the screen turns you'), 0.2, 3, 0.05, s.touchSensitivity ?? 1, (v) => v.toFixed(2), (v) => settings.set({ touchSensitivity: v }));
    else slider(field(p, 'Mouse sensitivity'), 0.1, 3, 0.05, s.mouseSensitivity, (v) => v.toFixed(2), (v) => settings.set({ mouseSensitivity: v }));
    slider(field(p, 'Field of view', 'How wide you see'), 60, 110, 1, s.fov, (v) => `${v}°`, (v) => settings.set({ fov: v }));
    if (!IS_TOUCH) segmented(field(p, 'Aim / scope', 'Hold to aim down sights'), [['both', 'Both'], ['mouse', 'Right mouse'], ['q', 'Q key']], s.aimKey, (v) =>
      settings.set({ aimKey: v as 'both' | 'mouse' | 'q' }),
    );

    div('section-title', p).textContent = 'Display';
    segmented(field(p, 'Graphics', 'Lower if the game feels choppy (Low is the fastest)'), [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']], s.quality, (v) =>
      settings.set({ quality: v as 'low' | 'medium' | 'high' }),
    );
    segmented(field(p, 'Frame rate', 'Auto keeps it even if your screen is faster than the game can keep up with'), [['auto', 'Auto'], ['max', 'Max'], ['60', '60'], ['30', '30']], s.frameRate ?? 'auto', (v) =>
      settings.set({ frameRate: v as 'auto' | 'max' | '60' | '30' }),
    );
    slider(field(p, 'HUD size', 'Shrinks health, ammo, minimap…'), 0.6, 1, 0.05, s.hudScale ?? 1, (v) => `${Math.round(v * 100)}%`, (v) => settings.set({ hudScale: v }));
    segmented(field(p, 'Screen shake'), [['on', 'On'], ['off', 'Off']], s.screenShake ? 'on' : 'off', (v) =>
      settings.set({ screenShake: v === 'on' }),
    );

    div('section-title', p).textContent = 'Sound';
    slider(field(p, 'Volume'), 0, 1, 0.05, s.masterVolume, (v) => `${Math.round(v * 100)}%`, (v) => settings.set({ masterVolume: v }), () =>
      audio.play('pickup'),
    );
    slider(field(p, 'Music', 'Menu theme and match music'), 0, 1, 0.05, s.musicVolume, (v) => (v === 0 ? 'Off' : `${Math.round(v * 100)}%`), (v) => settings.set({ musicVolume: v }));
    segmented(field(p, 'Music style'), [['synth', 'Synth'], ['cinematic', 'Cinematic']], s.musicStyle ?? 'synth', (v) =>
      settings.set({ musicStyle: v as 'synth' | 'cinematic' }),
    );
    segmented(field(p, 'Music in matches', 'Off: only the game’s sounds while you play'), [['off', 'Off'], ['on', 'On']], s.matchMusic ? 'on' : 'off', (v) =>
      settings.set({ matchMusic: v === 'on' }),
    );

    div('menu-note', p).textContent = 'Changes are saved automatically. Some graphics changes take full effect from the next match, and edge smoothing (off on Low) changes the next time you open the game.';
    const row = div('menu-buttons row', p);
    button(row, 'Back', () => this.show(this.settingsReturn ?? 'main'), 'primary');
  }

  private buildEnd(p: HTMLElement): void {
    const r = this.lastResult;
    if (!r) return;
    const rep = r.report;
    p.classList.add('end');
    const h = head(p, rep ? `Match over · ${rep.mode} · ${rep.map}` : 'Match over', r.result.title);
    h.classList.add(r.result.win ? 'win' : 'lose');
    div('menu-sub', p).textContent = r.result.subtitle;
    if (r.result.stats.length) {
      const stats = div('end-stats', p);
      for (const line of r.result.stats) div('end-stat', stats).textContent = line;
    }
    if (rep) this.stopReport = matchReport(p, rep);
    // The full scoreboard, folded away under the report.
    const box = document.createElement('details');
    box.className = 'end-board';
    box.open = !rep;
    box.innerHTML = '<summary>Scoreboard</summary>';
    p.appendChild(box);
    const table = div('end-table', box);
    table.innerHTML = scoreTableHtml(r.rows, '', r.extra);
    const row = div('menu-buttons row', p);
    button(row, 'Main menu', () => this.actions.quitToMenu());
    button(row, 'Play again', () => this.actions.restart(), 'primary');
  }
}

/** Small line icons for the menus. */
const ICONS = {
  scope: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><path d="M12 2v6M12 16v6M2 12h6M16 12h6"/></svg>',
  shells: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="4" y="6" width="5" height="14" rx="1"/><rect x="15" y="6" width="5" height="14" rx="1"/><path d="M4 10h5M15 10h5"/></svg>',
  sword: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M20 4L9 15M6 12l6 6M4 20l3-3"/></svg>',
  calendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/><path d="M12 13v4M10 15h4"/></svg>',
  titan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M6 21v-6l-2-3 3-7h10l3 7-2 3v6"/><path d="M9 9h2M13 9h2"/></svg>',
  fort: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 21V9h3v3h3V9h6v3h3V9h3v12z"/><path d="M10 21v-5h4v5"/></svg>',
  stopwatch: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="14" r="7"/><path d="M12 14l3-3M10 3h4M12 3v4"/></svg>',
  team: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="8" cy="8" r="3"/><circle cx="16" cy="8" r="3"/><path d="M2 20c0-4 3-6 6-6s6 2 6 6M12 20c0-4 2-6 4-6 3 0 6 2 6 6"/></svg>',
  crown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 18h18l-2-11-5 5-2-7-2 7-5-5z"/></svg>',
  hill: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M2 20l7-10 4 5 3-3 6 8z"/><path d="M9 10V3l4 2-4 2"/></svg>',
  flag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"><path d="M5 22V3"/><path d="M5 4h13l-3 4 3 4H5"/></svg>',
  zones: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="5" cy="17" r="3"/><circle cx="12" cy="7" r="3"/><circle cx="19" cy="17" r="3"/></svg>',
  circle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="3 2.5"><circle cx="12" cy="12" r="9"/><circle cx="14" cy="11" r="4" stroke-dasharray="none"/></svg>',
  crosshair: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 1v5M12 18v5M1 12h5M18 12h5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/></svg>',
  waves: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M2 8c3-3 5 3 8 0s5 3 8 0 3-1 4 0"/><path d="M2 13c3-3 5 3 8 0s5 3 8 0 3-1 4 0"/><path d="M2 18c3-3 5 3 8 0s5 3 8 0 3-1 4 0"/></svg>',
  map: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z"/><path d="M9 3v15M15 6v15"/></svg>',
  health: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M9 2h6v7h7v6h-7v7H9v-7H2V9h7z"/></svg>',
  ear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 9a6 6 0 1 1 12 0c0 4-4 5-4 9a3 3 0 0 1-6 0"/><path d="M10 9a2 2 0 1 1 4 0"/></svg>',
  ladder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M7 3v18M17 3v18M7 7h10M7 12h10M7 17h10"/></svg>',
  tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="5" y="7" width="12" height="15" rx="3"/><circle cx="11" cy="11" r="1"/><path d="M11 7V3l6 2"/></svg>',
  bio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="2.5"/><circle cx="12" cy="6" r="3.5"/><circle cx="6.8" cy="15" r="3.5"/><circle cx="17.2" cy="15" r="3.5"/></svg>',
  bullet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M9 21V10c0-4 3-7 3-7s3 3 3 7v11z"/><path d="M9 16h6"/></svg>',
  jugg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 2l8 3v6c0 5-3.5 9-8 11-4.5-2-8-6-8-11V5z"/><path d="M9 11h6M12 8v6"/></svg>',
  skull: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3c-4.5 0-8 3-8 7.5 0 2.6 1.3 4.2 3 5.2V19h10v-3.3c1.7-1 3-2.6 3-5.2C20 6 16.5 3 12 3z"/><circle cx="9" cy="11" r="1.6"/><circle cx="15" cy="11" r="1.6"/><path d="M10 19v2M14 19v2"/></svg>',
  stairs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 20h5v-5h5v-5h5V5h3"/></svg>',
  bomb: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="10" cy="14" r="7"/><path d="M15 9l3-3M18 3v2M21 6h-2M20 4l-1 1"/></svg>',
  cart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 7h18l-2 9H5z"/><circle cx="8" cy="19" r="2"/><circle cx="16" cy="19" r="2"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 2l9 5v10l-9 5-9-5V7z"/><path d="M3 7l9 5 9-5M12 12v10"/></svg>',
  target: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/></svg>',
};

/** Panel header: a small gold label above a big title. */
function head(p: HTMLElement, eyebrow: string, title: string): HTMLDivElement {
  const h = div('panel-head', p);
  div('panel-eyebrow', h).textContent = eyebrow;
  div('panel-title', h).textContent = title;
  return h;
}

/** Big selectable cards with an icon, a name and a description. */
function choiceCards(
  parent: HTMLElement, options: [string, string, string, string][], value: string, onChange: (v: string) => void, size = '',
): void {
  const group = div(`choice-cards ${size}`, parent);
  for (const [v, name, info, icon] of options) {
    const b = document.createElement('button');
    b.className = `choice-card ${v === value ? 'active' : ''}`;
    b.innerHTML = `<span class="choice-icon">${icon}</span><span class="choice-text"><span class="choice-name">${name}</span><span class="choice-info">${info}</span></span>`;
    b.addEventListener('click', () => {
      audio.play('ui_click');
      group.querySelectorAll('.choice-card').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      onChange(v);
    });
    group.appendChild(b);
  }
}

// ---- Tiny DOM helpers --------------------------------------------------------

function div(className: string, parent: HTMLElement): HTMLDivElement {
  const d = document.createElement('div');
  d.className = className;
  parent.appendChild(d);
  return d;
}

function button(parent: HTMLElement, label: string, onClick: () => void, kind = ''): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = `menu-btn ${kind}`;
  b.textContent = label;
  b.addEventListener('click', () => {
    audio.unlock();
    audio.play('ui_click');
    onClick();
  });
  parent.appendChild(b);
  return b;
}

function field(parent: HTMLElement, label: string, hint = ''): HTMLDivElement {
  const row = div('menu-field', parent);
  const l = div('menu-label', row);
  l.textContent = label;
  if (hint) div('menu-hint', l).textContent = hint;
  return div('menu-control', row);
}

function segmented(parent: HTMLElement, options: [string, string][], value: string, onChange: (v: string) => void): void {
  const group = div('segmented', parent);
  for (const [v, label] of options) {
    const b = document.createElement('button');
    b.className = `seg ${v === value ? 'active' : ''}`;
    b.textContent = label;
    b.addEventListener('click', () => {
      audio.play('ui_click');
      group.querySelectorAll('.seg').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      onChange(v);
    });
    group.appendChild(b);
  }
}

function slider(
  parent: HTMLElement, min: number, max: number, step: number, value: number,
  format: (v: number) => string, onChange: (v: number) => void, onRelease?: () => void,
): void {
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  const out = div('slider-value', parent);
  out.textContent = format(value);
  input.addEventListener('input', () => {
    const v = Number(input.value);
    out.textContent = format(v);
    onChange(v);
  });
  if (onRelease) input.addEventListener('change', onRelease);
  parent.prepend(input);
}

/** The game logo: a crosshair emblem plus the name. */
function logo(size: 'big' | 'small'): HTMLElement {
  const el = document.createElement('div');
  el.className = `logo ${size}`;
  el.innerHTML = `
    <svg class="logo-mark" viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="34" fill="none" stroke="currentColor" stroke-width="5"/>
      <circle cx="50" cy="50" r="5" fill="currentColor"/>
      <path d="M50 2 V30 M50 70 V98 M2 50 H30 M70 50 H98" stroke="currentColor" stroke-width="5" stroke-linecap="round"/>
    </svg>
    <div class="logo-text"><span class="logo-top">Generic</span><span class="logo-main">FPS</span></div>`;
  return el;
}
