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
for (const file of ['index.html', 'style.css'])
  copyFileSync(new URL(file, previewWeb), 'dist/live-web/' + file);

const live = spawnSync(
  'cargo',
  [
    'build',
    '--manifest-path',
    '../../Cargo.toml',
    '--target-dir',
    '../../target',
    '--locked',
    '--release',
    '-p',
    'opencut-live-preview',
  ],
  { stdio: 'inherit' },
);
if (live.error) throw live.error;
if (live.status !== 0)
  throw new Error('Could not build the Live Preview service.');
const liveBinary = 'dist/opencut-live-preview';
const stagedLiveBinary = liveBinary + '.' + process.pid + '.tmp';
try {
  // Replace the file atomically so a running preview keeps its signed executable.
  copyFileSync('../../target/release/opencut-live-preview', stagedLiveBinary);
  chmodSync(stagedLiveBinary, 0o755);
  renameSync(stagedLiveBinary, liveBinary);
} finally {
  rmSync(stagedLiveBinary, { force: true });
}
