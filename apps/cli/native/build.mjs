import { chmodSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import previewAssets from '../../preview-web/assets.json' with { type: 'json' };
import { warn } from 'node:console';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import {
  buildMacTool,
  buildRustTools,
  macSdk,
} from '../../../scripts/native-build.mjs';

chmodSync('dist/index.js', 0o755);
const sdk = process.platform === 'darwin' && macSdk();
if (
  sdk &&
  existsSync(
    `${sdk}/System/Library/Frameworks/VideoToolbox.framework/Versions/A/Headers/VTFrameProcessor_TemporalNoiseFilter.h`,
  )
) {
  buildMacTool(
    sdk,
    'system-probe',
    ['native/system-probe.m'],
    ['Foundation', 'Metal', 'VideoToolbox', 'CoreMedia', 'CoreVideo'],
  );
} else {
  rmSync('dist/system-probe', { force: true });
  if (process.platform === 'darwin')
    warn('OpenCut: skipping the native system probe (macOS 26+ SDK required).');
}

copyFileSync('native/transcript.py', 'dist/transcript.py');

const previewWeb = new URL('../../preview-web/', import.meta.url);
const web = spawnSync(
  'pnpm',
  ['exec', 'tsc', '-p', fileURLToPath(new URL('tsconfig.json', previewWeb))],
  { stdio: 'inherit' },
);
if (web.error) throw web.error;
if (web.status !== 0)
  throw new Error('Could not build Live Preview browser assets.');
for (const file of Object.keys(previewAssets))
  if (!file.endsWith('.js'))
    copyFileSync(new URL(file, previewWeb), 'dist/live-web/' + file);

const nativeBinaries = ['opencut-live-preview', 'opencut-skills'];
buildRustTools(
  nativeBinaries,
  nativeBinaries.map((name) => [name, name]),
);
