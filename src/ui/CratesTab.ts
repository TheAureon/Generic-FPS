import { CRATES } from '../config';
import { audio } from '../audio/AudioEngine';
import { crateItems, loadout, MASTERY_GUNS, RARITIES, RARITY_NAMES, type CrateItem, type Rarity } from '../core/Cosmetics';
import { progress } from '../core/Progress';
import { unlockLook } from './Career';

/**
 * Career → Crates: open the crates you've earned. A strip of items spins
 * past and slows down on what you won; then you can equip it straight away.
 * Below: everything crates can give, by rarity, and the odds.
 */

/** How many tiles the strip has, and which one it stops on. */
const STRIP = 44;
const WIN_AT = 38;
const SPIN_MS = 4800;

export function cratesTab(p: HTMLElement): void {
  const all = crateItems();

  // ---- The crate and the Open button ----
  const top = div('crate-top', p);
  const art = div('crate-art', top);
  art.innerHTML = CRATE_SVG;
  const info = div('crate-info', top);
  const count = div('crate-count', info);
  const setCount = () => {
    const n = progress.get().crates;
    count.innerHTML = `<b>${n}</b> crate${n === 1 ? '' : 's'} to open`;
    btn.disabled = n <= 0 || spinning;
    btn.textContent = n > 0 ? 'Open crate' : 'No crates';
    // Keep the tab's count in step.
    const tab = document.querySelector('.career-tab.active');
    if (tab) tab.textContent = n > 0 ? `Crates (${n})` : 'Crates';
  };
  div('career-note', info).textContent = `You get a crate for every level you gain and for every daily or weekly challenge you finish. Each one holds a random crate-only camo, calling card, glove color or crosshair color. If you already own everything of the rarity you roll, you get XP instead.`;
  const btn = document.createElement('button');
  btn.className = 'menu-btn primary crate-open';
  info.appendChild(btn);

  // ---- The spinning strip and the reveal ----
  const stage = div('crate-stage', p);
  const reveal = div('crate-reveal', p);
  let spinning = false;
  setCount();

  btn.addEventListener('click', () => {
    if (spinning) return;
    const result = progress.openCrate();
    if (!result) return;
    spinning = true;
    audio.play('ui_click');
    setCount();
    reveal.className = 'crate-reveal';
    reveal.innerHTML = '';
    art.classList.remove('shake');
    void art.offsetWidth;
    art.classList.add('shake');

    // A strip of random items (weighted like the real odds), with the prize at WIN_AT.
    const prize: Tile = result.item ?? { rarity: result.rarity, id: '', kind: 'Bonus', name: `+${result.xp.toLocaleString('en-US')} XP` };
    const tiles: Tile[] = [];
    for (let i = 0; i < STRIP; i++) tiles.push(i === WIN_AT ? prize : randomTile(all));
    stage.innerHTML = '<div class="crate-marker"></div>';
    const strip = div('crate-strip', stage);
    for (const t of tiles) strip.appendChild(tileEl(t));

    // Slide so the prize lands under the marker (a little off-center, like it could have gone either way).
    requestAnimationFrame(() => {
      const tile = strip.children[WIN_AT] as HTMLElement;
      const w = tile.offsetWidth + 10;
      const offset = WIN_AT * w + w / 2 - stage.clientWidth / 2 + (Math.random() - 0.5) * w * 0.6;
      strip.style.transition = `transform ${SPIN_MS}ms cubic-bezier(0.12, 0.8, 0.2, 1)`;
      strip.style.transform = `translateX(${-offset}px)`;
      // Ticks as tiles pass the marker (slowing down with the strip).
      let last = -1;
      const start = performance.now();
      const tick = () => {
        if (!stage.isConnected) return;
        const m = new DOMMatrixReadOnly(getComputedStyle(strip).transform);
        const idx = Math.floor((-m.m41 + stage.clientWidth / 2) / w);
        if (idx !== last) {
          last = idx;
          audio.play('tick', { volume: 0.35 });
        }
        if (performance.now() - start < SPIN_MS) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    setTimeout(() => {
      if (!stage.isConnected) return;
      spinning = false;
      (strip.children[WIN_AT] as HTMLElement).classList.add('won');
      audio.play(result.rarity === 'legendary' || result.rarity === 'epic' ? 'levelup' : 'medal');
      showReveal(reveal, prize);
      setCount();
      paintCollection();
    }, SPIN_MS + 150);
  });

  // ---- Collection ----
  div('section-title', p).textContent = 'Collection';
  const coll = div('crate-collection', p);
  const paintCollection = () => {
    const owned = progress.get().crateItems;
    const total = Object.values(CRATES.odds).reduce((a, b) => a + b, 0);
    coll.innerHTML = '';
    for (const r of RARITIES) {
      const items = all.filter((it) => it.rarity === r);
      const have = items.filter((it) => owned[it.id]).length;
      const head = div(`crate-rarity r-${r}`, coll);
      head.innerHTML = `<span class="cr-name">${RARITY_NAMES[r]}</span><span class="cr-odds">${Math.round((100 * CRATES.odds[r]) / total)}% chance</span><span class="cr-have">${have} / ${items.length}</span>`;
      const grid = div('crate-grid', coll);
      for (const it of items) {
        const el = tileEl(it, !owned[it.id]);
        grid.appendChild(el);
      }
    }
  };
  paintCollection();
}

type Tile = Pick<CrateItem, 'rarity' | 'id' | 'kind' | 'name'>;

/** A random strip tile, as likely as the real odds. */
function randomTile(all: CrateItem[]): Tile {
  const total = Object.values(CRATES.odds).reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  let rarity: Rarity = 'common';
  for (const k of RARITIES) {
    r -= CRATES.odds[k];
    if (r < 0) {
      rarity = k;
      break;
    }
  }
  const pool = all.filter((it) => it.rarity === rarity);
  return pool[Math.floor(Math.random() * pool.length)];
}

function tileEl(t: Tile, locked = false): HTMLElement {
  const el = document.createElement('div');
  el.className = `crate-tile r-${t.rarity}${locked ? ' locked' : ''}`;
  const face = t.id ? `background:${unlockLook(t.id)};background-size:cover` : '';
  el.innerHTML = `<div class="ct-face${t.id ? '' : ' xp'}" style="${face}">${t.id ? '' : 'XP'}${t.id.startsWith('color:') ? '<span class="ct-cross"></span>' : ''}</div>
    <div class="ct-kind">${t.kind.replace(' (every gun)', '').replace('Crosshair color', 'Crosshair')}</div><div class="ct-name">${locked ? '???' : t.name}</div>`;
  return el;
}

function showReveal(box: HTMLElement, t: Tile): void {
  box.className = `crate-reveal in r-${t.rarity}`;
  box.innerHTML = `<div class="cv-rarity">${RARITY_NAMES[t.rarity]}</div><div class="cv-name">${t.name}</div><div class="cv-kind">${t.id ? t.kind : 'You already own every item of this rarity, so you get XP instead.'}</div>`;
  if (!t.id) return;
  const b = document.createElement('button');
  b.className = 'menu-btn';
  b.textContent = 'Equip';
  b.addEventListener('click', () => {
    audio.play('ui_click');
    equip(t.id);
    b.textContent = 'Equipped';
    b.disabled = true;
  });
  box.appendChild(b);
}

/** Put a crate item on (a camo goes on every gun). */
function equip(id: string): void {
  const [kind, a, b] = id.split(':');
  if (kind === 'camo') loadout.set({ camo: Object.fromEntries(MASTERY_GUNS.map((g) => [g, b])) });
  else if (kind === 'gloves') loadout.set({ gloves: a });
  else if (kind === 'color') loadout.set({ crosshairColor: a });
  else if (kind === 'card') loadout.set({ card: a });
}

function div(className: string, parent: HTMLElement): HTMLDivElement {
  const d = document.createElement('div');
  d.className = className;
  parent.appendChild(d);
  return d;
}

const CRATE_SVG = `<svg viewBox="0 0 120 100" aria-hidden="true">
  <defs><linearGradient id="crg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3a414c"/><stop offset="1" stop-color="#1c2027"/></linearGradient></defs>
  <rect x="12" y="38" width="96" height="54" rx="4" fill="url(#crg)" stroke="#0e1014" stroke-width="3"/>
  <rect x="8" y="24" width="104" height="20" rx="4" fill="#2c323b" stroke="#0e1014" stroke-width="3"/>
  <rect x="12" y="56" width="96" height="6" fill="#ffc23a"/><rect x="12" y="74" width="96" height="6" fill="#ffc23a"/>
  <rect x="52" y="34" width="16" height="16" rx="2" fill="#14171b"/><circle cx="60" cy="42" r="4" fill="#ffc23a"/>
  <path d="M60 4l3.5 7 7.7 1.1-5.6 5.4 1.3 7.6L60 21.5l-6.9 3.6 1.3-7.6-5.6-5.4 7.7-1.1z" fill="#ffc23a"/>
</svg>`;
