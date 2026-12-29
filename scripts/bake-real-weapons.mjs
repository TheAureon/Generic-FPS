/**
 * Turns the detailed, textured gun models in scripts/weapon-sources/real/
 * into game-ready models in src/assets/models/weapons/ (pistol, rifle,
 * shotgun, smg, sniper):
 *
 * - tilted so the sights are level, and placed so the right hand lands where
 *   the game expects it;
 * - the moving parts cut out into their own pieces ('mag', 'slide', 'pump',
 *   'bolt'), so reloads and the pump/bolt/slide actions animate;
 * - marker points added (muzzle, sight, ejection port, hand grips);
 * - materials renamed for camos ('metal:…', 'dark:…', 'wood:…'); camo
 *   patterns use the first set of UVs (wrapped evenly around the gun) and
 *   the model's own textures move to the second set;
 * - textures re-saved smaller (1024 px for the main color maps, 512 px for
 *   the bump maps, 256 px for the rest), so the game stays a reasonable
 *   download;
 * - about half the triangles dropped where it doesn't show, textures saved
 *   as WebP, and the shapes packed with meshopt compression (needs internet
 *   the first time, to fetch the glTF-Transform tool with npx).
 *
 * The settings for each gun are at the top of bake-real-weapons.page.js.
 * It runs in a headless browser (it needs to read the textures), so it needs
 * Playwright with Chromium: `npx playwright install chromium` once, then
 *
 *   node scripts/bake-real-weapons.mjs            (all ten)
 *   node scripts/bake-real-weapons.mjs rifle smg  (just these)
 *
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const SRC = path.join(here, 'weapon-sources', 'real');
const OUT = path.join(root, 'src', 'assets', 'models', 'weapons');
const THREE_DIR = path.join(root, 'node_modules', 'three');

async function playwright() {
  try {
    return await import('playwright');
  } catch {
    // A copy installed outside the project (e.g. globally).
    const require = createRequire(import.meta.url);
    for (const p of ['/opt/node22/lib/node_modules/playwright', 'playwright-core']) {
      try {
        return require(p);
      } catch {}
    }
    throw new Error('This script needs Playwright: run `npm i -D playwright && npx playwright install chromium`.');
  }
}

const { chromium } = await playwright();
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage();
page.on('console', (m) => console.log(`[page] ${m.text()}`));
page.on('pageerror', (e) => console.error(`[page error] ${e.message}`));
// Serve three.js, the page script and the source models from a made-up origin.
await page.route('http://bake.local/**', (route) => {
  const u = decodeURIComponent(new URL(route.request().url()).pathname);
  if (u === '/') {
    return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/addons/":"/three/examples/jsm/"}}</script>',
    });
  }
  if (u.startsWith('/three/')) return route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(THREE_DIR, u.slice(7))) });
  if (u === '/page.js') return route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(here, 'bake-real-weapons.page.js')) });
  if (u.startsWith('/file/')) return route.fulfill({ body: fs.readFileSync(path.join(SRC, path.basename(u))) });
  return route.fulfill({ status: 404, body: '' });
});
await page.goto('http://bake.local/');
const results = await page.evaluate(async (only) => (await import('/page.js')).default({ src: '', only }), process.argv.slice(2));
await browser.close();

fs.mkdirSync(OUT, { recursive: true });
for (const [id, r] of Object.entries(results)) {
  const file = path.join(OUT, `${id}.glb`);
  fs.writeFileSync(file, Buffer.from(r.base64, 'base64'));
  // Make the file small: drop about half the triangles where you can't see the
  // difference (within half a millimeter), save the textures as WebP, then pack
  // the shapes tightly (meshopt compression; the game unpacks it when loading).
  const tool = (...args) => execFileSync('npx', ['-y', '@gltf-transform/cli@4', ...args], { stdio: 'ignore' });
  tool('simplify', file, file, '--ratio', '0.5', '--error', '0.0005');
  tool('webp', file, file, '--quality', '82');
  tool('meshopt', file, file);
  console.log(`${r.info} → ${fs.statSync(file).size} bytes packed`);
}
