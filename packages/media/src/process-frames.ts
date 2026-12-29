import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import sharp from 'sharp';
import { readBoundedFile } from './bounded-file.js';
import { enhancementBackendVersion, upscaleFrameBatch } from './enhance.js';
import { failMedia, MediaError } from './media-error.js';
import { recipeBackendVersion } from './recipe-process.js';

function pattern(path: string, output: boolean) {
  const name = basename(path);
  const extension = extname(name).toLowerCase();
  const match = /^([^%]*)%(?:0([1-9]|1[0-5]))?d([^%]*)$/.exec(name);
  if (
    !match ||
    !(output ? ['.png'] : ['.png', '.jpg', '.jpeg']).includes(extension)
  )
    failMedia(
      `Expected one %d or %04d in a ${output ? 'PNG' : 'PNG or JPEG'} filename: ${path}`,
    );
  const [, prefix = '', digits, suffix = ''] = match;
  const width = Number(digits ?? 1);
  const format = (n: number) =>
    prefix + String(n).padStart(width, '0') + suffix;
  return {
    extension,
    format,
    parse(name: string) {
      const value = name.slice(prefix.length, -suffix.length);
      if (
        !/^\d+$/.test(value) ||
        !name.startsWith(prefix) ||
        !name.endsWith(suffix)
      )
        return;
      const n = Number(value);
      if (!Number.isSafeInteger(n) || format(n) !== name)
        failMedia(`Invalid sequence numbering: ${name}`);
      return n;
    },
  };
}

const digest = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');

async function regular(path: string) {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (stat && !stat.isFile()) failMedia(`Expected a regular file: ${path}`);
  return !!stat;
}

function read(path: string, signal: AbortSignal, maxBytes = 64 * 1024 ** 2) {
  return readBoundedFile(path, {
    signal,
    maxBytes,
    checkModificationTime: true,
    invalidFile: () => new MediaError(`Invalid or oversized file: ${path}`),
    changedFile: () =>
      new MediaError(`File changed during processing: ${path}`),
  });
}

const darwinOExlock = 0x20;

async function lockPublication(directory: string, signal: AbortSignal) {
  if (process.platform !== 'darwin')
    failMedia('Frame publication requires macOS.');
  const flags =
    constants.O_RDONLY |
    constants.O_DIRECTORY |
    constants.O_NONBLOCK |
    darwinOExlock;
  const deadline = performance.now() + 10_000;
  for (;;) {
    signal.throwIfAborted();
    try {
      return await open(directory, flags);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
      if (performance.now() >= deadline)
        failMedia(`Frame output is busy: ${directory}`);
      await delay(25, undefined, { signal });
    }
  }
}

async function verifiedRecord(
  destination: string,
  receipt: string,
  signal: AbortSignal,
) {
  const records = (await regular(receipt))
    ? (await read(receipt, signal, 259)).toString().split('\n')
    : [];
  if (records.some((record) => !/^[a-f0-9]{64} [a-f0-9]{64}$/.test(record)))
    failMedia(`Invalid frame receipt: ${receipt}`);
  if (!(await regular(destination))) return;
  const hash = digest(await read(destination, signal));
  const record = records.find((line) => line.endsWith(' ' + hash));
  if (!record)
    failMedia(`Refusing to replace unverified output: ${destination}`);
  return record;
}

interface Frame {
  source: string;
  destination: string;
  receipt: string;
  key: string;
  previous: string | undefined;
}

interface Options {
  signal: AbortSignal;
  overwrite: boolean;
  onProgress: (event: {
    completed: number;
    total: number;
    reused: number;
  }) => void;
}

export async function processFrames(
  input: string,
  output: string,
  { signal, overwrite, onProgress }: Options,
) {
  const source = pattern(input, false);
  const target = pattern(output, true);
  const root = await realpath(dirname(input));
  const numbers = (await readdir(root))
    .map(source.parse)
    .filter((n) => n !== undefined)
    .sort((a, b) => a - b);
  const first = numbers[0];
  if (first === undefined) failMedia(`No frames match ${input}`);
  for (const [i, n] of numbers.entries())
    if (n !== first + i) failMedia(`Missing frame ${source.format(first + i)}`);
  const backend = digest(
    JSON.stringify([
      'frames-v1-fast-2',
      await enhancementBackendVersion(signal),
      await recipeBackendVersion(signal),
    ]),
  );
  await mkdir(dirname(output), { recursive: true });
  const directory = await realpath(dirname(output));
  if (directory === root)
    failMedia('Use separate input and output directories.');
  const last = numbers.at(-1)!;
  for (const name of await readdir(directory)) {
    const n = target.parse(name);
    if (n !== undefined && (n < first || n > last))
      failMedia(`Unexpected output frame outside the input range: ${name}`);
  }
  let width = 0,
    height = 0,
    completed = 0,
    reused = 0;
  function complete() {
    completed++;
    onProgress({ completed, total: numbers.length, reused });
  }
  let batch: Frame[] = [];
  let batchExtension = source.extension;
  let scratch: string | undefined;
  async function flush() {
    if (!scratch || !batch.length) return;
    const work = scratch;
    await upscaleFrameBatch(
      work,
      batchExtension,
      width,
      height,
      batch.length,
      signal,
    );
    const lock = await lockPublication(directory, signal);
    try {
      for (const [index, frame] of batch.entries()) {
        const result = join(work, `result${index}.png`);
        const bytes = await read(result, signal);
        const metadata = await sharp(bytes).metadata();
        if (
          metadata.format !== 'png' ||
          metadata.width !== width * 2 ||
          metadata.height !== height * 2
        )
          failMedia(`Incorrect output dimensions for ${frame.source}`);
        const current = await verifiedRecord(
          frame.destination,
          frame.receipt,
          signal,
        );
        if (current !== frame.previous)
          failMedia(`Output changed: ${frame.destination}`);
        const receipt = join(work, 'receipt');
        const next = frame.key + ' ' + digest(bytes);
        await writeFile(
          receipt,
          frame.previous ? next + '\n' + frame.previous : next,
        );
        signal.throwIfAborted();
        await rename(receipt, frame.receipt);
        if (frame.previous) {
          await rename(result, frame.destination);
          await writeFile(receipt, next);
          await rename(receipt, frame.receipt);
        } else await link(result, frame.destination);
        complete();
      }
    } finally {
      await lock.close();
    }
    await rm(work, { recursive: true, force: true });
    scratch = undefined;
    batch = [];
  }
  try {
    for (const n of numbers) {
      signal.throwIfAborted();
      const path = join(root, source.format(n));
      if (!(await regular(path))) failMedia(`Missing frame: ${path}`);
      const bytes = await read(path, signal);
      const name = target.format(n);
      const destination = join(directory, name);
      const receipt = join(directory, '.' + name + '.opencut');
      const previous = await verifiedRecord(destination, receipt, signal);
      const image = sharp(bytes, { limitInputPixels: 1920 * 1080 });
      const meta = await image
        .metadata()
        .catch((cause: unknown) =>
          failMedia(`Cannot read frame: ${path}`, { cause }),
        );
      width ||= meta.width;
      height ||= meta.height;
      if (
        meta.format !== (source.extension === '.png' ? 'png' : 'jpeg') ||
        meta.depth !== 'uchar' ||
        meta.space !== 'srgb' ||
        (meta.orientation ?? 1) !== 1 ||
        (meta.pages ?? 1) !== 1 ||
        Math.max(width, height) > 1920 ||
        Math.min(width, height) > 1080 ||
        width !== meta.width ||
        height !== meta.height ||
        width % 2 ||
        height % 2 ||
        (meta.hasAlpha && !(await image.stats()).isOpaque)
      )
        failMedia(
          `Expected matching opaque 8-bit RGB frames with even dimensions and no rotation: ${path}`,
        );
      const profileVersion = meta.hasProfile
        ? 'icc-srgb-v1:' + JSON.stringify(sharp.versions)
        : '';
      const key = digest(backend + profileVersion + digest(bytes));
      if (previous?.startsWith(key + ' ')) {
        reused++;
        complete();
        continue;
      }
      if (previous && !overwrite)
        failMedia(
          `Stale frame: ${destination}. Use --overwrite to rebuild changed frames.`,
        );
      const extension = meta.hasProfile ? '.png' : source.extension;
      if (extension !== batchExtension) await flush();
      batchExtension = extension;
      const staged = meta.hasProfile
        ? await image
            .toColourspace('srgb')
            .removeAlpha()
            .png({ compressionLevel: 1 })
            .toBuffer()
        : bytes;
      scratch ??= await mkdtemp(join(directory, '.opencut-frames-'));
      await writeFile(
        join(scratch, 'source' + batch.length + batchExtension),
        staged,
        { signal },
      );
      batch.push({ source: path, destination, receipt, key, previous });
      if (batch.length === 16) await flush();
    }
    await flush();
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
  return {
    output,
    frames: completed,
    reused,
    width: width * 2,
    height: height * 2,
    first,
    last,
  };
}
