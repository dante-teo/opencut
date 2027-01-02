import {
  buildMacTool,
  buildRustTools,
  macSdk,
} from '../../../scripts/native-build.mjs';
import { warn } from 'node:console';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import process from 'node:process';

const library =
  {
    darwin: 'libopencut_kernels.dylib',
    win32: 'opencut_kernels.dll',
  }[process.platform] ?? 'libopencut_kernels.so';
const kernelsOnly = process.argv.includes('--kernels-only');
mkdirSync('dist', { recursive: true });
buildRustTools(
  ['opencut-kernels', ...(kernelsOnly ? [] : ['opencut-media-engine'])],
  [
    [library, 'opencut-kernels.node'],
    ...(kernelsOnly ? [] : [['opencut-media-engine', 'opencut-media-engine']]),
  ],
);
if (kernelsOnly) process.exit(0);

cpSync('native/swiftvr.py', 'dist/swiftvr.py');
cpSync('native/beauty', 'dist/beauty', {
  recursive: true,
  filter: (file) => !file.includes('__pycache__'),
});

const workers = ['video-interpolate', 'video-enhance'];
const removeUnavailable = (names) => {
  for (const name of names) rmSync(`dist/${name}`, { force: true });
};
if (process.platform === 'darwin') {
  const sdk = macSdk();
  if (!sdk)
    throw new Error(
      'OpenCut: A macOS SDK is required to build the RSS sampler.',
    );
  buildMacTool(sdk, 'process-memory', ['native/process-memory.c']);
  if (process.arch !== 'arm64') {
    removeUnavailable([...workers, 'picture-metal']);
    process.exit(0);
  }
  buildMacTool(
    sdk,
    'picture-metal',
    ['-std=c++17', '-lc++', 'native/picture-metal.mm'],
    [
      'Foundation',
      'AVFoundation',
      'Accelerate',
      'CoreMedia',
      'CoreVideo',
      'VideoToolbox',
      'Metal',
      'MetalPerformanceShaders',
    ],
  );
  if (
    !existsSync(
      `${sdk}/System/Library/Frameworks/VideoToolbox.framework/Headers/VTFrameProcessor_LowLatencyFrameInterpolation.h`,
    )
  ) {
    removeUnavailable(workers);
    warn('OpenCut: VideoToolbox AI recipes require a macOS 26+ SDK to build.');
  } else {
    for (const worker of workers) {
      buildMacTool(
        sdk,
        worker,
        [`native/${worker}.m`, 'native/pixel-transfer.m'],
        ['Foundation', 'VideoToolbox', 'CoreMedia', 'CoreVideo', 'Accelerate'],
      );
    }
  }
} else removeUnavailable([...workers, 'process-memory', 'picture-metal']);
