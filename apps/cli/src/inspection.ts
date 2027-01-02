import { formatJson } from './format-json.js';
import * as Video from '@opencut/core/video';
import { parseRenderQuality } from './render-options.js';
import { parseProcessingControls } from './recipe-options.js';
import { commandUsage, type CommandOptions } from './commands.js';
import { parseFrameIndex, failUsage } from './usage.js';
import { withCommandCancellation } from './cancellation.js';
import { readParams } from './json-argument.js';
import { readMixControls } from './mix-options.js';
import { writeRenderProgress } from './render-progress.js';
import { previewSize, runLivePreview } from './live-preview.js';
import { loadVideo, withDefinitionConsole } from './video.js';

function printWatchStatus(
  { current, ...event }: Video.VideoWatchStatus,
  json: boolean | undefined,
) {
  if (json) {
    console.log(
      JSON.stringify({
        ...event,
        current: current && {
          generation: current.generation,
          sourceRevision: current.sourceRevision,
          path: current.playback.path,
          frameCount: current.playback.frameCount,
          quality: current.playback.quality,
        },
      }),
    );
  } else if (event.status === 'error') {
    console.error(`Revision ${event.generation}: ${event.error}`);
    if (current)
      console.error(
        `Still showing revision ${current.generation}: ${current.playback.path}`,
      );
  } else if (event.status === 'ready' && current) {
    console.log(
      `Revision ${current.generation} (${current.sourceRevision.slice(0, 12)}): ${current.playback.path}`,
    );
  } else {
    console.log(`Revision ${event.generation}: ${event.status}`);
  }
}

type InspectionCommand =
  | 'preview'
  | 'preview record'
  | 'timeline inspect'
  | 'preview frame'
  | 'preview clip';

export async function reportInspectionFailure(
  error: unknown,
  file: string,
  values: CommandOptions,
  cache: string,
  workspaceCache?: string,
) {
  if (!(error instanceof Error)) throw error;
  const location =
    workspaceCache && error.message.includes(workspaceCache)
      ? workspaceCache
      : cache;
  if (
    !/SQLITE_READONLY|unable to open database file/i.test(error.message) &&
    !(
      /EACCES|EPERM|EROFS/.test(error.message) &&
      error.message.includes(location)
    )
  )
    throw error;
  await withCommandCancellation(async (signal) => {
    const recipes = await withDefinitionConsole(async () =>
      Video.inspectVideoRecipes(file, {
        params: await readParams(values.params, signal),
        signal,
        quality: parseRenderQuality(values.quality, 'quality'),
      }),
    ).catch(() => undefined);
    const ids = recipes?.recipes.map(({ assetId }) => assetId).join(', ');
    throw new Video.VideoDefinitionError(
      `Resolved inspection needs a writable cache at ${location}${ids ? ` for recipes ${ids}` : ''}. Use --metadata-only for read-only inspection. ${error.message}`,
      { cause: error },
    );
  });
}

export async function runInspectionCommand(
  command: InspectionCommand,
  file: string,
  values: CommandOptions,
) {
  if (!Video.isVideoDefinitionPath(file))
    failUsage('Choose a project shot or sequence.');
  const quality = parseRenderQuality(
    values.quality,
    command === 'timeline inspect' ? 'quality' : 'fast',
  );
  const processing = parseProcessingControls(values);
  if (command === 'preview') {
    if (values.review && !values.ui)
      failUsage('--review requires --ui for Live Preview.');
    if (!values.ui && (values['no-open'] || values['watch-file']))
      failUsage('--no-open and --watch-file require --ui.');
    if (
      values['preview-settings'] !== undefined &&
      (!values.ui || !values['preview-settings'].trim())
    )
      failUsage('--preview-settings requires --ui and a JSON path.');
    if (!values.ui && values.fps !== undefined)
      failUsage('--fps requires --ui for Live Preview.');
    if (!values.watch) failUsage(`Usage: ${commandUsage(command)}`);
  }
  if (command === 'preview' || command === 'preview record') {
    const maxDimension = previewSize(
      parseFrameIndex(
        'size',
        values.size ?? '640',
        '--size must be between 64 and 1920.',
      ),
    );
    if (command === 'preview record') {
      const { runLiveRecording } = await import('./live-recording.js');
      return withCommandCancellation((signal) =>
        runLiveRecording(
          file,
          values,
          maxDimension,
          quality,
          processing,
          signal,
        ),
      );
    }
    if (values.ui)
      return withCommandCancellation((signal) =>
        runLivePreview(file, values, maxDimension, quality, processing, signal),
      );
    return withCommandCancellation(async (signal) => {
      const watcher = await Video.watchVideo(file, {
        ...(await readMixControls(values, signal)),
        params: await readParams(values.params, signal),
        maxDimension,
        quality,
        processing,
        signal,
        onStatus: (event) => printWatchStatus(event, values.json),
      });
      try {
        if (!signal.aborted)
          await new Promise<void>((done) =>
            signal.addEventListener('abort', () => done(), { once: true }),
          );
      } finally {
        await watcher.close();
      }
    });
  }
  if (
    [file, values.output ?? ''].some((arg) =>
      Array.from(arg).some((character) => character.charCodeAt(0) < 32),
    )
  )
    failUsage(`Usage: ${commandUsage(command)}`);
  const integer = (key: 'frame' | 'from' | 'to' | 'size') =>
    parseFrameIndex(
      key,
      values[key],
      `--${key} requires a nonnegative safe integer project-frame index or count.`,
    );
  const batch = values.frames !== undefined || values.timestamps !== undefined;
  const requests = (values.frames ?? values.timestamps)?.split(',');
  const view = values.view;
  if (view !== undefined && !['layers', 'sources', 'boundary'].includes(view))
    failUsage('Choose --view layers, sources or boundary.');
  if (
    [values.frame, values.timestamp, values.frames, values.timestamps].filter(
      (v) => v !== undefined,
    ).length > 1
  )
    failUsage(
      'Choose either --timestamp or --frame, or one of --frames and --timestamps.',
    );
  const positions = (requests ?? [values.frame ?? values.timestamp]).map(
    (raw) => {
      if (values.timestamp !== undefined || values.timestamps !== undefined) {
        try {
          return Video.parseSubtitleTime(raw!);
        } catch {
          failUsage(
            batch
              ? '--timestamps uses commas between values and decimal points in clocks, e.g. 00:00:01.500,2.'
              : '--timestamp' +
                  ' requires nonnegative timeline seconds (decimal, clock time or fraction).',
          );
        }
      }
      return command === 'preview clip'
        ? 0
        : parseFrameIndex(batch ? 'frames' : 'frame', raw);
    },
  );
  const selectedFrame = positions[0]!;
  type Report = ReturnType<typeof Video.inspectTimeline>;
  function present(
    reports: ({ mode?: string; evidence?: unknown } & Pick<
      Report,
      | 'frame'
      | 'time'
      | 'boundary'
      | 'mixingSources'
      | 'visualClips'
      | 'audioClips'
      | 'gap'
      | 'visualGap'
    >)[],
  ) {
    const points = reports.map((report, index) => {
      const {
        frame,
        time,
        boundary,
        gap,
        visualGap,
        mixingSources,
        visualClips,
        audioClips,
      } = report;
      const base = {
        frame,
        time,
        boundary,
        gap,
        visualGap,
        mode: report.mode ?? 'resolved',
        evidence: report.evidence ?? {
          timeline: 'resolved',
          media: 'resolved',
          graphics: 'unavailable',
        },
      };
      const result =
        view === 'boundary'
          ? base
          : view === 'layers'
            ? { ...base, visualClips, audioClips }
            : view === 'sources'
              ? {
                  ...base,
                  sources: [...visualClips, ...mixingSources].map(
                    (
                      {
                        id,
                        assetId,
                        sourceTime,
                        trackId,
                        transitionId,
                        audioPresence,
                      },
                      i,
                    ) => ({
                      kind: i < visualClips.length ? 'picture' : 'audio',
                      ...(i >= visualClips.length && { audioPresence }),
                      trackId,
                      transitionId,
                      id,
                      assetId,
                      sourceTime,
                    }),
                  ),
                }
              : report;
      return batch ? { requested: requests![index], ...result } : result;
    });
    console.log(
      formatJson(
        batch
          ? {
              unit: values.frames !== undefined ? 'projectFrame' : 'time',
              points,
            }
          : points[0],
      ),
    );
  }
  const preview = command !== 'timeline inspect';
  if (
    preview &&
    (!values.output ||
      !values.output
        .toLowerCase()
        .endsWith(command === 'preview clip' ? '.mp4' : '.png'))
  )
    failUsage(`Usage: ${commandUsage(command)}`);
  const size =
    values.size === undefined ? undefined : previewSize(integer('size'));
  const range =
    command === 'preview clip'
      ? { startFrame: integer('from'), endFrame: integer('to') }
      : undefined;
  await withCommandCancellation(async (signal) => {
    const params = await readParams(values.params, signal);
    if (command === 'timeline inspect' && values['metadata-only']) {
      const report = await withDefinitionConsole(() =>
        Video.inspectDeclaredPositions(file, positions, { params, signal }),
      );
      present(report);
      return;
    }
    const { audioMixEdit, musicSelection, ...mixControls } =
      await readMixControls(values, signal);
    const video = await loadVideo(file, {
      audioMixEdit,
      musicSelection,
      signal,
      preview: true,
      quality,
      processing,
      params,
    });
    const tools = Video.previewVideo(video);
    if (command === 'timeline inspect') {
      const reports = [];
      const inspectFraming = tools.createFramingInspector();
      for (const position of positions) {
        const frame = tools.inspectFrame(position);
        if (view === 'boundary' || view === 'sources') {
          reports.push(frame);
          continue;
        }
        const report = await inspectFraming(frame, signal);
        if (view === 'layers') {
          reports.push(report);
          continue;
        }
        const graphics = await Video.inspectGraphicFrames(video, report.frame);
        reports.push({
          ...report,
          mode: 'resolved',
          evidence: {
            timeline: 'resolved',
            media: 'resolved',
            graphics: graphics.length ? 'resolved' : 'unavailable',
          },
          ...(graphics.length && { graphics }),
        });
      }
      present(reports);
      return;
    }
    const options = { signal, maxDimension: size, quality };
    const result =
      command === 'preview frame'
        ? await tools.frame(selectedFrame!, values.output!, options)
        : await tools.clip(range!, values.output!, {
            ...options,
            ...mixControls,
            quick: values.quick,
            pictureCacheDirectory: values['picture-cache'],
            onProgress: (progress) =>
              writeRenderProgress(progress, values.json),
          });
    const beauty = Video.beautyReports(video.recipes);
    console.log(formatJson({ ...result, ...(beauty.length && { beauty }) }));
  }).catch((error: unknown) => {
    if (error instanceof Video.VideoPreviewRangeError) failUsage(error.message);
    throw error;
  });
}
