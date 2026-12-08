#!/usr/bin/env node
import { parseCommandLine, printHelp, resolveCommand } from './commands.js';
import type { CommandOptions } from './commands.js';
import { positiveIntegerOption, UsageError } from './usage.js';

async function run(args: string[]) {
  const { values, positionals } = parseCommandLine(args);
  const { help, version, json } = values;
  if (positionals[0] === 'help') return printHelp(positionals.slice(1), json);
  if (help || !args.length) return printHelp(positionals, json);
  if (version) {
    if (
      positionals.length ||
      Object.keys(values).some((key) => key !== 'version' && key !== 'json')
    )
      throw new UsageError('--version takes no operands.');
    const { getApplicationInfo } = await import('@opencut/core');
    const info = getApplicationInfo();
    return console.log(json ? JSON.stringify(info) : info.version);
  }

  const { command, file, usesRecipeCache } = resolveCommand(
    positionals,
    values,
  );
  const executeCommandWithRetry = async () => {
    try {
      return await executeCommand(command, file, values);
    } catch (error) {
      if (!values['retry-source-change']) throw error;
      const { findSourceChange, sourceIdentity } =
        await import('@opencut/media');
      const source = findSourceChange(error);
      if (
        source?.change.content !== 'unchanged' ||
        sourceIdentity(source.change.path) !== source.change.after
      )
        throw error;
      process.stderr.write(
        json
          ? JSON.stringify({
              event: 'source-change-retry',
              attempt: 2,
              sourceChange: source.change,
            }) + '\n'
          : `Retrying after verifying unchanged bytes in '${source.change.path}'.\n`,
      );
      return executeCommand(command, file, values);
    }
  };
  const execute = async () => {
    if (
      !usesRecipeCache ||
      command === 'inspect dependencies' ||
      command === 'build inspect' ||
      command === 'render plan' ||
      command === 'recipes inspect' ||
      command === 'recipes validate' ||
      values['metadata-only'] ||
      values.preflight
    )
      return executeCommandWithRetry();
    const { withDefaultVideoCacheRetention } =
      await import('@opencut/core/video');
    return withDefaultVideoCacheRetention(
      values['recipe-cache'],
      executeCommandWithRetry,
      (message) => {
        process.stderr.write(
          json
            ? JSON.stringify({ event: 'cache-retention-warning', message }) +
                '\n'
            : `opencut: ${message}\n`,
        );
      },
    );
  };
  if (command !== 'render') return execute();
  const maxTemporaryBytes = positiveIntegerOption(
    'scratch-budget-bytes',
    values['scratch-budget-bytes'],
  );
  if (values.preflight) return execute();
  const { withDefaultRenderBudget } = await import('@opencut/media');
  return withDefaultRenderBudget(undefined, execute, {
    ...(maxTemporaryBytes !== undefined && { maxTemporaryBytes }),
    measureTemporaryBytes: true,
  });
}

async function executeCommand(
  command: ReturnType<typeof resolveCommand>['command'],
  file: string,
  values: CommandOptions,
) {
  const { json } = values;
  switch (command) {
    case 'skills install':
    case 'skills show': {
      const { spawnSync } = await import('node:child_process');
      const { fileURLToPath } = await import('node:url');
      const binary = fileURLToPath(
        new URL('../dist/opencut-skills', import.meta.url),
      );
      const reference = values.reference;
      const skillArgs = [
        ...(command === 'skills show' ? ['show'] : []),
        ...(reference === undefined ? [] : ['--reference', reference]),
        ...(json ? ['--json'] : []),
      ];
      const result = spawnSync(binary, skillArgs, { encoding: 'utf8' });
      if (result.error) throw result.error;
      if (result.status !== 0)
        throw new Error(
          result.stderr.trim() ||
            (command === 'skills show'
              ? 'Could not show the skill.'
              : 'Could not install the skill.'),
        );
      process.stdout.write(result.stdout);
      return;
    }
    case 'convert': {
      const { runConvert } = await import('./convert.js');
      return runConvert(file, json);
    }
    case 'package':
    case 'package verify':
    case 'build inspect': {
      const { runBuildCommand } = await import('./video-build.js');
      return runBuildCommand(command, file, values);
    }
    case 'inspect dependencies': {
      const { runDependencies } = await import('./dependencies.js');
      return runDependencies(file, values);
    }
    case 'recipes inspect':
    case 'recipes validate':
    case 'validate':
    case 'inspect':
    case 'mix analyze':
    case 'render plan':
    case 'render': {
      if (
        command === 'render' &&
        (values['picture-from'] !== undefined ||
          values['render-report'] !== undefined ||
          values['render-report-dir'] !== undefined ||
          values.preflight ||
          values.fallback)
      ) {
        const { runPictureRevision } = await import('./revision.js');
        return runPictureRevision(file, values);
      }
      const { runVideoCommand } = await import('./video.js');
      return runVideoCommand(command, file, values);
    }
    case 'batch': {
      const { runBatch } = await import('./video-batch.js');
      return runBatch(file, values);
    }
    case 'review export':
    case 'review notes': {
      const { runExportReview } = await import('./export-review.js');
      return runExportReview(command, file, values);
    }
    case 'review':
    case 'remix': {
      const { runReview, runRemix } = await import('./revision.js');
      return (command === 'review' ? runReview : runRemix)(file, values);
    }
    case 'timeline patch': {
      const { runTimelinePatch } = await import('./timeline-patch.js');
      return runTimelinePatch(file, values);
    }
    case 'timeline edit-graphic': {
      const { runMotionEdit } = await import('./motion-edit.js');
      return runMotionEdit(file, values);
    }
    case 'preview':
    case 'timeline inspect':
    case 'preview frame':
    case 'preview clip': {
      const { runInspectionCommand } = await import('./inspection.js');
      return runInspectionCommand(command, file, values);
    }
    case 'preview contact-sheet': {
      const { runContactSheet } = await import('./contact-sheet.js');
      return runContactSheet(file, values);
    }
    case 'verify export': {
      const { runExportVerification } =
        await import('./export-verification.js');
      return runExportVerification(file, values);
    }
    case 'probe':
    case 'extract-frame':
    case 'separate-dialogue':
    case 'subtitles export':
    case 'online search':
    case 'online download': {
      const { runDefinitionTool } = await import('./definition-tools.js');
      return runDefinitionTool(command, file, values);
    }
    case 'transcribe':
    case 'transcript align':
    case 'transcript export': {
      const { runTranscript } = await import('./transcript.js');
      return runTranscript(command, file, values);
    }
    case 'doctor': {
      const { runDoctor } = await import('./doctor.js');
      return runDoctor(values);
    }
    case 'models inspect':
    case 'models install':
    case 'models remove': {
      if (file && file !== 'bandit-v2')
        throw new UsageError("Choose the model 'bandit-v2'.");
      const {
        inspectDialogueModel,
        installDialogueModel,
        removeDialogueModel,
      } = await import('@opencut/media');
      if (command === 'models install') {
        const { withCommandCancellation } = await import('./cancellation.js');
        await withCommandCancellation(installDialogueModel);
      }
      if (command === 'models remove') await removeDialogueModel();
      const result = await inspectDialogueModel();
      return console.log(
        json
          ? JSON.stringify(result)
          : 'Bandit v2 multilingual: ' +
              result.model.status +
              ' (ELUATE runtime: ' +
              result.backend.status +
              ')',
      );
    }
    case 'beauty capabilities':
    case 'beauty preflight':
    case 'beauty analyze':
    case 'beauty inspect':
    case 'beauty validate':
    case 'beauty evaluate':
    case 'beauty remove': {
      const { runBeautyCommand } = await import('./beauty.js');
      return runBeautyCommand(command, file, values);
    }
    case 'system inspect': {
      const { inspectSystem, formatSystem } = await import('./system.js');
      const result = await inspectSystem();
      return console.log(json ? JSON.stringify(result) : formatSystem(result));
    }
  }
}

const args = process.argv.slice(2);
try {
  await run(args);
} catch (error) {
  const { EncoderProbeError, findRenderDiskBudgetError, findSourceChange } =
    await import('@opencut/media');
  const budget = findRenderDiskBudgetError(error);
  const source = findSourceChange(error);
  const { findBeautyCoverageError, findPictureTrimError, SourceCoverageError } =
    await import('@opencut/core/video');
  const beauty = findBeautyCoverageError(error);
  const trim = findPictureTrimError(error);
  const code =
    error instanceof Error && 'code' in error ? String(error.code) : '';
  const message = error instanceof Error ? error.message : String(error);
  const usage =
    error instanceof UsageError || code.startsWith('ERR_PARSE_ARGS_');
  const errorCode = usage
    ? 'INVALID_ARGUMENTS'
    : budget?.code ||
      beauty?.code ||
      trim?.code ||
      source?.code ||
      code ||
      (/Required executable|Install ELUATE/.test(message)
        ? 'MISSING_DEPENDENCY'
        : error instanceof Error && error.name === 'MediaError'
          ? 'PROCESSING_FAILED'
          : 'COMMAND_FAILED');
  const separator = args.indexOf('--');
  const json = (separator === -1 ? args : args.slice(0, separator)).includes(
    '--json',
  );
  process.stderr.write(
    json
      ? JSON.stringify({
          ok: false,
          ...(beauty && { beauty: beauty.beauty }),
          ...(error instanceof SourceCoverageError && {
            sourceCoverage: error.sourceCoverage,
          }),
          ...(code === 'LAYOUT_ASSERTION_FAILED' &&
            error instanceof Error &&
            'layout' in error && { layout: error.layout }),
          error: {
            code: errorCode,
            message,
            ...(trim && { pictureTrim: trim.pictureTrim }),
            ...(error instanceof EncoderProbeError && {
              encoderProbe: error.encoderProbe,
            }),
            ...(budget && { storage: budget.storage }),
            ...(source && {
              sourceChange: source.change,
              recovery: {
                retry:
                  source.change.content === 'unchanged'
                    ? 'fresh-attempt'
                    : 'after-input-stabilizes',
                ...(source.change.stage.startsWith('MP4')
                  ? {}
                  : {
                      checkRecipeCache: 'build inspect',
                      checkPictureCache: 'render plan',
                    }),
              },
            }),
            ...(usage && { hint: 'Run opencut --help for usage.' }),
          },
        }) + '\n'
      : `opencut: ${message}\n`,
  );
  if (usage && !json) process.stderr.write('Run opencut --help for usage.\n');
  process.exitCode ??= usage ? 2 : 1;
}
