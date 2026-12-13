// Stage both passes together so the finishing definition resolves its local media.
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
const root = dirname(fileURLToPath(import.meta.url));
const dest = resolve(process.argv[2] ?? join(root, 'dist'));
const passes = [
  { definition: 'assembly.video.ts', output: 'plate.mp4' },
  { definition: 'foundry.video.ts', output: 'Foundry.mp4' },
];
const inputs = ['foundry.glb', 'camera.ts', 'finish.ts'];
mkdirSync(dest);
for (const file of [...inputs, ...passes.map((pass) => pass.definition)]) {
  copyFileSync(join(root, file), join(dest, file));
}
const run = (command, ...args) =>
  execFileSync(command, args, { cwd: dest, stdio: 'inherit' });
run(process.execPath, join(root, 'sound.mjs'));
for (const { definition, output } of passes)
  run('opencut', 'render', definition, '-o', output);
