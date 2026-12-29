/**
 * The browser half of scripts/bake-real-weapons.mjs (it runs in a page so it
 * can read and re-save the guns' textures). See that file.
 *
 * Positions below are in meters. For guns with `length`, they're in the
 * "fitted" model: turned so the barrel points down -Z with +Y up, scaled to
 * that length, centered left-right, with its lowest point at y = 0 and its
 * back end at z = 0 (so the muzzle is near z = -length). For the others, in
 * the source model's own coordinates (those already point down -Z, +Y up).
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

const v = (x, y, z) => new THREE.Vector3(x, y, z);
/** A box test on a piece's center: [min corner, max corner]. */
const inBox = (min, max) => (c) => c.x >= min[0] && c.x <= max[0] && c.y >= min[1] && c.y <= max[1] && c.z >= min[2] && c.z <= max[2];

/**
 * Per gun:
 * - mats: source material → camo role ('metal', 'dark', 'wood' take camos;
 *   'trim' doesn't; 'glass' is see-through; 'dot' glows)
 * - parts: moving part → which pieces belong to it (by material, or by where
 *   the piece's center is), plus its pivot
 * - extra: boxes added, as [part, role, center, size, tilt° around X]
 * - rear / front: two points on the line you aim along; the gun is tilted
 *   so they are level
 * - eye: how far behind `rear` your eye is when aiming (default 0.2 m)
 * - markers: muzzle, eject, and where the hands go
 * - hand: where the right hand ends up in the game (as with the old guns)
 * - scale: size (1 = the model's real size); tint: darkens the color
 * - turn / roll: degrees around the up axis / the barrel, to point the model
 *   the right way; length: its length in meters (see above)
 * - remove: pieces to leave out (a box test on their centers)
 * Parts can also be picked by mesh name (`mesh`).
 */
const GUNS = {
  pistol: {
    mats: { service_pistol: 'metal' },
    // A little bigger than life, like the other guns in your hands, and a
    // touch darker (the bare steel is very bright under the game's lights).
    scale: 1.3,
    tint: 0.5,
    parts: {
      // The slide, with both sights and the safety lever on it.
      slide: { pick: inBox([-0.02, 0.055, -0.18], [0.02, 0.09, 0.015]) },
      mag: { pivot: v(0, -0.047, 0.004) },
    },
    // The grip is solid, so a magazine is added: a body hidden in the grip
    // and the base plate showing under it.
    extra: [
      ['mag', 'dark', v(0, -0.016, 0.0), v(0.017, 0.06, 0.03), -15],
      ['mag', 'dark', v(0, -0.046, 0.005), v(0.021, 0.005, 0.034), -15],
    ],
    rear: v(0, 0.0805, -0.005),
    front: v(0, 0.0835, -0.166),
    eye: 0.24,
    markers: {
      muzzle: v(0, 0.065, -0.176),
      eject: v(0.012, 0.072, -0.03),
      grip_right: v(0, 0.0, 0.004),
      grip_left: v(0.018, -0.018, 0.0),
      grip_reload: v(0, -0.05, 0.006),
      grip_slide: v(0.016, 0.066, 0.02),
    },
    hand: v(0, -0.055, 0.05),
  },
  rifle: {
    mats: { Material: 'metal' },
    parts: { mag: { pick: inBox([-0.03, -0.05, -0.16], [0.03, 0.02, -0.09]), pivot: v(0, 0.07, -0.1) } },
    rear: v(0, 0.1445, -0.152),
    front: v(0, 0.1465, -0.513),
    eye: 0.4,
    markers: {
      muzzle: v(0, 0.1025, -0.562),
      eject: v(0.016, 0.115, -0.09),
      grip_right: v(0, 0.02, 0.055),
      grip_left: v(0, 0.08, -0.26),
      grip_reload: v(0, -0.07, -0.18),
    },
    hand: v(0, -0.08, 0.1),
  },
  shotgun: {
    mats: { Mossberg500: 'metal', MagazineTube: 'metal', Stock: 'dark', Forend: 'dark' },
    parts: { pump: { mat: 'Forend' } },
    // No rear sight: you look over the back of the receiver at the bead.
    rear: v(0, 0.134, 0.02),
    front: v(0, 0.131, -0.61),
    eye: 0.26,
    markers: {
      muzzle: v(0, 0.101, -0.642),
      eject: v(0.018, 0.105, -0.09),
      grip_right: v(0, 0.03, 0.075),
      grip_left: v(0, 0.069, -0.38),
      grip_reload: v(0, 0.05, -0.08),
    },
    hand: v(0, -0.08, 0.1),
  },
  smg: {
    mats: { Vector: 'dark', Magazine: 'dark', Grip: 'dark', Holosight: 'trim', Glass: 'glass', Dot: 'dot' },
    parts: { mag: { mat: 'Magazine', pivot: v(0, 0.09, -0.18) } },
    // Aim through the middle of the holographic sight, at its red dot.
    rear: v(0, 0.225, -0.08),
    front: v(0, 0.225, -0.135),
    eye: 0.22,
    markers: {
      muzzle: v(0, 0.1035, -0.444),
      eject: v(0.03, 0.12, -0.1),
      grip_right: v(0, 0.0, 0.025),
      grip_left: v(0, 0.01, -0.34),
      grip_reload: v(0, -0.19, -0.18),
    },
    hand: v(0, -0.075, 0.075),
  },
  sniper: {
    mats: { bolt_action_rifle_7_62: 'metal', bolt_action_rifle_7_62_accesories: 'trim', bolt_action_rifle_7_62_accesories_glass: 'trim' },
    parts: {
      mag: { pick: inBox([-0.03, 0.02, -0.12], [0.03, 0.05, -0.07]), pivot: v(0, 0.05, -0.095) },
      // The bolt turns around the bore and slides back.
      bolt: { pick: inBox([0.008, 0.075, -0.095], [0.025, 0.095, -0.07]), pivot: v(0, 0.09, -0.08) },
    },
    // Through the middle of the scope's lenses.
    rear: v(0, 0.1345, -0.04),
    front: v(0, 0.1345, -0.14),
    markers: {
      muzzle: v(0, 0.1, -0.892),
      eject: v(0.02, 0.1, -0.07),
      grip_right: v(0, 0.02, 0.06),
      grip_left: v(0, 0.07, -0.35),
      grip_reload: v(0, 0.01, -0.095),
      grip_bolt: v(0.036, 0.075, -0.035),
    },
    hand: v(0, -0.085, 0.12),
  },
  revolver: {
    // The file lies on its side, barrel sideways.
    turn: -90,
    roll: 90,
    length: 0.36,
    tint: 0.55,
    mats: { M_Gun_01: 'metal' },
    parts: { mag: { pick: inBox([-0.0338, 0.0956, -0.18], [0.0338, 0.1462, -0.1237]), pivot: v(0, 0.1215, -0.153) } },
    // Just over the top strap, so the front sight shows at the end of the barrel.
    rear: v(0, 0.168, -0.0844),
    front: v(0, 0.168, -0.3431),
    eye: 0.34,
    markers: {
      muzzle: v(0, 0.135, -0.3623),
      eject: v(0.0225, 0.1215, -0.153),
      grip_right: v(0, 0.0506, -0.0338),
      grip_left: v(-0.0281, 0.0338, -0.0225),
      grip_reload: v(0, 0.1215, -0.153),
    },
    hand: v(0, -0.06, 0.065),
  },
  crossbow: {
    // A rigged model: frozen in its saved pose, with the bolt loaded.
    turn: 90,
    length: 0.8,
    mats: { DefaultMaterial: 'dark' },
    parts: { mag: { mesh: 'Object_7', pivot: v(0, 0.145, -0.45) } },
    // Through the scope.
    rear: v(0, 0.191, -0.19),
    front: v(0, 0.191, -0.36),
    eye: 0.22,
    markers: {
      muzzle: v(0, 0.145, -0.76),
      eject: v(0.02, 0.135, -0.3),
      grip_right: v(0, 0.065, -0.28),
      grip_left: v(0, 0.075, -0.5),
      grip_reload: v(0, 0.145, -0.45),
    },
    hand: v(0, -0.085, 0.115),
  },
  minigun: {
    turn: 90,
    length: 0.85,
    mats: { initialShadingGroup: 'dark' },
    parts: {
      // The six barrels and their clamps spin around the middle.
      spin: { pick: inBox([-0.06, 0.02, -0.9], [0.06, 0.14, -0.45]), pivot: v(0, 0.081, -0.55) },
      // The box on its left side comes off to reload.
      mag: { pick: inBox([-0.09, 0.0, -0.25], [-0.05, 0.05, -0.17]), pivot: v(-0.072, 0.025, -0.207) },
    },
    // Just over the top handle, so you look along the gun.
    rear: v(0, 0.205, -0.072),
    front: v(0, 0.205, -0.374),
    eye: 0.32,
    markers: {
      muzzle: v(0, 0.081, -0.85),
      eject: v(0.07, 0.06, -0.2),
      // The handle on top at the back, and the carry handle.
      grip_right: v(0, 0.165, -0.057),
      grip_left: v(-0.06, 0.03, -0.3),
      grip_reload: v(-0.072, 0.025, -0.207),
    },
    hand: v(0, 0.084, 0.14),
  },
  lmg: {
    turn: -90,
    length: 1.05,
    mats: { None: 'dark' },
    tint: 0.75,
    parts: {
      // The ammo box on the left, with the belt going in.
      mag: { pick: inBox([-0.135, 0.09, -0.41], [-0.012, 0.18, -0.31]), pivot: v(-0.078, 0.11, -0.36) },
      // The feed cover on top, hinged at its front edge.
      cover: { pick: inBox([-0.012, 0.19, -0.4], [0.012, 0.205, -0.09]), pivot: v(0, 0.205, -0.392) },
    },
    rear: v(0, 0.252, -0.425),
    front: v(0, 0.252, -0.921),
    eye: 0.3,
    markers: {
      muzzle: v(0, 0.172, -1.05),
      eject: v(0.025, 0.17, -0.3),
      grip_right: v(0, 0.07, -0.33),
      grip_left: v(0, 0.11, -0.6),
      grip_reload: v(-0.078, 0.11, -0.36),
      grip_cover: v(0, 0.21, -0.15),
    },
    hand: v(0, -0.085, 0.11),
  },
  rocket: {
    turn: -90,
    length: 1.2,
    mats: { Material__26: 'metal' },
    // The warhead sticking out the front is the "magazine": a new one goes in to reload.
    parts: { mag: { pick: inBox([-0.04, 0.13, -1.25], [0.04, 0.17, -0.86]), pivot: v(0, 0.152, -0.75) } },
    rear: v(0, 0.233, -0.556),
    front: v(0, 0.234, -0.85),
    eye: 0.25,
    markers: {
      muzzle: v(0, 0.152, -1.15),
      eject: v(0.03, 0.15, -0.3),
      grip_right: v(0, 0.07, -0.7),
      grip_left: v(0, 0.11, -0.82),
      grip_reload: v(0, 0.152, -1.0),
    },
    hand: v(0, -0.07, 0.09),
  },
};

/** How big one camo tile is on the gun (meters). */
const UV_SIZE = 0.3;
/** Texture sizes: the main color maps stay sharp, bump maps smaller, the rest smaller still. */
const BIG = 1024;
const SMALL = 512;
const TINY = 256;

/** Splits a mesh (in gun coordinates) into its connected pieces: lists of triangle starts. */
function pieces(geo) {
  const pos = geo.attributes.position;
  const idx = geo.index.array;
  const key = new Map();
  const vid = new Int32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const k = `${pos.getX(i).toFixed(5)},${pos.getY(i).toFixed(5)},${pos.getZ(i).toFixed(5)}`;
    if (!key.has(k)) key.set(k, key.size);
    vid[i] = key.get(k);
  }
  const par = [...Array(key.size).keys()];
  const find = (x) => {
    while (par[x] !== x) x = par[x] = par[par[x]];
    return x;
  };
  for (let t = 0; t < idx.length; t += 3) {
    const a = find(vid[idx[t]]);
    par[find(vid[idx[t + 1]])] = a;
    par[find(vid[idx[t + 2]])] = a;
  }
  const groups = new Map();
  for (let t = 0; t < idx.length; t += 3) {
    const r = find(vid[idx[t]]);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(t);
  }
  return [...groups.values()].map((tris) => {
    const box = new THREE.Box3();
    const p = new THREE.Vector3();
    for (const t of tris) for (let j = 0; j < 3; j++) box.expandByPoint(p.fromBufferAttribute(pos, idx[t + j]));
    return { tris, center: box.getCenter(new THREE.Vector3()) };
  });
}

/** A new geometry holding only some triangles of `geo`. */
function subset(geo, tris) {
  const idx = geo.index.array;
  const out = new geo.index.array.constructor(tris.length * 3);
  tris.forEach((t, i) => out.set([idx[t], idx[t + 1], idx[t + 2]], i * 3));
  const g = geo.clone();
  g.setIndex(new THREE.BufferAttribute(out, 1));
  // Drop the unused points.
  return mergeVertices(g.toNonIndexed(), 1e-6);
}

/** Box-projected UVs (so camo patterns wrap the gun evenly); the model's own UVs move to the second set. */
function camoUVs(geo) {
  const pos = geo.attributes.position;
  const nor = geo.attributes.normal;
  if (geo.attributes.uv) geo.setAttribute('uv1', geo.attributes.uv);
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    const ax = Math.abs(nor.getX(i));
    const ay = Math.abs(nor.getY(i));
    const az = Math.abs(nor.getZ(i));
    const x = pos.getX(i) / UV_SIZE;
    const y = pos.getY(i) / UV_SIZE;
    const z = pos.getZ(i) / UV_SIZE;
    const [a, b] = ax >= ay && ax >= az ? [z, y] : ay >= az ? [x, z] : [x, y];
    uv[i * 2] = a;
    uv[i * 2 + 1] = b;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}

/** A copy of a texture's picture, at most `size` across, saved as JPEG (or PNG if it has see-through parts). */
function shrink(tex, size, alpha) {
  const img = tex.image;
  const s = Math.min(1, size / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(img.width * s));
  c.height = Math.max(1, Math.round(img.height * s));
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  const t = tex.clone();
  t.image = c;
  t.channel = 1;
  t.userData = { mimeType: alpha ? 'image/png' : 'image/jpeg' };
  t.needsUpdate = true;
  return t;
}

const loader = new GLTFLoader();
loader.setMeshoptDecoder(MeshoptDecoder);

/**
 * A mesh's shape as plain numbers, in model coordinates: packed (quantized)
 * attributes unpacked, and a rigged mesh frozen in the pose it was saved in.
 */
function plainGeometry(o) {
  const geo = new THREE.BufferGeometry();
  for (const [name, at] of Object.entries(o.geometry.attributes)) {
    const f = new Float32Array(at.count * at.itemSize);
    for (let i = 0; i < at.count; i++) for (let c = 0; c < at.itemSize; c++) f[i * at.itemSize + c] = at.getComponent(i, c);
    geo.setAttribute(name, new THREE.BufferAttribute(f, at.itemSize));
  }
  geo.setIndex(o.geometry.index ? [...o.geometry.index.array] : [...Array(geo.attributes.position.count).keys()]);
  if (o.isSkinnedMesh) {
    // Pose every point with its bones (applyBoneTransform reads the skin weights from the mesh's own geometry).
    const pos = geo.attributes.position;
    const p = new THREE.Vector3();
    for (let i = 0; i < pos.count; i++) {
      o.applyBoneTransform(i, p.fromBufferAttribute(pos, i));
      pos.setXYZ(i, p.x, p.y, p.z);
    }
    geo.deleteAttribute('skinIndex');
    geo.deleteAttribute('skinWeight');
    geo.computeVertexNormals();
  }
  if (!geo.attributes.normal) geo.computeVertexNormals();
  return geo.applyMatrix4(o.matrixWorld);
}

async function bake(id, cfg) {
  const gltf = await loader.loadAsync(`/file${self.SRC}/${id}.glb`);
  gltf.scene.updateMatrixWorld(true);
  const meshes = [];
  gltf.scene.traverse((o) => {
    if (o.isMesh) meshes.push({ o, geo: plainGeometry(o) });
  });
  if (cfg.length) {
    // Into the fitted model (see the top of this file).
    const fit = new THREE.Matrix4().makeRotationZ(THREE.MathUtils.degToRad(cfg.roll ?? 0)).multiply(new THREE.Matrix4().makeRotationY(THREE.MathUtils.degToRad(cfg.turn ?? 0)));
    const box = new THREE.Box3();
    for (const m of meshes) box.union(new THREE.Box3().setFromBufferAttribute(m.geo.applyMatrix4(fit).attributes.position));
    const s = cfg.length / (box.max.z - box.min.z);
    const place = new THREE.Matrix4().makeTranslation(-((box.min.x + box.max.x) / 2) * s, -box.min.y * s, -box.max.z * s).multiply(new THREE.Matrix4().makeScale(s, s, s));
    for (const m of meshes) m.geo.applyMatrix4(place);
  }

  // Tilt so the sights are level, then move so the right hand lands on cfg.hand.
  const pitch = Math.atan2(cfg.rear.y - cfg.front.y, cfg.rear.z - cfg.front.z);
  const k = cfg.scale ?? 1;
  const xf = new THREE.Matrix4().makeRotationX(pitch).multiply(new THREE.Matrix4().makeScale(k, k, k));
  const hand = cfg.markers.grip_right.clone().applyMatrix4(xf);
  xf.premultiply(new THREE.Matrix4().makeTranslation(cfg.hand.x - hand.x, cfg.hand.y - hand.y, cfg.hand.z - hand.z));

  // Materials, renamed for their camo role, with their textures re-saved smaller.
  const mats = new Map();
  const material = (src) => {
    if (mats.has(src)) return mats.get(src);
    const role = cfg.mats[src.name] ?? 'trim';
    const m = new THREE.MeshStandardMaterial({ name: `${role}:${src.name}` });
    m.color.copy(src.color).multiplyScalar(cfg.tint ?? 1);
    m.roughness = src.roughness;
    m.metalness = src.metalness;
    const main = role !== 'trim' && role !== 'glass' && role !== 'dot';
    if (src.map) m.map = shrink(src.map, main ? BIG : TINY, role === 'glass' || role === 'dot');
    if (src.normalMap) {
      m.normalMap = shrink(src.normalMap, SMALL);
      m.normalScale.copy(src.normalScale);
    }
    if (src.roughnessMap) {
      // Roughness and metalness share one picture in the file.
      m.roughnessMap = shrink(src.roughnessMap, TINY);
      if (src.metalnessMap) m.metalnessMap = src.metalnessMap === src.roughnessMap ? m.roughnessMap : shrink(src.metalnessMap, TINY);
    }
    if (src.aoMap) m.aoMap = shrink(src.aoMap, TINY);
    if (src.emissiveMap) {
      m.emissiveMap = shrink(src.emissiveMap, TINY);
      m.emissive.copy(src.emissive);
    }
    if (role === 'glass') {
      m.transparent = true;
      m.opacity = 0.22;
      m.depthWrite = false;
      m.color.set(0x9fc4d8);
      m.roughness = 0.05;
      m.metalness = 0;
    }
    if (role === 'dot') {
      m.transparent = true;
      m.emissive.set(0xffffff);
      m.emissiveMap = m.map;
      m.depthWrite = false;
    }
    mats.set(src, m);
    return m;
  };

  // Sort every piece into its part ('body' unless a part claims it).
  const buckets = new Map(); // part -> material -> geometries
  const add = (part, mat, geo) => {
    if (!buckets.has(part)) buckets.set(part, new Map());
    const b = buckets.get(part);
    if (!b.has(mat)) b.set(mat, []);
    b.get(mat).push(geo);
  };
  for (const { o, geo } of meshes) {
    const mat = material(o.material);
    const byPart = new Map();
    for (const piece of pieces(geo)) {
      if (cfg.remove?.(piece.center)) continue;
      let part = 'body';
      for (const [name, p] of Object.entries(cfg.parts ?? {})) {
        if ((p.mat && p.mat === o.material.name) || (p.mesh && p.mesh === o.name) || (p.pick && p.pick(piece.center))) part = name;
      }
      if (!byPart.has(part)) byPart.set(part, []);
      byPart.get(part).push(...piece.tris);
    }
    for (const [part, tris] of byPart) add(part, mat, subset(geo, tris).applyMatrix4(xf));
  }
  const plain = new Map();
  for (const [part, role, center, size, tilt] of cfg.extra ?? []) {
    if (!plain.has(role)) plain.set(role, new THREE.MeshStandardMaterial({ name: `${role}:added`, color: 0x2a2b2e, roughness: 0.55, metalness: 0.3 }));
    const geo = new THREE.BoxGeometry(size.x, size.y, size.z);
    geo.deleteAttribute('uv');
    geo.rotateX(THREE.MathUtils.degToRad(tilt));
    geo.translate(center.x, center.y, center.z);
    add(part, plain.get(role), geo.applyMatrix4(xf));
  }

  const root = new THREE.Group();
  root.name = `gun_${id}`;
  const counts = {};
  for (const [part, b] of buckets) {
    let holder = root;
    if (part !== 'body') {
      holder = new THREE.Group();
      holder.name = part;
      let pivot;
      if (cfg.parts[part]?.pivot) pivot = cfg.parts[part].pivot.clone().applyMatrix4(xf);
      else {
        const box = new THREE.Box3();
        for (const geos of b.values()) for (const g of geos) box.union(new THREE.Box3().setFromBufferAttribute(g.attributes.position));
        pivot = box.getCenter(new THREE.Vector3());
      }
      holder.position.copy(pivot);
      root.add(holder);
    }
    for (const [mat, geos] of b) {
      for (const g of geos) for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(k)) g.deleteAttribute(k);
      const hasUV = geos.every((g) => g.attributes.uv);
      if (!hasUV) for (const g of geos) g.deleteAttribute('uv');
      const geo = mergeGeometries(geos);
      // Camo UVs in gun coordinates (so a moving part's camo lines up with the body at rest).
      camoUVs(geo);
      if (holder !== root) geo.translate(-holder.position.x, -holder.position.y, -holder.position.z);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = `${part}_${mat.name.replace(/[^a-z0-9]+/gi, '_')}`;
      holder.add(mesh);
      counts[part] = (counts[part] ?? 0) + (geo.index ? geo.index.count : geo.attributes.position.count) / 3;
    }
  }

  const mark = (name, p) => {
    const o = new THREE.Object3D();
    o.name = name;
    o.position.copy(p.clone().applyMatrix4(xf));
    root.add(o);
  };
  // 'sight' is where aiming puts a point 0.2 m in front of your eye.
  const sight = cfg.rear.clone().applyMatrix4(xf);
  sight.z += (cfg.eye ?? 0.2) - 0.2;
  mark('sight', sight.clone().applyMatrix4(xf.clone().invert()));
  for (const [name, p] of Object.entries(cfg.markers)) mark(name, p);

  const scene = new THREE.Scene();
  scene.add(root);
  const glb = await new GLTFExporter().parseAsync(scene, { binary: true });
  const bytes = new Uint8Array(glb);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const size = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3());
  return {
    base64: btoa(bin),
    info: `${id}: ${meshes.length} meshes, parts ${JSON.stringify(Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, Math.round(n)])))}, ${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)} m, sights tilted ${THREE.MathUtils.radToDeg(pitch).toFixed(2)}°, ${bytes.length} bytes`,
  };
}

export default async function ({ src, only }) {
  self.SRC = src;
  const out = {};
  for (const [id, cfg] of Object.entries(GUNS)) if (!only.length || only.includes(id)) out[id] = await bake(id, cfg);
  return out;
}
