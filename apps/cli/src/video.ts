import { frameIndices } from './frame-sampling.js';
import { formatJson } from './format-json.js';
import { Console } from 'node:console';
import { withExportProgress, type RenderProgress } from '@opencut/media';
import * as Video from '@opencut/core/video';
import type { VideoProcessingProgress } from '@opencut/core/video';
import { progressAttempt, writeRenderProgress } from './render-progress.js';
import { withCommandCancellation } from './cancellation.js';
import { commandUsage, type CommandOptions } from './commands.js';
import { parseProcessingControls } from './recipe-options.js';
import { positiveIntegerOption, UsageError } from './usage.js';
import { readJsonArgument, readParams } from './json-argument.js';
import { parseRenderControls, parseRenderQuality } from './render-options.js';

import { readMixControls } from './mix-options.js';

type VideoCommand =
  | 'validate'
  | 'inspect'
  | 'render'
  | 'render plan'
  | 'mix inspect'
  | 'mix analyze'
  | 'recipes inspect'
  | 'recipes validate';

export function loadVideo(
  file: string,
  options: Parameters<typeof Video.compileVideo>[1],
) {
  return withDefinitionConsole(() => Video.compileVideo(file, options));
}

export async function withDefinitionConsole<T>(run: () => Promise<T>) {
  const console = globalThis.console;
  globalThis.console = new Console(process.stderr);
  try {
    return await run();
  } finally {
    globalThis.console = console;
  }
}

export function runVideoCommand(
  command: VideoCommand,
  file: string,
  values: CommandOptions,
) {
  if (!Video.isVideoDefinitionPath(file))
    throw new UsageError('Choose a project shot or sequence.');
  const { output } = values;
  const isRender = command === 'render' || command === 'render plan';
  if (isRender && !output?.toLowerCase().endsWith('.mp4'))
    throw new UsageError(`Usage: ${commandUsage(command)}`);

  const pictureCacheDirectory = values['picture-cache'];
  const pictureVersion = values['picture-version'];
  if (pictureVersion !== undefined && !pictureCacheDirectory)
    throw new UsageError('--picture-version requires --picture-cache.');
  const workers = values['picture-workers'];
  if (
    workers !== undefined &&
    (!pictureCacheDirectory || !/^[1-4]$/.test(workers))
  )
    throw new UsageError(
      '--picture-workers requires --picture-cache and an integer from 1 to 4.',
    );
  const controls =
    isRender || command === 'mix inspect' || command === 'mix analyze'
      ? parseRenderControls(values, isRender)
      : {};
  const progress =
    command === 'render'
      ? (event: RenderProgress) => {
          if (values.json && event.stage === 'preparation' && !event.heartbeat)
            return;
          writeRenderProgress(event, values.json);
        }
      : undefined;
  return withExportProgress(progress, (onProgress) =>
    executeVideoCommand(
      command,
      file,
      values,
      {
        ...controls,
        ...(workers && {
          pictureWorkers: values['scratch-budget-bytes'] ? 1 : Number(workers),
        }),
      },
      onProgress,
    ),
  );
}

async function executeVideoCommand(
  command: VideoCommand,
  file: string,
  values: CommandOptions,
  controls: ReturnType<typeof parseRenderControls>,
  onProgress?: (event: RenderProgress) => void,
) {
  const {
    output,
    'picture-cache': pictureCacheDirectory,
    'picture-version': pictureVersion,
    'audio-from': approvedAudio,
    'audio-copy': copyApprovedAudio,
  } = values;
  await withCommandCancellation(async (signal) => {
    const params = await readParams(values.params, signal);
    if (command === 'recipes inspect' || command === 'recipes validate') {
      const result = await withDefinitionConsole(() =>
        Video.inspectVideoRecipes(file, {
          signal,
          params,
          quality: parseRenderQuality(values.quality, 'quality'),
        }),
      );
      if (command === 'recipes inspect') console.log(formatJson(result));
      else if (values.json) console.log(formatJson({ ok: true, ...result }));
      else
        console.log(
          `Valid media recipes (${result.recipes.length} assets): ${result.path}`,
        );
      return;
    }
    const processing = parseProcessingControls(values);
    const scratchBudgetBytes = positiveIntegerOption(
      values,
      'scratch-budget-bytes',
    );
    if (scratchBudgetBytes !== undefined) processing.concurrency = 1;
    const recipeProcessing: VideoProcessingProgress[] = [];
    processing.onProgress = (event) => {
      if (values.json) {
        if (event.status === 'completed' || event.status === 'cache-hit')
          recipeProcessing.push(event);
        if (command === 'render')
          process.stderr.write(
            JSON.stringify({
              event: 'progress',
              stage: 'recipe',
              attempt: progressAttempt(),
              overall: {
                percent: null,
                estimatedRemainingSeconds: null,
                confidence: 'unknown',
                reason: 'unbounded-stage',
              },
              ...event,
            }) + '\n',
          );
      } else {
        const time =
          event.seconds === undefined ? '' : ` (${event.seconds.toFixed(2)}s)`;
        process.stderr.write(
          `recipe ${event.assetId} step ${event.step + 1}: ${event.status}${time}\n`,
        );
      }
    };
    const { audioMixEdit, musicSelection, ...mixControls } =
      await readMixControls(values, signal);
    if (command === 'render plan') {
      if (values.frames !== undefined && !values['source-samples'])
        throw new UsageError(
          'Use --source-samples with --frames to trace delivery frames.',
        );
      await Video.checkDeliveryReportDestination(output!, controls.overwrite);
      const plan = await withDefinitionConsole(() =>
        Video.planVideoRender(file, output!, {
          ...controls,
          ...mixControls,
          processing,
          audioMixEdit,
          musicSelection,
          params,
          signal,
          pictureCacheDirectory,
          pictureVersion,
          scratchBudgetBytes,
          approvedAudio,
          copyApprovedAudio,
          sourceSamples:
            frameIndices('frames', values.frames) ?? values['source-samples'],
          skipEncoderProbe: values['skip-encoder-probe'],
        }),
      );
      if (values.against !== undefined) {
        const previous = await readJsonArgument(
          'against',
          values.against,
          signal,
          64 * 1024 * 1024,
        );
        const pictureChanges = Video.comparePicturePlans(previous, plan);
        console.log(formatJson({ ...plan, pictureChanges }));
      } else console.log(formatJson(plan));
      if (!plan.ok) process.exitCode = 1;
      return;
    }
    const compileOptions = {
      signal,
      params,
      preview: controls.burnSubtitles === false,
      delivery: command === 'render',
      quality: controls.quality,
      processing,
      audioMixEdit,
      musicSelection,
    };
    let approvedAudioOptions:
      Awaited<ReturnType<typeof Video.preflightVideoAudioReuse>> | undefined;
    if (approvedAudio !== undefined) {
      await Video.checkDeliveryReportDestination(output!, controls.overwrite);
      approvedAudioOptions = await withDefinitionConsole(() =>
        Video.preflightVideoAudioReuse(
          file,
          output!,
          approvedAudio,
          compileOptions,
          {
            ...controls,
            ...mixControls,
            signal,
          },
          copyApprovedAudio,
        ),
      );
    }
    const video = await loadVideo(file, compileOptions);
    const beauty = Video.beautyReports(video.recipes);
    if (command === 'mix analyze' || command === 'mix inspect') {
      const measure =
        command === 'mix inspect'
          ? Video.inspectVideoMix
          : Video.analyzeVideoMix;
      const report = await measure(video, {
        ...controls,
        ...mixControls,
        signal,
      });
      console.log(formatJson(report));
    } else if (command === 'validate') {
      const sourceCoverage = await Video.inspectVideoSourceCoverage(video, {
        signal,
      });
      const layout = video.layoutAssertions?.length
        ? await Video.inspectVideoLayout(video, { signal })
        : undefined;
      const executableGraphics = video.project.assets.flatMap(
        ({ id, file, metadata }) =>
          metadata?.kind === 'graphic' &&
          (metadata.formatName === 'react' ||
            metadata.formatName === 'provider' ||
            metadata.formatName === 'external')
            ? [{ id, path: file.path }]
            : [],
      );
      const graphicKinds = video.project.assets.flatMap(({ metadata }) =>
        metadata?.kind === 'graphic' ? [metadata.formatName] : [],
      );
      const graphics = graphicKinds.some(
        (kind) => kind !== 'svg' && kind !== 'external',
      )
        ? await (await import('./doctor.js')).inspectReactGraphics()
        : undefined;
      const result = {
        ok: (layout?.ok ?? true) && (sourceCoverage?.ok ?? true),
        path: video.path,
        frameCount: video.frameCount,
        ...(beauty.length && { beauty }),
        ...(graphics && { graphics }),
        ...(executableGraphics.length && { executableGraphics }),
        ...(layout && { layout }),
        ...(sourceCoverage && { sourceCoverage }),
      };
      console.log(
        values.json
          ? formatJson(result)
          : `${result.ok ? 'Valid' : sourceCoverage?.ok === false ? 'Full source picture coverage failed for' : 'Layout assertions failed for'} video definition (${result.frameCount} frames): ${result.path}` +
              (sourceCoverage?.checks
                .flatMap((check) =>
                  check.status === 'incomplete'
                    ? check.missingRanges.map(
                        ({ startSeconds, endSeconds }) =>
                          `\n  ${check.assetId}: missing ${startSeconds.toFixed(3)}–${endSeconds.toFixed(3)} s`,
                      )
                    : check.status === 'unverified'
                      ? [
                          `\n  ${check.assetId}: coverage unverified (${check.reason})`,
                        ]
                      : [],
                )
                .join('') ?? '') +
              (layout?.checks
                .filter(({ passed }) => !passed)
                .map(
                  ({ assertionId, objectId, frame, deviationPixels, reason }) =>
                    `\n  ${assertionId} / ${objectId ?? '(no object)'} at frame ${frame ?? 'n/a'}: ${reason ?? `${deviationPixels?.toFixed(2)} px deviation`}`,
                )
                .join('') ?? '') +
              (graphics?.hint ? `\nReact graphics: ${graphics.hint}` : ''),
      );
      if (!result.ok) process.exitCode = 1;
    } else if (command === 'inspect') {
      console.log(
        formatJson({
          ...Video.inspectProject(video.project, video.path),
          ...(video.recipes.length > 0 && { recipes: video.recipes }),
        }),
      );
    } else {
      const result = await Video.withVideoDeliveryReport(
        video,
        output!,
        { overwrite: controls.overwrite, signal },
        async (publish) => {
          const processingDetails = () =>
            recipeProcessing.length ? { recipeProcessing } : {};
          const result = await Video.renderCompiledVideo(video, output!, {
            ...controls,
            revisionEvidence: values['revision-evidence']
              ? true
              : 'best-effort',
            publishOutput: (result, commit) =>
              publish({ ...result, ...processingDetails() }, commit),
            pictureCacheDirectory,
            pictureVersion,
            ...mixControls,
            ...approvedAudioOptions,
            signal,
            ...(onProgress && { onProgress }),
          });
          return { ...result, ...processingDetails() };
        },
      );
      if (values.json) console.log(formatJson(result));
      else {
        for (const effect of beauty)
          if (effect.status === 'completed-with-limitations')
            process.stderr.write(
              "Beauty limitations for '" +
                effect.assetId +
                "'. View interval details in the JSON render report.\n",
            );
        console.log(`Encoder ${result.encoder.name}`);
        if (result.encoder.fallbackReason)
          process.stderr.write(
            `Encoder fallback: ${result.encoder.fallbackReason}\n`,
          );
        for (const warning of result.warnings ?? [])
          process.stderr.write(`Warning: ${warning}\n`);
        for (const { startFrame, endFrame, status } of result.pictureRanges ??
          [])
          console.log(`Picture [${startFrame}, ${endFrame}): ${status}`);
        if (result.pictureVersion)
          console.log(
            `Picture version ${result.pictureVersion.id} (${result.pictureVersion.status})`,
          );
        const music = result.musicComparison;
        if (music) {
          const candidate = music.candidates.find(
            ({ trackId }) => trackId === music.selected,
          )!;
          console.log(`Music: ${candidate.name}`);
          for (const source of candidate.sources)
            console.log(
              `  ${source.path}${source.reusedInProject ? ' (also used in this project)' : ''}`,
            );
          if (candidate.previouslyUsedIn.length)
            console.log(
              `  Previous deliveries: ${candidate.previouslyUsedIn.join(', ')}`,
            );
        }
        if (result.audioReuse)
          console.log(
            'Verified audio copy from ' + result.audioReuse.approvedMaster,
          );
        if (result.audioMix) {
          const { integratedLufs, truePeakDbtp } = result.audioMix.output;
          console.log(
            `Audio ${integratedLufs ?? 'unmeasurable'} LUFS / ${truePeakDbtp ?? 'unmeasurable'} dBTP`,
          );
        }
        console.log(`Saved ${result.frameCount} frames to ${result.path}`);
        console.log(`Render report: ${result.renderReport}`);
      }
    }
  }).catch((error: unknown) => {
    if (command === 'render' && [130, 143].includes(Number(process.exitCode)))
      process.stderr.write(
        values.json
          ? JSON.stringify({ event: 'render-status', status: 'cancelled' }) +
              '\n'
          : 'Render cancelled.\n',
      );
    throw error;
  });
}
