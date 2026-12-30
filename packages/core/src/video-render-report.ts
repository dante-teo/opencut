import { errorMessage } from '@opencut/shared';
import { createOutputScratch } from '@opencut/media';
import {
  link,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { MediaError, renderDiskUsage } from '@opencut/media';
import { getApplicationInfo } from './application-info.js';
import { frameRateSchema } from './time.js';
import { videoMixEditSchema } from './professional-mix.js';
import { musicSelectionSchema } from './music-comparison.js';
import { describeProjectContactTimeline } from './contact-timeline.js';
import type { CompiledVideo } from './video-compiler.js';
import type { FileFingerprint } from './video-integrity.js';
import { z } from 'zod';
import {
  fileFingerprintSchema,
  fileLease,
  hashJson,
  ifPresent,
  inspectOutputFingerprint,
  matchesFingerprint,
  syncPath,
} from './video-integrity.js';
import {
  inspectDefinitionHashes,
  type VideoCompileOptions,
} from './video-files.js';

const digest = fileFingerprintSchema.shape.sha256.optional().catch(undefined);
const reportSchema = z.object({
  path: z.string().min(1),
  frameCount: z.int().positive(),
  definitionPath: z.string().min(1).optional(),
  metadata: z.object({ path: z.string() }).optional(),
  audioReuse: z
    .object({
      approvedMaster: z.string().min(1),
      mode: z.literal('copy').optional(),
    })
    .optional(),
  pictureReuse: z.object({ baseline: z.string().min(1) }).optional(),
  preflight: z
    .object({
      event: z.string(),
      baseline: z.string().min(1).optional(),
      baselineReport: z.object({ path: z.string().min(1) }).optional(),
    })
    .optional(),
  verification: z.object({ completeDecode: z.boolean() }).optional(),
  outputFingerprint: z.unknown().optional(),
  build: z
    .object({
      definition: z
        .object({
          path: z.string().min(1),
          sha256: digest,
          compositionSha256: digest,
        })
        .optional()
        .catch(undefined),
      render: z
        .object({
          quality: z.enum(['fast', 'quality', 'maximum']).optional(),
          outputFrameRate: frameRateSchema.optional(),
          audioMixEdit: videoMixEditSchema.optional(),
          musicSelection: musicSelectionSchema.optional(),
          audioSampleRate: z
            .union([z.literal(44100), z.literal(48000)])
            .optional(),
          audioChannels: z.union([z.literal(1), z.literal(2)]).optional(),
          audioBitrateKbps: z.int().positive().optional(),
          audioComparison: z.enum(['before', 'after']).optional(),
        })
        .optional(),
    })
    .optional()
    .catch(undefined),
  revisionEvidence: z
    .object({
      settings: z.object({
        quality: z.enum(['fast', 'quality', 'maximum']).optional(),
      }),
    })
    .optional()
    .catch(undefined),
});

async function parseDeliveryReport(file: string, signal?: AbortSignal) {
  const reportPath = resolve(file);
  const text = await readFile(reportPath, { encoding: 'utf8', signal });
  const unsupported = () =>
    Object.assign(
      new Error(
        `'${reportPath}' is not a supported OpenCut delivery report. Use the JSON from a completed render, remix or picture revision.`,
      ),
      { code: 'UNSUPPORTED_RENDER_REPORT' },
    );
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw unsupported();
  }
  const { data: report } = reportSchema.safeParse(raw);
  if (
    !report ||
    (report.metadata
      ? report.metadata.path !== report.path
      : report.preflight?.event !== 'picture-revision-preflight' ||
        report.verification?.completeDecode !== true)
  )
    throw unsupported();

  const fromReport = (path: string) => resolve(dirname(reportPath), path);
  return { report, reportPath, fromReport };
}

export async function readDeliveryReport(
  file: string,
  definition: string,
  signal?: AbortSignal,
) {
  const { report, reportPath, fromReport } = await parseDeliveryReport(
    file,
    signal,
  );
  if (report.definitionPath) {
    const recorded = fromReport(report.definitionPath);
    if ((await realpath(recorded).catch(() => recorded)) !== definition)
      throw Object.assign(
        new Error(
          `Render report belongs to '${recorded}'. Inspect that timeline or supply a report for '${definition}'. For read-only diagnostics after a move, use inspect dependencies with --render-report and --relocated-output <master.mp4> without cleanup or closeout flags.`,
        ),
        {
          code: 'RENDER_REPORT_TIMELINE_MISMATCH',
        },
      );
  }
  const output = fromReport(report.path);
  const baseline = report.pictureReuse?.baseline ?? report.preflight?.baseline;
  const baselineReport = report.preflight?.baselineReport?.path;
  const { quality, audioMixEdit, musicSelection, ...audioControls } =
    report.build?.render ?? {};
  const delivery = {
    reportPath,
    output,
    definitionVerified: report.definitionPath !== undefined,
    ...(report.audioReuse && {
      approvedAudio: fromReport(report.audioReuse.approvedMaster),
      audioCopy: report.audioReuse.mode === 'copy',
      audioMixEdit,
      musicSelection,
      audioControls,
    }),
    ...(baseline && {
      pictureBaseline: fromReport(baseline),
      pictureReport: baselineReport
        ? fromReport(baselineReport)
        : deliveryReportPath(fromReport(baseline)),
    }),
    quality: quality ?? report.revisionEvidence?.settings.quality,
  };
  return {
    ...delivery,
    ...(await verifyOutput(output, report.outputFingerprint, signal)),
  };
}

async function verifyOutput(
  output: string,
  fingerprint: unknown,
  signal?: AbortSignal,
) {
  const expected = fileFingerprintSchema.safeParse(fingerprint);
  if (!expected.success)
    return {
      reason: 'missing-or-invalid-fingerprint',
    } as const;
  const actual = await inspectOutputFingerprint(output, signal);
  return {
    fingerprint: expected.data,
    observedIdentity: actual?.identity,
    reason: !actual
      ? 'missing-or-unreadable-output'
      : matchesFingerprint(actual, expected.data)
        ? undefined
        : 'fingerprint-mismatch',
  } as const;
}

export async function inspectDeliveryRelocation(
  file: string,
  reportFile: string,
  delivery: string,
  options: Pick<VideoCompileOptions, 'signal' | 'params'> = {},
) {
  const { report, reportPath, fromReport } = await parseDeliveryReport(
    reportFile,
    options.signal,
  );
  const output = resolve(delivery);
  const build = report.build?.definition;
  const conflict =
    build &&
    report.definitionPath &&
    fromReport(build.path) !== fromReport(report.definitionPath);
  const recorded = report.definitionPath ?? build?.path ?? null;
  const current = resolve(file);
  const hashes = await inspectDefinitionHashes(file, options).catch((error) => {
    options.signal?.throwIfAborted();
    return { error: errorMessage(error) };
  });
  const { reason } = await verifyOutput(
    output,
    report.outputFingerprint,
    options.signal,
  );
  function location(recorded: string | null, current: string) {
    if (!recorded || !isAbsolute(recorded)) return 'unknown';
    return resolve(recorded) === current ? 'same' : 'different';
  }
  function compare(key: 'sha256' | 'compositionSha256') {
    if (conflict) return 'conflicting-definition-paths';
    if (!build?.[key]) return 'missing-or-invalid-digest';
    if (!('compositionSha256' in hashes) || !hashes[key]) return 'unavailable';
    return hashes[key] === build[key] ? 'match' : 'different';
  }
  return {
    reportPath,
    definition: {
      recorded,
      current,
      buildPath: build?.path ?? null,
      location: location(recorded, current),
      source: compare('sha256'),
      composition: compare('compositionSha256'),
      ...('error' in hashes && { error: hashes.error }),
    },
    delivery: {
      recorded: report.path,
      current: output,
      location: location(report.path, output),
      bytes: reason ?? 'match',
    },
    projectIdentity: 'unknown',
    timelineEquivalence: 'unknown',
    nextSteps: [
      ...(reason
        ? [
            'Locate the original master and a trusted report with its byte count and SHA-256.',
          ]
        : []),
      ...(conflict
        ? ['Find a trusted report with consistent definition and build paths.']
        : !build?.sha256 || !build.compositionSha256
          ? [
              'Check available revision evidence with review audit or compare archived inputs. Build digests may never have been recorded.',
            ]
          : []),
      ...('error' in hashes
        ? ['Restore unavailable inputs and check definition parameters.']
        : []),
      'Check the archived definition, imports, parameters and assets against the current project. Inspect dependencies separately before considering cleanup.',
    ],
  };
}

export const deliveryReportPath = (output: string) =>
  resolve(output) + '.render.json';

const deliveryReportVersion = 1;
const deliveryReportIdentity = z.object({
  deliveryReportVersion: z.literal(deliveryReportVersion),
  renderReport: z.string(),
  path: z.string(),
  outputFingerprint: fileFingerprintSchema,
});

function reportCollision(report: string) {
  return new MediaError(
    `Refusing to overwrite existing render report '${report}'. Choose a new output path.`,
  );
}

export async function checkDeliveryReportDestination(
  output: string,
  overwrite?: boolean,
) {
  const report = deliveryReportPath(output);
  const existing = await ifPresent(lstat(report, { bigint: true }));
  if (!existing) return;
  if (!overwrite || !existing.isFile()) throw reportCollision(report);
  const raw = await readFile(report, 'utf8')
    .then((value) => JSON.parse(value) as unknown)
    .catch(() => undefined);
  const { data } = deliveryReportIdentity.safeParse(raw);
  const parent = await realpath(dirname(report));
  const matchesPath = async (recorded: string, expected: string) =>
    basename(recorded) === basename(expected) &&
    (await ifPresent(realpath(dirname(recorded)))) === parent;
  if (
    !data ||
    !(await matchesPath(data.renderReport, report)) ||
    !(await matchesPath(data.path, output))
  )
    throw reportCollision(report);
  return existing;
}

type DeliveryResult = { path: string; outputFingerprint?: FileFingerprint };

export type PublishVideoDelivery = <Result extends DeliveryResult>(
  result: Result,
  publishVideo: () => Promise<void>,
) => Promise<void>;

export class DeliveryPublicationError extends MediaError {}

export async function withVideoDeliveryReport<T extends DeliveryResult>(
  video: Pick<CompiledVideo, 'path' | 'project' | 'definition' | 'recipes'>,
  output: string,
  {
    overwrite,
    signal,
  }: {
    overwrite?: boolean | undefined;
    signal?: AbortSignal | undefined;
  },
  render: (publish: PublishVideoDelivery) => Promise<T>,
) {
  const report = deliveryReportPath(output);
  const parent = await realpath(dirname(report));
  const metadata = {
    deliveryReportVersion,
    opencutVersion: getApplicationInfo().version,
    definitionPath: video.path,
    contactTimeline: describeProjectContactTimeline(
      video.project,
      video.definition.assets,
      video.recipes,
    ),
  };
  const existing = await checkDeliveryReportDestination(output, overwrite);
  const decorate = <Result extends DeliveryResult>(result: Result) => {
    const observed = renderDiskUsage();
    return {
      ...metadata,
      ...result,
      ...(observed && {
        storage: {
          observed: {
            ...observed,
            deliveryBytes: result.outputFingerprint?.bytes,
          },
        },
      }),
      renderReport: report,
    };
  };
  const publish: PublishVideoDelivery = async (result, publishVideo) => {
    signal?.throwIfAborted();
    if (!result.outputFingerprint)
      throw new DeliveryPublicationError(
        `Cannot write '${report}': the delivery has no verified fingerprint.`,
      );

    try {
      const uid = process.getuid?.();
      const locks = join(
        uid === undefined ? tmpdir() : '/tmp',
        `opencut-delivery-${uid ?? 'locks'}`,
      );
      await mkdir(locks, { recursive: true, mode: 0o700 });
      const lockInfo = await lstat(locks);
      if (
        !lockInfo.isDirectory() ||
        (uid !== undefined &&
          (lockInfo.uid !== uid || (lockInfo.mode & 0o077) !== 0))
      )
        throw new MediaError(`Cannot use delivery lock directory '${locks}'.`);
      const release = await fileLease(
        join(locks, hashJson(join(parent, basename(report))) + '.sqlite'),
        signal,
      );
      try {
        await publishDeliveryReport(
          report,
          parent,
          existing,
          decorate(result),
          publishVideo,
          signal,
        );
      } finally {
        release?.();
      }
    } catch (error) {
      throw new DeliveryPublicationError(errorMessage(error), { cause: error });
    }
  };
  return decorate(await render(publish));
}

async function publishDeliveryReport(
  report: string,
  parent: string,
  existing: Awaited<ReturnType<typeof checkDeliveryReportDestination>>,
  delivery: object,
  publishVideo: () => Promise<void>,
  signal?: AbortSignal,
) {
  const stage = await createOutputScratch(parent, 'opencut-delivery-');
  const file = join(stage, 'report.json');
  const backup = join(stage, 'previous.json');
  let keepBackup = false;
  try {
    await writeFile(file, JSON.stringify(delivery, null, 2) + '\n', {
      flush: true,
    });
    const staged = await lstat(file, { bigint: true });
    const current = await ifPresent(lstat(report, { bigint: true }));
    if (!existing && current) throw reportCollision(report);
    if (
      existing &&
      (existing.dev !== current?.dev ||
        existing.ino !== current.ino ||
        existing.ctimeNs !== current.ctimeNs)
    )
      throw new MediaError(`Render report '${report}' changed during export.`);

    signal?.throwIfAborted();
    if (existing) {
      await link(report, backup);
      const previous = await lstat(backup, { bigint: true });
      if (
        previous.dev !== existing.dev ||
        previous.ino !== existing.ino ||
        previous.size !== existing.size ||
        previous.mtimeNs !== existing.mtimeNs
      )
        throw new MediaError(
          `Render report '${report}' changed during export.`,
        );
      await rename(file, report);
    } else await link(file, report);

    try {
      await syncPath(parent);
      signal?.throwIfAborted();
      await publishVideo();
    } catch (error) {
      keepBackup = Boolean(existing);
      try {
        const published = await lstat(report, { bigint: true });
        if (published.dev !== staged.dev || published.ino !== staged.ino)
          throw new MediaError(
            `Render report '${report}' changed during publication.`,
          );
        if (existing) {
          await rename(backup, report);
          keepBackup = false;
        } else await unlink(report);
        await syncPath(parent);
      } catch (rollbackError) {
        throw new MediaError(
          `Could not restore the render report '${report}' after publication failed.` +
            (keepBackup
              ? ` The previous report is staged at '${backup}'.`
              : ''),
          { cause: new AggregateError([error, rollbackError]) },
        );
      }
      throw error;
    }
    await syncPath(parent);
  } finally {
    if (!keepBackup) await rm(stage, { recursive: true, force: true });
  }
}
