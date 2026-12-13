import { expect, test, vi } from 'vitest';
import {
  defaultSuperResolutionBackend,
  swiftVRCanvas,
  swiftVRInstalled,
  swiftVRVersion,
} from './swiftvr.js';

const probe = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFileSync: probe,
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  existsSync: () => true,
}));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  arch: () => 'arm64',
  platform: () => 'darwin',
  totalmem: () => 32 * 1024 ** 3,
}));

test.each(['missing', 'upgraded'])(
  'rejects a %s MLX-Gen distribution with weights present',
  async (state) => {
    probe.mockImplementation(() => {
      if (state === 'missing') throw new Error('PackageNotFoundError');
      return '0.42.0\n';
    });
    expect(swiftVRInstalled()).toBe(false);
    expect(defaultSuperResolutionBackend()).toBe('videotoolbox');
    await expect(swiftVRVersion(new AbortController().signal)).rejects.toThrow(
      'mlx-gen==0.41.1',
    );
  },
);

test('SwiftVR bounds inference independently of delivery size', () => {
  expect(swiftVRCanvas(320, 320, 1280, 1280)).toEqual({
    width: 640,
    height: 640,
  });
  expect(swiftVRCanvas(640, 360, 960, 540)).toEqual({
    width: 960,
    height: 540,
  });
  expect(swiftVRCanvas(750, 1000, 1500, 2000)).toEqual({
    width: 886,
    height: 1182,
  });
  expect(swiftVRCanvas(1920, 1080, 3840, 2160)).toEqual({
    width: 1920,
    height: 1080,
  });
  expect(swiftVRCanvas(1080, 1920, 2160, 3840)).toEqual({
    width: 1080,
    height: 1920,
  });
  expect(() => swiftVRCanvas(1600, 1400, 3200, 2800)).toThrow(
    /padded pixel budget/,
  );
});

test('fast stays on VideoToolbox even when SwiftVR is installed', () => {
  probe.mockReset().mockReturnValue('0.41.1\n');
  expect(defaultSuperResolutionBackend('fast')).toBe('videotoolbox');
  expect(probe).not.toHaveBeenCalled();
  expect(defaultSuperResolutionBackend()).toBe('swiftvr');
});
