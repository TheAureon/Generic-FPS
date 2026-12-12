import { CONFIG } from '../config';
import { settings } from './Settings';

/**
 * Game feel ("juice") shared by everything that confirms a hit or a kill:
 *
 * - Hit-stop: for a split second after a kill the world runs in slow motion
 *   (your aim and the HUD don't), so every kill lands with weight.
 * - Kill combo: kills in quick succession raise the pitch of the kill sound,
 *   so a multikill sounds like it's climbing.
 *
 * Tune it all in CONFIG.juice.
 */
let combo = 0;
let comboAt = -1e9;
let stop = 0;
let stopScale = 1;

export const juice = {
  /** Count a kill toward the combo; returns how many kills in a row (1 = first). */
  registerKill(now = performance.now() / 1000): number {
    combo = now - comboAt <= CONFIG.juice.comboWindow ? combo + 1 : 1;
    comboAt = now;
    return combo;
  },

  /** Kills in the current combo (0 once it has run out). */
  combo(now = performance.now() / 1000): number {
    return now - comboAt <= CONFIG.juice.comboWindow ? combo : 0;
  },

  /** Pitch for the kill sound: one step higher for each kill in the combo. */
  killPitch(): number {
    const steps = Math.min(CONFIG.juice.comboMaxSteps, Math.max(0, combo - 1));
    return 2 ** ((steps * CONFIG.juice.comboSemitones) / 12);
  },

  /** Seconds since your last kill. */
  sinceLastKill(now = performance.now() / 1000): number {
    return now - comboAt;
  },

  /** Freeze-frame the world for `seconds` (real time), running at `scale` speed.
   *  `force`: even with Screen shake off (the match-winning slow motion). */
  hitStop(seconds: number, scale = CONFIG.juice.hitStopScale, force = false): void {
    if ((!force && !settings.get().screenShake) || seconds <= 0) return;
    stopScale = stop > 0 ? Math.min(stopScale, scale) : scale;
    stop = Math.max(stop, seconds);
  },

  /** How fast the world should run this frame (1 = normal); counts the hit-stop down. */
  worldScale(dt: number): number {
    if (stop <= 0) {
      stopScale = 1;
      return 1;
    }
    stop -= dt;
    return stopScale;
  },

  reset(): void {
    combo = 0;
    comboAt = -1e9;
    stop = 0;
    stopScale = 1;
  },
};
