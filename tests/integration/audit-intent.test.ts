import { expect, it, vi } from 'vitest';
import { frameIndices } from '../../apps/cli/src/frame-sampling.js';
import {
  contactSheetArgs,
  auditOptionsSchema,
  auditDelivery,
} from '@opencut/core/video';
import { readAudioChecks } from '../../apps/cli/src/export-audio-checks.js';
it.each([
  [1, 0, 1, '0'],
  [6, 0, 1, '0,2'],
  [6, 5, 6, '3,5'],
] as const)(
  'constructs bounded contact sheet requests for %i frames',
  (n, start, end, frames) => {
    const args = contactSheetArgs(
      'file name.mp4',
      n,
      start - 2,
      start,
      end,
      end + 2,
      1,
    );
    expect(args).toEqual([
      'preview',
      'contact-sheet',
      'file name.mp4',
      '--frames',
      frames,
      '--output',
      'audit-1.png',
    ]);
    expect(frameIndices('frames', args[4])).toEqual(
      frames.split(',').map(Number),
    );
  },
);

const { readJsonArgument } = vi.hoisted(() => ({ readJsonArgument: vi.fn() }));
vi.mock('../../apps/cli/src/json-argument.js', () => ({ readJsonArgument }));
const signal = new AbortController().signal;
it('keeps advisory exceptions separate from mandatory export checks', async () => {
  readJsonArgument.mockResolvedValueOnce({ expectedSpeech: [] });
  await expect(readAudioChecks('checks.json', signal)).rejects.toThrow(
    'review audit --audit-options',
  );
  readJsonArgument.mockResolvedValueOnce({
    silence: [{ start: 0, end: 1 }],
    level: [{ start: 1, end: 2 }],
  });
  expect(await readAudioChecks('checks.json', signal)).toMatchObject([
    { type: 'silence', peakDbfs: -60 },
    { type: 'level', minPeakDbfs: -60, maxPeakDbfs: 0 },
  ]);
});
const clock = { numerator: 1, denominator: 10, rate: 10, count: 10 };
vi.mock('@opencut/media', async (original) => ({
  ...(await original<typeof import('../../packages/media/src/index.js')>()),
  sourceIdentity: () => null,
  probeRecipeMedia: async () => ({
    video: { frameRate: 10 },
    audio: { sampleRate: 10, durationSeconds: 1 },
  }),
  readMp4FrameIndex: async () => ({
    ticks: Array.from({ length: 10 }, (_, i) => i),
    frameClock: Array.from({ length: 10 }, (_, pts) => ({ pts })),
    timeBase: { numerator: clock.numerator, denominator: clock.denominator },
    end: 10,
    fingerprint: {},
    checkSource: async () => {},
  }),
  auditPicture: async () => ({ spans: [], omitted: 0, seams: new Map() }),
  auditAudio: async (
    ...args: Parameters<
      typeof import('../../packages/media/src/index.js').auditAudio
    >
  ) => {
    await args[8]?.({
      rate: clock.rate,
      count: clock.count,
      read: async (_, n) => new Float32Array(n),
    });
    return {
      count: 10,
      samplePeakDbfs: null,
      integratedLufs: null,
      silences: [{ start: 0, end: 1 }],
      cues: [],
      jumps: new Map(),
    };
  },
}));
it('replaces generic silence warnings only within declared ranges and reports missing object evidence', async () => {
  const checks = auditOptionsSchema.parse({
    layout: {},
    audioReview: {
      expectedSpeech: [{ id: 'line', startFrame: 0, endFrame: 4 }],
      intentionalPauses: [{ id: 'joke', startFrame: 4, endFrame: 7 }],
    },
  });
  const result = await auditDelivery('synthetic.mp4', {
    signal,
    checks,
    progress: vi.fn(),
  });
  expect(result.findings.filter((f) => f.status !== 'pass')).toMatchObject([
    {
      check: 'layout',
      classification: 'unavailable',
      status: 'inconclusive',
      previewArgs: [
        'preview',
        'contact-sheet',
        result.file,
        '--frames',
        '0,9',
        '--output',
        'audit-1.png',
      ],
    },
    {
      check: 'expected-speech',
      classification: 'heuristic',
      status: 'warning',
      clipId: 'line',
      startFrame: 0,
      endFrame: 4,
    },
    { check: 'audio-silence', startFrame: 7, endFrame: 10 },
  ]);
});

it('clamps rounded samples to non-paused fractional frame boundaries', async () => {
  const original = { ...clock };
  try {
    Object.assign(clock, {
      numerator: 1001,
      denominator: 30000,
      rate: 48000,
      count: 16016,
    });
    const checks = auditOptionsSchema.parse({
      audioReview: {
        expectedSpeech: [
          { id: 'line', startFrame: 0, endFrame: 8, minimumSeconds: 0.07 },
        ],
        intentionalPauses: [{ id: 'pause', startFrame: 0, endFrame: 2 }],
      },
    });
    const result = await auditDelivery('synthetic.mp4', {
      signal,
      checks,
      progress: vi.fn(),
    });
    expect(
      result.findings.filter((f) => f.check === 'expected-speech'),
    ).toMatchObject([
      { startFrame: 2, endFrame: 8, classification: 'heuristic' },
    ]);
  } finally {
    Object.assign(clock, original);
  }
});
