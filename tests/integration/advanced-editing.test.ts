import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import {
  speedRamp,
  timeRemap,
  compileVideo,
  renderCompiledVideo,
  mergeVideoSource,
} from '@opencut/sdk';
import { generatedFixtures } from '../fixture-paths.js';
import { cliEntry } from './cli-entry.js';

async function fixture(run: (dir: string) => Promise<void>) {
  await mkdir(generatedFixtures, { recursive: true });
  const dir = await mkdtemp(join(generatedFixtures, 'advanced-edit-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const base = { id: 'ramp', at: 0, asset: 'source', frameRate: 24 };
const ramp = {
  ...base,
  duration: 24,
  sourceIn: 0,
  startSpeed: { numerator: 1, denominator: 2 },
  endSpeed: { numerator: 3, denominator: 2 },
  steps: 4,
};

it('integrates speed at exact NTSC boundaries and rejects unsupported mappings', () => {
  const clips = speedRamp({
    ...ramp,
    frameRate: { numerator: 30000, denominator: 1001 },
  });
  expect(clips.map((c) => c.at)).toEqual([0, 6, 12, 18]);
  expect(clips[0]!.speed).toEqual({ numerator: 5, denominator: 8 });
  expect(clips.at(-1)!.sourceOut).toEqual({
    numerator: 1001,
    denominator: 1250,
  });
  for (const [i, c] of clips.slice(1).entries())
    expect(c.sourceIn).toEqual(clips[i]!.sourceOut);
  for (const [frame, source] of [
    [0, 6],
    [2, 2],
    [2, 1],
    [2, 15],
  ] as const)
    expect(() =>
      timeRemap({
        ...base,
        points: [
          { frame: 0, source: 2 },
          { frame, source },
        ],
      }),
    ).toThrow();
  expect(() => speedRamp({ ...ramp, steps: 25 })).toThrow();
  expect(() => speedRamp({ ...ramp, duration: 300, steps: 129 })).toThrow();
});

it('keeps exact source offsets across uneven steps of a slowing ramp', () => {
  const clips = speedRamp({
    ...ramp,
    at: 7,
    sourceIn: 12,
    duration: 5,
    steps: 2,
    startSpeed: ramp.endSpeed,
    endSpeed: ramp.startSpeed,
    muted: false,
  });
  // At frame 2 the speed has fallen from 1.5 to 1.1. The first two
  // frames consume 2.6 source frames, so the join is at 14.6 / 24 s.
  const joinTime = { numerator: 73, denominator: 120 };
  expect(clips).toMatchObject([
    {
      at: 7,
      muted: false,
      sourceIn: { numerator: 1, denominator: 2 },
      sourceOut: joinTime,
      speed: { numerator: 13, denominator: 10 },
    },
    {
      at: 9,
      muted: false,
      sourceIn: joinTime,
      sourceOut: { numerator: 17, denominator: 24 },
      speed: { numerator: 4, denominator: 5 },
    },
  ]);
});

it(
  'samples the ramp across a source color cut in the exported video',
  () =>
    fixture(async (dir) => {
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        "color=red:s=96x64:r=24:d=1,drawbox=c=blue:t=fill:enable='gte(n,10)'",
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=1',
        '-c:v',
        'libx264',
        join(dir, 'source.mp4'),
      ]);
      const file = join(dir, 'ramp.video.ts');
      await writeFile(
        file,
        `import {speedRamp} from '@opencut/sdk';
 export default {canvas:{width:96,height:64,frameRate:24,durationFrames:24},assets:{source:{kind:'video',path:'source.mp4'}},tracks:[{id:'picture',type:'video',clips:speedRamp(${JSON.stringify(ramp)})}]};`,
      );
      const output = join(dir, 'out.mp4');
      await renderCompiledVideo(await compileVideo(file), output);
      const frames = execFileSync('ffmpeg', [
        '-v',
        'error',
        '-i',
        output,
        '-vf',
        'scale=1:1',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        'pipe:1',
      ]);
      const audio = execFileSync('ffmpeg', [
        '-v',
        'error',
        '-i',
        output,
        '-map',
        '0:a',
        '-ac',
        '1',
        '-ar',
        '48000',
        '-f',
        's16le',
        'pipe:1',
      ]);
      for (let start = 0; start < 48000; start += 12000) {
        let energy = 0;
        for (let n = start; n < start + 12000; n++)
          energy += audio.readInt16LE(n * 2) ** 2;
        expect(Math.sqrt(energy / 12000)).toBeGreaterThan(500);
      }
      expect(frames.length).toBe(24 * 3);
      expect(frames[12 * 3]).toBeGreaterThan(200);
      expect(frames[16 * 3 + 2]).toBeGreaterThan(200);
    }),
  30000,
);

it(
  'limits the combined signal once and rejects inconsistent bus settings',
  () =>
    fixture(async (dir) => {
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=1',
        '-af',
        'volume=4',
        join(dir, 'tone.wav'),
      ]);
      const file = join(dir, 'mix.video.ts');
      async function measure(mode: string) {
        const tracks = ['a', 'b'].map((id) => {
          const effects = [
            {
              type: 'limiter',
              ceiling: mode === 'invalid' && id === 'b' ? -12 : -20,
            },
          ];
          return {
            id,
            type: 'audio',
            ...(mode !== 'single' && { audioBus: { id: 'pair', effects } }),
            clips: [
              {
                id: 'tone' + id,
                at: 0,
                asset: 'tone',
                sourceOut: 24,
                ...(mode === 'single' && { effects }),
              },
            ],
          };
        });
        await writeFile(
          file,
          'export default ' +
            JSON.stringify({
              canvas: {
                width: 96,
                height: 64,
                durationFrames: 24,
                frameRate: 24,
              },
              assets: { tone: { kind: 'audio', path: 'tone.wav' } },
              tracks,
            }),
        );
        const output = join(dir, mode + '.mp4');
        await renderCompiledVideo(await compileVideo(file), output);
        const samples = execFileSync('ffmpeg', [
          '-v',
          'error',
          '-i',
          output,
          '-map',
          '0:a',
          '-ac',
          '1',
          '-ar',
          '48000',
          '-f',
          's16le',
          'pipe:1',
        ]);
        let energy = 0;
        for (let n = 12000; n < 36000; n++)
          energy += samples.readInt16LE(n * 2) ** 2;
        return Math.sqrt(energy / 24000);
      }
      const separate = await measure('single');
      const grouped = await measure('group');
      process.stdout.write(
        'Synthetic limiter RMS ' + JSON.stringify({ separate, grouped }) + '\n',
      );
      expect(grouped).toBeGreaterThan(500);
      expect(grouped / separate).toBeCloseTo(0.5, 1);
      await expect(measure('invalid')).rejects.toThrow(/bus/i);
    }),
  30000,
);

it(
  'merges fetched and offline edits without evaluating, overwriting or publishing source',
  () =>
    fixture(async (dir) => {
      const git = (cwd: string, ...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.invalid',
            '-c',
            'commit.gpgsign=false',
            '-c',
            'core.hooksPath=/dev/null',
            ...args,
          ],
          { cwd },
        );
      const base =
        "throw new Error('do not run');\nconst a=1;\nconst b=2;\nconst c=3;\nexport default {a,b,c};\n";
      const file = join(dir, 'work.video.ts');
      const peer = join(dir, 'peer');
      const incoming = join(peer, 'work.video.ts');
      const original = join(dir, 'base.video.ts');
      const output = join(dir, 'new.video.ts');
      git(dir, 'init', '-q', '-b', 'main');
      await writeFile(file, base);
      await writeFile(original, base);
      git(dir, 'add', 'work.video.ts');
      git(dir, 'commit', '-qm', 'base');
      git(dir, 'clone', '-q', dir, peer);
      await writeFile(incoming, base.replace('c=3', 'c=5'));
      git(peer, 'commit', '-qam', 'peer');
      git(dir, 'fetch', '-q', peer, 'main:refs/remotes/peer/main');
      const local = base.replace('a=1', 'a=4');
      await writeFile(file, local);
      const run = (...args: string[]) =>
        spawnSync(
          process.execPath,
          [cliEntry, 'timeline', 'merge', file, ...args, '--json'],
          { encoding: 'utf8', cwd: dir },
        );
      const result = run('--branch', 'peer/main', '--output', output);
      expect(result.status, result.stderr + result.stdout).toBe(0);
      const merged = await readFile(output, 'utf8');
      expect(merged).toBe(local.replace('c=3', 'c=5'));
      expect(
        (await mergeVideoSource(file, { base: original, incoming })).text,
      ).toBe(merged);
      expect(run('--branch', 'peer/main', '--output', file).status).not.toBe(0);
      await writeFile(incoming, base.replace('a=1', 'a=5'));
      const conflict = run(
        '--base',
        original,
        '--incoming',
        incoming,
        '--output',
        join(dir, 'conflict.video.ts'),
      );
      expect(conflict.status).toBe(1);
      expect(JSON.parse(conflict.stdout).text).toContain('<<<<<<< local');
      await expect(
        readFile(join(dir, 'conflict.video.ts')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await writeFile(incoming, base + 'const invalid = ;');
      await expect(
        mergeVideoSource(file, { base: original, incoming }),
      ).rejects.toThrow(/syntax/);
      expect(await readFile(file, 'utf8')).toBe(local);
    }),
  20000,
);

it(
  'scales still source spans without attaching playback speed to text, images or SVGs',
  () =>
    fixture(async (dir) => {
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=red:s=96x64',
        '-frames:v',
        '1',
        join(dir, 'red.png'),
      ]);
      await writeFile(
        join(dir, 'badge.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="64"><rect width="96" height="64" fill="#0000ff"/></svg>',
      );
      const file = join(dir, 'stills.video.ts');
      await writeFile(
        file,
        `import {placeSequence} from '@opencut/sdk';
      const assets={red:{kind:'image',path:'red.png'},badge:{kind:'graphic',renderer:'svg',path:'badge.svg'}};
      const title={text:{content:'Hi'},at:0,sourceOut:48};
      const still={asset:'red',at:0,sourceIn:12,sourceOut:60};
      const speed={numerator:2,denominator:1};
      const options={frameRate:30,localFrameRate:24,at:0,speed};
      const simple=placeSequence({tracks:[
        {type:'text',id:'text',clips:[{...title,id:'title'}]},
        {type:'image',id:'image',clips:[{...still,id:'photo'}]}
      ]},{...options,scope:'simple'});
      const mixed=placeSequence({tracks:[{type:'video',id:'mixed',clips:[
        {...title,id:'caption'},
        {...still,id:'photo',at:48},
        {...still,id:'logo',at:96,asset:'badge'}
      ]}]},{...options,scope:'mixed',assets});
      export default {assets,canvas:{width:96,height:64,frameRate:30,durationFrames:90},tracks:[...simple.tracks,...mixed.tracks]};`,
      );
      const video = await compileVideo(file);
      expect(video.project.clips).toHaveLength(5);
      for (const clip of video.project.clips) {
        expect(clip.speed).toBeUndefined();
        expect(clip.sourceIn).toEqual(
          clip.text
            ? { numerator: 0, denominator: 1 }
            : { numerator: 1, denominator: 2 },
        );
        expect(clip.sourceOut).toEqual(
          clip.text
            ? { numerator: 1, denominator: 1 }
            : { numerator: 3, denominator: 2 },
        );
      }
      const plan = await video.resolveRender();
      expect(plan.visualClips.map((c) => c.frameCount)).toEqual([
        30, 30, 30, 30, 30,
      ]);
    }),
  30000,
);

it(
  'reports changes through the bus reverb tail while keeping dry edits clip-local',
  () =>
    fixture(async (dir) => {
      const {
        compareRevisionTimelines,
        inspectVideoRevision,
        revisionRenderSettings,
      } = await import('@opencut/core/video');
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=1',
        join(dir, 'tone.wav'),
      ]);
      const file = join(dir, 'revision.video.ts');
      async function inspect(
        mix: number | undefined,
        volume = 1,
        render?: string,
      ) {
        const audioBus =
          mix === undefined
            ? undefined
            : { id: 'room', effects: [{ type: 'reverb', mix }] };
        await writeFile(
          file,
          'export default ' +
            JSON.stringify({
              canvas: {
                width: 96,
                height: 64,
                frameRate: 24,
                durationFrames: 48,
              },
              assets: { tone: { kind: 'audio', path: 'tone.wav' } },
              tracks: [
                {
                  type: 'audio',
                  id: 'sound',
                  audioBus,
                  clips: [
                    {
                      id: 'tone-clip',
                      asset: 'tone',
                      at: 0,
                      sourceOut: 24,
                      volume,
                    },
                  ],
                },
              ],
            }),
        );
        const video = await compileVideo(file);
        if (render) await renderCompiledVideo(video, render);
        return (
          await inspectVideoRevision(
            video,
            join(dir, 'out.mp4'),
            revisionRenderSettings({ encoder: 'software' }),
          )
        ).timeline;
      }
      const loudPath = join(dir, 'loud.mp4');
      const quietPath = join(dir, 'quiet.mp4');
      const wet = await inspect(0.4, 1, loudPath);
      const tail = await inspect(0.1, 1, quietPath);
      // Between 50 and 65 ms after the dry clip ends only the final echo remains.
      function tailEnergy(path: string) {
        const pcm = execFileSync('ffmpeg', [
          '-v',
          'error',
          '-i',
          path,
          '-map',
          '0:a',
          '-ac',
          '1',
          '-ar',
          '48000',
          '-f',
          's16le',
          'pipe:1',
        ]);
        let energy = 0;
        for (let i = 50400; i < 51120; i++)
          energy += pcm.readInt16LE(i * 2) ** 2;
        return energy;
      }
      expect(tailEnergy(loudPath)).toBeGreaterThan(2 * tailEnergy(quietPath));
      const quieter = await inspect(0.4, 0.5);
      for (const changed of [tail, quieter]) {
        const { ranges } = compareRevisionTimelines(wet, changed);
        expect(
          ranges.some(
            (r) =>
              r.affects === 'audio' && r.startFrame <= 24 && r.endFrame >= 26,
          ),
        ).toBe(true);
        expect(ranges.every((r) => r.affects === 'audio')).toBe(true);
      }
      expect(compareRevisionTimelines(wet, await inspect(0.4)).ranges).toEqual(
        [],
      );
      const dry = compareRevisionTimelines(
        await inspect(undefined),
        await inspect(undefined, 0.5),
      );
      expect(dry.ranges).toMatchObject([
        { affects: 'audio', startFrame: 0, endFrame: 24 },
      ]);
    }),
  30000,
);
