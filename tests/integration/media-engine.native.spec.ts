import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createEmbeddedMediaSampler,
  decodeStillFrame,
  inspectEncodedPicture,
  inspectPicturePackets,
  probeMedia,
  randomAccessFrames,
} from '../../packages/media/dist/index.js';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureDirectory } from '../fixture-paths.js';

const cli = fileURLToPath(
  new URL('../../apps/cli/dist/index.js', import.meta.url),
);
const engine = fileURLToPath(
  new URL('../../packages/media/dist/opencut-media-engine', import.meta.url),
);
const sample = fileURLToPath(
  new URL('../distribution/smoke.video.ts', import.meta.url),
);

test('native embedded windows preserve the VFR sample oracle and reuse codec starts', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'embedded-window-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tools = join(directory, 'tools');
  await mkdir(tools);
  const count = join(directory, 'starts');
  for (const tool of ['ffmpeg', 'ffprobe']) {
    const executable = execFileSync('which', [tool], {
      encoding: 'utf8',
    }).trim();
    const quoted = "'" + executable.replaceAll("'", "'\"'\"'") + "'";
    await writeFile(
      join(tools, tool),
      `#!/bin/sh
echo ${tool} >> "$OPENCUT_TEST_EMBEDDED_STARTS"
exec ${quoted} "$@"
`,
      { mode: 0o755 },
    );
  }
  for (const origin of [0, 2, -2]) {
    const path = join(directory, `vfr-${origin}.${origin < 0 ? 'ts' : 'mp4'}`);
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=128x72:r=24:d=2',
      '-copyts',
      '-vf',
      `select=not(between(n\\,8\\,14)),setpts=PTS+${origin}/TB`,
      '-fps_mode',
      'passthrough',
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-g',
      origin < 0 ? '1' : '12',
      '-bf',
      origin < 0 ? '0' : '3',
      '-avoid_negative_ts',
      'disabled',
      ...(origin < 0 ? ['-mpegts_copyts', '1'] : []),
      path,
    ]);
    const source = await probeMedia(path);
    assert.equal(source.startTimeSeconds, origin);
    const clock = Array.from({ length: 38 }, (_, frame) => ({
      numerator: BigInt(frame),
      denominator: 24n,
    }));
    const reference = new Map<number, string>();
    for (const [i, time] of clock.entries())
      reference.set(
        i,
        'data:image/png;base64,' +
          (await decodeStillFrame(source, time, false)).toString('base64'),
      );
    const previousPath = process.env.PATH;
    const previousTrace = process.env.OPENCUT_TEST_EMBEDDED_STARTS;
    await writeFile(count, '');
    process.env.PATH = [tools, previousPath ?? ''].join(delimiter);
    process.env.OPENCUT_TEST_EMBEDDED_STARTS = count;
    try {
      const sampler = createEmbeddedMediaSampler();
      for (const i of [...clock.keys(), 12, 8, 34, 0]) {
        assert.equal(
          await sampler(source, `immutable-${origin}`, clock[i]!),
          reference.get(i),
          `origin ${origin}, frame ${i}`,
        );
      }
      const starts = (await readFile(count, 'utf8')).trim().split('\n');
      assert.ok(starts.length < clock.length, JSON.stringify(starts));
      t.diagnostic(
        `origin ${origin}: ${starts.length} codec and probe starts for ${clock.length} sequential samples`,
      );

      const abort = new AbortController();
      const aborted = createEmbeddedMediaSampler();
      await aborted(source, `cancelled-${origin}`, clock[0]!);
      const pending = aborted(
        source,
        `cancelled-${origin}`,
        clock[1]!,
        abort.signal,
      );
      abort.abort();
      await assert.rejects(pending, { name: 'RenderCancelledError' });
      assert.equal(
        await aborted(source, `cancelled-${origin}`, clock[1]!),
        reference.get(1),
      );
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousTrace === undefined)
        delete process.env.OPENCUT_TEST_EMBEDDED_STARTS;
      else process.env.OPENCUT_TEST_EMBEDDED_STARTS = previousTrace;
    }
  }
});

test('native media jobs reject an incompatible protocol before opening inputs', () => {
  const { status, stdout, stderr } = spawnSync(
    engine,
    [
      '--job',
      JSON.stringify({
        protocol: 0,
        release: 'incompatible',
        job: { kind: 'countVideo', path: '/path-that-must-not-be-opened' },
      }),
    ],
    { encoding: 'utf8', timeout: 5000 },
  );
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /Incompatible OpenCut media engine/);
});

test('picture render consumes one plan while its owner pipe stays open', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'picture-plan-pipe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'picture.mp4');
  const [release, protocol] = execFileSync(engine, ['--protocol'], {
    encoding: 'utf8',
  })
    .trim()
    .split(' ');
  const request = {
    release,
    protocol: Number(protocol),
    job: { kind: 'renderPicture' },
  };
  const child = spawn(engine, ['--job', JSON.stringify(request)], {
    detached: true,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  const signal = AbortSignal.timeout(10_000);
  const finished = once(child, 'close', { signal });
  let diagnostic = '';
  child.stderr
    .setEncoding('utf8')
    .on('data', (line: string) => (diagnostic += line));
  try {
    const plan = Buffer.from(
      JSON.stringify({
        args: [
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=s=96x64:r=30',
          '-frames:v',
          '3',
          '-threads',
          '1',
          '-c:v',
          'libx264',
          path,
        ],
      }),
    );
    const header = Buffer.alloc(4);
    header.writeUInt32LE(plan.length);
    child.stdin.write(header.subarray(0, 2));
    child.stdin.write(header.subarray(2));
    child.stdin.write(plan);
    const [code] = await finished;
    assert.equal(code, 0, diagnostic);
    assert.equal((await probeMedia(path)).video?.frameCount, 3);
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    child.stdin.destroy();
  }
});

test('packet inspection retains legacy delivery hashes and safe access frames', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'engine-packets-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'picture.mp4');
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=96x64:r=30',
    '-frames:v',
    '15',
    '-c:v',
    'libx264',
    '-g',
    '5',
    '-sc_threshold',
    '0',
    '-bf',
    '2',
    '-x264-params',
    'b-adapt=0',
    path,
  ]);
  const legacy = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_packets',
        '-show_streams',
        '-show_data_hash',
        'sha256',
        '-show_entries',
        'packet=pts,dts,duration,size,data_hash:stream=time_base,extradata_hash',
        '-of',
        'json',
        path,
      ],
      { encoding: 'utf8' },
    ),
  ) as {
    packets: {
      pts: number;
      dts: number;
      duration: number;
      size: string;
      data_hash: string;
    }[];
    streams: { time_base: string; extradata_hash: string }[];
  };
  const digest = (value: unknown) =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const {
    packets,
    streams: [stream],
  } = legacy;
  assert.ok(packets[0]!.dts < 0);
  assert.ok(packets.some(({ pts }, i) => i > 0 && pts < packets[i - 1]!.pts));
  const summary = await inspectEncodedPicture(path);
  assert.equal(summary.frameCount, 15);
  assert.equal(
    summary.packetHash,
    digest([
      stream!.extradata_hash,
      packets.map(({ size, data_hash }) => [size, data_hash]),
    ]),
  );
  assert.equal(
    summary.timingHash,
    digest([
      stream!.time_base,
      packets.map(({ pts, dts, duration }) => [pts, dts, duration]),
    ]),
  );
  const detailed = await inspectPicturePackets(path, undefined, true);
  assert.equal(detailed.packets.length, summary.frameCount);
  assert.equal(detailed.packetHash, summary.packetHash);
  assert.equal(detailed.timingHash, summary.timingHash);
  assert.deepEqual(await randomAccessFrames(path, detailed), [0, 5, 10]);
  const withoutAccess = await inspectPicturePackets(path);
  assert.deepEqual(await randomAccessFrames(path, withoutAccess), [0, 5, 10]);
});

function hasExited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    throw error;
  }
}

async function awaitCondition<T>(check: () => T | Promise<T>) {
  const deadline = Date.now() + 10_000;
  do {
    const result = await check();
    if (result) return result;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the native media job to change state.');
}

test(
  'raw picture codecs flush on data EOF and stop when their owner pipe closes',
  { timeout: 15_000 },
  async (t) => {
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(join(fixtureDirectory, 'picture-codec-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const marker = join(directory, 'flushed');
    await writeFile(
      join(directory, 'ffmpeg'),
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) process.stdout.write(chunk);
writeFileSync(process.env.OPENCUT_TEST_FLUSH, String(process.pid));
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const [release, protocol] = execFileSync(engine, ['--protocol'], {
      encoding: 'utf8',
    })
      .trim()
      .split(' ');
    const child = spawn(
      engine,
      [
        '--job',
        JSON.stringify({
          release,
          protocol: Number(protocol),
          job: { kind: 'pictureCodec', args: [], input: true },
        }),
      ],
      {
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: [directory, process.env.PATH ?? ''].join(delimiter),
          OPENCUT_TEST_FLUSH: marker,
        },
      },
    );
    const closed = once(child, 'close');
    let output = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
    });
    child.stdin!.end('frame bytes');
    try {
      const codec = await awaitCondition(async () => {
        const pid = await readFile(marker, 'utf8').catch(() => '');
        if (child.exitCode !== null || child.signalCode !== null)
          assert.fail('The picture codec stopped when raw stdin ended.');
        return Number(pid) || undefined;
      });
      await awaitCondition(() => output.length > 0);
      assert.equal(output, 'frame bytes');
      child.stdio[3]!.destroy();
      assert.deepEqual(await closed, [1, null]);
      await awaitCondition(() => hasExited(codec));
    } finally {
      child.stdio[3]!.destroy();
      await closed;
    }
  },
);

test(
  'the public render stops verification after interruption, owner exit and worker failure',
  { timeout: 45_000 },
  async (t) => {
    const lookup = spawnSync('which', ['ffprobe'], { encoding: 'utf8' });
    assert.equal(lookup.status, 0, lookup.stderr);
    const realProbe = lookup.stdout.trim();
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(join(fixtureDirectory, 'engine-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(
      join(directory, 'ffprobe'),
      `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('-count_frames')) {
  writeFileSync(process.env.OPENCUT_TEST_COUNT_PID, \`\${process.pid} \${process.ppid}\`);
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(execFileSync(process.env.OPENCUT_TEST_REAL_FFPROBE, args, { stdio: ['ignore', 'pipe', 'inherit'] }));
}
`,
      { mode: 0o755 },
    );
    const output = join(directory, '旧版.mp4');
    const previous = spawnSync(
      process.execPath,
      [cli, 'render', sample, '-o', output, '--json'],
      { encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(previous.status, 0, previous.stderr);
    const original = await readFile(output);
    for (const termination of [
      'interrupt',
      'kill-owner',
      'kill-worker',
    ] as const) {
      const marker = join(directory, `probe-${termination}`);
      const cliProcess = spawn(
        process.execPath,
        [cli, 'render', sample, '-o', output, '--overwrite', '--json'],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
          env: {
            ...process.env,
            PATH: [directory, process.env.PATH ?? ''].join(delimiter),
            OPENCUT_TEST_COUNT_PID: marker,
            OPENCUT_TEST_REAL_FFPROBE: realProbe,
            XDG_CACHE_HOME: join(directory, 'cache'),
          },
        },
      );
      let diagnostic = '';
      cliProcess.stderr.setEncoding('utf8').on('data', (data: string) => {
        diagnostic = (diagnostic + data).slice(-4096);
      });
      const closed = once(cliProcess, 'close');
      let probePid: number | undefined;
      try {
        const pids = await awaitCondition(async () => {
          const ids = await readFile(marker, 'utf8').catch(() => '');
          if (cliProcess.exitCode !== null)
            assert.fail(`OpenCut exited before verification: ${diagnostic}`);
          const [codec, worker] = ids.split(' ').map(Number);
          if (codec && worker) return { codec, worker };
        });
        probePid = pids.codec;
        if (termination === 'kill-worker') {
          assert.ok(process.kill(pids.worker, 'SIGKILL'));
        } else {
          assert.equal(
            cliProcess.kill(termination === 'interrupt' ? 'SIGINT' : 'SIGKILL'),
            true,
          );
        }
        const [code, signal] = await closed;
        if (termination === 'interrupt') {
          assert.equal(code, 130, diagnostic);
          assert.match(diagnostic, /cancelled/i);
        } else if (termination === 'kill-owner') {
          assert.equal(signal, 'SIGKILL');
        } else {
          assert.equal(code, 1, diagnostic);
          assert.match(diagnostic, /media engine failed.*SIGKILL/i);
        }
        await awaitCondition(() => hasExited(probePid!));
        assert.equal((await stat(output)).size, original.length);
        assert.deepEqual(await readFile(output), original);
      } finally {
        cliProcess.kill('SIGKILL');
        if (probePid !== undefined && !hasExited(probePid))
          process.kill(probePid, 'SIGKILL');
        await closed;
      }
    }
  },
);

test('software recipe jobs enforce file, memory, and time limits and reap their codec', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'recipe-owner-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const marker = join(directory, 'codec.pid');
  const output = join(directory, 'media.bin');
  await writeFile(
    join(directory, 'ffmpeg'),
    `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const { OPENCUT_TEST_RECIPE_MODE: mode, OPENCUT_TEST_RECIPE_PID: marker,
        OPENCUT_TEST_RECIPE_OUTPUT: output } = process.env;
writeFileSync(marker, String(process.pid));
if (mode === 'write') {
  writeFileSync(output, Buffer.alloc(48 * 1024, 42));
} else {
  if (mode === 'memory') globalThis.memory = Buffer.alloc(128 * 1024 * 1024, 42);
  setInterval(() => {}, 1000);
}
`,
    { mode: 0o755 },
  );
  const [release, protocol] = execFileSync(engine, ['--protocol'], {
    encoding: 'utf8',
  })
    .trim()
    .split(' ');
  for (const [mode, code] of [
    ['write', 0],
    ['memory', 82],
    ['deadline', 81],
  ] as const) {
    await rm(marker, { force: true });
    const child = spawn(
      engine,
      [
        '--job',
        JSON.stringify({
          protocol: Number(protocol),
          release,
          job: {
            kind: 'softwareRecipe',
            args: [],
            maxFileBytes: 64 * 1024,
            maxResidentBytes: (mode === 'memory' ? 96 : 512) * 1024 ** 2,
            timeoutMs: mode === 'deadline' ? 500 : 5000,
          },
        }),
      ],
      {
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: [directory, process.env.PATH ?? ''].join(delimiter),
          OPENCUT_TEST_RECIPE_MODE: mode,
          OPENCUT_TEST_RECIPE_PID: marker,
          OPENCUT_TEST_RECIPE_OUTPUT: output,
        },
      },
    );
    let diagnostics = '';
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
      diagnostics += chunk;
    });
    const closed = once(child, 'close');
    try {
      assert.deepEqual(await closed, [code, null], diagnostics);
      const pid = Number(await readFile(marker, 'utf8'));
      assert.ok(pid > 0 && hasExited(pid), `unreaped codec in ${mode}`);
    } finally {
      child.stdio[3]!.destroy();
      await closed;
    }
  }
  assert.equal((await stat(output)).size, 48 * 1024);
});

test('native recipe pipeline pairs scene timing with lossless frames and reaps every stage', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'recipe-pipeline-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const worker = join(directory, 'worker.mjs');
  const timing = join(directory, 'timing');
  const starts = join(directory, 'starts');
  const output = join(directory, 'encoded.mkv');
  const realFfmpeg = execFileSync('which', ['ffmpeg'], {
    encoding: 'utf8',
  }).trim();
  await writeFile(
    join(directory, 'ffmpeg'),
    `#!/bin/sh
echo "$$" >> "$OPENCUT_TEST_RECIPE_STARTS"
exec "$OPENCUT_TEST_FFMPEG" "$@"
`,
    { mode: 0o755 },
  );
  await writeFile(
    worker,
    `import { appendFileSync, createReadStream, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
const [mode, timing] = process.argv.slice(2);
appendFileSync(process.env.OPENCUT_TEST_RECIPE_STARTS, process.pid + '\\n');
if (mode === 'fail') process.exit(42);
if (mode === 'hold') setInterval(() => {}, 1000);
else {
  let metadata = '';
  const source = createReadStream('', { fd: 3, encoding: 'utf8' });
  await Promise.all([
    (async () => { for await (const chunk of source) metadata += chunk; })(),
    pipeline(process.stdin, process.stdout),
  ]);
  writeFileSync(timing, metadata);
}
`,
  );
  const [release, protocol] = execFileSync(engine, ['--protocol'], {
    encoding: 'utf8',
  })
    .trim()
    .split(' ');
  const source = ['-f', 'lavfi', '-i', 'testsrc2=s=64x32:r=24:d=0.5'];
  const raw = ['-threads:v', '1', '-f', 'rawvideo', 'pipe:1'];
  for (const mode of ['pass', 'fail', 'hold']) {
    const destination =
      mode === 'pass' ? output : join(directory, `${mode}.mkv`);
    await writeFile(starts, '');
    const child = spawn(
      engine,
      [
        '--job',
        JSON.stringify({
          protocol: Number(protocol),
          release,
          job: {
            kind: 'recipePipeline',
            pipeline: {
              decoder: [
                '-v',
                'error',
                ...source,
                '-vf',
                "scdet,metadata=mode=print:key=lavfi.scd.score:file='pipe\\:3':direct=1",
                ...raw,
              ],
              worker: {
                executable: process.execPath,
                args: [worker, mode, timing],
              },
              encoder: [
                '-v',
                'error',
                '-f',
                'rawvideo',
                '-pix_fmt',
                'yuv420p',
                '-s',
                '64x32',
                '-r',
                '24',
                '-i',
                'pipe:0',
                '-c:v',
                'ffv1',
                destination,
              ],
            },
            maxFileBytes: 16 * 1024 * 1024,
            maxResidentBytes: 512 * 1024 * 1024,
            timeoutMs: 15_000,
          },
        }),
      ],
      {
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: [directory, process.env.PATH ?? ''].join(delimiter),
          OPENCUT_TEST_FFMPEG: realFfmpeg,
          OPENCUT_TEST_RECIPE_STARTS: starts,
        },
      },
    );
    let diagnostics = '';
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
      diagnostics += chunk;
    });
    const closed = once(child, 'close');
    const pids = async () =>
      (await readFile(starts, 'utf8'))
        .trim()
        .split(/\s+/)
        .map(Number)
        .filter(Boolean);
    try {
      if (mode === 'hold') {
        await awaitCondition(async () => (await pids()).length === 3);
        child.stdio[3]!.destroy();
      }
      assert.deepEqual(
        await closed,
        [mode === 'pass' ? 0 : 1, null],
        diagnostics,
      );
      const stages = await pids();
      if (mode !== 'fail') assert.equal(stages.length, 3);
      else assert.match(diagnostics, /status: 42/);
      for (const pid of stages)
        assert.ok(hasExited(pid), `unreaped stage ${pid} in ${mode}`);
    } finally {
      child.stdio[3]!.destroy();
      await closed;
    }
  }
  const records = (await readFile(timing, 'utf8')).trim().split('\n');
  assert.equal(records.length, 24);
  for (let frame = 0; frame < 12; frame++) {
    assert.match(records[frame * 2]!, new RegExp(`^frame:${frame}\\s`));
    assert.match(records[frame * 2 + 1]!, /^lavfi\.scd\.score=/);
  }
  assert.deepEqual(
    execFileSync(realFfmpeg, ['-v', 'error', '-i', output, ...raw]),
    execFileSync(realFfmpeg, ['-v', 'error', ...source, ...raw]),
  );
});
