import { measureAudioLoudness } from './audio-mastering.js';
import { MediaError, runMediaTool } from './process.js';

const centers = [31.25, 62.5, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

const graph = [
  `[0:a:0]asplit=${centers.length + 1}[full]${centers.map((_, i) => `[b${i}]`).join('')}`,
  '[full]astats@full=measure_perchannel=none:measure_overall=Peak_level+RMS_level[out]',
  ...centers.map(
    (hz, i) =>
      `[b${i}]bandpass=f=${hz}:t=o:w=1,astats@band${i}=measure_perchannel=none:measure_overall=RMS_level,anullsink`,
  ),
].join(';');

// Keep channels separate through the filters. Summing to mono before measuring
// would erase opposite-polarity material. Only aggregate statistics leave FFmpeg.
export async function inspectMixFile(path: string, signal?: AbortSignal) {
  const loudness = await measureAudioLoudness(path, signal);
  let log = '';
  await runMediaTool(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      '-nostdin',
      '-xerror',
      '-i',
      path,
      '-filter_complex_threads',
      '1',
      '-filter_complex',
      graph,
      '-map',
      '[out]',
      '-f',
      'null',
      '-',
    ],
    undefined,
    600_000,
    {
      signal,
      stage: 'measuring mix spectrum',
      onDiagnostics(value) {
        log = value;
      },
    },
  );
  return { ...loudness, ...parseLevels(log) };
}

function parseLevels(log: string) {
  const lines = log.split('\n');
  function level(name: string, metric = 'RMS') {
    const prefix = metric + ' level dB:';
    const line = lines.find(
      (line) => line.includes('astats@' + name + ' ') && line.includes(prefix),
    );
    const value = line?.split(prefix).at(-1)?.trim();
    if (value === '-inf') return null;
    if (!value || !Number.isFinite(Number(value)))
      throw new MediaError(
        `Missing ${metric} level for ${name} in FFmpeg analysis.`,
      );
    return Number(value);
  }
  const samplePeakDbfs = level('full', 'Peak');
  const rmsDbfs = level('full');
  return {
    samplePeakDbfs,
    rmsDbfs,
    crestFactorDb:
      samplePeakDbfs === null || rmsDbfs === null
        ? null
        : samplePeakDbfs - rmsDbfs,
    spectrum: centers.map((centerHz, i) => ({
      centerHz,
      rmsDbfs: level('band' + i),
    })),
  };
}
