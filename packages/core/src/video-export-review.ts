import { createOutputScratch } from '@opencut/media';
import { constants } from 'node:fs';
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { compareAudioPackets, MediaError, probeMedia } from '@opencut/media';
import { z } from 'zod';
import { parseSubtitleTime } from './subtitle-formats.js';
import { frameRateSchema } from './time.js';
import type { FrameRate } from './time.js';
import { deliveryReportPath } from './video-render-report.js';
import { videoInputIdentity } from './video-input.js';
import {
  fileFingerprintSchema,
  fingerprintFile,
  ifPresent,
  matchesFingerprint,
} from './video-integrity.js';
import type { FileFingerprint } from './video-integrity.js';
import {
  exportReviewCaptions,
  exportReviewTimelineOffset,
  prepareExportDialogue,
  readExportDialogueReport,
} from './video-export-dialogue.js';
import type { ExportSourceMapping } from './video-export-dialogue.js';
import type { CompiledVideo } from './video-compiler.js';
import { exportReviewPlayer } from './video-export-review-player.js';

const seconds = z.number().finite().nonnegative();
const title = z.string().trim().min(1).max(100);
const time = z.union([seconds, z.string().trim().min(1).max(50)]);
export const exportReviewMarksSchema = z
  .array(z.strictObject({ name: title, start: time, end: time }))
  .max(100);

const reviewRange = z.object({ start: seconds, end: seconds });
const noteSchema = reviewRange
  .extend({
    checkpoint: title.optional(),
    reviewed: z.enum(['listening', 'viewing', 'both']),
    audioSource: z.enum(['final', 'location', 'dialogue']).optional(),
    text: z.string().trim().min(1).max(8000),
  })
  .strict();

export const exportReviewNotesSchema = z.strictObject({
  version: z.literal(1),
  exportFingerprint: fileFingerprintSchema,
  notes: z.array(noteSchema).max(1000),
});

type ExportReviewNotes = z.infer<typeof exportReviewNotesSchema>;
type ReviewRange = z.infer<typeof reviewRange>;

function asSeconds(value: z.infer<typeof time>) {
  if (typeof value === 'number') return value;
  let input = value.trim();
  if (input.includes(':')) {
    const parts = input.split(':');
    if (parts.length === 2) input = parts[0]!.padStart(2, '0') + ':' + parts[1];
    if (!/[.,]/.test(input)) input += '.000';
  }
  const { numerator, denominator } = parseSubtitleTime(input);
  return numerator / denominator;
}

function checkRange(
  { start, end }: ReviewRange,
  duration: number,
  name: string,
) {
  if (!(start < end && end <= duration))
    throw new MediaError(
      `'${name}' needs a start and end within the ${duration}s export, with start before end.`,
    );
}

async function inspectExport(path: string, signal?: AbortSignal) {
  const source = resolve(path);
  if (!/\.mp4$/i.test(source))
    throw new MediaError('Choose an export ending in .mp4.');
  const { bytes, sha256, identity } = await fingerprintFile(
    source,
    signal,
    'review export',
    true,
  );
  const { video, audio, durationSeconds } = await probeMedia(source, signal);
  if (!video || durationSeconds === null || durationSeconds <= 0)
    throw new MediaError(
      `'${source}' needs a video stream and a positive duration.`,
    );
  const check = () => {
    signal?.throwIfAborted();
    if (identity !== videoInputIdentity(source))
      throw new MediaError(
        `Export '${source}' changed during review preparation.`,
      );
  };
  check();
  return {
    source,
    fingerprint: { bytes, sha256 },
    durationSeconds,
    hasAudio: Boolean(audio),
    check,
  };
}

export async function createExportReview(
  path: string,
  options: {
    output: string;
    renderReport?: string | undefined;
    loadVideo?:
      | ((
          report: Awaited<ReturnType<typeof readExportDialogueReport>>,
        ) => Promise<CompiledVideo>)
      | undefined;
    mapping?: ExportSourceMapping | undefined;
    marks?: z.infer<typeof exportReviewMarksSchema> | undefined;
    signal?: AbortSignal | undefined;
  },
) {
  const { signal } = options;
  const source = await inspectExport(path, signal);
  const { fingerprint, durationSeconds, hasAudio } = source;
  const names = new Set<string>();
  const checkpoints = (options.marks ?? []).map(({ name, start, end }) => {
    if (names.has(name))
      throw new MediaError(`Duplicate checkpoint '${name}'.`);
    names.add(name);
    const range = { start: asSeconds(start), end: asSeconds(end) };
    checkRange(range, durationSeconds, name);
    return { name, ...range };
  });
  const output = resolve(options.output);
  const stage = await createOutputScratch(
    dirname(output),
    'opencut-export-review-',
  );
  const file = 'export.mp4';
  const manifest = {
    version: 1,
    name: basename(path),
    exportFingerprint: fingerprint,
    durationSeconds,
    hasAudio,
    file,
    checkpoints,
    automaticChecks: ['verified exact MP4 copy by SHA-256 and size'],
    listening: 'pending',
    viewing: 'pending',
  };
  let reserved = false;
  try {
    await mkdir(output);
    reserved = true;
    const copy = join(stage, file);
    await copyFile(
      source.source,
      copy,
      constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
    );
    const copied = await fingerprintFile(copy, signal);
    if (!matchesFingerprint(copied, fingerprint))
      throw new MediaError('Review copy does not match the exact export.');
    const report = await readExportDialogueReport(
      source.source,
      fingerprint,
      options.renderReport,
      signal,
    );
    const dialogue =
      options.loadVideo &&
      (await prepareExportDialogue(
        await options.loadVideo(report),
        stage,
        durationSeconds,
        report,
        options.mapping,
        signal,
      ));
    const result = {
      ...manifest,
      subtitles: dialogue ? dialogue.subtitles : exportReviewCaptions(report),
      timelineOffsetSeconds:
        dialogue?.timelineOffsetSeconds ?? exportReviewTimelineOffset(report),
      ...(dialogue && { dialogue }),
    };
    source.check();
    await writeFile(
      join(stage, 'index.json'),
      JSON.stringify(result, null, 2) + '\n',
      { signal },
    );
    await writeFile(join(stage, 'index.html'), exportReviewPlayer(result), {
      signal,
    });
    signal?.throwIfAborted();
    await rename(stage, output);
    reserved = false;
    return { ...result, output };
  } finally {
    await rm(stage, { recursive: true, force: true });
    if (reserved) await rmdir(output);
  }
}

const frames = z
  .object({ startFrame: z.int().nonnegative(), endFrame: z.int().positive() })
  .refine(({ startFrame, endFrame }) => startFrame < endFrame);
const pictureRange = frames.safeExtend({
  status: z.enum(['rendered', 'reused']),
});
const reportFrameRate = frameRateSchema.strip();
const changedRanges = z.object({ changedRanges: z.array(frames) });
const candidateSchema = z.object({
  outputFingerprint: fileFingerprintSchema,
  revisionBaselineFingerprint: fileFingerprintSchema.optional(),
  frameRate: reportFrameRate,
  revisionEvidence: z
    .object({
      timeline: z.object({ frameRate: reportFrameRate }),
    })
    .optional(),
  pictureRanges: z.array(pictureRange).optional(),
  preflight: changedRanges.optional(),
  revisionFallback: z
    .object({ preflight: changedRanges.optional() })
    .optional(),
});

async function readCandidateReport(
  output: string,
  fingerprint: FileFingerprint,
  explicit: string | undefined,
  signal?: AbortSignal,
) {
  const path = explicit ?? deliveryReportPath(output);
  const text = await ifPresent(readFile(path, { encoding: 'utf8', signal }));
  let raw: unknown;
  try {
    raw = text && JSON.parse(text);
  } catch (error) {
    if (explicit === undefined) return;
    throw new MediaError(`Cannot read render report '${path}': invalid JSON.`, {
      cause: error,
    });
  }
  const report = candidateSchema.safeParse(raw);
  if (
    !report.success ||
    !matchesFingerprint(fingerprint, report.data.outputFingerprint)
  ) {
    if (explicit === undefined) return;
    throw new MediaError(
      `Render report '${path}' does not match the comparison export or uses an unsupported format.`,
    );
  }
  return report.data;
}

function compareReviewPicture(
  note: ReviewRange,
  candidateDuration: number,
  revision?: z.infer<typeof candidateSchema>,
) {
  if (!revision) return 'unverified';
  const { frameRate, pictureRanges, preflight, revisionFallback } = revision;
  const overlaps =
    ({ numerator, denominator }: FrameRate) =>
    ({ startFrame, endFrame }: z.infer<typeof frames>) =>
      note.start < (endFrame * denominator) / numerator &&
      note.end > (startFrame * denominator) / numerator;
  const projectRate =
    revision.revisionEvidence?.timeline.frameRate ?? frameRate;
  if (
    (preflight ?? revisionFallback?.preflight)?.changedRanges.some(
      overlaps(projectRate),
    )
  )
    return 'changed';
  const touched = pictureRanges?.filter(overlaps(frameRate));
  if (revisionFallback || touched?.some(({ status }) => status === 'rendered'))
    return 'reencoded';
  return touched?.length && note.end <= candidateDuration
    ? 'unchanged'
    : 'unverified';
}

export async function inspectExportReviewNotes(
  path: string,
  record: ExportReviewNotes,
  options: {
    against?: string | undefined;
    candidateReport?: string | undefined;
    signal?: AbortSignal | undefined;
  } = {},
) {
  const { against, candidateReport, signal } = options;
  const source = await inspectExport(path, signal);
  if (!matchesFingerprint(source.fingerprint, record.exportFingerprint))
    throw new MediaError(
      'These notes belong to a different export fingerprint.',
    );
  for (const [i, note] of record.notes.entries())
    checkRange(
      note,
      source.durationSeconds,
      note.checkpoint ?? `note ${i + 1}`,
    );
  if (against === undefined) return { ...record, path: source.source };

  const candidate = await inspectExport(against, signal);
  const sameExport = matchesFingerprint(
    candidate.fingerprint,
    source.fingerprint,
  );
  const report =
    !sameExport || candidateReport !== undefined
      ? await readCandidateReport(
          against,
          candidate.fingerprint,
          candidateReport,
          signal,
        )
      : undefined;
  const audioIdentity =
    !sameExport && source.hasAudio && candidate.hasAudio
      ? await compareAudioPackets(path, against, signal, {
          includeTiming: true,
        })
      : undefined;
  source.check();
  candidate.check();
  const audio =
    sameExport ||
    audioIdentity?.passed ||
    (!source.hasAudio && !candidate.hasAudio)
      ? 'unchanged'
      : 'needs-listening';
  const directRevision =
    report?.revisionBaselineFingerprint &&
    matchesFingerprint(source.fingerprint, report.revisionBaselineFingerprint)
      ? report
      : undefined;
  const notes = record.notes.map((note) => {
    const picture = sameExport
      ? 'unchanged'
      : compareReviewPicture(note, candidate.durationSeconds, directRevision);
    const needsListening =
      note.reviewed !== 'viewing' &&
      (audio !== 'unchanged' || note.end > candidate.durationSeconds);
    const needsViewing =
      note.reviewed !== 'listening' && picture !== 'unchanged';
    return {
      ...note,
      picture,
      audio,
      status: needsListening || needsViewing ? 'needs-review' : 'current',
    };
  });
  return {
    ...record,
    path: source.source,
    comparison: {
      path: candidate.source,
      exportFingerprint: candidate.fingerprint,
      audio,
      ...(audioIdentity && { audioIdentity }),
    },
    notes,
  };
}
