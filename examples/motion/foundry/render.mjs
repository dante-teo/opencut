// Stage both passes together so the finishing definition resolves its local media.
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
const root = dirname(fileURLToPath(import.meta.url));
const dest = resolve(process.argv[2] ?? join(root, 'dist'));
mkdirSync(dest);
for (const file of [
  'foundry.glb',
  'assembly.video.ts',
  'camera.ts',
  'finish.ts',
  'foundry.video.ts',
]) {
  copyFileSync(join(root, file), join(dest, file));
}
const run = (command, ...args) =>
  execFileSync(command, args, { cwd: dest, stdio: 'inherit' });
run(process.execPath, join(root, 'sound.mjs'));
run('opencut', 'render', 'assembly.video.ts', '-o', 'plate.mp4');
run('opencut', 'render', 'foundry.video.ts', '-o', 'Foundry.mp4');
