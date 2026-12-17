import { formatJson } from './format-json.js';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  readRevisionSnapshot,
  compareSemanticRevisions,
  restoreRevision,
  semanticReviewMarks,
  compileCachedVideo,
  deliveryReportPath,
  DeliveryPublicationError,
  fileFingerprintSchema,
  findPictureTrimError,
  fingerprintFile,
  inspectVideoRevision,
  isVideoDefinitionPath,
  matchesFingerprint,
  preflightPictureReuse,
  planPictureRevision,
  PictureRevisionTimingError,
  renderPictureRevision,
  renderCompiledVideo,
  revisionEvidenceSchema,
  revisionRenderSettings,
  reviewMarksSchema,
  reviewNotesSchema,
  reviewVideoRevisions,
  reviewSourcePicture,
  withVideoDeliveryReport,
  parseSubtitleTime,
  previewVideo,
  type ReviewVersion,
  type RevisionRenderSettings,
} from '@opencut/core/video';
import { findRenderDiskBudgetError, findSourceChange } from '@opencut/media';
import { nativeKernels } from '@opencut/media/native-kernels';
import type { RenderProgress } from '@opencut/media';
import { writeRenderProgress, restartProgress } from './render-progress.js';
import { withCommandCancellation } from './cancellation.js';
import { commandUsage, mixOptions, type CommandOptions } from './commands.js';
import { readJsonArgument, readParams } from './json-argument.js';
import { readMixControls } from './mix-options.js';
import {
  parseProcessingControls,
  processingOptions,
} from './recipe-options.js';
import {
  parseRenderControls,
  parseRenderQuality,
  renderOptionTypes,
} from './render-options.js';
import { parseFrameIndex, positiveIntegerOption, UsageError } from './usage.js';
import { loadVideo, withDefinitionConsole } from './video.js';

function parseRevisionReport(report: unknown) {
  const fields =
    report && typeof report === 'object'
      ? (report as Record<string, unknown>)
      : {};
  return {
    evidence: revisionEvidenceSchema.safeParse(fields.revisionEvidence).data,
    fingerprint: fileFingerprintSchema.safeParse(fields.outputFingerprint).data,
  };
}

function reviewSize(values: CommandOptions, maximum = 1920) {
  const maxDimension = positiveIntegerOption(values, 'size') ?? 640;
  if (maxDimension < 64 || maxDimension > maximum)
    throw new UsageError(`--size must be 64–${maximum}.`);
  return maxDimension;
}

function progress(values: CommandOptions) {
  return (event: RenderProgress) => writeRenderProgress(event, values.json);
}

export async function runReview(file: string, values: CommandOptions) {
  if (values.semantic || values.restore) {
    const { against, restore, output } = values;
    if (
      !values.semantic ||
      !against ||
      !isVideoDefinitionPath(file) ||
      !isVideoDefinitionPath(against) ||
      !!restore !== !!output ||
      Object.keys(values).some(
        (key) =>
          ![
            'semantic',
            'against',
            'params',
            'against-params',
            'restore',
            'output',
            'json',
          ].includes(key),
      )
    )
      throw new UsageError(commandUsage('review'));
    return withCommandCancellation(async (signal) => {
      const before = await readRevisionSnapshot(against, {
        signal,
        params: await readParams(values['against-params'], signal),
      });
      const after = await readRevisionSnapshot(file, {
        signal,
        params: await readParams(values.params, signal),
      });
      if (restore && output) {
        const path = await restoreRevision(
          before,
          after,
          await readJsonArgument('restore', restore, signal),
          output,
          signal,
        );
        console.log(formatJson({ path }));
        return;
      }
      const report = compareSemanticRevisions(before, after);
      console.log(
        formatJson({ ...report, marks: semanticReviewMarks(report) }),
      );
    });
  }
  if (values['source-comparison']) return runSourceComparison(file, values);
  if (
    [
      values.definition,
      values.timestamp,
      values.from,
      values.to,
      values['source-clip'],
      values['source-mapping'],
    ].some((value) => value !== undefined)
  )
    throw new UsageError(
      'Source comparison options require --source-comparison.',
    );
  const { against, output } = values;
  const candidateIsDefinition = isVideoDefinitionPath(file);
  if (!against || !output || !(candidateIsDefinition || /\.mp4$/i.test(file)))
    throw new UsageError(commandUsage('review'));
  const maxDimension = reviewSize(values);
  await withCommandCancellation(async (signal) => {
    const params = await readParams(values.params, signal);
    const baselineParams = await readParams(values['against-params'], signal);
    const {
      audioMixEdit,
      musicSelection,
      audioComparison,
      audioMixCacheDirectory,
    } = await readMixControls(values, signal);
    const musicLoudness = musicSelection?.matchLoudness
      ? 'matched'
      : 'authored';
    const marks =
      values.marks &&
      reviewMarksSchema.parse(
        await readJsonArgument('marks', values.marks, signal),
      );
    const notes =
      values.notes &&
      reviewNotesSchema.parse(
        await readJsonArgument('notes', values.notes, signal),
      );
    const processing = parseProcessingControls(values);
    const baselineIsDefinition = isVideoDefinitionPath(against);
    if (!baselineIsDefinition && !/\.mp4$/i.test(against))
      throw new UsageError(
        '--against requires a .video.ts definition or a constant-frame-rate MP4.',
      );
    if (!baselineIsDefinition && values['against-params'])
      throw new UsageError('--against-params requires a TypeScript baseline.');
    if (baselineIsDefinition && values['render-report'])
      throw new UsageError('--render-report requires an MP4 baseline.');
    if (!baselineIsDefinition && values['against-music'])
      throw new UsageError('--against-music requires a TypeScript baseline.');
    let baseline: ReviewVersion = {
      id: 'before',
      path: resolve(against),
      label: values['against-music'] ?? basename(against),
    };
    async function verifiedEvidence(
      path: string,
      reportPath: string,
      flag: string,
    ) {
      const report = await readJsonArgument(flag, reportPath, signal);
      const { evidence, fingerprint: expected } = parseRevisionReport(report);
      if (!evidence) return;
      const actual = await fingerprintFile(path, signal, 'review export', true);
      if (!expected || !matchesFingerprint(actual, expected))
        throw new UsageError(`MP4 '${path}' does not match its render report.`);
      return { evidence, identity: actual.identity };
    }
    const baselineReport = values['render-report']
      ? await verifiedEvidence(
          baseline.path,
          values['render-report'],
          'render-report',
        )
      : undefined;
    const evidence = baselineReport?.evidence;
    if (baselineReport)
      baseline = {
        ...baseline,
        timeline: baselineReport.evidence.timeline,
        exportIdentity: baselineReport.identity,
      };
    if (values['candidate-report'] && candidateIsDefinition)
      throw new UsageError('--candidate-report requires an MP4 candidate.');
    const candidateReport = values['candidate-report']
      ? await verifiedEvidence(
          resolve(file),
          values['candidate-report'],
          'candidate-report',
        )
      : undefined;
    if (
      !candidateIsDefinition &&
      (musicSelection?.candidate ||
        values['music-option']?.length ||
        audioMixEdit)
    )
      throw new UsageError(
        'Changing music or mix settings requires a TypeScript candidate.',
      );
    if (
      musicLoudness === 'matched' &&
      !baselineIsDefinition &&
      (!evidence ||
        evidence.timeline.audio.some(({ kind }) => kind === 'music'))
    )
      throw new UsageError(
        'Matched music review needs a TypeScript baseline or verified evidence that the MP4 has no music.',
      );
    const reportSettings = (evidence ?? candidateReport?.evidence)?.settings;
    const quality = parseRenderQuality(
      values.quality,
      reportSettings?.quality ?? 'quality',
    );
    const settings = {
      ...(reportSettings ?? revisionRenderSettings({ quality })),
      quality,
      ...(audioComparison && { audioComparison }),
    };
    const inspectionOutput = join(
      dirname(resolve(output)),
      '.review-' + randomUUID() + '.mp4',
    );
    async function openVersion(
      version: ReviewVersion,
      selection: string | undefined,
      before = false,
    ) {
      const compile = (forceMode: boolean) =>
        loadVideo(version.path, {
          params: before ? baselineParams : params,
          signal,
          preview: !settings.burnSubtitles,
          processing,
          quality: settings.quality,
          audioMixEdit: before ? undefined : audioMixEdit,
          musicSelection:
            selection || forceMode
              ? {
                  candidate: selection,
                  matchLoudness: musicLoudness === 'matched',
                }
              : undefined,
        });
      let video = await compile(false);
      if (
        video.project.musicComparison &&
        !selection &&
        Boolean(video.project.musicComparison.matchLoudness) !==
          (musicLoudness === 'matched')
      )
        video = await compile(true);
      if (
        musicLoudness === 'matched' &&
        !video.project.musicComparison &&
        video.project.tracks.some(({ audioRole }) => audioRole === 'music')
      )
        throw new UsageError(
          'Matched music review requires a musicComparison group in each definition with music.',
        );
      const { timeline } = await inspectVideoRevision(
        video,
        inspectionOutput,
        settings,
        signal,
      );
      return { ...version, video, timeline };
    }
    if (baselineIsDefinition)
      baseline = await openVersion(baseline, values['against-music'], true);
    const candidates = [];
    const sources = [
      { path: resolve(file), selection: musicSelection?.candidate },
      ...(values.candidate ?? []).map((path) => ({
        path: resolve(path),
        selection: undefined,
      })),
      ...(values['music-option'] ?? []).map((selection) => ({
        path: resolve(file),
        selection,
      })),
    ];
    for (const [index, { path, selection }] of sources.entries()) {
      const version = {
        id: 'after-' + (index + 1),
        path,
        label: selection ?? basename(path),
      };
      if (isVideoDefinitionPath(path))
        candidates.push(await openVersion(version, selection));
      else {
        if (!/\.mp4$/i.test(path))
          throw new UsageError(
            '--candidate requires a .video.ts definition or MP4.',
          );
        if (musicLoudness === 'matched')
          throw new UsageError(
            'Matched music review requires TypeScript candidates.',
          );
        const report = index === 0 ? candidateReport : undefined;
        candidates.push({
          ...version,
          ...(report && {
            timeline: report.evidence.timeline,
            exportIdentity: report.identity,
          }),
        });
      }
    }
    if (musicLoudness === 'matched') {
      const groups = new Set(
        [baseline, ...candidates]
          .map(({ timeline }) => timeline?.musicCandidatesKey)
          .filter(Boolean),
      );
      if (groups.size > 1)
        throw new UsageError(
          'Matched music review requires identical musicComparison candidate tracks and source settings.',
        );
    }
    const result = await reviewVideoRevisions(baseline, candidates, {
      output,
      marks: marks || undefined,
      notes: notes || undefined,
      quality,
      musicLoudness,
      maxDimension,
      signal,
      audioMixCacheDirectory,
      audioComparison: settings.audioComparison,
      burnSubtitles: settings.burnSubtitles,
      audioBitrateKbps: settings.audioBitrateKbps,
      audioChannels: settings.audioChannels,
      audioSampleRate: settings.audioSampleRate,
      onProgress: progress(values),
    });
    console.log(
      values.json
        ? formatJson(result)
        : 'Review saved to ' + join(result.output, 'index.html'),
    );
  });
}

async function runSourceComparison(file: string, values: CommandOptions) {
  const { definition, output, timestamp, from, to } = values;
  if (
    !/\.mp4$/i.test(file) ||
    !definition ||
    !isVideoDefinitionPath(definition) ||
    !output ||
    values.against ||
    values.marks ||
    values.notes ||
    values.candidate ||
    values['candidate-report'] ||
    values['music-option'] ||
    values['against-params'] ||
    values['against-music'] ||
    (timestamp === undefined
      ? from === undefined || to === undefined
      : from !== undefined || to !== undefined)
  )
    throw new UsageError(commandUsage('review'));
  const maxDimension = reviewSize(values, 3840);
  await withCommandCancellation(async (signal) => {
    const reportPath = values['render-report'];
    const report =
      reportPath &&
      (await readJsonArgument('render-report', reportPath, signal));
    const { evidence: revision, fingerprint } = parseRevisionReport(report);
    if (reportPath && (!revision || !fingerprint) && !values['source-mapping'])
      throw new UsageError(
        'Supply compatible render JSON from render --revision-evidence --json, or provide --source-mapping.',
      );
    const { audioMixEdit, musicSelection } = await readMixControls(
      values,
      signal,
    );
    const video = await loadVideo(definition, {
      params: await readParams(values.params, signal),
      processing: parseProcessingControls(values),
      signal,
      audioMixEdit,
      musicSelection,
      quality:
        revision?.settings.quality ??
        parseRenderQuality(values.quality, 'quality'),
      preview: revision?.settings.burnSubtitles === false,
    });
    const startFrame =
      timestamp !== undefined
        ? previewVideo(video).inspectFrame(parseSubtitleTime(timestamp)).frame
        : parseFrameIndex('from', from!);
    const endFrame =
      to === undefined
        ? Math.min(
            video.frameCount,
            startFrame +
              Math.max(
                1,
                Math.round(
                  video.project.settings.frameRate.numerator /
                    video.project.settings.frameRate.denominator,
                ),
              ),
          )
        : parseFrameIndex('to', to);
    let mapping:
      | {
          clipId: string;
          projectStartFrame: number;
          deliveryStartFrame: number;
        }
      | undefined;
    if (values['source-mapping']) {
      const input = await readJsonArgument(
        'source-mapping',
        values['source-mapping'],
        signal,
      );
      if (
        !input ||
        typeof input !== 'object' ||
        !('clipId' in input) ||
        typeof input.clipId !== 'string' ||
        !('projectStartFrame' in input) ||
        !('deliveryStartFrame' in input)
      )
        throw new UsageError(
          '--source-mapping needs clipId, projectStartFrame, and deliveryStartFrame.',
        );
      mapping = {
        clipId: input.clipId,
        projectStartFrame: parseFrameIndex(
          'source-mapping projectStartFrame',
          String(input.projectStartFrame),
        ),
        deliveryStartFrame: parseFrameIndex(
          'source-mapping deliveryStartFrame',
          String(input.deliveryStartFrame),
        ),
      };
    }
    const result = await reviewSourcePicture(video, file, {
      output,
      startFrame,
      endFrame,
      signal,
      maxDimension,
      mapping,
      clipId: values['source-clip'],
      shortenToClip: timestamp !== undefined,
      evidence: revision && fingerprint ? { revision, fingerprint } : undefined,
      onProgress: progress(values),
    });
    console.log(
      values.json
        ? formatJson(result)
        : 'Source comparison saved to ' + join(result.output, 'index.html'),
    );
  });
}

export async function runRemix(file: string, values: CommandOptions) {
  const { output, 'picture-from': source } = values;
  if (
    !source?.toLowerCase().endsWith('.mp4') ||
    !output?.toLowerCase().endsWith('.mp4') ||
    !isVideoDefinitionPath(file)
  )
    throw new UsageError(commandUsage('remix'));
  await withCommandCancellation(async (signal) => {
    const baseline = resolve(source);
    const reportPath = values['render-report'] ?? deliveryReportPath(baseline);
    function blocked(reason: string) {
      console.log(
        formatJson({
          event: 'picture-preflight',
          baseline,
          status: 'blocked',
          checks: [],
          reasons: [reason],
          affectedRanges: [],
        }),
      );
      process.exitCode = 1;
    }
    let report: unknown;
    try {
      report = await readJsonArgument('render-report', reportPath, signal);
    } catch (error) {
      signal.throwIfAborted();
      blocked(error instanceof Error ? error.message : String(error));
      return;
    }
    const { evidence } = parseRevisionReport(report);
    if (!evidence) {
      blocked(
        'The report has no compatible revision evidence. Use a saved picture version or a baseline from a new render.',
      );
      return;
    }
    const { audioBitrateKbps, audioSampleRate, audioChannels } =
      parseRenderControls(values);
    const {
      audioMixEdit,
      musicSelection,
      audioComparison,
      audioMixCacheDirectory,
    } = await readMixControls(values, signal);
    const settings = {
      ...evidence.settings,
      audioBitrateKbps: audioBitrateKbps ?? evidence.settings.audioBitrateKbps,
      audioSampleRate: audioSampleRate ?? evidence.settings.audioSampleRate,
      audioChannels: audioChannels ?? evidence.settings.audioChannels,
      audioComparison: audioComparison ?? evidence.settings.audioComparison,
    };
    const video = await loadVideo(file, {
      params: await readParams(values.params, signal),
      processing: parseProcessingControls(values),
      signal,
      audioMixEdit,
      musicSelection,
      quality: settings.quality,
      preview: !settings.burnSubtitles,
    });
    const candidate = await inspectVideoRevision(
      video,
      output,
      settings,
      signal,
    );
    const { pictureFrom, ...decision } = await preflightPictureReuse(
      baseline,
      evidence,
      candidate,
      signal,
    );
    const preflight = { event: 'picture-preflight', ...decision };
    if (!pictureFrom || values.preflight) {
      console.log(formatJson(preflight));
      if (!pictureFrom) process.exitCode = 1;
      return;
    }
    process.stderr.write(JSON.stringify(preflight) + '\n');
    candidate.checkInputs();
    const result = await withVideoDeliveryReport(
      video,
      output,
      { signal },
      async (publish) => ({
        ...(await renderCompiledVideo(video, output, {
          ...settings,
          signal,
          pictureFrom,
          audioMixCacheDirectory,
          revisionEvidence: true,
          publishOutput: (result, commit) =>
            publish({ ...result, preflight }, commit),
          onProgress: progress(values),
        })),
        preflight,
      }),
    );
    if (values.json) console.log(formatJson(result));
    else {
      console.log(
        'Reused verified picture and saved the revised mix to ' + result.path,
      );
      console.log('Render report: ' + result.renderReport);
    }
  });
}

function hasOutputEntry(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    // The command will report any destination error when it runs.
    return false;
  }
}

function missingReport(error: unknown) {
  return (
    error instanceof UsageError &&
    error.cause instanceof Error &&
    'code' in error.cause &&
    error.cause.code === 'ENOENT'
  );
}

async function findBaselineReport(
  baseline: string,
  definition: string,
  directories: string[],
  signal: AbortSignal,
) {
  const searchedDirectories = [
    ...new Set([
      dirname(baseline),
      dirname(resolve(definition)),
      ...directories.map((path) => resolve(path)),
    ]),
  ];
  const observed = await fingerprintFile(
    baseline,
    signal,
    'checking picture revision baseline',
    true,
  );
  const { examined, matches } = await nativeKernels().findDeliveryReports(
    searchedDirectories,
    observed.bytes,
    observed.sha256,
  );
  signal.throwIfAborted();
  const lookup = {
    source: 'fingerprint' as const,
    searchedDirectories,
    examined,
  };
  const valid = [];
  for (const path of matches) {
    const report = await readJsonArgument('render-report', path, signal).catch(
      () => undefined,
    );
    signal.throwIfAborted();
    const { evidence, fingerprint } = parseRevisionReport(report);
    if (evidence && fingerprint && matchesFingerprint(observed, fingerprint))
      valid.push({ path, report, evidence });
  }
  const first = valid[0];
  if (
    first &&
    valid.every(({ evidence }) => isDeepStrictEqual(evidence, first.evidence))
  ) {
    const { path, report } =
      valid.find(
        ({ path, report }) => recordedReportPath(report, path) === path,
      ) ?? first;
    return {
      lookup: { ...lookup, status: 'matched' as const, path },
      report,
      observed,
    };
  }
  const reason =
    valid.length > 1
      ? 'Several compatible render reports match the baseline fingerprint. Select the original with --render-report.'
      : `No compatible render report matched '${baseline}' in the searched directories. Supply the original sidecar with --render-report or run a full render.`;
  const status =
    valid.length > 1 ? 'ambiguous' : examined ? 'no-match' : 'missing';
  return {
    lookup: {
      ...lookup,
      status,
      ...(valid.length > 1 && { matches: valid.map(({ path }) => path) }),
    },
    reason,
  };
}

function recordedReportPath(report: unknown, path: string) {
  if (
    report &&
    typeof report === 'object' &&
    'path' in report &&
    typeof report.path === 'string'
  )
    return deliveryReportPath(resolve(dirname(path), report.path));
}

function fullRenderFallback(
  file: string,
  output: string,
  values: CommandOptions,
  settings?: RevisionRenderSettings,
) {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  let destination = resolve(output);
  if (
    hasOutputEntry(destination) ||
    hasOutputEntry(deliveryReportPath(destination))
  ) {
    const ext = extname(destination);
    destination =
      destination.slice(0, -ext.length) + `-full-${randomUUID()}` + ext;
  }
  const options = {
    quality: settings?.quality,
    codec: settings?.codec,
    resolution: settings?.resolution,
    encoder: settings?.encoder,
    width: settings?.outputSize?.width,
    height: settings?.outputSize?.height,
    fps:
      settings?.outputFrameRate &&
      `${settings.outputFrameRate.numerator}/${settings.outputFrameRate.denominator}`,
    'keyframe-interval': settings?.keyframeInterval,
    'video-bitrate': settings?.videoBitrateKbps,
    'audio-bitrate': settings?.audioBitrateKbps,
    'audio-rate': settings?.audioSampleRate,
    'audio-channels': settings?.audioChannels,
    'mix-comparison': values['mix-comparison'] ?? settings?.audioComparison,
  };
  const inputOptions = [
    'params',
    'scratch-budget-bytes',
    ...mixOptions.filter((key) => key !== 'mix-comparison'),
    ...processingOptions,
  ] as const;
  const optionsWithValues = [
    ...Object.entries(options),
    ...inputOptions.map((key) => [key, values[key]] as const),
  ];
  return [
    'opencut',
    'render',
    quote(resolve(file)),
    '--output',
    quote(destination),
    ...optionsWithValues.flatMap(([key, value]) =>
      value === undefined ? [] : [`--${key}=${quote(String(value))}`],
    ),
    ...(settings?.burnSubtitles === false ? ['--no-subtitles'] : []),
    ...(values['revision-evidence'] ? ['--revision-evidence'] : []),
    ...(values.json || values['revision-evidence'] ? ['--json'] : []),
  ].join(' ');
}

export async function runPictureRevision(file: string, values: CommandOptions) {
  const { output, 'picture-from': baseline } = values;
  if (
    !baseline?.toLowerCase().endsWith('.mp4') ||
    !output?.toLowerCase().endsWith('.mp4') ||
    !isVideoDefinitionPath(file)
  )
    throw new UsageError(commandUsage('render'));
  if (values.preflight && values.fallback)
    throw new UsageError('Choose --preflight or --fallback.');
  const explicit = values['render-report'];
  if (explicit && values['render-report-dir'])
    throw new UsageError('Choose --render-report or --render-report-dir.');
  const adjacent = deliveryReportPath(baseline);
  const incompatibleOptions = [
    ...(Object.keys(renderOptionTypes) as (keyof typeof renderOptionTypes)[]),
    'picture-cache',
    'picture-workers',
    'picture-version',
  ] as const;
  if (incompatibleOptions.some((key) => values[key] !== undefined))
    throw new UsageError(
      'Picture revisions use the baseline report’s export settings and a new output path. Use a full render to change encoding settings.',
    );
  await withCommandCancellation(async (signal) => {
    let settings: RevisionRenderSettings | undefined;
    let plan:
      | (Awaited<ReturnType<typeof planPictureRevision>>['report'] & {
          baselineReport: object;
        })
      | undefined;
    let baselineReport: object = {
      source: explicit ? 'explicit' : 'adjacent',
      path: explicit ? resolve(explicit) : adjacent,
    };
    let discoveryReason: string | undefined;
    let reportPath = explicit ?? adjacent;
    let observed: Awaited<ReturnType<typeof fingerprintFile>> | undefined;
    const fallback = () => fullRenderFallback(file, output, values, settings);
    try {
      const report = await readJsonArgument(
        'render-report',
        reportPath,
        signal,
      ).catch(async (error: unknown) => {
        if (explicit || !missingReport(error)) throw error;
        const found = await findBaselineReport(
          resolve(baseline),
          file,
          values['render-report-dir'] ?? [],
          signal,
        );
        baselineReport = found.lookup;
        if (!found.observed) {
          discoveryReason = found.reason;
          if (!values.fallback) throw new UsageError(found.reason);
          return;
        }
        observed = found.observed;
        reportPath = found.lookup.path;
        return found.report;
      });
      const { evidence, fingerprint } = parseRevisionReport(report);
      settings = evidence?.settings;
      if (report !== undefined && (!evidence || !fingerprint))
        throw new UsageError(
          `Render report '${reportPath}' has no compatible revision evidence. Supply a matching report or render a new baseline.`,
        );
      if (
        report &&
        typeof report === 'object' &&
        'path' in report &&
        typeof report.path === 'string'
      )
        baselineReport = { ...baselineReport, recordedOutput: report.path };
      const {
        audioMixEdit,
        musicSelection,
        audioMixCacheDirectory,
        audioComparison,
      } = await readMixControls(values, signal);
      if (
        evidence &&
        audioComparison !== undefined &&
        audioComparison !== (evidence.settings.audioComparison ?? 'after')
      )
        throw new UsageError(
          'Use a full render to switch the mix comparison setting.',
        );

      const options = {
        params: await readParams(values.params, signal),
        processing: {
          ...parseProcessingControls(values),
          ...(values['scratch-budget-bytes'] && { concurrency: 1 }),
        },
        signal,
        audioMixEdit,
        musicSelection,
        quality: evidence?.settings.quality ?? ('quality' as const),
        preview: evidence?.settings.burnSubtitles === false,
      };
      const video = values.preflight
        ? await withDefinitionConsole(() => compileCachedVideo(file, options))
        : await loadVideo(file, options);
      const revision = evidence &&
        fingerprint && {
          evidence,
          preflight: await planPictureRevision(
            video,
            baseline,
            output,
            evidence,
            fingerprint,
            signal,
            observed,
          ),
        };
      if (revision) {
        plan = { ...revision.preflight.report, baselineReport };
        revision.preflight.report = plan;
      }
      if (
        plan &&
        (values.preflight || (plan.status === 'blocked' && !values.fallback))
      ) {
        const blocked = plan.status === 'blocked';
        console.log(
          formatJson({ ...plan, ...(blocked && { fallback: fallback() }) }),
        );
        if (blocked) process.exitCode = 1;
        return;
      }
      const renderOptions = {
        signal,
        onProgress: progress(values),
        audioMixCacheDirectory,
      };
      const result = await withVideoDeliveryReport(
        video,
        output,
        { signal },
        async (publish) => {
          const preflight = revision?.preflight;
          let reasons = preflight?.report.reasons ?? [
            discoveryReason ??
              `No delivery report was found at '${reportPath}'. Baseline settings and audio reuse could not be verified.`,
          ];
          if (revision?.preflight.report.status === 'eligible') {
            try {
              return await renderPictureRevision(
                video,
                output,
                revision.evidence,
                revision.preflight,
                { ...renderOptions, publishOutput: publish },
              );
            } catch (error) {
              signal.throwIfAborted();
              if (
                !values.fallback ||
                error instanceof DeliveryPublicationError ||
                findRenderDiskBudgetError(error) ||
                findSourceChange(error)
              )
                throw error;
              restartProgress();
              reasons = [
                error instanceof Error ? error.message : String(error),
              ];
            }
          }
          preflight?.checkInputs();
          const audioFrom =
            preflight?.report.audio === 'reuse'
              ? {
                  path: preflight.report.baseline,
                  identity: preflight.identity,
                }
              : undefined;
          const details = {
            ...(preflight?.baselineMatches && {
              revisionBaselineFingerprint: preflight.baselineFingerprint,
            }),
            revisionFallback: {
              baselineReport,
              reasons,
              ...(preflight && { preflight: preflight.report }),
              audio: audioFrom ? ('reused' as const) : ('rendered' as const),
            },
          };
          const rendered = await renderCompiledVideo(video, output, {
            ...settings,
            ...renderOptions,
            ...(revision ? {} : { audioComparison }),
            revisionEvidence: values['revision-evidence']
              ? true
              : 'best-effort',
            publishOutput: (result, commit) =>
              publish({ ...result, ...details }, commit),
            audioFrom,
          });
          return { ...rendered, ...details };
        },
      );
      if (values.json) console.log(formatJson(result));
      else {
        if ('revisionFallback' in result && result.revisionFallback) {
          const reason = result.revisionFallback.reasons.join(' ');
          if (revision) {
            console.log('Rendered full picture. ' + reason);
            console.log('Audio: ' + result.revisionFallback.audio);
          } else {
            console.log(reason);
            console.log('Rendered full picture and audio to ' + result.path);
          }
        }
        if (revision)
          console.log('Verified picture revision saved to ' + result.path);
        console.log('Render report: ' + result.renderReport);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (
        findSourceChange(error) ||
        findRenderDiskBudgetError(error) ||
        findPictureTrimError(error)
      )
        throw error;
      const failedDuringRender = plan?.status === 'eligible';
      const reason = error instanceof Error ? error.message : String(error);
      const command = fallback();
      process.exitCode = 1;
      if (failedDuringRender && !values.json) {
        process.stderr.write(
          `${reason}\n\nRun a full render with\n${command}\n`,
        );
        return;
      }
      console.log(
        formatJson({
          baseline: resolve(baseline),
          baselineReport,
          reasons: [reason],
          fallback: command,
          ...(failedDuringRender
            ? {
                event: 'picture-revision-failed',
                status: 'failed',
                fullRenderRequired: true,
                preflight: plan,
                ...(error instanceof PictureRevisionTimingError && {
                  timing: error.details,
                }),
              }
            : {
                event: 'picture-revision-preflight',
                status: 'blocked',
                checks: [
                  { check: 'baseline-delivery-report', status: 'failed' },
                ],
                pendingChecks: [],
                changedRanges: [],
                affectedRanges: [],
                encodeRanges: [],
                copyRanges: [],
                rangeEvidence: [],
                fullRenderRequired: true,
                audio: 'unavailable',
              }),
        }),
      );
    }
  });
}
