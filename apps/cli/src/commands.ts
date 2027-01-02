import skillReferences from './skill-references.json' with { type: 'json' };
import { formatJson } from './format-json.js';
import { parseArgs } from 'node:util';
import { processingOptionHelp, processingOptions } from './recipe-options.js';
import {
  qualityOption,
  renderOptionHelp,
  renderOptionTypes,
} from './render-options.js';
import { stringOptions, failUsage } from './usage.js';

export const mixOptions = [
  'mix-settings',
  'mix-comparison',
  'mix-cache',
  'music-candidate',
  'music-loudness',
] as const;
const optionTypes = {
  ...stringOptions(processingOptions),
  ...stringOptions(mixOptions),
  ...renderOptionTypes,
  ...stringOptions([
    'picture-cache',
    'picture-workers',
    'picture-version',
    'picture-from',
    'audio-from',
  ]),
  ...stringOptions(['base', 'incoming', 'branch']),
  ...stringOptions(['input', 'super-resolution']),
  request: { type: 'string' },
  progress: { type: 'boolean' },
  checkpoint: { type: 'string' },
  'allow-non-commercial': { type: 'boolean' },
  'audio-copy': { type: 'boolean' },
  'source-samples': { type: 'boolean' },
  'skip-encoder-probe': { type: 'boolean' },
  'revision-evidence': { type: 'boolean' },
  preflight: { type: 'boolean' },
  fallback: { type: 'boolean' },
  'metadata-only': { type: 'boolean' },
  semantic: { type: 'boolean' },
  restore: { type: 'string' },
  'source-comparison': { type: 'boolean' },
  ...stringOptions(['source-clip', 'source-mapping']),
  ...stringOptions(['start', 'end', 'language', 'transcript']),
  ...stringOptions(['marks', 'notes', 'candidate-report']),
  candidate: { type: 'string', multiple: true },
  'music-option': { type: 'string', multiple: true },
  ...stringOptions(['against-params', 'against-music', 'expect-fps']),
  'dry-run': { type: 'boolean' },
  'retry-source-change': { type: 'boolean' },
  output: { type: 'string', short: 'o' },
  ...stringOptions([
    'root',
    'profile',
    'asset-id',
    'media-kind',
    'input-file',
    'apply',
    'archive-id',
    'params',
    'variants',
    'output-dir',
    'only',
    'concurrency',
  ]),
  resource: { type: 'string', multiple: true },
  'fail-fast': { type: 'boolean' },
  ...stringOptions(['temp-bytes', 'scratch-budget-bytes', 'memory-bytes']),
  ...stringOptions([
    'view',
    'timestamp',
    'frames',
    'timestamps',
    'boundary-timestamps',
    'around',
  ]),
  ...stringOptions([
    'definition',
    'edit',
    'component',
    'context-source',
    'context-start',
  ]),
  ...stringOptions([
    'relocated-output',
    'render-report',
    'against',
    'boundaries',
  ]),
  'render-report-dir': { type: 'string', multiple: true },
  strict: { type: 'boolean' },
  ...stringOptions(['audit-options']),
  'require-visual': { type: 'boolean' },
  ...stringOptions([
    'luma-tolerance',
    'boundary-tolerance',
    'audio-master',
    'rebuild-against',
    'audio-checks',
    'scan-picture',
    'subtitle-file',
  ]),
  'artifact-root': { type: 'string', multiple: true },
  'cleanup-plan': { type: 'boolean' },
  closeout: { type: 'boolean' },
  ...stringOptions(['apply-cleanup', 'reference']),
  ...stringOptions(['min-mean-rgb', 'min-rms-dbfs']),
  gap: { type: 'string' },
  words: { type: 'boolean' },
  compact: { type: 'boolean' },
  ...stringOptions(['frame', 'from', 'to', 'size', 'count', 'columns']),
  quick: { type: 'boolean' },
  watch: { type: 'boolean' },
  ui: { type: 'boolean' },
  review: { type: 'boolean' },
  'no-open': { type: 'boolean' },
  'preview-settings': { type: 'string' },
  'watch-file': { type: 'string', multiple: true },
  ...stringOptions(['browser-path']),
  ...stringOptions(['directory', 'result']),
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

const definition = '<target> [--profile <name>]';
const params = '[--params <params.json>]';
export const windowCount = 8;
export const patchDestination = ['dry-run', 'output'] as const;
const position = '(--frame <n> | --timestamp <time>)';

const mixUsage =
  '[--mix-settings <mix.json>] [--mix-comparison <before|after>] [--mix-cache <directory>] [--music-candidate <id>] [--music-loudness <matched|authored>]';

const deliveryOptions = [
  ...Object.keys(renderOptionTypes),
  ...processingOptions,
];

function command(args: string, additionalOptions: readonly string[] = []) {
  const flags = Array.from(
    args.matchAll(/--([a-z][a-z0-9-]*)/g),
    (match) => match[1]!,
  );
  const declared = [...additionalOptions, ...flags];
  return {
    usage: declared.includes('json')
      ? args
      : [args, '[--json]'].filter(Boolean).join(' '),
    options: new Set([...declared, 'json']),
    minOperands: args.startsWith('<') ? 1 : 0,
    maxOperands: args.startsWith('<') || args.startsWith('[<') ? 1 : 0,
  };
}

const audioRequest = `${definition} ${params} --request <request.json>`;
const audioAnalysis = command(audioRequest);
const audioInspection = command(
  `${definition} ${params} [--request <request.json>]`,
);
const audioDirectory = command(`${audioRequest} --output <new-directory>`);

const commands = {
  'project init': command('<directory>'),
  'project storage': command('<directory>'),
  'project graph': command('<directory>'),
  'project import': command(
    '<directory> --asset-id <id> --media-kind <video|image|audio> --input-file <path>',
  ),
  'project clean': command('<directory> [--apply <action-id>]'),
  'project restore': command('<directory> --archive-id <id>'),
  'review audit': command(
    `<export.mp4> [--definition ${definition} [--source-mapping <mapping.json>] ${params}] [--render-report <report.json>] [--boundaries <n,n>] [--audit-options <checks.json>] [--strict] [--output <new-directory>]`,
    [...mixOptions, ...processingOptions],
  ),
  'review export': command(
    `<export.mp4> --output <new-directory> [--marks <marks.json>] [--render-report <report.json>] [--definition ${definition} [--source-mapping <mapping.json>] ${params}]`,
    [...mixOptions, ...processingOptions],
  ),
  'review notes': command(
    '<export.mp4> --notes <notes.json> [--against <new.mp4> [--candidate-report <report.json>]]',
  ),
  review: command(
    `<definition.sequence.ts> --semantic --against <baseline.sequence.ts> [--restore <patch.json> --output <new.sequence.ts>] | <definition.sequence.ts|export.mp4> (--source-comparison --definition ${definition} (--timestamp <time> | --from <frame> --to <frame>) [--source-clip <id>] [--source-mapping <mapping.json>] [--size <64..3840>] | --against <definition.sequence.ts|export.mp4> [--size <64..1920>]) --output <new-directory> [--marks <marks.json>] [--notes <notes.json>] [--candidate <definition.sequence.ts|export.mp4> ...] [--music-option <track-id> ...] [--against-music <track-id>] [--render-report <report.json>] [--candidate-report <report.json>] ${mixUsage} ${params}`,
    ['against-params', 'quality', ...processingOptions],
  ),
  remix: command(
    `${definition} --picture-from <export.mp4> [--render-report <report.json>] --output <new.mp4> [--preflight] [--audio-bitrate <kbps>] [--audio-rate <44100|48000>] [--audio-channels <1|2>] ${mixUsage} ${params}`,
    processingOptions,
  ),
  'timeline merge': command(
    `${definition} (--branch <fetched-ref> | --base <common.sequence.ts> --incoming <other.sequence.ts>) (--dry-run | --output <new.sequence.ts>)`,
  ),
  'timeline patch': command(
    `${definition} --edit <changes.json> (--dry-run | --output <new.sequence.ts>) ${params}`,
  ),
  'mix inspect': command(
    `${definition} [--audio-bitrate <kbps>] [--audio-rate <44100|48000>] [--audio-channels <1|2>] ${mixUsage} ${params}`,
    processingOptions,
  ),
  'mix analyze': command(`${definition} ${mixUsage} ${params}`, [
    'audio-bitrate',
    'audio-rate',
    'audio-channels',
    ...processingOptions,
  ]),
  'process frames': command(
    '--input <sequence> --super-resolution 2 --output <sequence.png> [--overwrite] [--progress]',
  ),
  package: command(
    `${definition} --output <new-directory> [--root <directory>] [--resource <path> ...] ${params}`,
  ),
  'package verify': command('<directory>'),
  'build inspect': command(
    `${definition} [--recipe-cache <directory>] [--no-subtitles] ${qualityOption} ${params}`,
  ),
  validate: command(
    `${definition} [--retry-source-change] ${params}`,
    processingOptions,
  ),
  inspect: command(`${definition} ${params}`, processingOptions),
  'inspect dependencies': command(
    `${definition} [--artifact-root <directory> ...] [--render-report <report.json> [--audio-from <replacement.m4a>]] [--recipe-cache <directory>] [--cleanup-plan | --apply-cleanup <plan-id> [--dry-run]] [--closeout] ${params} | ${definition} --render-report <report.json> --relocated-output <master.mp4> ${params}`,
  ),
  'recipes inspect': command(`${definition} ${qualityOption} ${params}`),
  'recipes validate': command(`${definition} ${qualityOption} ${params}`),
  'timeline edit-graphic': command(
    `${definition} --edit <edit.json> --output <new.sequence.ts> [--component <component.tsx>] ${params}`,
  ),
  'timeline inspect': command(
    `${definition} (--frame <n> | --timestamp <time> | --frames <n,n> | --timestamps <00:00:01.500,2>) [--view <sources|boundary|layers>] [--metadata-only] [--recipe-cache <directory>] ${qualityOption} ${params}`,
  ),
  render: command(
    `${definition} --output <new.mp4> [--scratch-budget-bytes <bytes>] [--picture-cache <directory> [--picture-version <save|id>] [--picture-workers <1..4>]] [--retry-source-change] [--revision-evidence] [--audio-from <approved.mp4> [--audio-copy] | --picture-from <baseline.mp4> [--render-report <report.json> | --render-report-dir <directory> ...] [--preflight | --fallback]] ${qualityOption} ${mixUsage} ${params}`,
    deliveryOptions,
  ),
  'render plan': command(
    `${definition} --output <delivery.mp4> [--against <previous-plan.json>] [--audio-from <approved.mp4> [--audio-copy]] [--scratch-budget-bytes <bytes>] [--picture-cache <directory> [--picture-version <save|id>] [--picture-workers <1..4>]] [--source-samples] [--frames <n,n>] [--skip-encoder-probe] ${qualityOption} ${mixUsage} ${params}`,
    deliveryOptions,
  ),
  batch: command(
    `${definition} --variants <variants.json> --output-dir <directory> [--picture-cache <directory>] [--only <id,id>] [--concurrency <1..8>] [--fail-fast] [--temp-bytes <bytes>] [--memory-bytes <bytes>]`,
    deliveryOptions.filter(
      (key) => key !== 'overwrite' && key !== 'recipe-workers',
    ),
  ),
  preview: command(
    `${definition} --watch [--json] [--ui [--review] [--no-open] [--watch-file <path>]… [--fps <n|n/d|project>] [--preview-settings <file.json>]] [--size <64..1920>] ${qualityOption} ${mixUsage} ${params}`,
    processingOptions,
  ),
  'preview record': command(
    `${definition} --output <new.mp4> [--browser-path <chromium>] [--watch-file <path>]… [--size <64..1920>] ${qualityOption} ${mixUsage} ${params}`,
    processingOptions,
  ),
  'preview frame': command(
    `${definition} ${position} --output <new.png> [--size <64..1920>] ${qualityOption} ${params}`,
    processingOptions,
  ),
  'preview clip': command(
    `${definition} --from <n> --to <n> --output <new.mp4> [--size <64..1920>] [--quick | --picture-cache <directory>] ${qualityOption} ${mixUsage} ${params}`,
    processingOptions,
  ),
  'preview contact-sheet': command(
    `<definition.sequence.ts|export.mp4> --output <new.png> [--frames <n,n>] [--timestamps <time,time>] [--around <cuts,captions,picture>] [--definition ${definition}] [--render-report <report.json>] [--from <n>] [--to <n>] [--count <1..16>] [--columns <1..16>] [--size <64..640>] [--retry-source-change] ${qualityOption} ${params}`,
    processingOptions,
  ),
  'verify export': command(
    `<export.mp4> --rebuild-against <delivery.mp4> [--output <new-directory>] [--compact] | <export.mp4> --against <approved-preview.mp4> [--rebuild-against <delivery.mp4>] --output <new-directory> [--frames <n,n>] [--timestamps <time,time>] [--boundaries <n,n>] [--boundary-timestamps <time,time>] [--expect-fps <n|n/d>] [--render-report <report.json>] [--definition ${definition} [--recipe-cache <directory>] ${params}] [--audio-master <master.mp4>] [--audio-checks <checks.json>] [--scan-picture <all|start:end>] [--subtitle-file <captions.srt|captions.vtt>] [--compact] [--luma-tolerance <n>] [--boundary-tolerance <n>] [--size <64..640>]`,
  ),
  'subtitles export': command(
    `${definition} --output <new.srt|new.vtt> ${params}`,
  ),
  probe: command('<media> [--expect-fps <n|n/d>]'),
  'extract-frame': command('<media> --timestamp <seconds> --output <new.png>'),
  'separate-dialogue': command('<media> --output <new-directory>'),
  'beauty capabilities': command(''),
  'beauty preflight': command(''),
  'beauty analyze': command(
    '<media> [--recipe-cache <directory>] [--edit <corrections.json>] [--context-source <original-media> --context-start <seconds>]',
    ['recipe-temp-bytes', 'recipe-memory-bytes', 'recipe-timeout-ms'],
  ),
  'beauty inspect': command(
    '<analysis-id> [--recipe-cache <directory>] [--output <new-directory>]',
  ),
  'beauty validate': command(
    definition + ' [--recipe-cache <directory>] ' + params,
  ),
  'beauty evaluate': command(
    '<media> --result <recipe-key> --from <source-frame> --to <source-frame> --output <new-directory> [--recipe-cache <directory>] [--notes <review.json>] [--require-visual]',
  ),
  'beauty remove': command('<analysis-id> [--recipe-cache <directory>]'),
  'online search': command('<request.json>'),
  'online download': command(
    '<request.json> --result <id|index> --directory <media-directory>',
  ),
  transcribe: command(
    '<media> --output <new.json> [--start <time>] [--end <time>] [--language <name|auto>]',
  ),
  'transcript align': command(
    '<media> --transcript <edited.json> --output <new.json> [--language <name>]',
  ),
  'transcript digest': command(
    '<transcript.json> [--candidate <other.json> ...] [--start <time>] [--end <time>] [--gap <seconds>] [--words]',
  ),
  'media window': command(
    '<media> --start <time> --end <time> [--count <1..12>] [--transcript <file.json> [--words]] [--min-mean-rgb <0..255>] [--min-rms-dbfs=<-180..0>] [--compact] [--output <new.png>]',
  ),
  'transcript export': command('<transcript.json> --output <new.srt|new.vtt>'),
  'skills install': command(''),
  'skills show': command('[--reference <path>]'),
  doctor: command('[--json [--compact]]'),
  'audio capabilities': command(''),
  'audio separate': command(
    `${audioRequest} --output <new-directory> [--progress]`,
  ),
  'audio inspect': audioInspection,
  'audio room': audioInspection,
  'audio clipping': audioInspection,
  'audio enhance': audioAnalysis,
  'audio pitch': audioAnalysis,
  'audio master': audioAnalysis,
  'audio analyze': audioAnalysis,
  'audio recommend': audioAnalysis,
  'audio verify': audioAnalysis,
  'audio quality': audioAnalysis,
  'audio compare': audioAnalysis,
  'audio select': audioAnalysis,
  'audio engineer': audioDirectory,
  'audio render': command(
    `${definition} ${params} [--request <request.json>] [--mix-settings <mix.json>] --output <new.wav>`,
  ),
  'audio revise': command(`${audioRequest} [--output <new.sequence.ts>]`),
  'models inspect': command('[<model>]'),
  'models list': command(''),
  'models install': command(
    '<model> [--checkpoint <local-file>] [--allow-non-commercial]',
  ),
  'models remove': command('<model>'),
  'system inspect': command(''),
};

export type Command = keyof typeof commands;
const readOnlyCacheCommands = new Set<Command>([
  'review audit',
  'inspect dependencies',
  'build inspect',
  'render plan',
  'recipes inspect',
  'recipes validate',
]);

export function usesPictureRevision(command: Command, values: CommandOptions) {
  return (
    command === 'render' &&
    (values['picture-from'] !== undefined ||
      values['render-report'] !== undefined ||
      values['render-report-dir'] !== undefined ||
      !!values.preflight ||
      !!values.fallback)
  );
}
const commandNames = Object.keys(commands) as Command[];

export function parseCommandLine(args: string[]) {
  return parseArgs({ args, allowPositionals: true, options: optionTypes });
}

export type CommandOptions = ReturnType<typeof parseCommandLine>['values'];

function isCommand(name: string): name is Command {
  return Object.hasOwn(commands, name);
}

export type Subcommand<Group extends string> = Extract<
  Command,
  `${Group} ${string}`
>;

export function isSubcommand<Group extends string>(
  name: Command,
  group: Group,
): name is Subcommand<Group> {
  return name.startsWith(group + ' ');
}

export function commandUsage(command: Command) {
  return `opencut ${command} ${commands[command].usage}`;
}

function commandName([group = '', sub]: string[]) {
  if (sub === undefined) return group;
  const qualified = `${group} ${sub}`;
  return isCommand(qualified) ||
    (!isCommand(group) &&
      commandNames.some((name) => isSubcommand(name, group)))
    ? qualified
    : group;
}

export function resolveCommand(positionals: string[], options: CommandOptions) {
  if (!positionals[0]) failUsage('Choose an OpenCut command.');
  const command = commandName(positionals);
  if (!isCommand(command)) failUsage(`Unknown command '${command}'.`);

  const allowed = commands[command].options;
  for (const key of Object.keys(options))
    if (!allowed.has(key)) failUsage(`--${key} does not apply to ${command}.`);

  if (
    options['picture-cache'] !== undefined &&
    !options['picture-cache'].trim()
  )
    failUsage('--picture-cache requires a directory.');
  if (
    options['audio-copy'] &&
    (!options['audio-from'] ||
      options['audio-bitrate'] ||
      options['revision-evidence'] ||
      mixOptions.some((key) => options[key] !== undefined))
  )
    failUsage(
      '--audio-copy requires --audio-from and cannot be combined with mix controls, --audio-bitrate or --revision-evidence.',
    );
  if (
    allowed.has('definition') &&
    options.profile !== undefined &&
    !options.definition
  )
    failUsage('--profile requires --definition for this command.');
  const operands = positionals.slice(command.includes(' ') ? 2 : 1);
  if (
    operands.length < commands[command].minOperands ||
    operands.length > commands[command].maxOperands ||
    operands.some((operand) => !operand.trim())
  )
    failUsage(`Usage: ${commandUsage(command)}`);
  return {
    command,
    file: operands[0] ?? '',
    retainCache:
      allowed.has('recipe-cache') &&
      !readOnlyCacheCommands.has(command) &&
      !options['metadata-only'] &&
      !options.preflight,
  };
}

export function printHelp(positionals: string[], json: boolean | undefined) {
  const scope = commandName(positionals);
  const selected = commandNames
    .filter((name) => !scope || name === scope || isSubcommand(name, scope))
    .map((name) => ({
      name,
      usage: commandUsage(name),
      ...(commands[name].maxOperands === 0 && { arguments: [] }),
    }));
  if (!selected.length) failUsage(`Unknown command '${scope}'.`);
  const section = (visible: boolean, ...lines: string[]) =>
    visible ? lines : [];
  const renderScope = ['render', 'render plan', 'batch'].includes(scope);
  const help = [
    'Usage: opencut <command> [options]',
    ...selected.map(({ usage }) => '  ' + usage),
    ...section(
      !scope ||
        scope.startsWith('project') ||
        scope === 'render' ||
        scope === 'preview',
      '  Start with opencut project init Channel. A target is a .shot.ts or .sequence.ts file under opencut.json.',
      '  Use --profile youtube to select profiles/youtube.json. Project graph, storage and cleanup execute trusted TypeScript.',
      '  Project clean only reports candidates until --apply names one reviewed action ID.',
    ),
    ...section(
      !scope ||
        ['validate', 'render', 'preview', 'package', 'doctor'].includes(scope),
      '  Use opencut doctor --json to discover graphic scenes, adapters and prerequisites.',
    ),
    ...section(
      !scope || renderScope,
      '  MP4 encoding defaults to --encoder auto (VideoToolbox hardware first, software if the probe fails).',
      '  Use --encoder videotoolbox to require hardware encoding. Eligible compositions use Metal automatically.',
    ),
    ...section(renderScope, renderOptionHelp(scope === 'batch')),
    ...section(
      ['render', 'render plan', 'batch', 'validate', 'inspect'].includes(
        scope,
      ) || scope.startsWith('preview'),
      scope === 'batch'
        ? processingOptionHelp.replace(' --recipe-workers <count>', '')
        : processingOptionHelp,
    ),
    ...section(
      scope === 'process' || scope === 'process frames',
      '  Example: --input "walk/%04d.jpg" --super-resolution 2 --output "walk-4k/%04d.png"',
      '  Uses VideoToolbox fast on opaque PNG or JPEG frames. Verified frames resume automatically.',
      '  --overwrite replaces stale managed frames. --progress writes JSON to stderr.',
    ),
    ...section(
      !scope || scope === 'preview',
      '  --ui opens a local browser and requires --watch. With --json it prints the preview and status URLs.',
      '  --no-open and repeatable --watch-file require --ui in watch mode.',
      '  --review prepares the entire video before enabling playback in --ui.',
    ),
    ...section(
      scope === 'preview' || scope === 'preview record',
      '  Watch file paths are relative to the definition.',
      '  For preview record, send one JSON line with holdSeconds per saved revision. Close stdin to finish the MP4.',
    ),
    ...section(
      ['audio', 'audio separate'].includes(scope),
      '  Set authorizeDerived to true in a version 1 request with a clip scope and domain. Optional fields include backend, purpose, stems, quality, performance, device and allowNonCommercial.',
      '  --progress writes JSON fractions to stderr. Interrupt to cancel.',
    ),
    ...section(
      ['audio', 'audio render', 'preview', 'render'].includes(scope),
      '  In --mix-settings, key stems by stage ID and supply manifestId, controls, autoMix or stemIds with dry or processed audition. Preview watches the settings file.',
      '  Use audio revise with expectedRevisionId to save stages. Use audio render with stem scope for one WAV, clip scope and stemIds for a remix, or mix scope for the full track.',
    ),
    ...section(
      scope === 'models' || scope === 'models inspect',
      '  models inspect <model> checks one configured separator. Omit the model to inspect the Bandit v2 runtime and checkpoint.',
    ),
    ...section(
      scope === 'models' || scope === 'models install',
      '  models list shows licenses and local checkpoint status. Use --checkpoint for offline installation. Only bandit-v2 supports installation without a local file.',
    ),
    ...section(
      ['skills', 'skills install'].includes(scope),
      '  Install the video-editor skill into .agents/skills/ in the current directory.',
    ),
    ...section(
      ['skills', 'skills show'].includes(scope),
      '  Print the bundled video-editor skill. Use --reference with a bundled guide path.',
      `  Guides in references/: ${Object.keys(skillReferences).join(', ')}.`,
    ),
  ].join('\n');
  if (!json) return console.log(help);
  const details =
    scope && isCommand(scope)
      ? {
          options: Object.fromEntries(
            [...commands[scope].options].map((key) => {
              const spec = optionTypes[key as keyof typeof optionTypes];
              return [
                key,
                {
                  type: spec.type,
                  multiple: 'multiple' in spec && spec.multiple,
                  ...(scope === 'media window' &&
                    key === 'count' && { default: windowCount }),
                },
              ];
            }),
          ),
          ...(scope === 'timeline patch' && {
            required: ['edit'],
            exactlyOne: patchDestination,
            edit: [
              {
                schema: 'timelinePatchSchema',
                exampleOperationRequired: ['operation', 'id'],
                required: ['operations'],
                example: {
                  operations: [
                    { operation: 'caption', id: 'caption1', text: 'Hello' },
                  ],
                },
              },
              {
                schema: 'audioPatchSchema',
                exampleOperationRequired: [
                  'operation',
                  'expectedRevisionId',
                  'stages',
                ],
                required: ['operations'],
                example: {
                  operations: [
                    {
                      operation: 'audio-processing',
                      expectedRevisionId: '0'.repeat(64),
                      stages: [],
                    },
                  ],
                },
              },
            ],
          }),
        }
      : undefined;
  console.log(formatJson({ commands: selected, help, details }));
}
