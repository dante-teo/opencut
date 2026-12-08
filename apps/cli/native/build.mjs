import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { warn } from 'node:console';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';

chmodSync('dist/index.js', 0o755);
const binary = 'dist/system-probe';
rmSync(binary, { force: true });
if (process.platform === 'darwin') {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const sdk =
    process.env.SDKROOT ||
    spawnSync('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path'], {
      encoding: 'utf8',
      timeout: 10000,
    }).stdout?.trim();
  const headers =
    sdk &&
    `${sdk}/System/Library/Frameworks/VideoToolbox.framework/Versions/A/Headers`;
  if (
    !headers ||
    !existsSync(`${headers}/VTFrameProcessor_TemporalNoiseFilter.h`)
  ) {
    warn('OpenCut: skipping the native system probe (macOS 26+ SDK required).');
  } else {
    const { status, error } = spawnSync(
      '/usr/bin/clang',
      [
        '-O2',
        '-DOPENCUT_VERSION=' + JSON.stringify(version),
        '-fobjc-arc',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-mmacosx-version-min=13.0',
        '-isysroot',
        sdk,
        ...[
          'Foundation',
          'Metal',
          'VideoToolbox',
          'CoreMedia',
          'CoreVideo',
        ].flatMap((framework) => ['-framework', framework]),
        'native/system-probe.m',
        '-o',
        binary,
      ],
      { stdio: 'inherit' },
    );
    if (error) throw error;
    if (status !== 0) process.exit(status ?? 1);
  }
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
for (const file of ['index.html', 'style.css', 'opencut-icon.png'])
  copyFileSync(new URL(file, previewWeb), 'dist/live-web/' + file);

const nativeBinaries = ['opencut-live-preview', 'opencut-skills'];
const native = spawnSync(
  'cargo',
  [
    'build',
    '--manifest-path',
    '../../Cargo.toml',
    '--target-dir',
    '../../target',
    '--locked',
    '--release',
    ...nativeBinaries.flatMap((name) => ['-p', name]),
  ],
  { stdio: 'inherit' },
);
if (native.error) throw native.error;
if (native.status !== 0)
  throw new Error('Could not build the native CLI tools.');
for (const name of nativeBinaries) {
  const binary = 'dist/' + name;
  const stagedBinary = binary + '.' + process.pid + '.tmp';
  try {
    // Replace the file atomically so a running tool keeps its signed executable.
    copyFileSync('../../target/release/' + name, stagedBinary);
    chmodSync(stagedBinary, 0o755);
    renameSync(stagedBinary, binary);
  } finally {
    rmSync(stagedBinary, { force: true });
  }
}
