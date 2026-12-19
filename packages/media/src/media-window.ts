import sharp from 'sharp';
import { link, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  audioSourceDuration,
  audioSourceSeek,
  probeMedia,
  videoSourceDuration,
} from './probe.js';
import { MediaError, quietFfmpeg, runMediaTool } from './process.js';
import { assertSourceIdentity, sourceIdentity } from './source-integrity.js';
import { withOutputScratch } from './output-scratch.js';

const width = 192,
  height = 144;
const rate = 16000;
const frameBytes = width * height * 3;
const waveHeight = 64;
const db = (level: number) =>
  level ? Math.round(200 * Math.log10(level)) / 10 : null;

function measureAudioBin(
  audio: Buffer,
  stride: number,
  first: number,
  last: number,
  waveform?: Int8Array,
) {
  let peak = 0,
    power = 0,
    n = 0;
  for (let j = first; j < last && (j + 1) * stride <= audio.length; j++) {
    const left = audio.readInt16LE(j * stride) / 32768,
      right = stride === 2 ? left : audio.readInt16LE(j * stride + 2) / 32768;
    const amplitude = Math.max(Math.abs(left), Math.abs(right));
    peak = Math.max(peak, amplitude);
    power += (left * left + right * right) / 2;
    n++;
    if (waveform) {
      const x = Math.floor(((j - first) * width) / (last - first));
      const radius = Math.round(Math.sqrt(amplitude) * (waveHeight / 2 - 1));
      waveform[x] = Math.max(waveform[x]!, radius);
    }
  }
  return {
    samples: n,
    peakDbfs: db(peak),
    rmsDbfs: n ? db(Math.sqrt(power / n)) : null,
  };
}

export async function inspectMediaWindow(
  file: string,
  start: number,
  end: number,
  count: number,
  output: string | undefined,
  signal: AbortSignal,
  expectedIdentity?: string,
) {
  const length = end - start;
  const tolerance = 1e-9;
  if (!(
    Number.isFinite(start) &&
    start >= 0 &&
    length >= 0.1 - tolerance &&
    length <= 30 + tolerance &&
    Number.isInteger(count) &&
    count >= 1 &&
    count <= 12
  ))
    throw new MediaError('Choose a 0.1–30 second window and 1–12 samples.');
  const path = resolve(file);
  const identity = expectedIdentity ?? sourceIdentity(path);
  if (expectedIdentity) assertSourceIdentity(path, identity, 'window sampling');
  const media = await probeMedia(path, signal, { localMediaOnly: true });
  const duration = videoSourceDuration(media) ?? audioSourceDuration(media);
  if (
    (!media.video && !media.audio) ||
    (duration !== null && end > duration + 0.000001)
  )
    throw new MediaError('Select a window inside the media.');
  const args = [
    ...quietFfmpeg,
    '-protocol_whitelist',
    'file',
    '-ss',
    audioSourceSeek(media, start).toFixed(6),
    '-t',
    length.toFixed(6),
    '-i',
    path,
  ];
  const frames = media.video
    ? await runMediaTool(
        'ffmpeg',
        [
          ...args,
          '-map',
          '0:' + media.video.index,
          '-vf',
          'fps=' +
            (count / length).toFixed(9) +
            `:start_time=0:round=near:eof_action=pass,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,format=rgb24`,
          '-frames:v',
          String(count),
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        frameBytes * count + 65536,
        60000,
        { signal },
      )
    : undefined;
  const audio = media.audio
    ? await runMediaTool(
        'ffmpeg',
        [
          ...args,
          '-map',
          '0:' + media.audio.index,
          '-af',
          `aresample=${rate}:async=1:first_pts=0`,
          '-ac',
          media.audio.channels === 1 ? '1' : '2',
          '-f',
          's16le',
          'pipe:1',
        ],
        4 * 1024 * 1024,
        60000,
        { signal },
      )
    : undefined;
  if (identity !== sourceIdentity(path))
    throw new MediaError('Media changed during inspection.');
  const sheetWidth = count * width;
  const sheetHeight = (frames ? height : 0) + (audio ? waveHeight : 0);
  const sheet = output
    ? Buffer.alloc(sheetWidth * sheetHeight * 3, 20)
    : undefined;
  const stride = media.audio?.channels === 1 ? 2 : 4;
  const bins = Array.from({ length: count }, (_, i) => {
    const time = Number((start + (i * length) / count).toFixed(6));
    const frame = frames?.subarray(i * frameBytes, (i + 1) * frameBytes);
    let meanRgb: number | undefined;
    if (frame?.length) {
      let sum = 0;
      for (const byte of frame) sum += byte;
      meanRgb = Math.round(sum / frameBytes);
      if (sheet)
        for (let y = 0; y < height; y++)
          frame.copy(
            sheet,
            (y * sheetWidth + i * width) * 3,
            y * width * 3,
            (y + 1) * width * 3,
          );
    }
    const first = Math.round((rate * i * length) / count);
    const last = Math.round((rate * (i + 1) * length) / count);
    const waveform = sheet && audio ? new Int8Array(width).fill(-1) : undefined;
    const levels =
      audio && measureAudioBin(audio, stride, first, last, waveform);
    if (sheet && waveform) {
      const center = sheetHeight - waveHeight / 2;
      for (const [x, radius] of waveform.entries()) {
        for (let y = -radius; y <= radius; y++)
          sheet.writeUIntBE(
            0x59d3c5,
            ((center + y) * sheetWidth + i * width + x) * 3,
            3,
          );
      }
    }
    return {
      start: time,
      ...(frames && { meanRgb: meanRgb ?? null }),
      ...levels,
    };
  });
  if (sheet && output)
    await withOutputScratch(
      dirname(resolve(output)),
      'opencut-window-',
      async (dir) => {
        const staged = join(dir, 'sheet.png');
        await writeFile(
          staged,
          await sharp(sheet, {
            raw: { width: sheetWidth, height: sheetHeight, channels: 3 },
          })
            .png()
            .toBuffer(),
          { signal },
        );
        signal.throwIfAborted();
        assertSourceIdentity(path, identity, 'window publication');
        await link(staged, resolve(output));
      },
    );
  return { start, end, video: !!frames, audio: !!audio, bins, output };
}
