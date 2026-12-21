import type { Input } from '../core/Input';
import { settings } from '../core/Settings';
import { audio } from '../audio/AudioEngine';

/**
 * On-screen controls for phones and tablets (only built on touch screens,
 * see core/device.ts). They drive the same Input the keyboard and mouse do:
 *
 * - Left side of the screen: a floating stick (touch anywhere there and drag).
 *   Push it all the way forward to sprint.
 * - Right side: drag anywhere to look around.
 * - Fire (big button, right; a second one on the left). Drag while holding
 *   Fire to aim as you shoot.
 * - Aim (toggle), Jump, Crouch (tap; tap while sprinting to slide), Reload,
 *   Swap gun, and a row of gear: grenade, knife, flashbang, smoke, katana,
 *   flashlight.
 * - Mode buttons when the mode uses them: Use (F), Turret (Y), Squad (J),
 *   Killstreak (X).
 * - Top right: Scores (toggle) and Pause.
 */

/** How far (CSS pixels) the stick knob travels from its center. */
const STICK_RADIUS = 56;
/** Dragging to look: mouse-pixels per screen pixel at sensitivity 1. */
const LOOK_SCALE = 1.5;
/** Keep a tapped key down at least this long, so even a very quick tap registers. */
const MIN_HOLD_MS = 60;

type Role =
  | { kind: 'stick'; ox: number; oy: number }
  | { kind: 'look'; x: number; y: number }
  | { kind: 'button'; x: number; y: number; look: boolean; release: () => void };

export interface TouchContext {
  /** Mode id (e.g. 'horde', 'zombies'): which mode buttons to show. */
  mode: string;
  teams: boolean;
  killstreaks: boolean;
}

export class TouchControls {
  readonly root: HTMLDivElement;
  private stickBase: HTMLDivElement;
  private stickKnob: HTMLDivElement;
  private aimBtn!: HTMLButtonElement;
  private crouchBtn!: HTMLButtonElement;
  private scoresBtn!: HTMLButtonElement;
  private ctxButtons: Record<string, HTMLButtonElement> = {};
  private pointers = new Map<number, Role>();
  private visible = false;
  private crouchOn = false;
  private scoresOn = false;
  private sprinting = false;

  constructor(
    parent: HTMLElement,
    private input: Input,
    private onPause: () => void,
  ) {
    this.root = document.createElement('div');
    this.root.className = 'touch-ui';
    parent.appendChild(this.root);

    // Anywhere not on a button: the stick (left) or looking around (right).
    const pad = el('div', 'tc-pad', this.root);
    pad.addEventListener('pointerdown', (e) => this.padDown(e));

    this.stickBase = el('div', 'tc-stick', this.root);
    this.stickKnob = el('div', 'tc-knob', this.stickBase);

    // Top right: scores and pause.
    const top = el('div', 'tc-top', this.root);
    this.scoresBtn = this.button(top, 'tc-small', icons.scores, 'Scores', () => {
      this.scoresOn = !this.scoresOn;
      this.input.simulateKey('Tab', this.scoresOn);
      this.scoresBtn.classList.toggle('on', this.scoresOn);
    });
    this.button(top, 'tc-small', icons.pause, 'Pause', () => this.onPause());

    // Second fire button, left (for firing with the left thumb while aiming with the right).
    const left = el('div', 'tc-left', this.root);
    this.holdButton(left, 'tc-fire tc-fire-left', icons.fire, '', () => this.input.simulateMouse(0, true), () => this.input.simulateMouse(0, false), true);

    // Right-hand cluster around the big Fire button.
    const right = el('div', 'tc-right', this.root);
    this.holdButton(right, 'tc-fire tc-fire-main', icons.fire, '', () => this.input.simulateMouse(0, true), () => this.input.simulateMouse(0, false), true);
    this.aimBtn = this.button(right, 'tc-aim', icons.aim, 'Aim', () => this.setAim(!this.input.touchAim));
    this.holdKey(right, 'tc-jump', icons.jump, 'Jump', 'Space');
    this.button(right, 'tc-reload', icons.reload, 'Reload', () => this.tapKey('KeyR'));
    this.crouchBtn = this.button(right, 'tc-crouch', icons.crouch, 'Crouch', () => this.toggleCrouch());
    this.button(right, 'tc-swap', icons.swap, 'Swap', () => {
      this.input.simulateWheel(1);
      this.setAim(false);
    });

    // Gear row.
    const gear = el('div', 'tc-gear', this.root);
    this.button(gear, 'tc-small', icons.grenade, 'Frag', () => this.tapKey('KeyG'));
    this.button(gear, 'tc-small', icons.knife, 'Knife', () => this.tapKey('KeyT'));
    this.button(gear, 'tc-small', icons.flash, 'Flash', () => this.tapKey('KeyZ'));
    this.button(gear, 'tc-small', icons.smoke, 'Smoke', () => this.tapKey('KeyH'));
    this.holdKey(gear, 'tc-small', icons.katana, 'Katana', 'KeyV');
    this.button(gear, 'tc-small', icons.light, 'Light', () => this.tapKey('KeyL'));

    // Mode buttons (shown only in modes that use them).
    const ctx = el('div', 'tc-context', this.root);
    this.ctxButtons.use = this.holdKey(ctx, 'tc-mid', icons.use, 'Use', 'KeyF');
    this.ctxButtons.turret = this.button(ctx, 'tc-mid', icons.turret, 'Turret', () => this.tapKey('KeyY'));
    this.ctxButtons.squad = this.button(ctx, 'tc-mid', icons.squad, 'Squad', () => this.tapKey('KeyJ'));
    this.ctxButtons.streak = this.button(ctx, 'tc-mid', icons.streak, 'Streak', () => this.tapKey('KeyX'));

    // One set of move/up listeners for every finger.
    window.addEventListener('pointermove', (e) => this.move(e), { passive: false });
    window.addEventListener('pointerup', (e) => this.up(e));
    window.addEventListener('pointercancel', (e) => this.up(e));
    // Stop long-press menus, text selection and double-tap zoom on the controls.
    this.root.addEventListener('contextmenu', (e) => e.preventDefault());
    this.root.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
    this.root.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  }

  /** Which mode buttons to show for this match. */
  setContext(c: TouchContext): void {
    const show = (k: string, on: boolean) => this.ctxButtons[k].classList.toggle('hidden', !on);
    show('use', c.mode === 'horde' || c.mode === 'zombies');
    show('turret', c.mode === 'horde');
    show('squad', c.teams);
    show('streak', c.killstreaks);
  }

  setVisible(on: boolean): void {
    if (on === this.visible) return;
    this.visible = on;
    this.root.classList.toggle('show', on);
    if (!on) this.releaseAll();
  }

  /** Let go of everything (on pause, death screen, end of match). */
  releaseAll(): void {
    for (const [, r] of this.pointers) if (r.kind === 'button') r.release();
    this.pointers.clear();
    this.setStick(0, 0);
    this.stickBase.classList.remove('active');
    this.setAim(false);
    if (this.crouchOn) this.toggleCrouch();
    if (this.scoresOn) {
      this.scoresOn = false;
      this.input.simulateKey('Tab', false);
      this.scoresBtn.classList.remove('on');
    }
    this.input.simulateMouse(0, false);
  }

  // ---- Stick and look --------------------------------------------------------

  private padDown(e: PointerEvent): void {
    e.preventDefault();
    audio.unlock();
    const stickSide = e.clientX < window.innerWidth * 0.42;
    if (stickSide && ![...this.pointers.values()].some((r) => r.kind === 'stick')) {
      this.pointers.set(e.pointerId, { kind: 'stick', ox: e.clientX, oy: e.clientY });
      this.stickBase.style.left = `${e.clientX}px`;
      this.stickBase.style.top = `${e.clientY}px`;
      this.stickBase.classList.add('active');
      this.stickKnob.style.transform = '';
    } else {
      this.pointers.set(e.pointerId, { kind: 'look', x: e.clientX, y: e.clientY });
    }
  }

  private move(e: PointerEvent): void {
    const r = this.pointers.get(e.pointerId);
    if (!r) return;
    e.preventDefault();
    if (r.kind === 'stick') {
      let dx = e.clientX - r.ox, dy = e.clientY - r.oy;
      const d = Math.hypot(dx, dy);
      if (d > STICK_RADIUS) {
        dx *= STICK_RADIUS / d;
        dy *= STICK_RADIUS / d;
      }
      this.stickKnob.style.transform = `translate(${dx}px, ${dy}px)`;
      this.setStick(dx / STICK_RADIUS, -dy / STICK_RADIUS);
    } else if (r.kind === 'look' || (r.kind === 'button' && r.look)) {
      const k = LOOK_SCALE * (settings.get().touchSensitivity ?? 1);
      this.input.addLook((e.clientX - r.x) * k, (e.clientY - r.y) * k);
      r.x = e.clientX;
      r.y = e.clientY;
    }
  }

  private up(e: PointerEvent): void {
    const r = this.pointers.get(e.pointerId);
    if (!r) return;
    this.pointers.delete(e.pointerId);
    if (r.kind === 'stick') {
      this.setStick(0, 0);
      this.stickBase.classList.remove('active');
    } else if (r.kind === 'button') {
      r.release();
    }
  }

  /** Stick position; a small dead zone, and sprint when pushed right to the edge going forward. */
  private setStick(x: number, y: number): void {
    const mag = Math.hypot(x, y);
    if (mag < 0.12) x = y = 0;
    this.input.stick.x = x;
    this.input.stick.y = y;
    const sprint = mag > 0.92 && y > 0.75;
    if (sprint !== this.sprinting) {
      this.sprinting = sprint;
      this.input.simulateKey('ShiftLeft', sprint);
      this.stickBase.classList.toggle('sprint', sprint);
    }
  }

  // ---- Buttons ---------------------------------------------------------------

  private setAim(on: boolean): void {
    this.input.touchAim = on;
    this.aimBtn.classList.toggle('on', on);
  }

  /** Crouch toggles; tapped while sprinting it's a slide (and you stand up after). */
  private toggleCrouch(): void {
    if (this.sprinting && !this.crouchOn) {
      this.tapKey('KeyC', 250);
      return;
    }
    this.crouchOn = !this.crouchOn;
    this.input.simulateKey('KeyC', this.crouchOn);
    this.crouchBtn.classList.toggle('on', this.crouchOn);
  }

  private tapKey(code: string, ms = MIN_HOLD_MS): void {
    this.input.simulateKey(code, true);
    setTimeout(() => this.input.simulateKey(code, false), ms);
  }

  /** A button that does something when tapped. */
  private button(parent: HTMLElement, cls: string, icon: string, label: string, onTap: () => void): HTMLButtonElement {
    return this.holdButton(parent, cls, icon, label, onTap, () => {}, false);
  }

  /** A button that holds a key down while pressed. */
  private holdKey(parent: HTMLElement, cls: string, icon: string, label: string, code: string): HTMLButtonElement {
    return this.holdButton(parent, cls, icon, label, () => this.input.simulateKey(code, true), () => this.input.simulateKey(code, false), false);
  }

  private holdButton(parent: HTMLElement, cls: string, icon: string, label: string, onDown: () => void, onUp: () => void, look: boolean): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = `tc-btn ${cls}`;
    b.innerHTML = `${icon}${label ? `<span>${label}</span>` : ''}`;
    b.setAttribute('aria-label', label || 'Fire');
    parent.appendChild(b);
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      audio.unlock();
      const t = performance.now();
      onDown();
      b.classList.add('down');
      this.pointers.set(e.pointerId, {
        kind: 'button', x: e.clientX, y: e.clientY, look,
        release: () => {
          b.classList.remove('down');
          const left = MIN_HOLD_MS - (performance.now() - t);
          if (left > 0) setTimeout(onUp, left);
          else onUp();
        },
      });
    });
    return b;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent: HTMLElement): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  parent.appendChild(e);
  return e;
}

/** Small line icons (24×24, drawn with the current color). */
const svg = (d: string) => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const icons = {
  fire: svg('<circle cx="12" cy="12" r="7"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>'),
  aim: svg('<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 1v4M12 19v4M1 12h4M19 12h4"/>'),
  jump: svg('<path d="M12 20V5M6 11l6-6 6 6"/>'),
  crouch: svg('<path d="M12 4v15M6 13l6 6 6-6"/>'),
  reload: svg('<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v5h-5"/>'),
  swap: svg('<path d="M4 8h14l-4-4M20 16H6l4 4"/>'),
  grenade: svg('<circle cx="12" cy="14" r="6"/><path d="M10 8V6h4v2M14 6l3-3"/>'),
  knife: svg('<path d="M4 20 15 9l3-6 3 3-6 3L4 20z"/>'),
  flash: svg('<path d="M13 2 5 14h6l-1 8 8-12h-6l1-8z"/>'),
  smoke: svg('<path d="M6 17a4 4 0 0 1 0-8 5 5 0 0 1 9.5-1.5A4 4 0 1 1 18 17H6z"/>'),
  katana: svg('<path d="M3 21l3-3M5 16l3 3M7 17 20 4"/>'),
  light: svg('<path d="M9 2h6l-1 7h-4L9 2zM10 9v11h4V9"/>'),
  use: svg('<path d="M8 12V5a2 2 0 0 1 4 0v6M12 11V4a2 2 0 0 1 4 0v8M16 9a2 2 0 0 1 4 0v5a8 8 0 0 1-14 5l-3-4a2 2 0 0 1 3-2l2 2"/>'),
  turret: svg('<path d="M5 20h14M8 20l2-6h4l2 6M10 14V10h4v4M14 11h7"/>'),
  squad: svg('<circle cx="8" cy="8" r="3"/><circle cx="17" cy="9" r="2.5"/><path d="M2 20a6 6 0 0 1 12 0M14 20a4.5 4.5 0 0 1 8 0"/>'),
  streak: svg('<path d="M12 2l3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z"/>'),
  scores: svg('<path d="M4 6h16M4 12h16M4 18h16"/>'),
  pause: svg('<path d="M9 5v14M15 5v14"/>'),
};
