import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';

export interface TrimRange {
  start: number;
  end: number;
  rate: number;
}
const probeSchema = z.object({
  chapters: z.array(z.unknown()).max(0),
  streams: z
    .array(
      z.object({
        codec_type: z.enum(['video', 'audio']),
        codec_name: z.string(),
        start_time: z.string().optional(),
        pix_fmt: z.string().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        sample_aspect_ratio: z.string().optional(),
        color_range: z.string().optional(),
        color_space: z.string().optional(),
        color_transfer: z.string().optional(),
        color_primaries: z.string().optional(),
        field_order: z.string().optional(),
        sample_rate: z.string().optional(),
        channels: z.number().optional(),
        channel_layout: z.string().optional(),
        sample_fmt: z.string().optional(),
        time_base: z.string(),
        side_data_list: z.array(z.unknown()).max(0).optional(),
      }),
    )
    .min(1)
    .max(2),
});
function tool(name: string, args: string[]) {
  return execFileSync(name, ['-v', 'error', ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
function probe(path: string, rate: number) {
  const { streams } = probeSchema.parse(
    JSON.parse(
      tool('ffprobe', ['-show_streams', '-show_chapters', '-of', 'json', path]),
    ),
  );
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  if (
    streams.length !== Number(!!video) + Number(!!audio) ||
    streams.some((s) => Number(s.start_time ?? 0) !== 0)
  )
    throw new Error('Unsupported track count or nonzero origin.');
  if (
    audio &&
    (!['pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le'].includes(
      audio.codec_name,
    ) ||
      Number(audio.sample_rate) % rate !== 0 ||
      ![1, 2].includes(audio.channels ?? 0))
  )
    throw new Error('Trimming requires aligned mono or stereo PCM.');
  if (audio) {
    const layout = audio.channels === 1 ? 'mono' : 'stereo';
    if (audio.channel_layout && audio.channel_layout !== layout)
      throw new Error('Unsupported channel mapping.');
    audio.channel_layout = layout;
    if (audio.time_base !== '1/' + audio.sample_rate)
      throw new Error('Unsupported sample clock.');
    const samples = tool('ffprobe', [
      '-select_streams',
      'a:0',
      '-show_frames',
      '-show_entries',
      'frame=pts,nb_samples',
      '-of',
      'json',
      path,
    ]);
    let next = 0;
    for (const frame of z
      .object({
        frames: z.array(z.object({ pts: z.number(), nb_samples: z.number() })),
      })
      .parse(JSON.parse(samples)).frames) {
      if (frame.pts !== next) throw new Error('Discontinuous PCM.');
      next += frame.nb_samples;
    }
  }
  let frames = 0;
  if (video) {
    if (video.field_order && video.field_order !== 'progressive')
      throw new Error('Interlaced source.');
    const [n, d] = video.time_base.split('/').map(Number);
    const ticks = d! / (n! * rate);
    const pts = tool('ffprobe', [
      '-select_streams',
      'v:0',
      '-show_frames',
      '-show_entries',
      'frame=pts',
      '-of',
      'json',
      path,
    ]);
    const timeline = z
      .object({ frames: z.array(z.object({ pts: z.number() })) })
      .parse(JSON.parse(pts)).frames;
    if (
      !Number.isInteger(ticks) ||
      !timeline.length ||
      timeline.some(({ pts }, i) => pts !== i * ticks)
    )
      throw new Error('Source must match the shot clock exactly.');
    frames = timeline.length;
  }
  return { video, audio, frames };
}
export function trimLosslessly(
  input: string,
  output: string,
  { start, end, rate }: TrimRange,
) {
  const { video, audio, frames } = probe(input, rate);
  if ((video && end > frames) || Boolean(video) !== output.endsWith('.mov'))
    throw new Error('Source range or kind mismatch.');
  const vf = [
    '-vf',
    `trim=start_frame=${start}:end_frame=${end},setpts=PTS-STARTPTS`,
  ];
  const samples = Number(audio?.sample_rate) / rate;
  const af = [
    '-af',
    `atrim=start_sample=${start * samples}:end_sample=${end * samples},asetpts=PTS-STARTPTS`,
  ];
  const read = ['-nostdin', '-noautorotate', '-i', input];
  tool('ffmpeg', [
    '-n',
    ...read,
    '-map',
    '0',
    ...(video
      ? [
          ...vf,
          '-fps_mode',
          'passthrough',
          '-c:v',
          'ffv1',
          '-pix_fmt',
          video.pix_fmt!,
        ]
      : []),
    ...(audio ? [...af, '-c:a', audio.codec_name] : []),
    output,
  ]);
  const compact = probe(output, rate);
  const same = (a: unknown, b: unknown) => {
    if (!isDeepStrictEqual(a, b))
      throw new Error('Trim changed decoded content or presentation metadata.');
  };
  if (video) {
    const props = (v: typeof video) => [
      v.width,
      v.height,
      v.pix_fmt,
      v.color_range,
      v.color_space,
      v.color_transfer,
      v.color_primaries,
      v.sample_aspect_ratio,
    ];
    same(props(video), props(compact.video!));
    same(compact.frames, end - start);
    const hash = ['-an', '-c:v', 'rawvideo', '-f', 'hash', '-'];
    same(
      tool('ffmpeg', [...read, ...vf, ...hash]),
      tool('ffmpeg', ['-i', output, ...hash]),
    );
  }
  if (audio) {
    same(audio, compact.audio);
    const hash = ['-vn', '-c:a', audio.codec_name, '-f', 'hash', '-'];
    same(
      tool('ffmpeg', [...read, ...af, ...hash]),
      tool('ffmpeg', ['-i', output, ...hash]),
    );
    const count = Number(
      tool('ffprobe', [
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=duration_ts',
        '-of',
        'csv=p=0',
        output,
      ]),
    );
    same(count, (end - start) * samples);
  }
}
