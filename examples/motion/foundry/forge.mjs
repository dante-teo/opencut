// Run from this folder in the pnpm checkout. Share the adapter's Three.js version.
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { pathToFileURL, URL } from 'node:url';
const library = createRequire(
  new URL('../../../packages/graphics/package.json', import.meta.url),
);
const addon = (path) =>
  import(pathToFileURL(library.resolve('three/addons/' + path)).href);
const { GLTFExporter } = await addon('exporters/GLTFExporter.js');
const { mergeGeometries, mergeVertices } = await addon(
  'utils/BufferGeometryUtils.js',
);
const T = await import(
  pathToFileURL(library.resolve('three')).href.replace(
    'three.cjs',
    'three.module.js',
  )
);
globalThis.FileReader = class {
  async readAsArrayBuffer(blob) {
    this.result = await blob.arrayBuffer();
    this.onloadend();
  }
};
const scene = new T.Scene(),
  tau = Math.PI * 2,
  tracks = [];
const steel = (color, metalness = 0.54, roughness = 0.36) =>
  new T.MeshStandardMaterial({ color, metalness, roughness });
const light = (emissive) => new T.MeshStandardMaterial({ color: 0, emissive });
const shadow = steel(0x0b1014),
  dark = steel(0x29333a),
  iron = steel(0x4b585f),
  nickel = steel(0xa6b0ac, 0.64, 0.29),
  ivory = steel(0x918b7c, 0.34),
  brass = steel(0x99673f),
  red = steel(0x773320, 0.35),
  black = steel(0x07090a),
  yellow = steel(0xc38a32, 0.28),
  mint = light(0x51ffca),
  amber = light(0xff7a20),
  white = light(0xdfffff);
const group = (parent, name) => {
  const g = new T.Group();
  g.name = name;
  parent.add(g);
  return g;
};
const V = (...v) => new T.Vector3(...v);
const keys = Array.from({ length: 217 }, (_, i) => i / 24);
function move(g, f) {
  tracks.push(
    new T.VectorKeyframeTrack(g.name + '.position', keys, keys.flatMap(f)),
  );
}
function spin(g, f) {
  const axis = V(0, 0, 1);
  const rotation = new T.Quaternion();
  const values = keys.flatMap((t) =>
    rotation.setFromAxisAngle(axis, f(t)).toArray(),
  );
  tracks.push(
    new T.QuaternionKeyframeTrack(g.name + '.quaternion', keys, values),
  );
}
const ease = (t, a, b) => {
  const u = Math.min(1, Math.max(0, (t - a) / (b - a)));
  return u * u * (3 - 2 * u);
};
// Batch each rigid part by material, keeping repeated assemblies instanced in the GLB.
let parts = new Map();
function put(geo, m, x = 0, y = 0, z = 0, a = 0) {
  const shape = geo.index ? geo.toNonIndexed() : geo;
  shape.deleteAttribute('uv');
  shape.rotateZ(a);
  shape.translate(x, y, z);
  if (!parts.has(m)) parts.set(m, []);
  parts.get(m).push(shape);
}
function finish() {
  const g = new T.Group();
  for (const [m, list] of parts) g.add(new T.Mesh(mergeGeometries(list), m));
  parts = new Map();
  return g;
}
function repeat(parent, n, prototype, r = 0, phase = 0) {
  return Array.from({ length: n }, (_, i) => {
    const a = (i * tau) / n + phase;
    const p = prototype.clone();
    p.rotation.z = a;
    p.position.set(r * Math.cos(a), r * Math.sin(a), 0);
    parent.add(p);
    return p;
  });
}
const box = (m, x, y, z, w, h, d, a = 0) =>
  put(new T.BoxGeometry(w, h, d), m, x, y, z, a);
function plate(m, x, y, z, w, h, d, b = 0.055, a = 0) {
  const shape = new T.Shape(),
    u = w / 2 - b,
    v = h / 2 - b,
    c = Math.min(u, v) * 0.29;
  shape.moveTo(-u + c, -v);
  for (const pt of [
    [u - c, -v],
    [u, -v + c],
    [u, v - c],
    [u - c, v],
    [-u + c, v],
    [-u, v - c],
    [-u, -v + c],
  ])
    shape.lineTo(...pt);
  put(
    new T.ExtrudeGeometry(shape, {
      depth: d - 2 * b,
      bevelThickness: b,
      bevelSize: b,
      bevelSegments: 1,
    }),
    m,
    x,
    y,
    z - d / 2 + b,
    a,
  );
}
function disc(m, x, y, z, r, d, n = 32) {
  put(new T.CylinderGeometry(r, r, d, n).rotateX(Math.PI / 2), m, x, y, z);
}
function pipe(m, r, points) {
  const path = new T.CatmullRomCurve3(points.map((p) => V(...p)));
  put(new T.TubeGeometry(path, points.length * 2, r, 7, false), m);
}
function hoop(m, r, z, w, n = 96) {
  put(new T.TorusGeometry(r, w, 6, n), m, 0, 0, z);
}
function bolt(x, y, z, r = 0.06) {
  disc(black, x, y, z, r * 1.5, 0.018, 8);
  disc(nickel, x, y, z + 0.018, r, 0.05, 6);
}
// Recessed stator and illuminated service channels.
disc(black, 0, 0, -2, 22, 0.45, 64);
for (const [r, z, w, m] of [
  [1.25, -0.15, 0.12, mint],
  [1.5, 0.1, 0.11, nickel],
  [2.25, 0.22, 0.09, brass],
  [2.55, 0.24, 0.035, mint],
  [3, 0.05, 0.28, dark],
  [3.2, 0.18, 0.054, nickel],
  [4.25, 0.16, 0.24, iron],
  [4.55, 0.18, 0.07, amber],
  [5.32, 0.24, 0.22, dark],
  [5.63, 0.25, 0.065, nickel],
  [6.3, 0, 0.23, brass],
  [7.2, 0.1, 0.4, dark],
  [8, 0.1, 0.12, mint],
  [8.65, 0, 0.24, iron],
  [10, 0.1, 0.3, dark],
])
  hoop(m, r, z, w);
scene.add(finish());
box(dark, 5, 0, -0.65, 7.4, 0.26, 0.72);
box(iron, 5.6, 0, -0.22, 4.5, 0.095, 0.24);
box(nickel, 2.8, 0, -0.13, 1.3, 0.045, 0.08);
box(mint, 3.34, 0, 0.01, 0.25, 0.056, 0.04);
repeat(scene, 112, finish());
for (let i = 0; i < 6; i++) {
  const y = (i - 2.5) * 0.29;
  pipe([brass, dark, iron, nickel, red, dark][i], 0.112, [
    [4.75, y, 0.05],
    [6, y, 0.5],
    [7, y, 0.45],
    [8, y + 0.45, 1.01],
    [9.9, y + 0.51, 1.1],
    [11.2, y - 0.32, 0.27],
    [15, y - 0.4, 0.1],
  ]);
}
for (const x of [7.54, 9.62, 11.94]) {
  plate(iron, x, 0, 1.12, 0.34, 2.52, 0.42);
  box(shadow, x, 0, 1.35, 0.16, 2.1, 0.05);
  bolt(x, 0.93, 1.39);
  bolt(x, -0.93, 1.39);
}
repeat(scene, 16, finish(), 0, Math.PI / 16);
// Twelve planetary pinions. The sun gear has 96 teeth and each pinion has 16.
const gear = group(scene, 'sun');
hoop(iron, 3.17, 0.52, 0.23);
hoop(nickel, 3.27, 0.68, 0.067);
hoop(brass, 2.99, 0.68, 0.044);
gear.add(finish());
box(iron, 3.42, 0, 0.54, 0.33, 0.107, 0.28);
box(nickel, 3.51, 0, 0.694, 0.14, 0.092, 0.035);
repeat(gear, 96, finish());
const drive = (t) =>
  0.24 * t +
  0.78 * ease(t, 2, 4.9) +
  0.46 * ease(t, 5, 6.4) +
  0.95 * Math.max(t - 6.65, 0);
spin(gear, drive);
disc(shadow, 0, 0, 0.48, 0.61, 0.38);
disc(brass, 0, 0, 0.7, 0.54, 0.24);
disc(dark, 0, 0, 0.836, 0.425, 0.065);
disc(iron, 0, 0, 0.914, 0.24, 0.13, 8);
disc(black, 0, 0, 0.995, 0.118, 0.04, 6);
for (let i = 0; i < 16; i++) {
  const a = (i * tau) / 16;
  box(
    nickel,
    0.565 * Math.cos(a),
    0.565 * Math.sin(a),
    0.61,
    0.19,
    0.106,
    0.34,
    a,
  );
  if (i % 2 === 0)
    disc(
      shadow,
      0.341 * Math.cos(a),
      0.341 * Math.sin(a),
      0.875,
      0.052,
      0.03,
      8,
    );
}
for (let j = 0; j < 6; j++) {
  const a = (j * tau) / 6;
  disc(
    nickel,
    0.193 * Math.cos(a),
    0.193 * Math.sin(a),
    0.996,
    0.023,
    0.026,
    6,
  );
}
repeat(scene, 12, finish(), 4.025, Math.PI / 12).forEach((g, i) => {
  g.name = 'pinion' + i;
  spin(g, (t) => -6 * drive(t) + Math.PI / 16);
});
// Sliding armor sleds, paired piston rods, warning bars and service hatches.
for (const s of [-1, 1]) {
  const y = s * 0.48;
  put(
    new T.CylinderGeometry(0.176, 0.176, 2.2, 12).rotateZ(Math.PI / 2),
    iron,
    6.14,
    y,
    1.18,
  );
  for (const x of [5.11, 5.26, 6.87, 7.06])
    put(
      new T.CylinderGeometry(0.215, 0.215, 0.09, 12).rotateZ(Math.PI / 2),
      brass,
      x,
      y,
      1.18,
    );
  pipe(dark, 0.087, [
    [4.94, y, 0.86],
    [5.4, y * 1.7, 1.35],
    [6.92, y * 1.85, 1.41],
    [7.65, y, 1.07],
  ]);
}
plate(dark, 7.6, 0, 1.23, 1.18, 2.21, 1.3);
plate(iron, 7.55, 0, 1.91, 0.89, 1.93, 0.26);
plate(red, 7.55, 0, 2.055, 0.58, 1.66, 0.09, 0.022);
for (let j = -3; j <= 3; j++)
  box(shadow, 7.55, j * 0.183, 2.108, 0.38, 0.084, 0.03);
for (const s of [-1, 1]) bolt(7.54, s * 0.89, 2.06, 0.087);
repeat(scene, 12, finish());
for (const s of [-1, 1]) {
  put(
    new T.CylinderGeometry(0.105, 0.105, 2.63, 12).rotateZ(Math.PI / 2),
    nickel,
    4.67,
    s * 0.48,
    1.18,
  );
  plate(iron, 3.42, s * 0.525, 1.23, 1.97, 0.31, 0.52);
  box(shadow, 3.52, s * 0.535, 1.51, 1.4, 0.17, 0.04);
  for (let j = 0; j < 9; j++)
    box(nickel, 3.02 + j * 0.14, s * 0.535, 1.55, 0.061, 0.16, 0.054);
}
plate(shadow, 3.03, 0, 1.09, 2.47, 1.01, 0.82);
plate(iron, 2.66, 0, 1.47, 1.42, 0.98, 0.37);
plate(ivory, 3.59, 0, 1.69, 1.83, 0.83, 0.29);
plate(dark, 3.64, 0, 1.84, 1.17, 0.48, 0.07, 0.023);
for (let j = -3; j <= 3; j++)
  box(j < 2 ? mint : black, 3.65 + j * 0.122, 0, 1.89, 0.065, 0.28, 0.04, 0.21);
for (const s of [-1, 1])
  for (const x of [2.94, 4.26]) bolt(x, s * 0.26, 1.85, 0.046);
plate(red, 2.21, 0, 1.71, 0.64, 0.84, 0.27);
box(black, 2.18, 0, 1.857, 0.37, 0.68, 0.025);
for (let j = -1; j <= 1; j++)
  box(yellow, 2.18, 0.2 * j, 1.877, 0.37, 0.1, 0.021, 0.42);
box(amber, 1.917, 0, 1.734, 0.045, 0.58, 0.19);
// Service marks, latch pins and laminated edges.
for (const s of [-1, 1]) {
  box(iron, 3.61, 0.318 * s, 1.84, 0.94, 0.019, 0.018);
  for (let i = 0; i < 14; i++)
    box(
      shadow,
      3.2 + i * 0.06,
      0.336 * s,
      1.85,
      0.012,
      i % 4 === 0 ? 0.09 : 0.05,
      0.012,
    );
  for (const x of [2.58, 2.73]) bolt(x, s * 0.29, 1.686, 0.039);
  box(brass, 2.67, s * 0.414, 1.683, 0.35, 0.035, 0.05);
  box(brass, 3.5, s * 0.659, 1.46, 1.51, 0.03, 0.045);
}
for (let i = 0; i < 5; i++)
  box(shadow, 4.13 + i * 0.044, 0, 1.849, 0.025, 0.23, 0.023);
const sled = finish();
for (let i = 0; i < 12; i++) {
  const holder = group(scene, 'rail' + i);
  holder.rotation.z = (i * tau) / 12;
  const g = sled.clone();
  g.name = 'sled' + i;
  holder.add(g);
  move(g, (t) => [
    1.28 * (1 - ease(t, 2.65 + (i % 3) * 0.32, 3.13 + (i % 3) * 0.32)) +
      0.68 * ease(t, 5.66, 6.24) -
      0.68 * ease(t, 6.24, 6.58),
    0,
    0,
  ]);
}
// Turbine blades around a telescoping luminous spindle.
const rotor = group(scene, 'rotor');
plate(iron, 1.78, 0, 0.59, 0.81, 0.186, 0.17, 0.031, 0.42);
box(mint, 1.73, 0, 0.68, 0.57, 0.036, 0.032, 0.42);
repeat(rotor, 40, finish());
spin(rotor, (t) => -drive(t) * 1.8 - 2.3 * Math.max(0, t - 6.56));
hoop(nickel, 1.32, 0.83, 0.074);
hoop(dark, 1.18, 0.87, 0.114);
hoop(mint, 1.04, 0.92, 0.039);
hoop(brass, 0.91, 0.97, 0.07);
disc(shadow, 0, 0, 0.57, 1.22, 0.39);
scene.add(finish());
const hub = group(scene, 'spindle');
disc(iron, 0, 0, 0.92, 0.86, 0.24, 12);
disc(black, 0, 0, 1.07, 0.76, 0.1);
hoop(nickel, 0.69, 1.14, 0.06, 48);
hoop(mint, 0.56, 1.14, 0.058, 48);
put(new T.SphereGeometry(0.474, 32, 20), mint, 0, 0, 1.13);
hoop(iron, 0.49, 1.35, 0.025, 48);
disc(dark, 0, 0, 1.582, 0.207, 0.108, 12);
disc(brass, 0, 0, 1.651, 0.146, 0.053, 12);
disc(shadow, 0, 0, 1.685, 0.096, 0.029, 8);
disc(white, 0, 0, 1.704, 0.059, 0.014, 8);
hub.add(finish());
box(dark, 0.52, 0, 1.29, 0.51, 0.104, 0.25);
box(brass, 0.61, 0, 1.43, 0.23, 0.074, 0.035);
bolt(0.62, 0, 1.484, 0.042);
box(nickel, 0.365, 0, 1.526, 0.27, 0.034, 0.05);
repeat(hub, 12, finish());
spin(hub, (t) => drive(t) * 1.5);
move(hub, (t) => [
  0,
  0,
  -0.57 + 0.51 * ease(t, 3.84, 5.27) - 0.31 * ease(t, 6.18, 6.56),
]);
const ignition = group(scene, 'arc');
put(new T.SphereGeometry(0.442, 32, 20), white, 0, 0, 0);
ignition.add(finish());
move(ignition, (t) => [0, 0, 0.22 + 1.12 * ease(t, 6.54, 6.85)]);
// Outer buttresses.
plate(dark, 10.8, 0, 1.6, 5.4, 2.2, 1.65, 0.13);
plate(iron, 10.6, 0, 2.41, 4.54, 1.88, 0.27);
plate(ivory, 9.36, 0, 2.62, 1.78, 1.67, 0.28);
box(red, 9.7, 0, 2.77, 0.26, 1.53, 0.03);
for (let j = 0; j < 8; j++)
  box(shadow, 10.67 + j * 0.26, 0, 2.58, 0.156, 1.44, 0.16);
for (const s of [-1, 1]) {
  bolt(8.81, s * 0.51, 2.78, 0.108);
  box(amber, 10, s * 0.98, 2.46, 1.9, 0.068, 0.085);
}
for (const s of [-1, 1]) {
  for (let k = 0; k < 4; k++) {
    const y = s * (1.22 + k * 0.19);
    pipe(k % 2 ? dark : iron, 0.078, [
      [7.63, y, 0.45],
      [8.46, y + 0.18 * s, 1.82],
      [9, y + 0.3 * s, 2.22],
      [11.5, y + 0.39 * s, 2.4],
      [14, y + 0.64 * s, 2.81],
    ]);
  }
}
repeat(scene, 12, finish());
// Keep independent joints, collapse static children into indexed multi-material meshes.
const shared = new Map();
function batch(parent) {
  const family = parent.name.replace(/[0-9]+$/, '');
  const prototype = shared.get(family);
  const buckets = new Map();
  let hasStaticChildren = false;
  for (const child of [...parent.children]) {
    if (child.name) {
      batch(child);
      continue;
    }
    if (prototype) {
      hasStaticChildren = true;
      parent.remove(child);
      continue;
    }
    child.traverse((o) => {
      if (!o.isMesh) return;
      o.updateWorldMatrix(true, false);
      const local = parent.matrixWorld.clone().invert().multiply(o.matrixWorld);
      if (!buckets.has(o.material)) buckets.set(o.material, []);
      buckets.get(o.material).push(o.geometry.clone().applyMatrix4(local));
    });
    parent.remove(child);
  }
  if (prototype && hasStaticChildren) parent.add(prototype.clone());
  if (!buckets.size) return;
  const pieces = Array.from(buckets.values(), (list) =>
    mergeVertices(mergeGeometries(list)),
  );
  parent.add(
    new T.Mesh(mergeGeometries(pieces, true), Array.from(buckets.keys())),
  );
  shared.set(family, parent.children.at(-1));
}
batch(scene);
const animation = new T.AnimationClip('engage', 9, tracks);
const data = await new GLTFExporter().parseAsync(scene, {
  binary: true,
  animations: [animation],
});
writeFileSync('foundry.glb', new Uint8Array(data));
let total = 0;
scene.traverse((o) => {
  if (o.isMesh)
    total +=
      (o.geometry.index?.count ?? o.geometry.attributes.position.count) / 3;
});
globalThis.console.log(total, 'triangles', data.byteLength, 'bytes');
