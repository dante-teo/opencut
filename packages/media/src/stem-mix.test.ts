import { expect, it, vi } from 'vitest';
import { buildAudioGraph, type AudioRenderClip } from './audio-graph.js';
import type { MediaMetadata } from './probe.js';

vi.mock('./room-restoration.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./room-restoration.js')>()),
  readRoomPcm: async (_args: string[], graph: string, count: number) =>
    new Float32Array(count * 2).fill(graph.includes('[voiceClock]') ? 0.1 : 0),
}));
vi.mock('./declip.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./declip.js')>()),
  writeDeclipPcm: async (samples: Float32Array) => {
    expect(samples.some((value) => value < 1)).toBe(true);
    return 'duck.wav';
  },
}));

type Route = NonNullable<AudioRenderClip['stemRoute']>;
function inputs(...roles: string[]): Route['inputs'] {
  return roles.map((role) => ({
    role,
    id: role,
    path: role + '.wav',
    sha256: 'a'.repeat(64),
    gainDb: 0,
    effects: [],
  }));
}
async function graph(
  stems: Route['inputs'],
  mode: Route['mode'] = 'both',
  vocalMix?: AudioRenderClip['vocalMix'],
) {
  const filters: string[] = [],
    paths: string[] = [];
  const clip: AudioRenderClip = {
    clipId: 'clip',
    path: 'original.wav',
    timelineStartFrame: 3,
    sourceStartFrame: 1,
    frameCount: 6,
    volume: 1,
    muted: false,
    required: true,
    stemRoute: {
      manifest: 'manifest.json',
      manifestId: 'a'.repeat(64),
      mode,
      inputs: stems,
    },
    ...(vocalMix && { vocalMix }),
  };
  await buildAudioGraph(
    { frameRate: { numerator: 30, denominator: 1 }, audioClips: [clip] },
    {
      filters,
      readSource: async () =>
        ({
          audio: { index: 1, channels: 2, durationSeconds: 2 },
          video: null,
        }) as MediaMetadata,
      inputPathFor: (path) => path,
      openInput: (_, path) => paths.push(path) - 1,
    },
    { total: 16000, from: 200, to: 15000 },
  );
  return { paths, chain: filters.join(';') };
}
it('aligns three branches, runs EQ and compression before timeline faders and pan, then sums once', async () => {
  const stems = inputs('drums', 'bass', 'keys');
  stems[0]!.effects = [
    { type: 'eq', frequency: 300, db: 4 },
    { type: 'compressor', threshold: -18, ratio: 3 },
  ];
  stems[0]!.automation = [
    { sample: 4800, db: -3 },
    { sample: 9600, db: 0 },
  ];
  stems[0]!.pan = 1;
  stems[1]!.gainDb = -6;
  const { paths, chain } = await graph(stems);
  expect(paths).toEqual(['drums.wav', 'bass.wav', 'keys.wav']);
  expect(chain.match(/atrim=start_sample=1600:end_sample=11200/g)).toHaveLength(
    3,
  );
  expect(chain).toMatch(
    /equalizer=.*acompressor=.*aeval=.*n\+\(4800\).*pan=stereo\|c0=0\*c0.*amix=inputs=3:duration=longest:normalize=0/,
  );
  expect(chain).toContain('volume=' + 10 ** (-6 / 20));
  expect(chain).toContain('atrim=start_sample=200:end_sample=15000');
});
it('preserves legacy modes and never falls back to the original for muted stems', async () => {
  const stems = inputs('voice', 'accompaniment');
  expect((await graph(stems, 'voice')).paths).toEqual(['voice.wav']);
  expect((await graph(stems)).paths).toEqual([
    'voice.wav',
    'accompaniment.wav',
  ]);
  stems[0]!.muted = true;
  expect((await graph(stems)).paths).toEqual(['accompaniment.wav']);
  stems[1]!.muted = true;
  expect((await graph(stems)).paths).toEqual([]);
  await expect(graph([])).rejects.toThrow('STALE_INPUT');
});
it('ducks two independent music routes from one speaker without duplicating dry inputs', async () => {
  const stems = inputs('speaker-1', 'piano', 'strings');
  const { paths, chain } = await graph(stems, 'both', {
    stageId: 'mix',
    buses: [],
    headroomDb: 3,
    ducking: { depthDb: 8 },
    routes: stems.map(({ id }, i) => ({
      id,
      enabled: true,
      role: i ? 'accompaniment' : 'vocal',
      input: { kind: 'stem', id },
      inputs: [{ clipId: 'clip', stemId: id, channels: 2 }],
      offsetSamples: 0,
      gainDb: 0,
      automation: [],
      pan: 0,
      effects: [],
    })),
  });
  expect(paths).toEqual([
    'speaker-1.wav',
    'piano.wav',
    'strings.wav',
    'duck.wav',
  ]);
  expect(chain.match(/amultiply/g)).toHaveLength(2);
});

it.each([600, -600])(
  'keeps stem keys on the timeline with a %i sample route offset',
  async (offsetSamples) => {
    const stems = inputs('voice');
    stems[0]!.automation = [
      { sample: 6000, db: -6 },
      { sample: 7200, db: 0 },
    ];
    const { chain } = await graph(stems, 'both', {
      stageId: 'mix',
      buses: [],
      headroomDb: 0,
      routes: [
        {
          id: 'lead',
          enabled: true,
          role: 'vocal',
          input: { kind: 'stem', id: 'voice' },
          inputs: [{ clipId: 'clip', stemId: 'voice', channels: 2 }],
          offsetSamples,
          gainDb: 0,
          automation: [],
          pan: 0,
          effects: [],
        },
      ],
    });
    expect(chain).toContain(`(n+(${4800 + offsetSamples}))-6000`);
    expect(chain).toContain(`adelay=${4800 + offsetSamples}S:all=1`);
  },
);
