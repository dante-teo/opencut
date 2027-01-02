#!/usr/bin/env node
import { existsSync } from 'node:fs';
import {
  isSubcommand,
  parseCommandLine,
  printHelp,
  resolveCommand,
  usesPictureRevision,
  type Command,
  type CommandOptions,
} from './commands.js';
import {
  positiveIntegerOption,
  InlineEditSyntaxError,
  EditError,
  UsageError,
} from './usage.js';

async function cacheRenderModules() {
  if (
    process.env.NODE_DISABLE_COMPILE_CACHE ||
    process.env.NODE_COMPILE_CACHE ||
    !process.getuid
  )
    return;
  try {
    const { enableCompileCache, getCompileCacheDir } =
      await import('node:module');
    if (getCompileCacheDir()) return;
    const { homedir } = await import('node:os');
    const { join } = await import('node:path');
    const { mkdirSync, lstatSync } = await import('node:fs');
    const uid = process.getuid();
    const directory = join(
      homedir(),
      process.platform === 'darwin' ? 'Library/Caches' : '.cache',
      'opencut-bytecode-' + uid,
    );
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (stat.isDirectory() && stat.uid === uid && (stat.mode & 0o077) === 0)
      enableCompileCache(directory);
  } catch {}
}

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
    const { getApplicationInfo } =
      await import('@opencut/core/application-info');
    const info = getApplicationInfo();
    return console.log(json ? JSON.stringify(info) : info.version);
  }

  const { command, file, retainCache } = resolveCommand(positionals, values);
  if (
    command === 'render' ||
    command === 'preview' ||
    command.startsWith('preview ')
  )
    await cacheRenderModules();
  let workspaceCache: string | undefined;
  if (file && !command.startsWith('project ')) {
    const { projectCache, isVideoDefinitionPath } =
      await import('@opencut/core/video');
    const target = values.definition ?? file;
    if (
      isVideoDefinitionPath(target) &&
      (!values.definition || existsSync(target))
    ) {
      workspaceCache = projectCache(target);
      if (!values.definition) values['recipe-cache'] ??= workspaceCache;
    }
  }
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
      (await import('./render-progress.js')).restartProgress();
      return executeCommand(command, file, values);
    }
  };
  const executeWithCache = async () => {
    if (!retainCache) return executeCommandWithRetry();
    const { withProjectCacheUse, videoRecipeCacheDirectory } =
      await import('@opencut/core/video');
    const cache = videoRecipeCacheDirectory(
      values['recipe-cache'] ?? workspaceCache,
    );
    return withProjectCacheUse(
      workspaceCache,
      cache,
      undefined,
      executeCommandWithRetry,
    ).catch(async (error: unknown) => {
      if (command !== 'timeline inspect') throw error;
      const { reportInspectionFailure } = await import('./inspection.js');
      return reportInspectionFailure(
        error,
        file,
        values,
        cache,
        workspaceCache,
      );
    });
  };
  const execute = async () => {
    if (values.profile === undefined) return executeWithCache();
    const { withDeliveryProfile } = await import('@opencut/core/video');
    return withDeliveryProfile(values.profile, executeWithCache);
  };
  if (command !== 'render') return execute();
  const maxTemporaryBytes = positiveIntegerOption(
    values,
    'scratch-budget-bytes',
  );
  if (values.preflight) return execute();
  const { withDefaultRenderBudget } = await import('@opencut/media');
  return withDefaultRenderBudget(undefined, execute, {
    ...(maxTemporaryBytes !== undefined && { maxTemporaryBytes }),
    measureTemporaryBytes: true,
  });
}

async function executeCommand(
  command: Command,
  file: string,
  values: CommandOptions,
) {
  const { json } = values;
  const input = [file, values] as const;
  if (isSubcommand(command, 'audio')) {
    const { runAudioCommand } = await import('./audio-command.js');
    return runAudioCommand(command.slice('audio '.length), ...input);
  }
  if (isSubcommand(command, 'beauty'))
    return (await import('./beauty.js')).runBeautyCommand(command, ...input);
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
    case 'timeline merge': {
      const { base, incoming, branch, output } = values;
      const dry = values['dry-run'];
      if (
        (branch
          ? base !== undefined || incoming !== undefined
          : !base || !incoming) ||
        Boolean(dry) === Boolean(output) ||
        (output && !output.endsWith('.sequence.ts'))
      )
        throw new UsageError(
          'Choose --branch or both --base and --incoming, and either --dry-run or --output <new.sequence.ts>.',
        );
      const { mergeVideoSource } = await import('@opencut/core/video');
      const { text, inputs, conflicts } = await mergeVideoSource(
        file,
        branch ? { branch } : { base: base!, incoming: incoming! },
      );
      if (conflicts) process.exitCode = 1;
      if (output && !conflicts) {
        const { writeFile } = await import('node:fs/promises');
        await writeFile(output, text, { flag: 'wx', mode: 0o600 });
      }
      const preview = dry || conflicts;
      console.log(
        json
          ? JSON.stringify({
              ok: !conflicts,
              conflicts,
              inputs,
              ...(preview ? { text } : { output }),
            })
          : preview
            ? text
            : output,
      );
      return;
    }
    case 'process frames':
      return (await import('./process-frames.js')).runProcessFrames(values);
    case 'project init':
    case 'project graph':
    case 'project storage':
    case 'project import':
    case 'project clean':
    case 'project restore': {
      const studio = await import('@opencut/core/video');
      const print = (value: unknown) =>
        console.log(JSON.stringify(value, null, json ? 0 : 2));
      switch (command) {
        case 'project init':
          return print(studio.initializeProject(file));
        case 'project storage':
          return print(await studio.inspectProjectStorage(file));
        case 'project graph':
          return print(await studio.inspectProjectGraph(file));
        case 'project import': {
          const {
            'asset-id': id,
            'media-kind': kind,
            'input-file': source,
          } = values;
          if (!id || !kind || !source)
            throw new UsageError(
              'Provide --asset-id, --media-kind and --input-file.',
            );
          return print(await studio.importAsset(file, id, kind, source));
        }
        case 'project restore':
          if (!values['archive-id'])
            throw new UsageError(
              'Provide --archive-id from a verified archive receipt.',
            );
          return print(await studio.restoreArchive(file, values['archive-id']));
        default:
          return print(await studio.housekeeping(file, values.apply));
      }
    }
    case 'package':
    case 'package verify':
    case 'build inspect':
      return (await import('./video-build.js')).runBuildCommand(
        command,
        ...input,
      );
    case 'inspect dependencies':
      return (await import('./dependencies.js')).runDependencies(...input);
    case 'recipes inspect':
    case 'recipes validate':
    case 'validate':
    case 'inspect':
    case 'mix inspect':
    case 'mix analyze':
    case 'render plan':
    case 'render': {
      if (usesPictureRevision(command, values)) {
        if (values['audio-from'] !== undefined)
          throw new UsageError(
            '--audio-from is for a full render. Use render plan to check it before exporting.',
          );
        const { runPictureRevision } = await import('./revision.js');
        return runPictureRevision(...input);
      }
      const { runVideoCommand } = await import('./video.js');
      return runVideoCommand(command, ...input);
    }
    case 'batch':
      return (await import('./video-batch.js')).runBatch(...input);
    case 'review audit':
      return (await import('./audit.js')).runAudit(...input);
    case 'review export':
    case 'review notes':
      return (await import('./export-review.js')).runExportReview(
        command,
        ...input,
      );
    case 'review':
    case 'remix': {
      const { runReview, runRemix } = await import('./revision.js');
      return (command === 'review' ? runReview : runRemix)(...input);
    }
    case 'timeline patch':
    case 'timeline edit-graphic':
      return (await import('./timeline-patch.js')).runTimelineEdit(
        command,
        ...input,
      );
    case 'preview':
    case 'preview record':
    case 'timeline inspect':
    case 'preview frame':
    case 'preview clip':
      return (await import('./inspection.js')).runInspectionCommand(
        command,
        ...input,
      );
    case 'preview contact-sheet':
      return (await import('./contact-sheet.js')).runContactSheet(...input);
    case 'verify export':
      return (await import('./export-verification.js')).runExportVerification(
        ...input,
      );
    case 'probe':
    case 'extract-frame':
    case 'separate-dialogue':
    case 'subtitles export':
    case 'online search':
    case 'online download':
      return (await import('./definition-tools.js')).runDefinitionTool(
        command,
        ...input,
      );
    case 'media window':
    case 'transcript digest':
      return (await import('./editing.js')).runEditing(command, ...input);
    case 'transcribe':
    case 'transcript align':
    case 'transcript export':
      return (await import('./transcript.js')).runTranscript(command, ...input);
    case 'doctor':
      return (await import('./doctor.js')).runDoctor(values);
    case 'models list':
    case 'models inspect':
    case 'models install':
    case 'models remove': {
      if (
        command === 'models list' ||
        (file && file !== 'bandit-v2') ||
        values.checkpoint !== undefined ||
        values['allow-non-commercial']
      ) {
        const { runSeparatorCommand } = await import('./separator-command.js');
        return runSeparatorCommand(command, file, values);
      }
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
    case 'system inspect': {
      const { inspectSystem, formatSystem } = await import('./system.js');
      const result = await inspectSystem();
      return console.log(json ? JSON.stringify(result) : formatSystem(result));
    }
    default:
      return command satisfies never;
  }
}

async function processingDiagnostic(
  error: unknown,
  code: string,
  message: string,
) {
  const { EncoderProbeError, findRenderDiskBudgetError, findSourceChange } =
    await import('@opencut/media');
  const budget = findRenderDiskBudgetError(error);
  const source = findSourceChange(error);
  const { findBeautyCoverageError, findPictureTrimError, SourceCoverageError } =
    await import('@opencut/core/video');
  const beauty = findBeautyCoverageError(error);
  const trim = findPictureTrimError(error);
  return {
    code:
      budget?.code ||
      beauty?.code ||
      trim?.code ||
      source?.code ||
      code ||
      (/Required executable|Install ELUATE/.test(message)
        ? 'MISSING_DEPENDENCY'
        : error instanceof Error && error.name === 'MediaError'
          ? 'PROCESSING_FAILED'
          : 'COMMAND_FAILED'),
    context: {
      ...(beauty && { beauty: beauty.beauty }),
      ...(error instanceof SourceCoverageError && {
        sourceCoverage: error.sourceCoverage,
      }),
      ...(code === 'LAYOUT_ASSERTION_FAILED' &&
        error instanceof Error &&
        'layout' in error && { layout: error.layout }),
    },
    details: {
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
    },
  };
}

const args = process.argv.slice(2);
try {
  await run(args);
} catch (error) {
  const code =
    error instanceof Error && 'code' in error ? String(error.code) : '';
  const message = error instanceof Error ? error.message : String(error);
  const usage =
    error instanceof UsageError || code.startsWith('ERR_PARSE_ARGS_');
  const diagnostic = usage
    ? { code: 'INVALID_ARGUMENTS', context: {}, details: {} }
    : await processingDiagnostic(error, code, message);
  const separator = args.indexOf('--');
  const json = (separator === -1 ? args : args.slice(0, separator)).includes(
    '--json',
  );
  process.stderr.write(
    json
      ? JSON.stringify({
          ok: false,
          ...diagnostic.context,
          error: {
            code: diagnostic.code,
            message,
            ...diagnostic.details,
            ...((error instanceof EditError ||
              error instanceof InlineEditSyntaxError) && {
              issues: error.issues,
            }),
            ...(usage && { hint: 'Run opencut --help for usage.' }),
          },
        }) + '\n'
      : `opencut: ${message}\n`,
  );
  if (usage && !json) process.stderr.write('Run opencut --help for usage.\n');
  process.exitCode ??= usage ? 2 : 1;
}
