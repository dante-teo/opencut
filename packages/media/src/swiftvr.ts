import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { arch, homedir, platform, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MediaError } from './process.js';
import { nativeRecipeFingerprint } from './recipe-process.js';

const revision = 'a0b09461bd89847712dd91dbb4c63541b4693936';
const mlxGenVersion = '0.41.1';
export const swiftVRBackendId = `swiftvr-mlx-${mlxGenVersion}-v1`;
const worker = fileURLToPath(new URL('./swiftvr.py', import.meta.url));
const python = join(homedir(), '.local/share/opencut-swiftvr/bin/python');
const model = join(
  homedir(),
  '.cache/huggingface/hub/models--H-oliday--SwiftVR/snapshots',
  revision,
);

// Check the distribution in the worker's isolated interpreter without loading
// MLX, allocating GPU memory, or importing the model.
function hasPinnedRuntime() {
  try {
    const installed = execFileSync(
      python,
      [
        '-I',
        '-B',
        '-c',
        "from importlib.metadata import version; print(version('mlx-gen'))",
      ],
      {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    return installed.trim() === mlxGenVersion;
  } catch {
    return false;
  }
}

export function swiftVRInstalled() {
  return (
    platform() === 'darwin' &&
    arch() === 'arm64' &&
    totalmem() >= 24 * 1024 ** 3 &&
    [
      worker,
      python,
      ...[
        'reae.safetensors',
        'prompt_embedding.safetensors',
        'transformer/config.json',
        'transformer/diffusion_pytorch_model.safetensors',
      ].map((file) => join(model, file)),
    ].every((file) => existsSync(file)) &&
    hasPinnedRuntime()
  );
}

export function defaultSuperResolutionBackend(
  quality: 'fast' | 'quality' | 'maximum' = 'quality',
): 'swiftvr' | 'videotoolbox' {
  return quality !== 'fast' && swiftVRInstalled() ? 'swiftvr' : 'videotoolbox';
}

export async function swiftVRVersion(signal: AbortSignal) {
  if (!swiftVRInstalled())
    throw new MediaError(
      `SwiftVR requires Apple Silicon, 24 GiB of memory, mlx-gen==${mlxGenVersion} and the pinned weights. See docs/INSTALL.md or select backend "videotoolbox".`,
    );
  return [
    revision,
    ...(await nativeRecipeFingerprint(
      worker,
      swiftVRBackendId,
      'SwiftVR',
      signal,
    )),
  ];
}

// Limit work on small sources and avoid shrinking existing HD detail. The
// model pads each axis to 32 internally. Only the final resize uses Lanczos.
export function swiftVRCanvas(
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
) {
  const scale = Math.min(
    targetWidth / width,
    targetHeight / height,
    2,
    1920 / Math.max(width, height),
    Math.max(1, Math.sqrt(1024 ** 2 / (width * height))),
  );
  const scaledEven = (n: number) => 2 * Math.floor((n * scale) / 2);
  const w = scaledEven(width);
  const h = scaledEven(height);
  const padded = (n: number) => Math.ceil(n / 32) * 32;
  if (w < width || h < height || padded(w) * padded(h) > 1920 * 1088)
    throw new MediaError(
      'SwiftVR input exceeds the 1920×1088 padded pixel budget or 1920-pixel long edge. Crop or resize first.',
    );
  return { width: w, height: h };
}

export function swiftVRWorker(
  width: number,
  height: number,
  ...args: string[]
) {
  return {
    executable: python,
    args: ['-I', '-B', worker, model, String(width), String(height), ...args],
  };
}
