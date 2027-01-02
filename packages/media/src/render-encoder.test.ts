import { describe, expect, it, vi } from 'vitest';
import { RenderEncoderProbe } from './render-encoder.js';
import { MediaError, runMediaTool } from './process.js';

vi.mock('./process.js', async (original) => ({
  ...(await original<typeof import('./process.js')>()),
  runMediaTool: vi.fn(),
}));

const target = {
  codec: 'hevc',
  quality: 'quality',
  width: 2160,
  height: 3840,
  rate: { numerator: 60, denominator: 1 },
} as const;

describe('render encoder selection', () => {
  it('probes the exact hardware configuration by default', async () => {
    vi.mocked(runMediaTool).mockReset().mockResolvedValue(Buffer.alloc(0));
    expect(
      await new RenderEncoderProbe().select(undefined, target),
    ).toMatchObject({
      requested: 'auto',
      selected: 'videotoolbox',
      name: 'hevc_videotoolbox',
      settings: { allowSoftware: false, rateControl: { mode: 'bitrate' } },
    });
    expect(vi.mocked(runMediaTool).mock.calls[0]![1]).toEqual(
      expect.arrayContaining([
        'color=s=2160x3840:r=60/1,format=yuv420p',
        'hevc_videotoolbox',
        '-allow_sw',
        '0',
      ]),
    );
  });
  it('reports automatic fallback and refuses an unavailable explicit backend', async () => {
    vi.mocked(runMediaTool)
      .mockReset()
      .mockImplementation(async (_, args) => {
        if (args.includes('hevc_videotoolbox'))
          throw new MediaError('hardware unavailable');
        return Buffer.alloc(0);
      });
    expect(
      await new RenderEncoderProbe().select(undefined, target),
    ).toMatchObject({
      requested: 'auto',
      selected: 'software',
      name: 'libx265',
      fallbackReason: expect.stringContaining('hardware unavailable'),
    });
    await expect(
      new RenderEncoderProbe().select('videotoolbox', target),
    ).rejects.toThrow(/Use --encoder software/);
    expect(runMediaTool).toHaveBeenCalledTimes(3);
  });

  it('checks only software when explicitly requested', async () => {
    vi.mocked(runMediaTool).mockReset().mockResolvedValue(Buffer.alloc(0));
    expect(
      await new RenderEncoderProbe().select('software', target),
    ).toMatchObject({
      requested: 'software',
      selected: 'software',
      name: 'libx265',
    });
    expect(runMediaTool).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runMediaTool).mock.calls[0]![1]).toContain('libx265');
  });

  it('reuses a verified exact target and keeps structural planning and mutable results detached', async () => {
    vi.mocked(runMediaTool).mockReset().mockResolvedValue(Buffer.alloc(0));
    const probe = new RenderEncoderProbe();
    expect(
      await probe.select(undefined, target, undefined, true),
    ).toMatchObject({ requested: 'auto', selected: 'videotoolbox' });
    expect(runMediaTool).not.toHaveBeenCalled();
    const inspected = await probe.select(undefined, target);
    inspected.settings.threads = 99;
    expect(
      (await probe.select('auto', target)).settings.threads,
    ).toBeUndefined();
    expect(runMediaTool).toHaveBeenCalledTimes(1);

    await probe.select(undefined, {
      ...target,
      rate: { numerator: 60_000, denominator: 1_001 },
    });
    expect(runMediaTool).toHaveBeenCalledTimes(2);
  });
});
