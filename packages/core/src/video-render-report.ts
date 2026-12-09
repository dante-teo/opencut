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
import { basename, dirname, join, resolve } from 'node:path';
import { MediaError, renderDiskUsage } from '@opencut/media';
import { getApplicationInfo } from './application-info.js';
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

const reportSchema = z.object({
  path: z.string().min(1),
  frameCount: z.int().positive(),
  definitionPath: z.string().min(1).optional(),
  metadata: z.object({ path: z.string() }).optional(),
  preflight: z.object({ event: z.string() }).optional(),
  verification: z.object({ completeDecode: z.boolean() }).optional(),
  outputFingerprint: z.unknown().optional(),
  build: z
    .object({
      render: z
        .object({ quality: z.enum(['fast', 'quality', 'maximum']).optional() })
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

export async function readDeliveryReport(
  file: string,
  definition: string,
  signal?: AbortSignal,
) {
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
  if (report.definitionPath) {
    const recorded = fromReport(report.definitionPath);
    if ((await realpath(recorded).catch(() => recorded)) !== definition)
      throw Object.assign(
        new Error(
          `Render report belongs to '${recorded}'. Inspect that timeline or supply a report for '${definition}'.`,
        ),
        {
          code: 'RENDER_REPORT_TIMELINE_MISMATCH',
        },
      );
  }
  const output = fromReport(report.path);
  const delivery = {
    reportPath,
    output,
    definitionVerified: report.definitionPath !== undefined,
    quality:
      report.build?.render?.quality ??
      report.revisionEvidence?.settings.quality,
  };
  const expected = fileFingerprintSchema.safeParse(report.outputFingerprint);
  if (!expected.success)
    return {
      ...delivery,
      reason: 'missing-or-invalid-fingerprint',
    } as const;
  const actual = await inspectOutputFingerprint(output, signal);
  return {
    ...delivery,
    fingerprint: expected.data,
    observedIdentity: actual?.identity,
    reason: !actual
      ? 'missing-or-unreadable-output'
      : matchesFingerprint(actual, expected.data)
        ? undefined
        : 'fingerprint-mismatch',
  } as const;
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

/** Commit the verified MP4 after its matching report is ready to publish. */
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
      // On Unix, a fixed per-user location keeps the lease shared even
      // when renders use different recipe caches or temporary directories.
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
      throw new DeliveryPublicationError(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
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
