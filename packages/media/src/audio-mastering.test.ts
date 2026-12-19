import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { deliverMasterRange } from './audio-mastering.js';
import * as processTools from './process.js';

test('AAC trials and cropped delivery use their own frame counts and mono format', async ({
  onTestFinished,
}) => {
  const folder = await mkdtemp(join(tmpdir(), 'master-test-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const runner = vi
    .spyOn(processTools, 'runMediaTool')
    .mockImplementation(async (_, args, _buffer, _timeout, control) => {
      const path = args.at(-1)!;
      if (path === '-')
        control?.onDiagnostics?.(
          '{"input_i":"-16","input_tp":"-12","input_lra":"1"}',
        );
      else if (path.endsWith('.m4a')) await writeFile(path, 'aac');
      else
        await writeFile(
          path,
          new Float32Array(
            basename(path).startsWith('master-range-') ? 22050 : 44100,
          ).fill(0.1),
        );
      return Buffer.alloc(0);
    });
  onTestFinished(() => {
    runner.mockRestore();
  });
  const { report, path } = await deliverMasterRange(
    new Float32Array(96000).fill(0.1),
    folder,
    {
      integratedLufs: -16,
      truePeakDbtp: -1,
      toleranceLu: 1,
      maxGainDb: 6,
      maxReductionDb: 3,
      maxLraLossLu: 2,
    },
    { audioSampleRate: 44100, audioChannels: 1, audioBitrateKbps: 128 },
    { base: 48000, from: 12000, to: 36000 },
    [],
  );
  expect(report.master).toMatchObject({
    pcmFrames: 44100,
    decodedFrames: 44100,
  });
  expect(report.masterRange).toMatchObject({
    startFrame: 11025,
    endFrame: 33075,
  });
  const calls = runner.mock.calls.map(([, args]) => args);
  const encodes = calls.filter((args) => args.at(-1)?.endsWith('.m4a'));
  expect(encodes).toHaveLength(2);
  expect(encodes[1]?.at(-1)).toBe(path);
  const format = ['-f', 'f32le', '-ar', '44100', '-ac', '1'];
  for (const [index, args] of encodes.entries()) {
    const encoded = args.at(-1)!;
    const stem = encoded.slice(0, -4);
    expect(args.slice(args.indexOf('-i') - 6)).toEqual([
      ...format,
      '-i',
      stem + '.f32',
      '-map',
      '0:a:0',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '44100',
      '-ac',
      '1',
      '-threads',
      '1',
      '-f',
      'mp4',
      encoded,
    ]);
    const decoded = stem + '-decoded.f32';
    const decode = calls.find((call) => call.at(-1) === decoded)!;
    const frames = index === 0 ? 44100 : 22050;
    expect(decode.slice(decode.indexOf('-i'))).toEqual([
      '-i',
      encoded,
      '-map',
      '0:a:0',
      '-af',
      `aresample=44100,atrim=end_sample=${frames + 1024}`,
      '-c:a',
      'pcm_f32le',
      ...format,
      decoded,
    ]);
    expect(
      calls.find((call) => call.includes(decoded) && call.at(-1) === '-'),
    ).toContainEqual(expect.stringContaining(`atrim=end_sample=${frames},`));
  }
});
