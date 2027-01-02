import { selectStemMix } from './stem-mix.js';
import { z } from 'zod';
import {
  mkdir,
  open,
  statfs,
  lstat,
  link,
  mkdtemp,
  readFile,
  writeFile,
  rm,
} from 'node:fs/promises';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  writeSync,
} from 'node:fs';
import {
  EngineeringBudgetError,
  finalizeEngineeringHistory,
  runEngineeringLoop,
  type EngineeringContext,
} from './engineering-loop.js';
import { loadQualityAssets } from './quality-assets.js';
import {
  compareStereoWindows,
  factoryCandidate,
  verificationOutcome,
  type FactoryCandidate,
} from './audio-verification.js';

const verificationCaptures = new WeakMap<
  AudioOperationOptions,
  {
    differences?: ReturnType<typeof compareStereoWindows>;
  }
>();
import {
  waveLayout,
  denoiseScratch,
  comparisonCopy,
  comparisonSpectrum,
  decodeComparisonReference,
  decodeQualityAsset,
  meterEngineeringPcm,
  pitchNotes,
  renderDeliveryMaster,
  renderProfessionalPremaster,
  renderProfessionalPcm,
  separateStems,
  stemModels,
  separationCatalog,
  stemDurationLimit,
  separationDomains,
  separationPurposes,
  separationPurpose,
  pinnedSeparators,
  selectSeparator,
  type SeparationPreferences,
  type StemManifest,
  inspectRoom,
  renderRoomScope,
  isVoiceStem,
  roomVersion,
  probeMedia,
  type RoomEffect,
  type RoomReport,
  type DenoiseReport,
  accountRenderBytes,
  detectClipDamage,
  cropClipping,
  declipVersion,
  resolveDeclip,
  type DeclipReport,
  measureEnhancement,
  enhancementLevelKeys,
  analyzePitch,
  pitchVersion,
  audioSampleAtFrame,
  discoverAudioBackends,
  planAudioSamples,
  withRenderBudget,
  type AudioCapability,
} from '@opencut/media';
import {
  comparisonEvidence,
  referenceAuthorized,
  referenceEvidence,
  referenceMasterTarget,
  type ComparisonInput,
  type ComparisonReading,
} from './comparison-evidence.js';
import {
  emptyQuality,
  qualityUnits,
  evaluateQualityWindows,
  qualityVersion,
} from './quality-evaluation.js';
import { pitchSettings } from './audio.js';
import {
  type QualityEvaluation,
  type EngineeringFinding,
  type QualityRequest,
  engineeringCategories,
  errorMessage,
} from '@opencut/shared';
import {
  denoiseLayoutIssue,
  planRecommendation,
} from './engineering-recommendation.js';
import {
  cachedEngineering,
  engineeringEvidence,
  engineeringKey,
  measureEngineeringClipping,
  measureEngineeringDynamics,
  measureEngineeringNoise,
  measureEngineeringDelivery,
  measureEngineeringPitch,
  measureEngineeringRoles,
  measureEngineeringRoom,
  rememberEngineering,
} from './engineering-evidence.js';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import {
  audioEntityIds,
  effectiveMaster,
  masterRequestSchema,
  pitchRequestSchema,
  enhancementRequestSchema,
  clippingRequestSchema,
  roomRequestSchema,
  roomRenderRequestSchema,
  audioRequestSchema,
  audioRevisionSchema,
  curveRevisionSchema,
  revisePitchCurves,
  defaultAudioLimits,
  resolveAudioStage,
  type AudioScope,
} from './audio-processing.js';
import { compileCachedVideo } from './video-files.js';
import { parseVideoDefinition } from './video-definition.js';
import {
  compileRevisionDefinition,
  prepareRevisionOutput,
} from './video-revision-output.js';
import { fingerprintFile, hashJson, ifPresent } from './video-integrity.js';

export interface AudioOperationOptions {
  audioMixEdit?: import('@opencut/shared').VideoMixEdit | undefined;
  onProgress?: ((fraction: number) => void) | undefined;
  factoryCandidate?: FactoryCandidate | undefined;
  definition?: string | undefined;
  params?: unknown;
  request?: unknown;
  output?: string | undefined;
  signal?: AbortSignal | undefined;
}
export interface AudioDiagnostic {
  code: string;
  path: string;
  message: string;
  stageId?: string;
}
export interface AudioSource {
  path: string;
  sha256: string;
  bytes: number;
}
export interface AudioResult {
  version: 1;
  operation: string;
  status: 'complete' | 'incomplete' | 'error';
  revisionId: string | null;
  scope: AudioScope | null;
  sources: AudioSource[];
  stages: ReturnType<typeof resolveAudioStage>[];
  backends: AudioCapability[];
  measurements: unknown[];
  warnings: unknown[];
  diagnostics: AudioDiagnostic[];
  outputs: { path: string }[];
  usage: { elapsedMs: number; hashedBytes: number; outputBytes?: number };
  pitchReports?: import('@opencut/media').PitchReport[];
  denoise?: DenoiseReport[];
  clipping?: DeclipReport;
  declip?: DeclipReport[];
  manifest?: StemManifest;
  manifestId?: StemManifest['manifestId'];
  stems?: StemManifest['stems'];
  reconstructionResidualDbfs?: StemManifest['reconstructionResidualDbfs'];
  capabilities?: AudioCapability[];
  previousRevisionId?: string;
  changedStageIds?: string[];
  [key: string]: unknown;
}
class AudioFailure extends Error {
  constructor(
    readonly code: string,
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}
function failure(code: string, field: string, message: string): never {
  throw new AudioFailure(code, field, message);
}
type AudioRejection = (field: string, message: string) => never;
const invalidRequest: AudioRejection = failure.bind(null, 'INVALID_REQUEST');
const staleInput: AudioRejection = failure.bind(null, 'STALE_INPUT');
const overBudget: AudioRejection = failure.bind(null, 'BUDGET');
const processingFailed: AudioRejection = failure.bind(
  null,
  'PROCESSING_FAILED',
);

function copyAudioContext(result: AudioResult, report: AudioResult) {
  result.revisionId = report.revisionId;
  result.scope = report.scope;
  result.sources = report.sources;
  result.stages = report.stages;
  result.backends = report.backends;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
const identity = (value: unknown) => hashJson(canonical(value));

async function writeEngineeringRecord(
  path: string,
  value: unknown,
  context: EngineeringContext,
) {
  context.remaining();
  const json = JSON.stringify(value) + '\n';
  const size = Buffer.byteLength(json);
  const release = context.reserve(size, size + json.length * 2);
  let sha256: string;
  try {
    const data = Buffer.from(json);
    sha256 = createHash('sha256').update(data).digest('hex');
    context.remaining();
    await writeFile(path, data, {
      flag: 'wx',
      mode: 0o600,
      signal: context.signal,
    });
  } finally {
    release();
  }
  context.retain(size);
  return { path, sha256 };
}

async function checkEngineeringDestination(
  path: string,
  required: number,
  context: EngineeringContext,
) {
  if (await ifPresent(lstat(path)))
    failure('COLLISION', 'output', 'Choose a new engineering directory.');
  const disk = await statfs(dirname(path), { bigint: true });
  if (
    required > context.remaining().maxTempBytes ||
    BigInt(required) > disk.bavail * disk.bsize
  )
    throw new EngineeringBudgetError('storage');
}
type QualityCapture = { pcm?: Float32Array; start?: number; end?: number };
const qualityCaptures = new WeakMap<AudioOperationOptions, QualityCapture>();
export const qualitySteps = {
  analyze(options: AudioOperationOptions, capture: QualityCapture) {
    qualityCaptures.set(options, capture);
    return runAudioOperation('analyze', options);
  },
  render: (options: AudioOperationOptions) =>
    runAudioOperation('render', options),
};
const engineeringDefinitions = new WeakMap<
  AudioOperationOptions,
  (definition: ReturnType<typeof parseVideoDefinition>) => void
>();

function resolveAudioLimits(
  request: Pick<z.infer<typeof audioRequestSchema>, 'limits'>,
) {
  const limits = {
    maxTimeMs: request.limits?.maxTimeMs ?? defaultAudioLimits.maxTimeMs,
    maxTempBytes:
      request.limits?.maxTempBytes ?? defaultAudioLimits.maxTempBytes,
    maxMemoryBytes:
      request.limits?.maxMemoryBytes ?? defaultAudioLimits.maxMemoryBytes,
    maxThreads: request.limits?.maxThreads ?? defaultAudioLimits.maxThreads,
  };
  if (limits.maxTimeMs > 2147483647)
    invalidRequest(
      'limits.maxTimeMs',
      'Maximum supported timer is 2147483647 ms.',
    );
  return limits;
}

function audioDeadline(
  signal: AbortSignal,
  started: number,
  maxTimeMs: number,
  message: string,
) {
  const deadline = new AbortController();
  const combined = AbortSignal.any([signal, deadline.signal]);
  const remaining = () => Math.floor(maxTimeMs - (performance.now() - started));
  const check = () => {
    signal.throwIfAborted();
    if (deadline.signal.aborted || remaining() <= 0)
      overBudget('limits.maxTimeMs', message);
  };
  check();
  const timer = setTimeout(() => deadline.abort(), remaining());
  return { combined, remaining, check, timer };
}

async function runQualityEvaluation(
  options: AudioOperationOptions,
  input: QualityRequest,
  signal: AbortSignal,
  started: number,
  collect?: (
    evaluation: QualityEvaluation,
    start: number | undefined,
    end: number | undefined,
  ) => void,
): Promise<AudioResult> {
  const shared = Object.fromEntries(
    Object.entries(options.request as Record<string, unknown>).filter(
      ([key]) =>
        ![
          'baseline',
          'candidate',
          'truth',
          'findingIds',
          'constraints',
        ].includes(key),
    ),
  );
  const request = audioRequestSchema.parse(shared);
  const limits = resolveAudioLimits(request);
  const { combined, remaining, check, timer } = audioDeadline(
    signal,
    started,
    limits.maxTimeMs,
    'Quality evaluation time budget exhausted.',
  );
  const capture: QualityCapture = {};
  const baselineOptions: AudioOperationOptions = {
    definition: options.definition,
    params: options.params,
    request: shared,
    signal: combined,
  };
  const evaluation = emptyQuality(
    input,
    identity({ version: qualityVersion, request: options.request }),
  );
  let folder: string | undefined;
  try {
    const baseline = await qualitySteps.analyze(baselineOptions, capture);
    check();
    const finish = (): AudioResult => {
      collect?.(evaluation, capture.start, capture.end);
      return {
        ...baseline,
        operation: 'quality',
        outputs: [],
        ...evaluation,
        usage: {
          ...baseline.usage,
          elapsedMs: Math.ceil(performance.now() - started),
        },
      };
    };
    if (baseline.status !== 'complete') {
      evaluation.failures.push({
        code: baseline.diagnostics.some((item) => item.code === 'STALE_INPUT')
          ? 'STALE_INPUT'
          : 'PARTIAL_OUTPUT',
        message: 'The unchanged baseline could not be analyzed completely.',
      });
      return finish();
    }
    if (
      !options.definition ||
      resolve(input.baseline.definition) !== resolve(options.definition) ||
      baseline.revisionId !== input.baseline.revisionId
    ) {
      evaluation.failures.push({
        code: 'STALE_INPUT',
        message:
          'Baseline must identify the unchanged input definition and current revision.',
      });
      return finish();
    }
    const { pcm, start, end } = capture;
    if (
      !pcm ||
      start === undefined ||
      end === undefined ||
      !Array.isArray(baseline.findings) ||
      !baseline.analysisId
    ) {
      evaluation.failures.push({
        code: 'PARTIAL_OUTPUT',
        message: 'Fresh baseline PCM and complete analysis are required.',
      });
      return finish();
    }
    const count = end - start;
    const bytes = count * 8;
    const domains = input.baseline.delivery || input.candidate.delivery ? 2 : 1;
    const reserved = pcm.buffer.byteLength;
    if (
      bytes > 64 * 1024 * 1024 ||
      reserved +
        bytes * (2 * domains + Number(Boolean(input.truth)) + 3) +
        16 * 1024 * 1024 >
        limits.maxMemoryBytes
    )
      overBudget(
        'limits.maxMemoryBytes',
        'Split the quality scope into shorter windows to fit the decoded PCM budget.',
      );
    const meterBytes = bytes * 2 * domains;
    const renderBytes = waveLayout(count).fileBytes;
    if (meterBytes + 2 * renderBytes > limits.maxTempBytes)
      overBudget(
        'limits.maxTempBytes',
        'Insufficient scratch space for independent rendering and metering.',
      );
    folder = await mkdtemp(join(tmpdir(), '.opencut-quality-'));
    check();
    const directory = folder;
    const renderSide = async (side: 'baseline' | 'candidate') => {
      const render = await qualitySteps.render({
        definition:
          side === 'baseline' ? options.definition : input.candidate.definition,
        params: options.params,
        signal: combined,
        output: join(directory, `${side}.wav`),
        request: {
          ...shared,
          expectedRevisionId: input[side].revisionId,
          limits: {
            ...limits,
            maxTempBytes:
              side === 'baseline'
                ? limits.maxTempBytes - meterBytes - renderBytes
                : limits.maxTempBytes - renderBytes,
            maxMemoryBytes: limits.maxMemoryBytes - reserved,
            maxTimeMs: remaining(),
          },
        },
      });
      check();
      baseline.usage.hashedBytes += render.usage.hashedBytes;
      if (render.status === 'complete') return render;
      const issue = render.diagnostics[0];
      if (issue?.code === 'BUDGET') overBudget(issue.path, issue.message);
      evaluation.failures.push({
        code: issue?.code === 'STALE_INPUT' ? 'STALE_INPUT' : 'PARTIAL_OUTPUT',
        message:
          issue?.message ?? `Independent ${side} render did not complete.`,
      });
    };
    const renderBaseline = await renderSide('baseline');
    if (!renderBaseline) return finish();
    const candidate = await renderSide('candidate');
    if (!candidate) return finish();
    const revisions = selectionCaptures.get(options);
    if (revisions) {
      const record = (id: string, definition: string, render: AudioResult) => {
        if (!render.revisionId) return;
        const revision: SelectionRevision = {
          definition,
          revisionId: render.revisionId,
          stages: render.stages,
          sources: render.sources,
          backends: render.backends,
        };
        const previous = revisions.get(id);
        if (previous && identity(previous) !== identity(revision))
          staleInput(
            'comparison',
            'Render provenance changed during comparison replay.',
          );
        revisions.set(id, revision);
      };
      record(input.baseline.id, input.baseline.definition, renderBaseline);
      record(input.candidate.id, input.candidate.definition, candidate);
    }
    evaluation.evaluationId = identity({
      version: qualityVersion,
      request: options.request,
      analysis: baseline.analysisId,
      baseline: renderBaseline.cacheKey,
      candidate: candidate.cacheKey,
    });
    const scratch = folder;
    await withRenderBudget(
      {
        maxTemporaryBytes: limits.maxTempBytes - 2 * renderBytes,
        maxNativeBytes: limits.maxMemoryBytes - reserved,
        measureTemporaryBytes: true,
      },
      async () => {
        const assets = await loadQualityAssets(
          input,
          evaluation,
          renderBaseline,
          candidate,
          count,
          pcm,
          combined,
          check,
        );
        if (!assets) return;
        await evaluateQualityWindows(
          evaluation,
          input,
          assets.pcm,
          assets.decoded,
          assets.truth,
          start,
          end,
          baseline.findings as EngineeringFinding[],
          (samples) => meterEngineeringPcm(samples, scratch, combined),
          combined,
          check,
        );
        const capture = verificationCaptures.get(options);
        if (capture && assets.decoded && !evaluation.failures.length) {
          capture.differences = compareStereoWindows(
            assets.pcm.baseline.pcm,
            assets.pcm.candidate.pcm,
            assets.decoded.baseline.pcm,
            assets.decoded.candidate.pcm,
            check,
          );
        }
      },
    );
    check();
    return finish();
  } catch (error) {
    check();
    throw error;
  } finally {
    clearTimeout(timer);
    qualityCaptures.delete(baselineOptions);
    if (folder) await rm(folder, { recursive: true, force: true });
  }
}
import {
  selectionMetrics,
  selectVerifiedAudio,
  selectionEvidence,
  type SelectionRevision,
} from './audio-ranking.js';

const selectionCaptures = new WeakMap<
  AudioOperationOptions,
  Map<string, SelectionRevision>
>();

function comparisonReading(value: unknown): ComparisonReading {
  const fields =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  const number = (key: string) => {
    const item = fields[key];
    return typeof item === 'number' && Number.isFinite(item) ? item : null;
  };
  return {
    integratedLufs: number('integratedLufs'),
    truePeakDbtp: number('truePeakDbtp'),
    loudnessRangeLu: number('loudnessRangeLu'),
  };
}

function checkReferenceAuthorization(raw: unknown) {
  if (!referenceAuthorized(raw))
    failure(
      'REFERENCE_UNAUTHORIZED',
      'reference.authorized',
      'Explicit authorization is required before reading a reference.',
    );
}

async function runComparison(
  options: AudioOperationOptions,
  raw: unknown,
  signal: AbortSignal,
  started: number,
  result: AudioResult,
) {
  if (options.output !== undefined)
    invalidRequest('output', 'Comparison is read-only.');
  checkReferenceAuthorization(raw);
  const parsed = comparisonSchema.parse(raw);
  const { candidates, baseline, reference, constraints, ...shared } = parsed;
  const all = [baseline, ...candidates];
  if (
    candidates.length < 1 ||
    candidates.length > 16 ||
    new Set(all.map((item) => item.id)).size !== all.length
  )
    invalidRequest(
      'candidates',
      'Supply 1–16 candidates with distinct IDs including the unchanged baseline.',
    );
  const { maxTimeMs, maxMemoryBytes, maxTempBytes } =
    resolveAudioLimits(shared);
  const { combined, check, timer } = audioDeadline(
    signal,
    started,
    maxTimeMs,
    'Comparison time budget exhausted.',
  );
  const verify = async (
    asset: { path: string; sha256: string },
    field: string,
  ) => {
    check();
    if (
      /^[a-z][a-z0-9+.-]*:|^[/\\]{2}/i.test(asset.path) ||
      asset.path.includes('\0')
    )
      invalidRequest(field, 'Only local regular files are supported.');
    const path = resolve(asset.path);
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
        failure(
          'MISSING_ASSET',
          field,
          'The requested local audio file is missing.',
        );
      throw error;
    });
    if (!stat.isFile())
      failure('MISSING_ASSET', field, 'Expected a regular local audio file.');
    const data = await fingerprintFile(path, combined);
    result.usage.hashedBytes += data.bytes;
    if (data.sha256 !== asset.sha256)
      staleInput(field, 'Audio content does not match its requested SHA-256.');
    check();
    return path;
  };
  const evaluations: QualityEvaluation[] = [];
  const inputs = new Map<string, ComparisonInput>();
  const spectra = new Map<string, ReturnType<typeof comparisonSpectrum>>();
  let folder: string | undefined;
  try {
    const referencePath = reference
      ? await verify(reference, 'reference.path')
      : undefined;
    for (const candidate of [...candidates].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    )) {
      check();
      const request = qualitySchema.parse({
        ...shared,
        baseline,
        candidate,
        constraints,
      });
      const qualityOptions = { ...options, request };
      const capture = selectionCaptures.get(options);
      if (capture) selectionCaptures.set(qualityOptions, capture);
      const report = await runQualityEvaluation(
        qualityOptions,
        request,
        combined,
        started,
        (evaluation, start, end) => {
          evaluations.push(evaluation);
          if (
            start === undefined ||
            end === undefined ||
            !evaluation.metrics.length
          )
            return;
          for (const side of ['baseline', 'candidate'] as const) {
            const id = side === 'baseline' ? baseline.id : candidate.id;
            const reading = comparisonReading(
              Object.fromEntries(
                evaluation.metrics
                  .filter((metric) => metric.domain === 'pcm')
                  .map((metric) => [metric.name, metric[side]]),
              ),
            );
            const previous = inputs.get(id);
            if (
              previous &&
              (previous.startSample !== start ||
                previous.endSample !== end ||
                previous.reading.integratedLufs !== reading.integratedLufs)
            )
              staleInput(
                'baseline',
                'Baseline range or measured loudness changed between evaluations.',
              );
            inputs.set(id, { id, reading, startSample: start, endSample: end });
          }
        },
      );
      check();
      result.usage.hashedBytes += report.usage.hashedBytes;
      if (report.status !== 'complete') {
        const issue = report.diagnostics[0];
        failure(
          issue?.code ?? 'PARTIAL_OUTPUT',
          issue?.path ?? 'baseline',
          issue?.message ?? 'Baseline analysis was incomplete.',
        );
      }
      if (evaluations.length === 1) {
        copyAudioContext(result, report);
        result.warnings = report.warnings;
      } else if (
        result.revisionId !== report.revisionId ||
        identity(result.scope) !== identity(report.scope) ||
        identity(result.sources) !== identity(report.sources)
      )
        staleInput('baseline', 'Baseline context changed between evaluations.');
    }
    check();
    folder = await mkdtemp(join(tmpdir(), '.opencut-compare-'));
    const scratch = folder;
    const measure = async (pcm: Float32Array) => {
      check();
      if (pcm.byteLength > maxTempBytes)
        overBudget(
          'limits.maxTempBytes',
          'Insufficient scratch space for comparison metering.',
        );
      const reading = comparisonReading(
        await meterEngineeringPcm(pcm, scratch, combined),
      );
      check();
      return reading;
    };
    await withRenderBudget(
      {
        maxTemporaryBytes: maxTempBytes,
        maxNativeBytes: maxMemoryBytes,
        measureTemporaryBytes: true,
      },
      async () => {
        const evidence = await comparisonEvidence(
          baseline.id,
          evaluations,
          [...inputs.values()],
          async (id, gainDb) => {
            const input = inputs.get(id)!;
            const asset = all.find((item) => item.id === id)!.pcm;
            const path = await verify(asset, 'pcm.path');
            const count = input.endSample - input.startSample;
            if (count * 8 * 4 + 16777216 > maxMemoryBytes)
              overBudget(
                'limits.maxMemoryBytes',
                'Comparison copies exceed the decoded memory budget.',
              );
            const { pcm } = await decodeQualityAsset(
              path,
              count,
              false,
              combined,
            );
            await verify(asset, 'pcm.path');
            const copy = comparisonCopy(pcm, gainDb, check);
            const spectrum = comparisonSpectrum(copy, 0, check);
            if (reference)
              spectra.set(
                id,
                gainDb === 0 ? spectrum : comparisonSpectrum(pcm, 0, check),
              );
            return { spectrum, reading: await measure(copy) };
          },
        );
        let referenceReport: ReturnType<typeof referenceEvidence> | null = null;
        if (reference && referencePath) {
          check();
          const allowance = Math.min(
            maxTempBytes,
            Math.floor((maxMemoryBytes - 16777216) / 4),
          );
          if (allowance <= 0)
            overBudget(
              'limits',
              'Insufficient resources for reference analysis.',
            );
          const decoded = await decodeComparisonReference(
            referencePath,
            reference.startSample ?? 0,
            reference.endSample,
            allowance,
            combined,
          );
          await verify(reference, 'reference.path');
          const spectrum = comparisonSpectrum(decoded.pcm, 0, check);
          const reading =
            spectrum.rmsDbfs === null
              ? comparisonReading(null)
              : await measure(decoded.pcm);
          const covered = evidence.match.coverage.flatMap((item) => {
            const source = inputs.get(item.id),
              original = spectra.get(item.id);
            return item.matched && source && original
              ? [{ ...source, spectrum: original }]
              : [];
          });
          referenceReport = referenceEvidence(
            reference.sha256,
            reference.features ?? ['tone', 'level', 'dynamics'],
            {
              spectrum,
              reading,
              startSample: decoded.startSample,
              endSample: decoded.endSample,
              totalSamples: decoded.totalSamples,
            },
            covered,
          );
          for (const item of evidence.match.coverage) {
            if (covered.some((input) => input.id === item.id)) continue;
            const mismatches = item.reasons.length
              ? [...item.reasons]
              : ['Insufficient validated coverage for reference comparison.'];
            referenceReport.comparisons.push({
              id: item.id,
              comparable: false,
              confidence: 0,
              mismatches,
              metrics: [],
            });
            referenceReport.mismatches.push(
              ...mismatches.map((reason) => ({ id: item.id, reason })),
            );
            referenceReport.confidence = 0;
          }
          referenceReport.comparisons.sort((a, b) =>
            a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
          );
          if (!covered.length)
            referenceReport.limitations.push(
              'No validated render had sufficient coverage for reference comparison.',
            );
          if (reference.adjust) {
            const original = inputs.get(baseline.id);
            const scope = result.scope as Record<string, unknown> | null;
            const fullMix =
              scope?.kind === 'mix' &&
              !Object.keys(scope).some((key) =>
                /start|end|range|duration|from|toFrame/i.test(key),
              );
            const target =
              original &&
              fullMix &&
              !result.stages.some(
                (stage) => stage.type === 'master' && stage.enabled !== false,
              )
                ? referenceMasterTarget(
                    referenceReport,
                    baseline.id,
                    original.reading,
                    constraints ?? [],
                  )
                : null;
            if (target) {
              result.proposal = {
                operation: 'master',
                expectedRevisionId: baseline.revisionId,
                target,
                referenceSha256: reference.sha256,
                applied: false,
                reversible: true,
                constraints: constraints ?? [],
                limitations: [
                  'Uniform level adjustment only. Preserve the unchanged revision. Render and recheck preservation, loudness and delivery constraints before accepting a new revision.',
                ],
              };
            } else
              referenceReport.limitations.push(
                'No safe level proposal for this scope, existing master, material, requested features or delivery constraints.',
              );
          }
        }
        check();
        Object.assign(result, evidence, {
          comparisonId: identity({
            version: 'compare-1',
            request: parsed,
            evaluations: evaluations.map((item) => item.evaluationId),
            match: evidence.match,
            reference: referenceReport,
          }),
          evaluations,
          reference: referenceReport,
          replayRequest: parsed,
        });
      },
    );
    check();
    result.status = 'complete';
    result.usage.elapsedMs = Math.ceil(performance.now() - started);
    return result;
  } catch (error) {
    check();
    if (error instanceof Error && !(error instanceof AudioFailure)) {
      const code =
        /^(UNSUPPORTED|INVALID_REQUEST|BUDGET|LAYOUT_MISMATCH|CORRUPT_OUTPUT|PARTIAL_OUTPUT|MISALIGNED|SYNC_ERROR):/.exec(
          error.message,
        )?.[1];
      if (code) failure(code, 'compare', error.message);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (folder) await rm(folder, { recursive: true, force: true });
  }
}
const foundationCommit = '446f784d69b3441e00f182c5436fa1bbd24b3b8e';
const operations = [
  'capabilities',
  'inspect',
  'revise',
  'room',
  'render',
  'separate',
  'clipping',
  'enhance',
  'pitch',
  'master',
  'analyze',
  'recommend',
  'quality',
  'compare',
  'select',
  'engineer',
  'verify',
];
const analysisSchema = audioRequestSchema.extend({
  categories: z
    .array(z.enum(engineeringCategories))
    .min(1)
    .max(engineeringCategories.length)
    .refine(
      (items) => new Set(items).size === items.length,
      'Choose each category once.',
    )
    .default([...engineeringCategories]),
  delivery: z
    .strictObject({
      integratedLufs: z.number().finite().min(-40).max(-8),
      truePeakDbtp: z.number().finite().min(-8).max(-0.1),
    })
    .optional(),
  pitchTarget: pitchSettings.shape.target.optional(),
});
const qualityAsset = z.strictObject({
  path: z
    .string()
    .min(1)
    .refine((path) => Boolean(path.trim()) && !path.includes('\0')),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const qualityCandidate = z.strictObject({
  id: z.string().trim().min(1),
  definition: z
    .string()
    .min(1)
    .regex(/\.(shot|sequence)\.ts$/),
  revisionId: z.string().min(1),
  pcm: qualityAsset,
  delivery: qualityAsset.optional(),
  renderReport: qualityAsset,
});
const qualitySchema = audioRequestSchema
  .extend({
    baseline: qualityCandidate,
    candidate: qualityCandidate,
    truth: qualityAsset.optional(),
    findingIds: z
      .array(z.string().min(1))
      .max(16)
      .refine(
        (ids) => new Set(ids).size === ids.length,
        'Choose each finding once.',
      )
      .optional(),
    constraints: z
      .array(
        z
          .strictObject({
            metric: z.string().min(1),
            operator: z.enum(['lte', 'gte', 'eq']),
            value: z.number().finite(),
            unit: z.string().min(1),
          })
          .refine(
            (rule) =>
              Object.hasOwn(qualityUnits, rule.metric) &&
              qualityUnits[rule.metric as keyof typeof qualityUnits] ===
                rule.unit,
            'Choose a declared quality metric and its exact unit.',
          ),
      )
      .max(64)
      .optional(),
  })
  .refine(
    (input) => input.baseline.id !== input.candidate.id,
    'Choose distinct baseline and candidate IDs.',
  );
const comparisonSchema = audioRequestSchema
  .extend({
    baseline: qualityCandidate,
    candidates: z.array(qualityCandidate).min(1).max(16),
    constraints: qualitySchema.shape.constraints,
    reference: qualityAsset
      .extend({
        authorized: z.literal(true),
        startSample: z.int().nonnegative().default(0),
        endSample: z.int().positive().optional(),
        features: z
          .array(z.enum(['tone', 'level', 'dynamics']))
          .min(1)
          .max(3)
          .refine(
            (items) => new Set(items).size === items.length,
            'Choose each feature once.',
          )
          .default(['tone', 'level', 'dynamics']),
        adjust: z.boolean().default(false),
      })
      .refine(
        (r) => r.endSample === undefined || r.endSample > r.startSample,
        'Choose a nonempty reference interval.',
      )
      .optional(),
  })
  .refine(
    (r) =>
      new Set([r.baseline.id, ...r.candidates.map((c) => c.id)]).size ===
      r.candidates.length + 1,
    'Choose distinct baseline and candidate IDs.',
  );
type VerifiedComparison = AudioResult &
  Awaited<ReturnType<typeof comparisonEvidence>> & {
    comparisonId: string;
    evaluations: Parameters<typeof comparisonEvidence>[1];
    reference: ReturnType<typeof referenceEvidence> | null;
  };

const selectionSchema = audioRequestSchema.extend({
  comparison: z
    .object({
      operation: z.literal('compare'),
      status: z.literal('complete'),
      comparisonId: z.string().min(1),
      replayRequest: comparisonSchema,
    })
    .passthrough(),
  priorities: z
    .array(
      z.strictObject({
        metric: z
          .string()
          .refine(
            (name) => Object.hasOwn(selectionMetrics, name),
            'Choose a declared selection metric.',
          ),
        weight: z.number().finite().positive(),
      }),
    )
    .min(1)
    .max(Object.keys(selectionMetrics).length)
    .refine(
      (items) =>
        new Set(items.map((item) => item.metric)).size === items.length,
      'Choose each priority once.',
    ),
  constraints: qualitySchema.shape.constraints,
  minimumImprovement: z.number().finite().min(0).max(1).default(0.05),
});
async function runSelection(
  options: AudioOperationOptions,
  input: z.infer<typeof selectionSchema>,
  signal: AbortSignal,
  started: number,
  result: AudioResult,
): Promise<AudioResult> {
  if (options.output !== undefined)
    invalidRequest('output', 'Selection is read-only.');
  const { comparison, priorities, minimumImprovement } = input;
  const replay = comparison.replayRequest;
  if (
    (input.expectedRevisionId !== undefined &&
      input.expectedRevisionId !== replay.baseline.revisionId) ||
    (input.scope !== undefined &&
      identity(input.scope) !== identity(replay.scope ?? null))
  ) {
    staleInput(
      'comparison',
      'Select the unchanged baseline and the same comparison scope.',
    );
  }
  const constraints = [
    ...(replay.constraints ?? []),
    ...(input.constraints ?? []),
  ];
  const unique = [
    ...new Map(constraints.map((rule) => [identity(rule), rule])).values(),
  ];
  if (unique.length > 64)
    invalidRequest(
      'constraints',
      'Choose at most 64 distinct combined constraints.',
    );
  validateEngineeringConstraints(unique);
  for (const key of [
    'maxTimeMs',
    'maxTempBytes',
    'maxMemoryBytes',
    'maxThreads',
  ] as const) {
    const limit = input.limits?.[key] ?? defaultAudioLimits[key];
    if ((replay.limits?.[key] ?? defaultAudioLimits[key]) > limit)
      overBudget(
        `limits.${key}`,
        'Comparison replay exceeds the selection budget. Recompare within the requested limits.',
      );
  }
  const revisions = new Map<string, SelectionRevision>();
  const replayOptions: AudioOperationOptions = { ...options, request: replay };
  selectionCaptures.set(replayOptions, revisions);
  const fresh: AudioResult = {
    ...result,
    operation: 'compare',
    usage: { elapsedMs: 0, hashedBytes: 0 },
  };
  try {
    await runComparison(replayOptions, replay, signal, started, fresh);
  } finally {
    selectionCaptures.delete(replayOptions);
    result.usage.hashedBytes = fresh.usage.hashedBytes;
  }
  signal.throwIfAborted();
  const verified = fresh as VerifiedComparison;
  if (
    fresh.status !== 'complete' ||
    verified.comparisonId !== comparison.comparisonId ||
    revisions.get(replay.baseline.id)?.revisionId !==
      replay.baseline.revisionId ||
    verified.evaluations.some((e) =>
      e.failures.some((issue) => issue.code === 'STALE_INPUT'),
    )
  ) {
    staleInput(
      'comparison',
      'Comparison identity or render provenance changed. Run compare again.',
    );
  }
  for (const key of [
    'evaluations',
    'match',
    'pairs',
    'absolute',
    'reference',
  ] as const) {
    if (
      !Object.hasOwn(comparison, key) ||
      identity(comparison[key]) !== identity(verified[key])
    )
      staleInput(
        `comparison.${key}`,
        'Submitted evidence differs from the verified comparison.',
      );
  }
  const entries = selectionEvidence(
    replay.baseline.id,
    [replay.baseline, ...replay.candidates],
    revisions,
    verified.evaluations,
    verified.match.coverage,
    verified.reference?.comparisons ?? [],
    priorities,
    identity,
  );
  try {
    const selected = selectVerifiedAudio(
      verified.comparisonId,
      replay.baseline.id,
      entries,
      priorities,
      unique,
      qualityUnits,
      identity,
      minimumImprovement,
    );
    signal.throwIfAborted();
    Object.assign(result, selected, {
      status: 'complete',
      scope: fresh.scope,
      revisionId: fresh.revisionId,
      sources: fresh.sources,
      stages: fresh.stages,
      backends: fresh.backends,
      warnings: fresh.warnings,
      priorities,
      constraints: unique,
      minimumImprovement,
    });
    result.usage.elapsedMs = Math.ceil(performance.now() - started);
    return result;
  } catch (error) {
    if (error instanceof RangeError)
      failure(
        error.message.startsWith('CONSTRAINT_CONFLICT:')
          ? 'CONSTRAINT_CONFLICT'
          : 'INVALID_REQUEST',
        'selection',
        error.message,
      );
    throw error;
  }
}

const recommendationIds = z
  .array(z.string().min(1))
  .max(256)
  .refine((ids) => new Set(ids).size === ids.length, 'Choose each ID once.');
const recommendationSchema = analysisSchema.extend({
  analysisId: z.string().min(1).optional(),
  intent: z.enum(['restore-speech', 'produce-vocal', 'deliver', 'balanced']),
  lockedStageIds: recommendationIds.default([]),
  allowedStages: recommendationIds.optional(),
  allowedBackends: recommendationIds.optional(),
  allowDerived: z.boolean().default(false),
  priorities: z
    .array(
      z.strictObject({
        metric: z.enum(engineeringCategories),
        weight: z.number().finite().positive(),
      }),
    )
    .max(engineeringCategories.length)
    .refine(
      (items) =>
        new Set(items.map((item) => item.metric)).size === items.length,
      'Choose each priority once.',
    )
    .default([]),
});
const engineerSchema = recommendationSchema
  .omit({ analysisId: true, allowDerived: true })
  .extend({
    version: z.literal(1),
    expectedRevisionId: z.string().trim().min(1),
    scope: analysisSchema.shape.scope.unwrap(),
    priorities: selectionSchema.shape.priorities,
    constraints: selectionSchema.shape.constraints,
    minimumImprovement: selectionSchema.shape.minimumImprovement,
    reference: comparisonSchema.shape.reference,
    authorizeDerived: z.boolean().default(false),
    limits: z.strictObject({
      maxIterations: z.int().min(1).max(100),
      maxCandidates: z.int().min(1).max(256),
      maxTimeMs: z.int().positive().max(2147483647),
      maxTempBytes: z.int().positive(),
      maxMemoryBytes: z.int().positive(),
      maxThreads: z.int().positive(),
    }),
  });
type EngineerRequest = z.infer<typeof engineerSchema>;
type EngineeringAsset = z.infer<typeof qualityCandidate>;

async function engineeringStep(
  context: EngineeringContext,
  operation: string,
  options: AudioOperationOptions,
  request: Record<string, unknown>,
  ledger: AudioResult,
  capture?: (definition: ReturnType<typeof parseVideoDefinition>) => void,
) {
  const step: AudioOperationOptions = {
    definition: options.definition,
    params: structuredClone(options.params),
    signal: context.signal,
    request: { ...request, limits: context.remaining() },
    ...(options.output !== undefined && { output: options.output }),
  };
  if (capture) engineeringDefinitions.set(step, capture);
  const available = context.remaining();
  const report = await withRenderBudget(
    {
      maxTemporaryBytes: available.maxTempBytes,
      maxNativeBytes: available.maxMemoryBytes,
      maxThreads: available.maxThreads,
      measureTemporaryBytes: true,
      signal: context.signal,
    },
    async () => {
      context.remaining();
      return runAudioOperation(operation, step);
    },
  );
  ledger.usage.hashedBytes += report.usage.hashedBytes;
  context.remaining();
  if (report.status !== 'complete') {
    const issue = report.diagnostics[0];
    if (issue?.code === 'BUDGET') {
      if (/memory/i.test(issue.path + issue.message))
        throw new EngineeringBudgetError('memory');
      if (
        /scratch|storage|temporary|maxTempBytes/i.test(
          issue.path + issue.message,
        )
      )
        throw new EngineeringBudgetError('storage');
      if (/time|deadline/i.test(issue.path + issue.message))
        throw new EngineeringBudgetError('time');
    }
    failure(
      issue?.code ?? 'PARTIAL_OUTPUT',
      issue?.path ?? operation,
      issue?.message ?? `Incomplete ${operation} operation.`,
    );
  }
  return report;
}

async function verifyEngineeringFiles(
  files: readonly { path: string; sha256: string }[],
  context: EngineeringContext,
  ledger: AudioResult,
) {
  for (const file of files) {
    context.remaining();
    const actual = await fingerprintFile(file.path, context.signal).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
          staleInput(
            file.path,
            'Engineering input disappeared during processing.',
          );
        throw error;
      },
    );
    ledger.usage.hashedBytes += actual.bytes;
    if (actual.sha256 !== file.sha256)
      staleInput(file.path, 'Engineering input changed during processing.');
  }
  context.remaining();
}

async function renderEngineeringAsset(
  context: EngineeringContext,
  options: AudioOperationOptions,
  request: EngineerRequest,
  ledger: AudioResult,
  directory: string,
  id: string,
  definition: string,
  revisionId: string,
) {
  const path = join(directory, `${id}.wav`);
  const report = await engineeringStep(
    context,
    'render',
    { definition, params: options.params, output: path },
    { version: 1, expectedRevisionId: revisionId, scope: request.scope },
    ledger,
  );
  context.remaining();
  const stat = await lstat(path);
  if (
    !stat.isFile() ||
    report.revisionId !== revisionId ||
    report.outputs.length !== 1 ||
    report.outputs[0]?.path !== path ||
    typeof report.sha256 !== 'string'
  )
    failure(
      'PARTIAL_OUTPUT',
      'render',
      'Missing or inconsistent engineering render.',
    );
  context.retain(stat.size);
  const pcm = { path, sha256: report.sha256 };
  await verifyEngineeringFiles([pcm], context, ledger);
  const renderReport = await writeEngineeringRecord(
    join(directory, `${id}.render.json`),
    report,
    context,
  );
  const asset: EngineeringAsset = qualityCandidate.parse({
    id,
    definition,
    revisionId,
    pcm,
    renderReport,
  });
  return { asset, report };
}

function validateEngineeringConstraints(rules: EngineerRequest['constraints']) {
  const bounds = new Map<string, { lower: number; upper: number }>();
  for (const rule of rules ?? []) {
    const bound = bounds.get(rule.metric) ?? {
      lower: -Infinity,
      upper: Infinity,
    };
    if (rule.operator !== 'lte')
      bound.lower = Math.max(bound.lower, rule.value);
    if (rule.operator !== 'gte')
      bound.upper = Math.min(bound.upper, rule.value);
    if (bound.lower > bound.upper)
      failure(
        'CONSTRAINT_CONFLICT',
        'constraints',
        `Impossible bounds for ${rule.metric}.`,
      );
    bounds.set(rule.metric, bound);
  }
}

async function prepareEngineeringRun(
  options: AudioOperationOptions,
  request: EngineerRequest,
  context: EngineeringContext,
  ledger: AudioResult,
) {
  if (!options.definition?.trim() || !options.output?.trim())
    invalidRequest(
      'output',
      'Choose a definition and a new engineering directory.',
    );
  if (!request.authorizeDerived)
    failure(
      'DERIVED_UNAUTHORIZED',
      'authorizeDerived',
      'Engineering requires authorization for derived renders and revisions.',
    );
  validateEngineeringConstraints(request.constraints);
  const directory = resolve(options.output);
  const input = {
    definition: resolve(options.definition),
    params: structuredClone(options.params),
  };
  await checkEngineeringDestination(directory, 0, context);
  const definition = await fingerprintFile(input.definition, context.signal);
  ledger.usage.hashedBytes += definition.bytes;
  const files = [{ path: input.definition, sha256: definition.sha256 }];
  if (request.reference) {
    checkReferenceAuthorization(request);
    const path = request.reference.path;
    if (/^[a-z][a-z0-9+.-]*:|^[/\\]{2}/i.test(path) || path.includes('\0'))
      invalidRequest(
        'reference.path',
        'Only local regular files are supported.',
      );
    const stat = await lstat(resolve(path));
    if (!stat.isFile())
      failure(
        'MISSING_ASSET',
        'reference.path',
        'Expected a regular local audio file.',
      );
    files.push({ path: resolve(path), sha256: request.reference.sha256 });
  }
  await verifyEngineeringFiles(files, context, ledger);
  const {
    version,
    expectedRevisionId,
    scope,
    categories,
    delivery,
    pitchTarget,
    intent,
    lockedStageIds,
    allowedStages,
    allowedBackends,
  } = request;
  const common = { version, expectedRevisionId, scope };
  const analysis = { ...common, categories, delivery, pitchTarget };
  const measured = await engineeringStep(
    context,
    'analyze',
    input,
    analysis,
    ledger,
  );
  if (measured.revisionId !== expectedRevisionId || !measured.analysisId)
    staleInput(
      'expectedRevisionId',
      'A current verified analysis is required.',
    );
  files.push(...measured.sources);
  const recommendation = await engineeringStep(
    context,
    'recommend',
    input,
    {
      ...analysis,
      intent,
      lockedStageIds,
      allowedStages,
      allowedBackends,
      allowDerived: request.authorizeDerived,
    },
    ledger,
  );
  if (
    recommendation.revisionId !== expectedRevisionId ||
    !recommendation.analysisId ||
    identity(measured.sources) !== identity(recommendation.sources)
  )
    staleInput('sources', 'Recommendation inputs changed.');
  await verifyEngineeringFiles(files, context, ledger);
  const proposal =
    recommendation.proposal == null
      ? null
      : audioRevisionSchema.parse(recommendation.proposal);
  Object.assign(ledger, {
    scope,
    revisionId: expectedRevisionId,
    sources: measured.sources,
    stages: measured.stages,
    backends: measured.backends,
    warnings: [...measured.warnings, ...recommendation.warnings],
  });
  return {
    directory,
    input,
    files,
    common,
    measured,
    recommendation,
    proposal,
  };
}

async function persistEngineeringHistory(
  directory: string,
  result: AudioResult,
  reservedBytes: number,
  signal: AbortSignal,
  started: number,
  deadline: number,
) {
  const path = join(directory, 'history.json');
  const outputs = [...result.outputs, { path }];
  const check = () => {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw new EngineeringBudgetError('time');
  };
  check();
  const { status, targetMet, stopReason, usage, ...body } = result;
  const header = (state: string, target: unknown, reason: unknown) => {
    const elapsedMs = Math.ceil(performance.now() - started);
    usage.elapsedMs = elapsedMs;
    const prefix =
      JSON.stringify({
        status: state,
        targetMet: target,
        stopReason: reason,
        usage: { ...usage, elapsedMs },
      }).slice(0, -1) + ',';
    if (Buffer.byteLength(prefix) > 512)
      throw new EngineeringBudgetError('storage');
    return Buffer.from(prefix.padEnd(512));
  };
  const pending = header('incomplete', false, 'failure');
  const data = JSON.stringify({ ...body, outputs }).slice(1) + '\n';
  if (pending.length + Buffer.byteLength(data) > reservedBytes)
    throw new EngineeringBudgetError('storage');
  check();
  let owned: { dev: bigint; ino: bigint } | undefined;
  const replaceHeader = (prefix: Buffer, committing: boolean) => {
    const fd = openSync(
      path,
      constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (
        !owned ||
        stat.dev !== owned.dev ||
        stat.ino !== owned.ino ||
        !stat.isFile() ||
        stat.nlink !== 1n ||
        stat.size !== BigInt(pending.length + Buffer.byteLength(data))
      ) {
        throw new Error('Engineering history changed before finalization.');
      }
      if (committing) {
        check();
        const expected = createHash('sha256')
          .update(pending)
          .update(data)
          .digest('hex');
        const actual = createHash('sha256');
        const chunk = Buffer.allocUnsafe(Math.min(65536, Number(stat.size)));
        let position = 0;
        while (position < Number(stat.size)) {
          check();
          const count = readSync(
            fd,
            chunk,
            0,
            Math.min(chunk.length, Number(stat.size) - position),
            position,
          );
          if (!count) throw new Error('Short engineering history read.');
          actual.update(chunk.subarray(0, count));
          position += count;
        }
        if (actual.digest('hex') !== expected)
          throw new Error(
            'Engineering history content changed before finalization.',
          );
        check();
      }
      let offset = 0;
      while (offset < prefix.length) {
        const count = writeSync(
          fd,
          prefix,
          offset,
          prefix.length - offset,
          offset,
        );
        if (!count) throw new Error('Short engineering history header write.');
        offset += count;
      }
    } finally {
      closeSync(fd);
    }
  };
  await finalizeEngineeringHistory(
    signal,
    deadline,
    async (active) => {
      const file = await open(path, 'wx', 0o600);
      try {
        check();
        owned = await file.stat({ bigint: true });
        check();
        await file.writeFile(pending, { signal: active });
        check();
        await file.writeFile(data, { signal: active });
      } finally {
        await file.close();
      }
    },
    () => replaceHeader(header(status, targetMet, stopReason), true),
    (reason) => replaceHeader(header('incomplete', false, reason), false),
  );
  result.outputs = outputs;
}

type PreparedEngineeringRun = Awaited<ReturnType<typeof prepareEngineeringRun>>;

function nextEngineeringSettings(
  run: PreparedEngineeringRun,
  previous: unknown,
  ranking: readonly unknown[],
  winner: string | null,
  locked: readonly string[],
) {
  if (!run.proposal) return null;
  if (!previous) return run.proposal;
  const entry = ranking.find(
    (row) =>
      typeof row === 'object' &&
      row !== null &&
      'id' in row &&
      row.id === winner,
  );
  if (
    !entry ||
    typeof entry !== 'object' ||
    !('score' in entry) ||
    typeof entry.score !== 'number' ||
    !Number.isFinite(entry.score) ||
    entry.score <= 0
  )
    return null;
  const current = audioRevisionSchema.parse(previous);
  const original = new Map(
    run.measured.stages.map((stage) => [stage.id, stage] as const),
  );
  const fraction = Math.min(0.25, Math.max(0.05, entry.score / 2));
  const stages = current.stages.map((stage) => {
    if (stage.enabled === false || locked.includes(stage.id)) return stage;
    const prior = original.get(stage.id);
    if (prior && identity(prior) === identity(resolveAudioStage(stage)))
      return stage;
    const next = { ...stage } as Record<string, unknown>;
    for (const key of ['strength', 'amount', 'mix'] as const) {
      const value = next[key];
      if (typeof value !== 'number' || value <= 0 || value >= 1) continue;
      next[key] = Math.round((value + (1 - value) * fraction) * 10000) / 10000;
      break;
    }
    return next;
  });
  const revised = audioRevisionSchema.safeParse({ ...current, stages });
  return revised.success &&
    identity(revised.data.stages) !== identity(current.stages)
    ? revised.data
    : null;
}

async function finishEngineeringRun(
  result: AudioResult,
  run: PreparedEngineeringRun | undefined,
  request: EngineerRequest,
  history: Awaited<ReturnType<typeof runEngineeringLoop>>,
  directoryCreated: boolean,
  historyBytes: number,
  external: AbortSignal,
  started: number,
) {
  const deadline = started + request.limits.maxTimeMs;
  const usage = { ...result.usage, ...history.usage };
  const params = run?.input.params;
  const runId = identity([
    1,
    request,
    params ?? null,
    run?.files ?? [],
    history.attempts.map((attempt) => attempt.candidateId),
  ]);
  Object.assign(result, history, {
    runId,
    request,
    usage,
    analysis: run?.measured ?? null,
    recommendation: run?.recommendation ?? null,
    replay:
      history.selectedRevision && run
        ? {
            definition: run.input.definition,
            params,
            expectedRevisionId: request.expectedRevisionId,
            scope: request.scope,
            settings:
              history.attempts.find(
                (attempt) => attempt.candidateId === history.bestValidId,
              )?.settings ?? null,
            inputs: run.files.filter(
              (file) =>
                file.path === run.input.definition ||
                run.measured.sources.some(
                  (source) => source.path === file.path,
                ),
            ),
          }
        : null,
  });
  if (history.diagnostic)
    result.diagnostics.push({ ...history.diagnostic, path: 'engineer' });
  if (directoryCreated && run) {
    const timer = new AbortController();
    const signal = AbortSignal.any([external, timer.signal]);
    const timeout = setTimeout(
      () => timer.abort(new EngineeringBudgetError('time')),
      Math.max(0, Math.ceil(deadline - performance.now())),
    );
    try {
      await persistEngineeringHistory(
        run.directory,
        result,
        historyBytes,
        signal,
        started,
        deadline,
      );
    } catch (error) {
      const expired = timer.signal.aborted || performance.now() >= deadline;
      const storage =
        (error instanceof EngineeringBudgetError &&
          error.reason === 'storage') ||
        (error as NodeJS.ErrnoException)?.code === 'ENOSPC';
      const stopReason = external.aborted
        ? 'cancelled'
        : expired
          ? 'time'
          : storage
            ? 'storage'
            : 'failure';
      const code =
        stopReason === 'cancelled'
          ? 'CANCELLED'
          : stopReason === 'failure'
            ? 'HISTORY_WRITE_FAILED'
            : 'BUDGET';
      const message = external.aborted
        ? 'Engineering history cancelled.'
        : expired
          ? 'Engineering time budget exhausted.'
          : error instanceof Error
            ? error.message
            : String(error);
      const diagnostic = { code, path: 'history.json', message };
      result.diagnostics.push(diagnostic);
      Object.assign(result, {
        status: 'incomplete',
        targetMet: false,
        stopReason,
        diagnostic,
      });
    } finally {
      clearTimeout(timeout);
      usage.elapsedMs = Math.ceil(performance.now() - started);
    }
  }
  return result;
}

async function estimateEngineeringRun(
  run: PreparedEngineeringRun,
  request: EngineerRequest,
  context: EngineeringContext,
) {
  const scope = run.measured.scope as {
    startSample?: number;
    endSample?: number;
  } | null;
  const samples = Number(scope?.endSample) - Number(scope?.startSample);
  if (!Number.isSafeInteger(samples) || samples <= 0)
    failure(
      'INVALID_RANGE',
      'scope',
      'Expected a resolved nonempty sample range.',
    );
  const pcmBytes = samples * 8;
  if (!Number.isSafeInteger(pcmBytes) || pcmBytes > 64 * 1024 * 1024)
    throw new EngineeringBudgetError('memory');
  const count = Math.min(
    request.limits.maxIterations,
    request.limits.maxCandidates,
  );
  const definitionBytes = (await lstat(run.input.definition)).size;
  const metadataBytes = Buffer.byteLength(
    JSON.stringify([run.measured, run.recommendation, request]),
  );
  const reportBytes = Math.max(65536, metadataBytes * 2);
  const historyBytes = (count + 1) * (reportBytes * 2 + 131072);
  const waveBytes = waveLayout(samples).fileBytes;
  const baselineBytes = waveBytes + reportBytes;
  const candidateBytes = baselineBytes + Math.max(65536, definitionBytes * 2);
  const workingBytes = 2 * (pcmBytes + waveBytes);
  const memoryBytes = 16777216 + 6 * pcmBytes;
  const required = historyBytes + baselineBytes + candidateBytes + workingBytes;
  if (!Number.isSafeInteger(required))
    throw new EngineeringBudgetError('storage');
  if (
    !Number.isSafeInteger(memoryBytes) ||
    memoryBytes > context.remaining().maxMemoryBytes - historyBytes
  )
    throw new EngineeringBudgetError('memory');
  await checkEngineeringDestination(run.directory, required, context);
  return {
    historyBytes,
    baselineBytes,
    candidateBytes,
    workingBytes,
    memoryBytes,
  };
}

async function captureEngineeringRender(
  run: PreparedEngineeringRun,
  request: EngineerRequest,
  context: EngineeringContext,
  ledger: AudioResult,
  id: string,
  definition: string,
  revisionId: string,
) {
  await verifyEngineeringFiles(run.files, context, ledger);
  const { asset, report } = await renderEngineeringAsset(
    context,
    run.input,
    request,
    ledger,
    run.directory,
    id,
    definition,
    revisionId,
  );
  await verifyEngineeringFiles(run.files, context, ledger);
  const sourceIds = report.sources.map((source) => source.sha256);
  const sourceIdentity = (source: AudioSource) =>
    identity([resolve(source.path), source.sha256, source.bytes]);
  const expected = run.measured.sources.map(sourceIdentity).sort();
  const rendered = report.sources.map(sourceIdentity).sort();
  if (
    rendered.length !== expected.length ||
    rendered.some((hash, index) => hash !== expected[index])
  )
    staleInput('sources', 'A render changed the original source set.');
  run.files.push(asset.pcm, asset.renderReport);
  return {
    id,
    revisionId,
    revision: {
      ...asset,
      params: structuredClone(run.input.params),
      stages: report.stages,
      sources: report.sources,
      backends: report.backends,
    },
    sourceIds,
    backendIds: report.backends.map((backend) => backend.id),
    renderReport: report,
    evaluation: null as unknown,
    verified: true,
    rejectionReasons: [] as string[],
  };
}

type CapturedEngineeringRender = Awaited<
  ReturnType<typeof captureEngineeringRender>
>;

function engineeringComparisonAsset(
  revision: CapturedEngineeringRender['revision'],
) {
  const { id, definition, revisionId, pcm, renderReport } = revision;
  return qualityCandidate.parse({
    id,
    definition,
    revisionId,
    pcm,
    renderReport,
  });
}

async function compareEngineeringRenders(
  run: PreparedEngineeringRun,
  request: EngineerRequest,
  context: EngineeringContext,
  ledger: AudioResult,
  baseline: CapturedEngineeringRender['revision'],
  candidates: readonly CapturedEngineeringRender['revision'][],
) {
  const replay = comparisonSchema.parse({
    ...run.common,
    baseline: engineeringComparisonAsset(baseline),
    candidates: candidates.length
      ? candidates.slice(-16).map(engineeringComparisonAsset)
      : [{ ...engineeringComparisonAsset(baseline), id: 'baseline-control' }],
    reference: request.reference,
    limits: context.remaining(),
  });
  const revisions = new Map<string, SelectionRevision>();
  const options: AudioOperationOptions = {
    ...run.input,
    params: structuredClone(run.input.params),
    request: replay,
    signal: context.signal,
  };
  const fresh: AudioResult = {
    ...ledger,
    operation: 'compare',
    outputs: [],
    diagnostics: [],
    usage: { elapsedMs: 0, hashedBytes: 0 },
  };
  selectionCaptures.set(options, revisions);
  try {
    const available = context.remaining();
    await withRenderBudget(
      {
        maxTemporaryBytes: available.maxTempBytes,
        maxNativeBytes: available.maxMemoryBytes,
        measureTemporaryBytes: true,
        signal: context.signal,
        maxThreads: available.maxThreads,
      },
      async () => {
        context.remaining();
        await runComparison(
          options,
          replay,
          context.signal,
          performance.now(),
          fresh,
        );
        context.remaining();
      },
    );
  } finally {
    selectionCaptures.delete(options);
    ledger.usage.hashedBytes += fresh.usage.hashedBytes;
  }
  context.remaining();
  const verified = fresh as VerifiedComparison;
  if (
    fresh.status !== 'complete' ||
    !verified.comparisonId ||
    !Array.isArray(verified.evaluations)
  ) {
    const issue = fresh.diagnostics[0];
    failure(
      issue?.code ?? 'PARTIAL_OUTPUT',
      issue?.path ?? 'comparison',
      issue?.message ?? 'Engineering comparison did not complete.',
    );
  }
  for (const evaluation of verified.evaluations) {
    const issue = evaluation.failures.find(
      (item: QualityEvaluation['failures'][number]) =>
        item.code === 'STALE_INPUT' || item.code === 'PARTIAL_OUTPUT',
    );
    if (issue) failure(issue.code, 'comparison', issue.message);
  }
  await verifyEngineeringFiles(run.files, context, ledger);
  const entries = selectionEvidence(
    baseline.id,
    [replay.baseline, ...replay.candidates],
    revisions,
    verified.evaluations,
    verified.match.coverage,
    verified.reference?.comparisons ?? [],
    request.priorities,
    identity,
  ).filter((entry) => candidates.length > 0 || entry.id === baseline.id);
  const selection = selectVerifiedAudio(
    verified.comparisonId,
    baseline.id,
    entries,
    request.priorities,
    request.constraints ?? [],
    qualityUnits,
    identity,
    request.minimumImprovement,
  );
  context.remaining();
  return {
    selection,
    entries,
    comparisonId: verified.comparisonId,
    evaluations: verified.evaluations,
  };
}

function engineeringTargetMet(
  entry: ReturnType<typeof selectionEvidence>[number] | undefined,
  request: EngineerRequest,
) {
  if (!entry?.valid || !entry.comparable || entry.evidenceFailures?.length)
    return false;
  return request.priorities.every(({ metric }) => {
    const measure = entry.measures.get(metric);
    if (!measure || !Number.isFinite(measure.candidate)) return false;
    const rule = selectionMetrics[metric];
    if (!rule) return false;
    if (rule.direction === 'target') {
      const target = rule.targetSource === 'zero' ? 0 : measure.target;
      return (
        target !== undefined &&
        Math.abs(measure.candidate - target) <= measure.uncertainty
      );
    }
    const bound = request.constraints?.find(
      (item) =>
        item.metric === metric &&
        (item.operator === 'eq' ||
          item.operator === (rule.direction === 'lower' ? 'lte' : 'gte')),
    );
    if (bound) return true;
    return (
      (metric === 'clippedSamples' || metric === 'flatSamples') &&
      measure.candidate === 0
    );
  });
}

async function runEngineer(
  options: AudioOperationOptions,
  request: EngineerRequest,
  signal: AbortSignal,
  result: AudioResult,
  started: number,
) {
  type Revision = CapturedEngineeringRender['revision'];
  type Settings = NonNullable<PreparedEngineeringRun['proposal']>;
  let run: PreparedEngineeringRun | undefined;
  let directoryCreated = false;
  let historyBytes = 0;
  const prepared = () => {
    if (!run) throw new Error('Engineering preflight did not complete.');
    return run;
  };
  const rank = async (
    baseline: Revision,
    candidates: readonly Revision[],
    context: EngineeringContext,
  ) => {
    const { selection, entries, comparisonId, evaluations } =
      await compareEngineeringRenders(
        prepared(),
        request,
        context,
        result,
        baseline,
        candidates,
      );
    const winner = entries.find((entry) => entry.id === selection.selectedId);
    const ordered = candidates
      .slice(-16)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (evaluations.length !== Math.max(1, ordered.length))
      failure(
        'PARTIAL_OUTPUT',
        'evaluations',
        'Missing engineering evaluation.',
      );
    return {
      ...selection,
      comparisonId,
      evaluationsById: Object.fromEntries([
        [
          baseline.id,
          {
            side: 'baseline',
            pairedWith: ordered[0]?.id ?? 'baseline-control',
            evaluation: evaluations[0],
          },
        ],
        ...ordered.map((revision, index) => [revision.id, evaluations[index]]),
      ]),
      targetMet:
        selection.decision !== 'abstain' &&
        engineeringTargetMet(winner, request),
    };
  };
  const history = await runEngineeringLoop<Settings, Revision>(
    request.limits,
    {
      async preflight(context) {
        run = await prepareEngineeringRun(options, request, context, result);
        const estimate = await estimateEngineeringRun(run, request, context);
        historyBytes = estimate.historyBytes;
        return estimate;
      },
      async verifyInputs(context) {
        await verifyEngineeringFiles(prepared().files, context, result);
      },
      async baseline(context) {
        const current = prepared();
        context.remaining();
        await mkdir(current.directory, { mode: 0o700 });
        directoryCreated = true;
        return captureEngineeringRender(
          current,
          request,
          context,
          result,
          'baseline',
          current.input.definition,
          request.expectedRevisionId,
        );
      },
      async selectBaseline(baseline, context) {
        return rank(baseline.revision, [], context);
      },
      async propose(_original, best, attempts, context) {
        context.remaining();
        const current = prepared();
        const previous = attempts.at(-1);
        const settings = nextEngineeringSettings(
          current,
          previous?.settings,
          previous?.selection?.ranking ?? [],
          best?.id ?? null,
          request.lockedStageIds,
        );
        if (!settings) return null;
        const effective = settings.stages.map((stage) =>
          resolveAudioStage(stage),
        );
        if (identity(effective) === identity(current.measured.stages))
          return null;
        const candidateId = `candidate-${identity([
          request.expectedRevisionId,
          effective,
        ])
          .replace(/[^a-zA-Z0-9_-]/g, '')
          .slice(-32)}`;
        return {
          candidateId,
          settings,
          proposal: previous
            ? {
                parentId: best?.id,
                ranking: previous.selection?.ranking,
                stages: settings.stages,
              }
            : current.recommendation.proposal,
        };
      },
      async render(_original, proposal, context) {
        const current = prepared();
        const definition = join(
          current.directory,
          `${proposal.candidateId}.sequence.ts`,
        );
        let captured: ReturnType<typeof parseVideoDefinition> | undefined;
        const revised = await engineeringStep(
          context,
          'revise',
          current.input,
          {
            ...proposal.settings,
            expectedRevisionId: request.expectedRevisionId,
            dryRun: true,
          },
          result,
          (next) => {
            captured = next;
          },
        );
        if (
          !captured ||
          !revised.revisionId ||
          revised.previousRevisionId !== request.expectedRevisionId ||
          revised.outputs.length !== 0
        )
          failure(
            'PARTIAL_OUTPUT',
            'revision',
            'Engineering revision validation did not complete.',
          );
        context.remaining();
        const text = 'export default ' + JSON.stringify(captured) + ';\n';
        const size = Buffer.byteLength(text);
        context.remaining();
        const release = context.reserve(size, size * 2);
        try {
          await writeFile(definition, text, {
            flag: 'wx',
            mode: 0o600,
            signal: context.signal,
          });
        } finally {
          release();
        }
        context.retain(size);
        const file = await fingerprintFile(definition, context.signal);
        result.usage.hashedBytes += file.bytes;
        if (
          file.bytes !== size ||
          file.sha256 !==
            (await import('node:crypto'))
              .createHash('sha256')
              .update(text)
              .digest('hex')
        )
          staleInput(
            definition,
            'Published engineering definition differs from the validated revision.',
          );
        current.files.push({ path: definition, sha256: file.sha256 });
        return captureEngineeringRender(
          current,
          request,
          context,
          result,
          proposal.candidateId,
          definition,
          revised.revisionId,
        );
      },
      async select(baseline, candidates, context) {
        return rank(
          baseline.revision,
          candidates.map((candidate) => candidate.revision),
          context,
        );
      },
    },
    signal,
    started,
  );
  return finishEngineeringRun(
    result,
    run,
    request,
    history,
    directoryCreated,
    historyBytes,
    signal,
    started,
  );
}

const separationSchema = audioRequestSchema.extend({
  scope: z.strictObject({
    kind: z.literal('clip'),
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
  }),
  domain: z.enum(separationDomains),
  backend: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,62}$/)
    .default('auto'),
  purpose: z.enum(separationPurposes).optional(),
  device: z.enum(['auto', 'cpu', 'cuda', 'mps']).optional(),
  quality: z.enum(['fast', 'balanced', 'high']).optional(),
  performance: z.enum(['speed', 'quality', 'memory', 'balanced']).optional(),
  stems: z
    .array(z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/))
    .min(1)
    .refine((names) => new Set(names).size === names.length)
    .optional(),
  allowNonCommercial: z.boolean().optional(),
  authorizeDerived: z.literal(true),
});
export type SeparationRequest = z.input<typeof separationSchema>;
export type StemRevisionRequest = z.input<typeof audioRevisionSchema>;
export type AudioRenderRequest = z.input<typeof roomRenderRequestSchema>;

type AuthoringOptions<Request> = Omit<
  AudioOperationOptions,
  'request' | 'factoryCandidate' | 'audioMixEdit' | 'onProgress'
> & {
  definition: string;
  request: Request;
};
export function separateAudio(
  options: AuthoringOptions<SeparationRequest> &
    Pick<AudioOperationOptions, 'onProgress'> & { output: string },
) {
  return runAudioOperation('separate', options);
}
export function reviseAudio(options: AuthoringOptions<StemRevisionRequest>) {
  return runAudioOperation('revise', options);
}
export function renderAudio(
  options: AuthoringOptions<AudioRenderRequest> &
    Pick<AudioOperationOptions, 'audioMixEdit'> & { output: string },
) {
  return runAudioOperation('render', options);
}

function checkSeparationDomain(request: SeparationPreferences, path: string) {
  const profile = separationCatalog.find((item) => item.id === request.backend);
  if (request.backend !== 'auto' && !profile)
    invalidRequest(path, 'Unknown separator.');
  if (
    profile &&
    (!profile.domains.includes(request.domain) ||
      profile.purpose !== separationPurpose(request))
  )
    failure(
      'UNSUPPORTED_DOMAIN',
      path,
      'Choose a separator for the requested domain and purpose.',
    );
  if (profile?.commercial === 'non-commercial' && !request.allowNonCommercial)
    failure(
      'UNSUPPORTED',
      path,
      'Non-commercial model requires explicit allowNonCommercial.',
    );
}

const stageTypes = [
  'effect',
  'echo-reduction',
  'dereverb',
  'stems',
  'denoise',
  'declip',
  'tone',
  'level',
  'pitch',
  'vocal-mix',
  'master',
];

function roomMeasurements(
  pcm: Float32Array,
  start: number,
  prefix: 'analysis' | 'enhance',
  signal: AbortSignal,
  settings?: z.infer<typeof roomRequestSchema>,
) {
  const measure = (effect: RoomEffect, name: string) => {
    signal.throwIfAborted();
    return inspectRoom(pcm, effect, start, prefix + name, true, signal).report;
  };
  return [
    measure({ type: 'echo-reduction', ...settings?.echo }, 'Echo'),
    measure({ type: 'dereverb', ...settings?.dereverb }, 'Diffuse'),
  ];
}

export async function runAudioOperation(
  operation: string,
  options: AudioOperationOptions = {},
): Promise<AudioResult> {
  const started = performance.now();
  const result: AudioResult = {
    version: 1,
    operation,
    status: 'error',
    revisionId: null,
    scope: null,
    sources: [],
    stages: [],
    backends: [],
    measurements: [],
    warnings: [],
    diagnostics: [],
    outputs: [],
    usage: { elapsedMs: 0, hashedBytes: 0 },
  };
  const timer = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, timer.signal])
    : timer.signal;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let pendingAnalysis:
    import('@opencut/shared').EngineeringAnalysis | undefined;
  try {
    signal.throwIfAborted();
    if (!operations.includes(operation))
      failure('UNSUPPORTED', 'operation', 'Unsupported audio operation.');
    if (options.audioMixEdit !== undefined && operation !== 'render')
      invalidRequest(
        'audioMixEdit',
        'Mix settings apply only to audio render.',
      );
    const revise = operation === 'revise';
    const rawRequest =
      options.request === undefined ? { version: 1 } : options.request;
    if (operation === 'engineer') {
      checkReferenceAuthorization(rawRequest);
      return await runEngineer(
        options,
        engineerSchema.parse(rawRequest),
        signal,
        result,
        started,
      );
    }
    if (operation === 'compare')
      return await runComparison(options, rawRequest, signal, started, result);
    if (operation === 'select')
      return await runSelection(
        options,
        selectionSchema.parse(rawRequest),
        signal,
        started,
        result,
      );
    const requestFor = <T>(name: string, schema: z.ZodType<T>) =>
      operation === name ? schema.parse(rawRequest) : undefined;
    const recommendation = requestFor('recommend', recommendationSchema);
    const analyze = recommendation
      ? analysisSchema.parse({
          version: recommendation.version,
          scope: recommendation.scope,
          limits: recommendation.limits,
          expectedRevisionId: recommendation.expectedRevisionId,
          delivery: recommendation.delivery,
          categories: recommendation.categories,
          pitchTarget: recommendation.pitchTarget,
        })
      : requestFor('analyze', analysisSchema);
    if (analyze)
      Object.assign(result, {
        analysisId: null,
        findings: [],
        coverage: analyze.categories.map((category) => ({
          category,
          state: 'unavailable',
          reason: 'Analysis did not complete.',
        })),
      });
    const master = requestFor('master', masterRequestSchema);
    const pitch = requestFor('pitch', pitchRequestSchema);
    const enhance = requestFor('enhance', enhancementRequestSchema);
    if (enhance?.isolation) {
      if (enhance.scope.kind !== 'clip')
        invalidRequest('isolation', 'Isolation requires the original clip.');
      checkSeparationDomain(enhance.isolation, 'isolation.backend');
    }
    const clipping = requestFor('clipping', clippingRequestSchema);
    const room = requestFor('room', roomRequestSchema);
    const render = requestFor('render', roomRenderRequestSchema);
    const separate = requestFor('separate', separationSchema);
    if (operation === 'verify') {
      const candidate = factoryCandidate(options.factoryCandidate);
      Object.assign(
        result,
        verificationOutcome(candidate, 'incomplete', false, false, []),
      );
      if (options.output !== undefined)
        invalidRequest('output', 'Verification is read-only.');
      const request = z
        .object({
          version: z.literal(1),
          expectedRevisionId: z.string().min(1),
          scope: z.unknown(),
          preview: z.unknown(),
          export: z.unknown(),
          constraints: z.unknown().optional(),
        })
        .strict()
        .parse(options.request);
      if (request.scope === undefined)
        invalidRequest('scope', 'An explicit verification scope is required.');
      const { preview, export: delivery, ...shared } = request;
      const input = qualitySchema.parse({
        ...shared,
        baseline: preview,
        candidate: delivery,
      });
      if (
        input.baseline.revisionId !== request.expectedRevisionId ||
        input.candidate.revisionId !== request.expectedRevisionId
      ) {
        staleInput(
          'expectedRevisionId',
          'Both deliveries must identify the requested revision.',
        );
      }
      if (!input.baseline.delivery || !input.candidate.delivery)
        failure(
          'PARTIAL_OUTPUT',
          'delivery',
          'Both encoded deliveries are required.',
        );
      if (
        resolve(input.baseline.delivery.path) ===
        resolve(input.candidate.delivery.path)
      )
        invalidRequest(
          'export.delivery.path',
          'Supply distinct preview and export artifacts.',
        );
      if (
        resolve(input.baseline.pcm.path) === resolve(input.candidate.pcm.path)
      )
        invalidRequest(
          'export.pcm.path',
          'Supply distinct preview and export PCM renders.',
        );
      const qualityOptions = { ...options, request: input };
      const capture: { differences?: ReturnType<typeof compareStereoWindows> } =
        {};
      verificationCaptures.set(qualityOptions, capture);
      let evaluation: QualityEvaluation | undefined;
      try {
        const report = await runQualityEvaluation(
          qualityOptions,
          input,
          signal,
          started,
          (value) => {
            evaluation = value;
          },
        );
        result.usage.hashedBytes = report.usage.hashedBytes;
        result.diagnostics.push(...report.diagnostics);
        result.warnings.push(...report.warnings);
        copyAudioContext(result, report);
        const differences = capture.differences;
        const checks: Array<{
          id: string;
          state: 'pass' | 'fail' | 'unknown';
          measured: number | null;
          unit: string;
          reason?: string;
        }> = [];
        function checkZero(
          id: string,
          measured: number | null,
          unit: string,
          reason?: string,
        ) {
          checks.push({
            id,
            state:
              measured === null ? 'unknown' : measured === 0 ? 'pass' : 'fail',
            measured,
            unit,
            ...(measured === null && reason && { reason }),
          });
        }
        for (const domain of ['pcm', 'decoded'] as const) {
          const alignment = evaluation?.metrics.find(
            (metric) =>
              metric.domain === domain && metric.name === 'offsetSamples',
          );
          checkZero(
            `${domain}.offsetSamples`,
            alignment?.candidate ?? null,
            'samples',
            'Alignment could not be established.',
          );
          checkZero(
            `${domain}.previewOffsetSamples`,
            alignment?.baseline ?? null,
            'samples',
            'Preview alignment could not be established.',
          );
        }
        checkZero(
          'pcm.maxAbsError',
          differences?.pcm.maxAbsError ?? null,
          'linear full scale',
        );
        for (const issue of evaluation?.failures ?? []) {
          checks.push({
            id: issue.code,
            state: 'fail',
            measured: null,
            unit: 'status',
            reason: issue.message,
          });
        }
        const offsetSamples = checks[0]!.measured;
        Object.assign(result, {
          checks,
          previewHash: input.baseline.delivery.sha256,
          exportHash: input.candidate.delivery.sha256,
          sourceHashes: report.sources.map((source) => source.sha256),
          backendIdentities: report.backends,
          settingsHash: identity({
            stages: report.stages,
            processingOrder: report.processingOrder,
            mapping: report.mapping,
            context: report.context,
          }),
          processingOrder: report.processingOrder,
          measurements: evaluation?.metrics ?? [],
          pcm: differences
            ? {
                ...differences.pcm,
                aligned: offsetSamples === 0 && checks[1]!.measured === 0,
                offsetSamples,
              }
            : null,
          decoded: differences?.decoded ?? null,
        });
        const outcome = verificationOutcome(
          candidate,
          report.status,
          evaluation?.valid === true,
          !!differences,
          checks,
        );
        Object.assign(result, outcome);
        if (!candidate) {
          result.diagnostics.push({
            code: 'UNAVAILABLE',
            path: 'candidateSha256',
            message:
              'Hold verification until the authorized host supplies a valid candidate tree and SHA-256 digest.',
          });
        } else {
          result.evidenceSha256 = identity({
            version: 1,
            ...candidate,
            revisionId: result.revisionId,
            scope: result.scope,
            sourceHashes: result.sourceHashes,
            backendIdentities: result.backendIdentities,
            settingsHash: result.settingsHash,
            processingOrder: result.processingOrder,
            preview,
            export: delivery,
            constraints: input.constraints,
            measurements: result.measurements,
            pcm: result.pcm,
            decoded: result.decoded,
            checks,
            verified: outcome.verified,
          });
          if (!outcome.verified && !result.diagnostics.length)
            result.diagnostics.push({
              code: 'VERIFICATION_FAILED',
              path: 'checks',
              message: 'Required evidence failed or is inconclusive.',
            });
        }
        return result;
      } finally {
        verificationCaptures.delete(qualityOptions);
      }
    }
    if (operation === 'quality') {
      if (options.output !== undefined)
        invalidRequest('output', 'Quality evaluation is read-only.');
      const qualityRequest = qualitySchema.parse(options.request);
      return await runQualityEvaluation(
        options,
        qualityRequest,
        signal,
        started,
      );
    }
    if (separate) checkSeparationDomain(separate, 'backend');
    const request = revise
      ? typeof options.request === 'object' &&
        options.request !== null &&
        'curveEdits' in options.request
        ? curveRevisionSchema.parse(options.request)
        : audioRevisionSchema.parse(options.request)
      : (analyze ??
        master ??
        separate ??
        pitch ??
        enhance ??
        clipping ??
        room ??
        render ??
        audioRequestSchema.parse(rawRequest));
    const limits = resolveAudioLimits(request);
    const checkAnalysisTime = (message = 'Analysis time budget exhausted.') => {
      signal.throwIfAborted();
      if (performance.now() - started >= limits.maxTimeMs)
        overBudget('limits.maxTimeMs', message);
    };
    timeout = setTimeout(() => timer.abort(), limits.maxTimeMs);
    if (limits.maxMemoryBytes < 1048576)
      overBudget(
        'limits.maxMemoryBytes',
        'At least 1 MiB is required for bounded probes.',
      );
    if (separate) {
      if (!options.output?.trim())
        invalidRequest('output', 'Choose a new stem directory.');
      if (await ifPresent(lstat(resolve(options.output))))
        failure('COLLISION', 'output', 'Choose a new stem directory.');
    }
    if (options.output !== undefined && !revise && !render && !separate)
      invalidRequest('output', 'This operation is read-only.');
    if (render) {
      if (!options.output?.trim() || !/\.wav$/i.test(options.output))
        invalidRequest('output', 'Choose a new WAV output.');
      if (await ifPresent(lstat(options.output)))
        failure('COLLISION', 'output', 'Choose a new output path.');
    }
    if (
      operation === 'capabilities' &&
      (options.definition !== undefined ||
        options.params !== undefined ||
        ('scope' in request && request.scope) ||
        request.expectedRevisionId)
    )
      invalidRequest('request', 'Discovery does not load a definition.');
    await withRenderBudget(
      {
        maxTemporaryBytes: limits.maxTempBytes,
        maxNativeBytes: limits.maxMemoryBytes,
        measureTemporaryBytes: true,
      },
      async () => {
        if (operation === 'capabilities') {
          const capabilities = await discoverAudioBackends(signal);
          const suppliedCandidate = factoryCandidate(options.factoryCandidate);
          Object.assign(result, {
            tree: suppliedCandidate?.tree ?? null,
            candidateSha256: suppliedCandidate?.candidateSha256 ?? null,
            verify: {
              version: 1,
              readOnly: true,
              sampleRateHz: 48000,
              channels: 2,
              requires: ['expectedRevisionId', 'scope', 'preview', 'export'],
              requiresFactoryCandidate: true,
              requiresDelivery: true,
              maxSamples: 8388608,
              maxConstraints: 64,
              maxAbsError: 0,
              offsetSamples: 0,
              releaseApproved: false,
            },
            selectionMetrics: structuredClone(selectionMetrics),
            engineer: {
              version: 1,
              requiresNewDirectory: true,
              output: 'new-directory',
              history: 'history.json',
              requiredLimits: Object.keys(engineerSchema.shape.limits.shape),
              requires: [
                'expectedRevisionId',
                'scope',
                'intent',
                'priorities',
                'limits',
              ],
              authorizeDerived: false,
              requiresDerivedAuthorization: true,
              limits: Object.fromEntries(
                Object.entries(engineerSchema.shape.limits.shape).map(
                  ([key, rule]) => [key, [1, rule.maxValue]],
                ),
              ),
              baselineCountsAsCandidate: false,
              releaseApproved: false,
            },
          });
          signal.throwIfAborted();
          Object.assign(result, {
            contractVersion: 1,
            applicationVersion: '1.9.0',
            foundationCommit,
            operations,
            stageTypes,
            quality: {
              version: 1,
              readOnly: true,
              sampleRateHz: 48000,
              channels: 2,
              domains: ['pcm', 'decoded', 'matched'],
              metricUnits: qualityUnits,
              maxSamples: 8388608,
              maxFindings: 16,
              maxConstraints: 64,
            },
            analyze: {
              version: 1,
              categories: [...engineeringCategories],
              sampleRateHz: 48000,
              readOnly: true,
              maxSeconds: 600,
            },
            master: {
              version: 1,
              scope: 'mix',
              integratedLufs: [-40, -8],
              truePeakDbtp: [-8, -0.1],
              toleranceLu: [0.1, 2],
              maxGainDb: [0, 24],
              maxReductionDb: [0, 12],
              maxLraLossLu: [0, 10],
              defaults: {
                toleranceLu: 0.5,
                maxGainDb: 12,
                maxReductionDb: 3,
                maxLraLossLu: 2,
                audioRate: 48000,
                audioChannels: 2,
                audioBitrateKbps: 192,
              },
              measurement: 'BS.1770 / EBU R128',
              codec: 'aac',
            },
            vocalMix: {
              version: 1,
              scope: 'mix',
              inputs: ['clip', 'track', 'stem'],
              roles: ['vocal', 'accompaniment'],
              sampleRateHz: 48000,
              layouts: ['mono', 'stereo'],
              offsetUnit: 'samples',
              gainDb: [-96, 24],
              pan: [-1, 1],
              sendGainDb: [-96, 0],
              headroomDb: [0, 12],
              defaultHeadroomDb: 3,
              automation: 'timeline-linear-db',
              maxEffects: 12,
              duckingDefaults: {
                depthDb: 6,
                attackMs: 80,
                holdMs: 200,
                releaseMs: 400,
              },
            },
            pitch: {
              version: pitchVersion,
              scopes: ['clip', 'voice-stem'],
              layouts: ['mono', 'stereo'],
              maxSeconds: 600,
              tuningHz: [400, 480],
              hopMs: [5, 50],
              strength: [0, 1],
              transitionMs: [0, 500],
              maxShiftCents: [1, 600],
              defaults: {
                tuningHz: 440,
                hopMs: 10,
                strength: 0.6,
                transitionMs: 80,
                preserveFormants: true,
                maxShiftCents: 200,
              },
              targets: ['notes', 'scale', 'curves'],
              curves: {
                version: 1,
                anchors: ['source', 'timeline'],
                sampleRateHz: 48000,
                timeUnits: ['sample', 'seconds'],
                units: { midi: [0, 127], cents: [-600, 600] },
                interpolation: ['hold', 'linear'],
                rampMs: [0, 250],
                defaultRampMs: 10,
                actions: ['add', 'replace', 'remove', 'enable'],
              },
              scales: ['major', 'minor', 'chromatic'],
            },
            enhancement: {
              version: 'enhance-48k-v1',
              scopes: ['clip', 'stem'],
              defaultStrength: 0.35,
              strengthRange: [0, 1],
              blockSamples: 4800,
              maxSeconds: 600,
              level: {
                targetLufs: -23,
                maxGainDb: 6,
                targetRangeLufs: [-40, -12],
                gainRangeDb: [0, 12],
                interpolation: 'linear-db',
              },
              tone: { effects: ['eq'] },
            },
            declip: {
              version: declipVersion,
              scopes: ['clip', 'stem'],
              layouts: ['mono', 'stereo'],
              maxSeconds: 600,
              maxRegions: 65536,
              defaults: { ...resolveDeclip({}), thresholdDbfs: 'automatic' },
              sensitivity: [0, 1],
              maxRepairMs: [0.1, 10],
              thresholdDbfs: [-24, 0],
            },
            denoise: {
              backend: 'deepfilternet',
              models: ['builtin', 'local'],
              defaultModel: 'builtin',
              defaultStrength: 0.35,
              strengthRange: [0, 1],
              scopes: ['clip', 'voice-stem'],
              layouts: ['mono'],
              sampleRateHz: 48000,
              maxSeconds: 600,
            },
            separation: {
              models: stemModels,
              catalog: separationCatalog,
              ranking:
                'Relative quality and cost estimates only. Zero minimum memory indicates unknown requirements.',
              purposes: separationPurposes,
              domains: { speech: 'bandit-v2', singing: 'htdemucs' },
              maxSeconds: stemDurationLimit(),
              layouts: ['mono', 'stereo'],
              gainDb: [-96, 24],
              modes: ['both', 'voice', 'accompaniment'],
            },
            metrics: [...engineeringCategories],
            recommend: {
              version: 1,
              readOnly: true,
              intents: [...recommendationSchema.shape.intent.options],
              allowDerived: false,
              priorityMetrics: [...engineeringCategories],
              application: 'revise',
            },
            limits: defaultAudioLimits,
            capabilities,
            backends: capabilities,
            sampleRateHz: 48000,
            room: {
              version: roomVersion,
              layouts: ['mono', 'stereo'],
              maxSeconds: 600,
              echo: { strength: 0.4, minDelayMs: 30, maxDelayMs: 500 },
              dereverb: { strength: 0.3 },
              strengthRange: [0, 1],
              delayRangeMs: [10, 1000],
            },
          });
          return;
        }
        const file = options.definition;
        if (!file?.trim())
          return invalidRequest(
            'definition',
            'Choose a project shot or sequence.',
          );
        if (
          'stages' in request &&
          Boolean(options.output) === Boolean(request.dryRun)
        )
          invalidRequest(
            'output',
            'Choose either dryRun or one new output file.',
          );
        const initial = await fingerprintFile(resolve(file), signal);
        result.usage.hashedBytes += initial.bytes;
        const video = await compileCachedVideo(file, {
          ...(options.audioMixEdit && { audioMixEdit: options.audioMixEdit }),
          signal,
          params: options.params,
        });
        const plan = await video.resolveRender();
        const paths = [
          ...new Set([
            ...plan.sourceMetadata.keys(),
            ...plan.audioClips.map((clip) => clip.path),
          ]),
        ].sort();
        const fingerprint = async (path: string) => {
          signal.throwIfAborted();
          const expectedIdentity = video.sourceIdentity(path);
          const data = await fingerprintFile(path, signal);
          if (
            expectedIdentity !== undefined &&
            data.identity !== expectedIdentity
          )
            staleInput('sources', 'Source identity changed after compilation.');
          result.usage.hashedBytes += data.bytes;
          return { path, sha256: data.sha256, bytes: data.bytes };
        };
        for (const path of paths) result.sources.push(await fingerprint(path));
        const revision = (definition: unknown) =>
          identity({
            version: 1,
            definition,
            sources: result.sources.map(({ sha256, bytes }) => ({
              sha256,
              bytes,
            })),
          });
        const original = revision(video.definition);
        result.revisionId = original;
        if (
          request.expectedRevisionId &&
          request.expectedRevisionId !== original
        )
          staleInput(
            'expectedRevisionId',
            'The definition or source content changed.',
          );
        const verifyRoutes = async (
          compiled: Pick<typeof video, 'sourceIdentity'>,
          clips: NonNullable<
            import('@opencut/media').VideoTimelineOptions['audioClips']
          >,
        ) => {
          const checked = new Set<string>();
          for (const { stemRoute } of clips) {
            if (!stemRoute) continue;
            for (const path of [
              stemRoute.manifest,
              ...stemRoute.inputs.map((input) => input.path),
            ]) {
              if (checked.has(path)) continue;
              const data = await fingerprintFile(path, signal);
              result.usage.hashedBytes += data.bytes;
              if (
                compiled.sourceIdentity(path) !== data.identity ||
                stemRoute.inputs.some(
                  (input) =>
                    input.path === path && input.sha256 !== data.sha256,
                )
              )
                staleInput(
                  'sources',
                  'A derived stem input changed after compilation.',
                );
              checked.add(path);
            }
          }
        };
        const verifyInputs = async () => {
          await verifyRoutes(video, plan.audioClips);
          const checked = await fingerprintFile(resolve(file), signal);
          result.usage.hashedBytes += checked.bytes;
          if (
            checked.identity !== initial.identity ||
            checked.sha256 !== initial.sha256
          )
            staleInput('definition', 'Definition changed during processing.');
          for (const source of result.sources)
            if ((await fingerprint(source.path)).sha256 !== source.sha256)
              staleInput('sources', 'Source changed during processing.');
        };
        const stages = video.definition.audioProcessing?.stages ?? [];
        result.stages = stages.map(resolveAudioStage);
        if (recommendation) {
          for (const id of recommendation.lockedStageIds) {
            if (!stages.some((stage) => stage.id === id))
              failure(
                'UNKNOWN_ID',
                'lockedStageIds',
                `Unknown locked stage ${id}.`,
              );
          }
        }
        if ('stages' in request || 'curveEdits' in request) {
          const revisedStages =
            'curveEdits' in request
              ? revisePitchCurves(
                  stages,
                  curveRevisionSchema.parse(request),
                  failure,
                )
              : request.stages;
          const next = parseVideoDefinition({
            ...video.definition,
            audioProcessing: { version: 1, stages: revisedStages },
          });
          if (
            Object.values(next.assets ?? {}).some(
              (asset) => asset.kind !== 'graphic' && asset.recipe,
            )
          )
            failure(
              'UNSUPPORTED',
              'definition.assets',
              'Revision compilation cannot materialize recipes in a read-only operation.',
            );
          const size = Buffer.byteLength(
            'export default ' + JSON.stringify(next, null, 2) + ';\n',
          );
          if (!request.dryRun && size > limits.maxTempBytes)
            overBudget(
              'limits.maxTempBytes',
              'Revision exceeds temporary storage budget.',
            );
          if (options.output && (await ifPresent(lstat(options.output))))
            failure('COLLISION', 'output', 'Choose a new output path.');
          const publish = options.output
            ? await prepareRevisionOutput(video.path, options.output)
            : undefined;
          const candidate = await compileRevisionDefinition(video.path, next, {
            signal,
          });
          await verifyInputs();
          if (
            revisedStages.some(
              (stage) =>
                (stage.type === 'stems' || stage.type === 'vocal-mix') &&
                stage.enabled !== false,
            )
          )
            await verifyRoutes(
              candidate,
              (await candidate.resolveRender()).audioClips,
            );
          const stageIdentities = (items: typeof stages) =>
            new Map(
              items.map((stage, index) => [stage.id, identity([index, stage])]),
            );
          const previous = stageIdentities(stages);
          const current = stageIdentities(revisedStages);
          result.changedStageIds = [
            ...new Set([...previous.keys(), ...current.keys()]),
          ].filter((id) => previous.get(id) !== current.get(id));
          result.previousRevisionId = original;
          result.stages = revisedStages.map(resolveAudioStage);
          result.revisionId = revision(next);
          engineeringDefinitions.get(options)?.(next);
          result.dryRun = Boolean(request.dryRun);
          signal.throwIfAborted();
          if (publish)
            result.outputs.push({ path: await publish(next, signal) });
          return;
        }
        if (separate) {
          result.scope = separate.scope;
          const clip = plan.audioClips.find(
            (item) => item.clipId === separate.scope.id,
          );
          if (!clip)
            invalidRequest('scope.id', 'Choose an existing audio clip.');
          const source = result.sources.find((item) => item.path === clip.path);
          if (!source)
            failure('MISSING_ASSET', 'scope.id', 'Missing original source.');
          const media = await probeMedia(clip.path, signal, {
            localMediaOnly: true,
          });
          const stream = media.audio;
          if (!stream)
            failure('MISSING_ASSET', 'scope.id', 'Source has no audio stream.');
          if (
            stream.channelLayout &&
            stream.channelLayout !== (stream.channels === 1 ? 'mono' : 'stereo')
          )
            failure(
              'UNSUPPORTED_LAYOUT',
              'scope.id',
              'Expected mono or stereo channel order.',
            );
          const destination = resolve(options.output!);
          const available = !Object.hasOwn(stemModels, separate.backend)
            ? await discoverAudioBackends(signal)
            : undefined;
          const { model, device, quality } = selectSeparator(
            separate,
            pinnedSeparators.flatMap((pin) => {
              if (!available) return [pin];
              const cap = available.find(
                (item) => item.id === pin.id && item.state === 'available',
              );
              return cap?.separation
                ? [{ ...pin, devices: cap.separation.devices }]
                : [];
            }),
            {
              devices: ['mps', 'cuda', 'cpu'],
              memoryBytes: limits.maxMemoryBytes,
            },
          );
          const { manifest, bytes } = await separateStems({
            path: clip.path,
            index: stream.index,
            channels: stream.channels ?? 0,
            rate: stream.sampleRate ?? 0,
            duration: stream.durationSeconds ?? media.durationSeconds ?? 0,
            backend: model.id,
            ...(options.onProgress && { onProgress: options.onProgress }),
            allowCpuFallback: !separate.device || separate.device === 'auto',
            domain: separate.domain,
            device,
            quality,
            performance: separate.performance ?? 'balanced',
            allowNonCommercial: separate.allowNonCommercial ?? false,
            revisionId: original,
            sourceSha256: source.sha256,
            destination,
            memory: limits.maxMemoryBytes,
            maxTempBytes: limits.maxTempBytes,
            signal,
            verifyInputs,
          });
          Object.assign(result, manifest, {
            version: 1,
            revisionId: original,
            manifest,
          });
          result.backends = [
            {
              id: model.id,
              version: model.version,
              modelId: model.modelId,
              sha256: model.sha256,
              domain: manifest.domain,
              separation: model,
              state: 'available',
              reason:
                'Verified checkpoint and completed local inference for this source. Isolation quality requires independent references.',
              modelSha256: manifest.modelSha256,
              license: model.license,
              formats: ['pcm_f32le'],
              layouts: ['mono', 'stereo'],
              limits: {
                maxDurationSeconds: stemDurationLimit(
                  manifest.sampleRateHz,
                  manifest.channels,
                ),
              },
            },
          ];
          for (const stem of manifest.stems) {
            if (stem.state !== 'present')
              result.warnings.push({
                code: 'STEM_UNCERTAIN',
                id: stem.id,
                state: stem.state,
                message:
                  'Audition this component before routing it. Energy alone cannot establish its content.',
              });
          }
          Object.assign(result.usage, { outputBytes: bytes });
          result.outputs.push(
            ...[
              'manifest.json',
              ...manifest.stems.map((stem) => stem.path),
            ].map((name) => ({ path: join(destination, name) })),
          );
          result.measurements.push({
            reconstructionResidualDbfs: manifest.reconstructionResidualDbfs,
            stems: manifest.stems,
          });
          return;
        }
        const total = audioSampleAtFrame(video.frameCount, plan.frameRate);
        const scope: AudioScope = ('scope' in request
          ? request.scope
          : undefined) ?? { kind: 'mix' };
        const windows = planAudioSamples(plan);
        type RoutedClip = NonNullable<
          import('@opencut/media').VideoTimelineOptions['audioClips']
        >[number];
        const ownsStage = (
          clip: RoutedClip,
          target: { kind: string; id: string },
        ) =>
          target.kind === 'clip'
            ? clip.clipId === target.id
            : clip.stemRoute?.inputs.some((input) => input.id === target.id);
        const clips = plan.audioClips.filter(
          (clip) =>
            scope.kind === 'mix' ||
            (scope.kind === 'clip'
              ? clip.clipId === scope.id
              : scope.kind === 'stem'
                ? clip.stemRoute?.inputs.some(
                    (input) => input.id === scope.id && !input.removed,
                  )
                : clip.audioBus?.id === scope.id),
        );
        if (scope.kind !== 'mix' && !clips.length)
          failure(
            analyze ? 'UNKNOWN_ID' : 'INVALID_REQUEST',
            'scope.id',
            'Unknown audio entity.',
          );
        if (render?.stemIds && scope.kind !== 'clip')
          invalidRequest('stemIds', 'Choose a clip scope for a stem remix.');
        const remixIds = scope.kind === 'stem' ? [scope.id!] : render?.stemIds;
        if (
          remixIds &&
          clips.some(
            (clip) =>
              !remixIds.every((id) =>
                clip.stemRoute?.inputs.some(
                  (input) => input.id === id && !input.removed,
                ),
              ),
          )
        )
          invalidRequest('scope', 'Unknown or removed remix stem.');
        const startSample = scope.startSample ?? 0;
        const endSample = scope.endSample ?? total;
        if (endSample > total || startSample >= endSample)
          failure(
            analyze ? 'INVALID_RANGE' : 'INVALID_REQUEST',
            'scope.endSample',
            'Range is outside the timeline.',
          );
        result.scope = { ...scope, startSample, endSample };
        const mapping = clips.map((clip) => {
          const window = windows(clip);
          return {
            clipId: clip.clipId,
            assetId: clip.assetId,
            ...(clip.stemRoute && { stemRoute: clip.stemRoute }),
            ...window,
            retiming: clip.retiming ?? null,
            muted: clip.muted,
            volume: clip.volume,
            gainKeys: clip.gainKeys ?? [],
            fadeIn: clip.fadeIn ?? null,
            fadeOut: clip.fadeOut ?? null,
            effects: (clip.effects ?? []).map((effect) => ({
              ...effect,
              enabled: effect.enabled ?? true,
            })),
            bus: clip.audioBus ?? null,
            channelMode: clip.channelMode ?? 'source',
            role: clip.role ?? null,
          };
        });
        result.mapping = mapping;
        const vocalMix = scope.kind === 'mix' ? clips[0]?.vocalMix : undefined;
        if (vocalMix) {
          Object.assign(result, {
            routes: vocalMix.routes,
            headroomDb: vocalMix.headroomDb,
            compensationSamples: 0,
            sends: vocalMix.routes.flatMap((route) =>
              route.enabled && route.send
                ? [{ routeId: route.id, ...route.send }]
                : [],
            ),
          });
        }
        result.context = {
          sampleRateHz: 48000,
          startSample: 0,
          endSample: total,
          cropStartSample: startSample,
          cropEndSample: endSample,
        };
        const activeStemEffects = new Set(
          clips.flatMap((clip) => {
            const route = clip.stemRoute;
            if (!route) return [];
            return route.inputs
              .filter((input) =>
                remixIds
                  ? remixIds.includes(input.id)
                  : !input.muted &&
                    (route.mode === 'both' || route.mode === input.role),
              )
              .flatMap((input) => input.effects.map((effect) => effect.id));
          }),
        );
        const inScope = (stage: AudioResult['stages'][number]) =>
          scope.kind === 'mix' ||
          (stage.type !== 'vocal-mix' &&
            stage.type !== 'master' &&
            clips.some((clip) => ownsStage(clip, stage.scope)));
        const effective = (stage: AudioResult['stages'][number]) =>
          stage.enabled &&
          ((stage.type !== 'pitch' &&
            stage.type !== 'denoise' &&
            stage.type !== 'echo-reduction' &&
            stage.type !== 'dereverb') ||
            stage.settings.strength > 0) &&
          (stage.type !== 'level' || stage.settings.maxGainDb > 0) &&
          (stage.type !== 'tone' ||
            stage.settings.bands.some(
              (band) => band.enabled && band.db !== 0,
            )) &&
          (stage.scope.kind !== 'stem' || activeStemEffects.has(stage.id));
        const scopedStages = result.stages.filter(inScope);
        result.processingOrder = scopedStages
          .filter(effective)
          .map((stage) => stage.id);
        result.bypassedStageIds = scopedStages
          .filter((stage) => !effective(stage))
          .map((stage) => stage.id);
        const isolatedRender = render && scope.kind !== 'mix';
        result.professionalMix = isolatedRender
          ? null
          : (plan.professionalMix ?? null);
        result.delaySamples = 0;
        result.tailSamples = null;
        result.warnings.push({
          code: 'UNVERIFIED_TAIL',
          message:
            'The final mix is bounded by the project duration. Individual legacy tail lengths have not been measured.',
        });
        result.backends = await discoverAudioBackends(signal);
        const declipReports: DeclipReport[] = [];
        const declipBudget = {
          remainingBytes: limits.maxTempBytes,
          remainingRegions: Math.min(
            65536,
            Math.floor(limits.maxMemoryBytes / 8192),
          ),
        };
        const reportClipping = (raw: DeclipReport[]) => {
          const reports = raw.map((item) =>
            cropClipping(item, startSample, endSample),
          );
          result.declip = reports;
          result.measurements.push(...reports);
          if (!reports.length) {
            result.thresholdsDbfs = [];
            result.regions = [];
          } else if (reports.length === 1) {
            const report = reports[0]!;
            result.clipping = report;
            result.thresholdsDbfs = report.thresholdsDbfs;
            result.regions = report.regions;
          }
          result.repairedSamples = reports.reduce(
            (sum, report) => sum + report.repairedSamples,
            0,
          );
          result.unresolvedSamples = reports.reduce(
            (sum, report) => sum + report.unresolvedSamples,
            0,
          );
          for (const report of reports) {
            const reasons = new Set(
              report.regions.map((region) => region.reason),
            );
            for (const code of reasons)
              if (code)
                result.warnings.push({
                  code,
                  stageId: report.stageId,
                  clipId: report.clipId,
                  stemId: report.stemId,
                  message:
                    'Peak left unresolved. Inspect the reported intervals and compare against the source.',
                });
          }
        };
        const isolatedSource = async () => {
          if (
            (scope.kind !== 'clip' && scope.kind !== 'stem') ||
            clips.length !== 1 ||
            !scope.id
          )
            invalidRequest(
              'scope',
              pitch
                ? 'Choose one clip or verified voice stem for pitch analysis.'
                : enhance
                  ? 'Choose one clip or verified stem for enhancement.'
                  : 'Select one original clip or verified stem for clipping inspection.',
            );
          const clip = clips[0]!;
          const stemId = scope.kind === 'stem' ? scope.id : undefined;
          const stem = clip.stemRoute?.inputs.find(
            (input) => input.id === stemId,
          );
          if (pitch && stemId && (!stem || !isVoiceStem(stem.role)))
            invalidRequest('scope.id', 'Pitch analysis requires a voice stem.');
          const window = windows(clip);
          const from = Math.max(startSample, window.timelineStart);
          const to = Math.min(endSample, window.timelineEnd);
          if (!clipping && from >= to)
            invalidRequest(
              'scope',
              'The requested range misses the selected audio.',
            );
          if (pitch && to - from > 48000 * 600)
            failure(
              'DURATION_LIMIT',
              'scope',
              'Pitch analysis is limited to 600 seconds.',
            );
          const metadata =
            plan.sourceMetadata.get(clip.path) ??
            (await probeMedia(clip.path, signal, { localMediaOnly: true }));
          await verifyRoutes(video, [clip]);
          const inspect = (
            settings: ReturnType<typeof resolveDeclip>,
            read?: Parameters<typeof detectClipDamage>[6],
          ) =>
            detectClipDamage(
              clip,
              plan.frameRate,
              metadata,
              stemId,
              settings,
              { signal, maxMemoryBytes: limits.maxMemoryBytes, declipBudget },
              read,
            );
          const target = { kind: scope.kind, id: scope.id };
          return {
            clip,
            target,
            stemId,
            stem,
            window,
            from,
            to,
            metadata,
            inspect,
          };
        };
        if (pitch) {
          const { clip, stemId, from, to, inspect } = await isolatedSource();
          const { tuningHz, hopMs } = pitch;
          let analysis: ReturnType<typeof analyzePitch> | undefined;
          await inspect(resolveDeclip({}), (pcm, origin) => {
            signal.throwIfAborted();
            if (from < origin || to > origin + pcm.length / 2)
              processingFailed(
                'scope',
                'Incomplete isolated audio for pitch analysis.',
              );
            analysis = analyzePitch(
              pcm.subarray((from - origin) * 2, (to - origin) * 2),
              from,
              tuningHz,
              hopMs,
              signal,
            );
          });
          if (!analysis)
            processingFailed('scope', 'Pitch analysis did not complete.');
          await verifyInputs();
          signal.throwIfAborted();
          result.processingOrder = [];
          result.cacheKey = identity({
            operation,
            pitchVersion,
            revisionId: original,
            mapping,
            scope: result.scope,
            from,
            to,
            tuningHz,
            hopMs,
          });
          result.measurements.push(analysis);
          Object.assign(result, {
            pitch: analysis,
            tuningHz: analysis.tuningHz,
            hopSamples: analysis.hopSamples,
            frames: analysis.frames,
            limitations: analysis.limitations,
          });
          for (const code of analysis.warnings)
            result.warnings.push({
              code,
              clipId: clip.clipId,
              stemId,
              message:
                code === 'POLYPHONIC_INPUT'
                  ? 'Possible overlapping pitches. Use an isolated monophonic voice.'
                  : 'Pitch tracking was uncertain. Inspect the affected frames.',
            });
          return;
        }
        if (enhance) {
          const { clip, target, stem, window, from, to, metadata, inspect } =
            await isolatedSource();
          const strength = enhance.strength ?? 0.35;
          const settings = resolveDeclip({
            sensitivity: 0.25 + strength * 0.5,
            maxRepairMs: 1 + strength * 2,
          });
          let analysis: ReturnType<typeof measureEnhancement> | undefined;
          const rooms: RoomReport[] = [];
          const damage = await inspect(settings, (pcm, origin) => {
            const input = pcm.subarray((from - origin) * 2, (to - origin) * 2);
            analysis = measureEnhancement(input, from, signal);
            rooms.push(...roomMeasurements(input, from, 'enhance', signal));
          });
          if (!analysis)
            processingFailed('scope', 'Enhancement analysis did not complete.');
          await verifyInputs();
          signal.throwIfAborted();
          result.cacheKey = identity({
            operation,
            version: 'enhance-48k-v1',
            declipVersion,
            roomVersion,
            revisionId: original,
            mapping,
            request: enhance,
            backends: result.backends,
          });
          result.measurements.push(analysis.summary, ...rooms);
          result.room = rooms;
          reportClipping([damage]);
          const metrics = analysis.summary;
          const route = clip.stemRoute;
          const count = window.timelineEnd - window.timelineStart;
          const silent = metrics.peakDbfs < -75;
          const active =
            metrics.activeBlocks >= 4 && metrics.integratedLufs !== null;
          const speech = stem
            ? isVoiceStem(stem.role)
            : clip.role !== 'music' &&
              (clip.role === 'dialogue' ||
                (metrics.activeDetail < 0.45 && metrics.activeSpreadDb >= 3));
          const preset =
            plan.professionalMix &&
            plan.professionalMix.enabled !== false &&
            clip.role === 'dialogue';
          const effects = stem ? stem.effects : (clip.effects ?? []);
          const existing = new Set<string>(
            [
              ...effects,
              ...(stem ? (clip.effects ?? []) : []),
              ...(clip.audioBus?.effects ?? []),
            ].map((effect) => effect.type),
          );
          for (const stage of scopedStages) {
            if (stage.scope.kind === 'stem' && stage.scope.id !== target.id)
              continue;
            existing.add(
              stage.type === 'effect' ? stage.settings.type : stage.type,
            );
          }
          const { occupied: used } = audioEntityIds(video.definition);
          for (const stage of stages) used.add(stage.id);
          type Stage = import('./audio-processing.js').AudioStage;
          type Choice = NonNullable<typeof enhance.allowedStages>[number];
          const additions: Stage[] = [];
          const skipped: { type: Choice; reason: string }[] = [];
          const steps: {
            stageId: string;
            type: Choice;
            reason: string;
            evidence: unknown;
            confidence: number;
            estimatedTimeMs: number;
            estimatedTempBytes: number;
            risks: string[];
            settings: Stage['settings'];
          }[] = [];
          const requiredAssets: unknown[] = [];
          const allowed = (type: Choice) =>
            !enhance.allowedStages || enhance.allowedStages.includes(type);
          const skip = (type: Choice, reason: string, code?: string) => {
            skipped.push({ type, reason });
            if (code) result.warnings.push({ code, type, message: reason });
          };
          const isolation = enhance.isolation;
          if (!isolation) skip('stems', 'Isolation was not requested.');
          else if (!allowed('stems') || !strength || silent)
            skip(
              'stems',
              'Isolation excluded by stage selection, zero strength or silence.',
            );
          else if (route || existing.has('stems'))
            skip(
              'stems',
              'Keep the existing separator and its bypass state. Select a verified voice stem to enhance it.',
              'DUPLICATE_PROCESSING',
            );
          else {
            const backend = result.backends.find(
              (item) => item.id === isolation.backend,
            );
            const duration =
              metadata.audio?.durationSeconds ?? metadata.durationSeconds ?? 0;
            const ready =
              backend?.state === 'available' &&
              backend.domain === isolation.domain &&
              duration > 0 &&
              duration <= 600;
            const reason = ready
              ? 'Authorize separate on the original clip, bind its verified manifest and analyze the voice stem before cleanup.'
              : duration <= 0 || duration > 600
                ? 'Isolation needs a known source duration of at most 600 seconds.'
                : !backend
                  ? 'The requested separator was not discovered.'
                  : backend.domain !== isolation.domain
                    ? 'The backend does not support this domain.'
                    : backend.reason;
            requiredAssets.push({
              ...isolation,
              operation: 'separate',
              scope: target,
              expectedRevisionId: original,
              requiresAuthorization: true,
              manifestRequired: true,
              available: ready,
              modelSha256: backend?.modelSha256 ?? null,
              reason,
              risks: [
                'Voice leakage or missing content. Audition both components before routing.',
              ],
            });
            skip('stems', reason, ready ? 'ARTIFACT_RISK' : 'UNAVAILABLE');
          }
          const pendingIsolation = requiredAssets.length > 0;
          const duplicate: Partial<Record<Choice, string[]>> = {
            denoise: ['noise-reduction'],
            tone: ['eq'],
            level: ['compressor', 'limiter'],
            'echo-reduction': ['delay'],
            dereverb: ['reverb'],
          };
          let scratchBytes = 0;
          const suggest = (
            type: Exclude<Choice, 'stems'>,
            applicable: boolean,
            values: Stage['settings'],
            reason: string,
            evidence: unknown,
            confidence: number,
            risk: string,
            absent: string,
          ) => {
            if (!allowed(type)) return skip(type, 'Excluded by allowedStages.');
            if (!strength || silent)
              return skip(
                type,
                silent
                  ? 'Silent or below the analysis floor.'
                  : 'Zero strength.',
              );
            if (pendingIsolation || (route && !stem))
              return skip(
                type,
                'Analyze the isolated component before applying source-based corrections.',
              );
            if (
              existing.has(type) ||
              duplicate[type]?.some((name) => existing.has(name)) ||
              (preset && type !== 'declip')
            )
              return skip(
                type,
                'Respect existing processing, preset or authored bypass.',
                'DUPLICATE_PROCESSING',
              );
            if (!applicable) return skip(type, absent);
            if (type === 'denoise' && metadata.audio?.channels !== 1)
              return skip(
                type,
                'DeepFilterNet requires verified mono input.',
                'UNAVAILABLE',
              );
            const backendId =
              type === 'denoise'
                ? 'deepfilternet'
                : type === 'echo-reduction' || type === 'dereverb'
                  ? 'ffmpeg'
                  : type;
            const backend = result.backends.find(
              (item) => item.id === backendId,
            );
            if (backend?.state !== 'available')
              return skip(
                type,
                backend?.reason ?? 'Backend missing.',
                'UNAVAILABLE',
              );
            if (
              effects.length + additions.length >= 12 ||
              stages.length + additions.length >= 256
            )
              return skip(
                type,
                'No remaining effect or stage slots.',
                'UNAVAILABLE',
              );
            const estimatedTempBytes =
              type === 'declip'
                ? waveLayout(count, 2, 48000, 'float-scratch').fileBytes
                : type === 'denoise'
                  ? denoiseScratch(count).bytes
                  : 0;
            if (
              estimatedTempBytes + scratchBytes > limits.maxTempBytes ||
              (type === 'denoise' &&
                count * 32 + 67108864 > limits.maxMemoryBytes)
            )
              return skip(
                type,
                'Estimated processing exceeds the requested resource limits.',
                'UNAVAILABLE',
              );
            const estimatedTimeMs = Math.ceil(
              100 +
                (count / 48000) *
                  (type === 'denoise' ? 1000 : type === 'tone' ? 10 : 100),
            );
            const base = `enhance-${type}-${identity(target).slice(0, 12)}`;
            let id = base;
            for (let suffix = 2; used.has(id); suffix++)
              id = `${base}-${suffix}`;
            used.add(id);
            scratchBytes += estimatedTempBytes;
            const stage = audioRevisionSchema.shape.stages.element.parse({
              id,
              type,
              scope: target,
              enabled: true,
              settings: values,
            });
            additions.push(stage);
            steps.push({
              stageId: id,
              type,
              settings: stage.settings,
              reason,
              evidence,
              confidence,
              estimatedTimeMs,
              estimatedTempBytes,
              risks: [risk],
            });
            result.warnings.push({
              code: 'ARTIFACT_RISK',
              stageId: id,
              message: risk,
            });
          };
          const detected = (result.clipping?.regions ?? []).filter(
            (region) => region.state === 'detected',
          );
          if (
            detected.length &&
            effects.some(
              (effect) => effect.enabled !== false && effect.type !== 'declip',
            )
          ) {
            existing.add('declip');
            result.warnings.push({
              code: 'LOW_CONFIDENCE',
              type: 'declip',
              message:
                'Existing effects may change the damaged peaks. Review their order before adding declipping.',
            });
          }
          suggest(
            'declip',
            detected.length > 0,
            settings,
            'Estimate damaged peaks before changing their shape.',
            {
              recoverableRegions: detected.length,
              unresolvedSamples: damage.unresolvedSamples,
            },
            detected.reduce((sum, region) => sum + region.confidence, 0) /
              Math.max(1, detected.length),
            'Compare reconstructed peaks for overshoot and distortion.',
            'No recoverable clipped peaks.',
          );
          const echo = rooms[0]!,
            diffuse = rooms[1]!;
          suggest(
            'echo-reduction',
            echo.confidence >= 0.45,
            {
              strength: Math.min(0.65, strength),
              minDelayMs: 30,
              maxDelayMs: 500,
            },
            'Reduce the dominant delayed copy before estimating the remaining room decay.',
            echo,
            echo.confidence,
            'Check attacks and intentional repetitions for cancellation.',
            'No stable delayed copy.',
          );
          suggest(
            'dereverb',
            diffuse.confidence >= 0.45,
            { strength: Math.min(0.5, strength * 0.85) },
            'Attenuate decaying energy after isolated attacks.',
            diffuse,
            diffuse.confidence,
            'Check the ends of words and musical sustains for gating.',
            'Insufficient evidence of diffuse decay.',
          );
          const noisy =
            metrics.quietBlocks >= 3 &&
            metrics.quietDbfs !== null &&
            metrics.quietDbfs > -62 &&
            metrics.quietSpreadDb < 5 &&
            metrics.quietDetail > 0.08 &&
            metrics.quietDetail > metrics.activeDetail * 1.5;
          suggest(
            'denoise',
            active && speech && noisy,
            {
              backend: 'deepfilternet',
              model: 'builtin',
              strength: Math.min(0.6, strength),
            },
            'Steady broadband energy in pauses contrasts with speech-like active blocks.',
            metrics,
            clip.role === 'dialogue' ? 0.78 : 0.55,
            'Compare consonants and natural pauses for lost detail or watery sound.',
            'No reliable speech and steady broadband noise contrast.',
          );
          suggest(
            'tone',
            active && speech && metrics.lowFraction > 0.38,
            {
              bands: [
                {
                  type: 'eq',
                  shape: 'low-shelf',
                  frequency: 100,
                  q: 0.7,
                  db: -4 * strength,
                },
              ],
            },
            'Reduce strong low-frequency energy before measuring the working level.',
            { lowFraction: metrics.lowFraction },
            0.58,
            'Check low voices for lost warmth.',
            'No clear excess bass in speech-like material.',
          );
          const keys = enhancementLevelKeys(analysis, strength);
          suggest(
            'level',
            active &&
              speech &&
              metrics.activeSpreadDb >= 7 &&
              keys.some((key) => Math.abs(key.db) >= 0.1),
            {
              targetLufs: -23,
              maxGainDb: Math.min(8, 12 * strength),
              automation: keys,
            },
            'Smooth uneven active levels after cleanup using timeline gain keys.',
            {
              activeSpreadDb: metrics.activeSpreadDb,
              integratedLufs: metrics.integratedLufs,
              medianActiveLufs: metrics.medianActiveLufs,
            },
            0.7,
            'Compare quiet passages for pumping and raised background noise.',
            'No sustained level imbalance with enough active audio.',
          );
          const uncertain =
            !silent &&
            (!active ||
              (noisy && !speech) ||
              damage.unresolvedSamples > 0 ||
              echo.reason === 'AMBIGUOUS_REPEAT');
          if (uncertain)
            result.warnings.push({
              code: 'LOW_CONFIDENCE',
              message:
                'Ambiguous source, repeats or damaged peaks. Review the measured intervals and compare dry and processed audio.',
            });
          const provider = stem
            ? stages.findIndex(
                (stage) =>
                  stage.type === 'stems' &&
                  stage.scope.id === clip.clipId &&
                  stage.enabled !== false,
              )
            : -1;
          if (stem && provider < 0)
            staleInput('scope.id', 'Missing verified stem provider.');
          const downstream = stages.findIndex(
            (stage, index) =>
              stage.type === 'master' ||
              (stage.type === 'vocal-mix' && stage.enabled !== false) ||
              (stem &&
                index > provider &&
                stage.scope.kind === 'clip' &&
                stage.scope.id === clip.clipId &&
                stage.type !== 'stems'),
          );
          const replacement = [...stages];
          replacement.splice(
            downstream < 0 ? stages.length : downstream,
            0,
            ...additions,
          );
          const proposal = {
            expectedRevisionId: original,
            stages: audioRevisionSchema.shape.stages.parse(replacement),
          };
          const decision = steps.length
            ? 'propose'
            : strength &&
                !silent &&
                (uncertain ||
                  pendingIsolation ||
                  result.warnings.some(
                    (warning) =>
                      typeof warning === 'object' &&
                      warning !== null &&
                      'code' in warning &&
                      warning.code === 'UNAVAILABLE',
                  ))
              ? 'abstain'
              : 'unchanged';
          Object.assign(result, {
            decision,
            proposal,
            steps,
            skipped,
            requiredAssets,
            proposedOrder: replacement
              .filter((item) => item.enabled !== false)
              .map((item) => item.id),
          });
          return;
        }
        if (clipping) {
          const { inspect } = await isolatedSource();
          const settings = resolveDeclip(clipping.settings ?? {});
          const report = await inspect(settings);
          await verifyInputs();
          signal.throwIfAborted();
          result.processingOrder = [];
          result.cacheKey = identity({
            operation,
            declipVersion,
            revisionId: original,
            mapping,
            scope: result.scope,
            settings,
          });
          reportClipping([report]);
          return;
        }
        const neuralStages = scopedStages.filter(
          (stage) => stage.type === 'denoise',
        );
        const plannedDenoise: DenoiseReport[] = [];
        for (const stage of neuralStages) {
          if (stage.type !== 'denoise') continue;
          const owner = clips.find((clip) => ownsStage(clip, stage.scope));
          const window = owner && windows(owner);
          const count = window ? window.timelineEnd - window.timelineStart : 0;
          const engine = result.backends.find(
            (item) => item.id === 'deepfilternet',
          );
          const model =
            stage.settings.model === 'builtin'
              ? engine
              : result.backends.find(
                  (item) => item.id === 'deepfilternet-local',
                );
          const providerBypassed =
            stage.scope.kind === 'stem' &&
            stages.some(
              (item) =>
                item.type === 'stems' &&
                item.scope.id === owner?.clipId &&
                render?.bypassStageIds?.includes(item.id),
            );
          const reason =
            !stage.enabled ||
            !stage.settings.strength ||
            render?.audition === 'dry' ||
            render?.bypassStageIds?.includes(stage.id)
              ? 'BYPASSED'
              : !effective(stage) ||
                  providerBypassed ||
                  owner?.muted ||
                  owner?.volume === 0
                ? 'INACTIVE_ROUTE'
                : 'PLANNED';
          if (reason === 'PLANNED') {
            const rejectStage = (code: string, message: string): never => {
              throw Object.assign(new Error(`${code}: ${message}`), {
                stageId: stage.id,
              });
            };
            const channels =
              owner && plan.sourceMetadata.get(owner.path)?.audio?.channels;
            if (channels !== undefined && channels !== 1)
              rejectStage(
                'UNSUPPORTED_LAYOUT',
                'DeepFilterNet requires a mono source.',
              );
            if (stage.settings.model === 'local') {
              if (!model?.modelSha256)
                rejectStage(
                  'MODEL_MISSING',
                  'Configure an absolute readable OPENCUT_DEEPFILTER_MODEL.',
                );
              if (model?.state === 'incompatible')
                rejectStage('MODEL_INCOMPATIBLE', model.reason);
            }
            if (engine?.state !== 'available' || !engine.sha256)
              rejectStage(
                'UNAVAILABLE',
                engine?.reason ?? 'DeepFilterNet is unavailable.',
              );
            if (count > 28800000)
              rejectStage(
                'DURATION_LIMIT',
                'Denoise supports up to 600 seconds per clip.',
              );
            if (render && count * 32 + 67108864 > limits.maxMemoryBytes)
              rejectStage('BUDGET', 'Denoise exceeds the PCM memory budget.');
          }
          plannedDenoise.push({
            stageId: stage.id,
            backend: 'deepfilternet',
            version: engine?.version ?? null,
            executableSha256: engine?.sha256 ?? null,
            modelId: stage.settings.model,
            modelSha256: model?.modelSha256 ?? null,
            strength: stage.settings.strength,
            inputSamples: count,
            outputSamples: count,
            delaySamples: 0,
            compensatedSamples: 0,
            channels: owner
              ? (plan.sourceMetadata.get(owner.path)?.audio?.channels ?? 0)
              : 0,
            applied: false,
            reason,
          });
        }
        if (plannedDenoise.length) {
          result.denoise = plannedDenoise;
          result.measurements.push(...plannedDenoise);
        }
        result.cacheKey = identity({
          version: 1,
          ...(scopedStages.some((stage) => stage.type === 'pitch') && {
            pitchVersion,
          }),
          ...(scopedStages.some(
            (stage) => stage.type === 'level' || stage.type === 'tone',
          ) && { enhancementVersion: 'eq-k-weighted-level-48k-v1' }),
          ...(scopedStages.some((stage) => stage.type === 'declip') && {
            declipVersion,
          }),
          ...(plannedDenoise.length && {
            denoiseVersion: 'df-0.5.6-mono-48k-v1',
            plannedDenoise,
          }),
          revisionId: original,
          scope: result.scope,
          context: result.context,
          mapping,
          stages: result.stages,
          backends: result.backends,
          ...((room ||
            render ||
            stages.some((stage) => stage.type !== 'effect')) && {
            roomVersion,
            room,
            render,
          }),
        });
        const authoredMaster = scopedStages.find(
          (stage) => stage.type === 'master' && stage.enabled,
        );
        const inspectMix =
          Boolean(master || analyze) ||
          (operation === 'inspect' && Boolean(vocalMix || authoredMaster));
        if (room || render || inspectMix) {
          const professional =
            isolatedRender || plan.professionalMix?.enabled === false
              ? undefined
              : plan.professionalMix;
          if (professional && master && professional.delivery !== undefined)
            failure(
              'DUPLICATE_MASTER',
              'professionalMix.delivery',
              'Remove explicit professional mix delivery before proposing a master.',
            );
          if (professional && (room || scope.kind !== 'mix'))
            failure(
              'UNSUPPORTED',
              'professionalMix',
              'Professional processing requires a full mix operation.',
            );
          if (plan.musicComparison?.matchLoudness)
            failure(
              'UNSUPPORTED',
              'musicComparison',
              'Room PCM operations require an explicitly resolved music gain.',
            );
          const requestedBypass = new Set(render?.bypassStageIds ?? []);
          for (const id of requestedBypass)
            if (!stages.some((stage) => stage.id === id))
              invalidRequest('bypassStageIds', `Unknown stage '${id}'.`);
          const bypass = new Set(
            result.stages
              .filter(
                (stage) =>
                  requestedBypass.has(stage.id) ||
                  !effective(stage) ||
                  (render?.audition === 'dry' &&
                    !(remixIds && stage.type === 'stems')),
              )
              .map((stage) => stage.id),
          );
          const delivery =
            scope.kind !== 'mix' || room
              ? undefined
              : master
                ? effectiveMaster(master.settings)
                : authoredMaster?.type === 'master' &&
                    !bypass.has(authoredMaster.id)
                  ? effectiveMaster(authoredMaster.settings)
                  : undefined;
          if (professional && !delivery && !render)
            failure(
              'UNSUPPORTED',
              'professionalMix',
              'Professional PCM operations require an active delivery master.',
            );
          const selected = clips.map((source) => {
            const clip: RoutedClip = { ...source };
            delete clip.deliveryMaster;
            if (delivery && scope.kind === 'mix')
              clip.deliveryMaster = delivery;
            if (
              clip.vocalMix &&
              (scope.kind !== 'mix' || bypass.has(clip.vocalMix.stageId))
            )
              delete clip.vocalMix;
            const route = clip.stemRoute;
            if (route) {
              const provider = stages.find(
                (stage) =>
                  stage.type === 'stems' &&
                  stage.enabled !== false &&
                  stage.scope.id === source.clipId,
              );
              if (!provider)
                staleInput('stages', 'Stem route has no matching provider.');
              if (bypass.has(provider.id)) {
                if (remixIds)
                  invalidRequest(
                    'scope',
                    'A bypassed separator has no solo stem. Use clip scope for the original.',
                  );
                if (
                  clip.vocalMix?.routes.some(
                    (item) =>
                      item.enabled &&
                      item.inputs.some(
                        (input) =>
                          input.clipId === clip.clipId &&
                          input.stemId !== undefined,
                      ),
                  )
                )
                  invalidRequest(
                    'bypassStageIds',
                    'Bypass the dependent vocal mix when bypassing its stem provider.',
                  );
                delete clip.stemRoute;
              } else {
                const selection = remixIds
                  ? selectStemMix(route, remixIds, render?.audition === 'dry')
                  : route;
                clip.stemRoute = {
                  ...selection,
                  inputs: selection.inputs.map((input) => ({
                    ...input,
                    effects: input.effects.filter(
                      (effect) => !effect.id || !bypass.has(effect.id),
                    ),
                  })),
                };
              }
            }
            const additions = stages.filter(
              (stage) =>
                stage.type !== 'stems' &&
                stage.scope.kind === 'clip' &&
                stage.scope.id === clip.clipId &&
                stage.enabled !== false,
            );
            if (!additions.length || !clip.effects) return clip;
            const originalCount = clip.effects.length - additions.length;
            if (originalCount < 0)
              staleInput('stages', 'Compiled stage chain is incomplete.');
            const effects = clip.effects.filter((effect, index) => {
              if (index < originalCount) return true;
              const stage = additions[index - originalCount]!;
              if (effect.id !== stage.id)
                staleInput(
                  'stages',
                  'Compiled stage order differs from the definition.',
                );
              return !bypass.has(stage.id);
            });
            return { ...clip, effects };
          });
          const sampleCount = endSample - startSample;
          if (
            total > 48000 * 600 ||
            sampleCount * 32 + 8388608 > limits.maxMemoryBytes
          )
            overBudget(
              'limits.maxMemoryBytes',
              'Room operation exceeds the 600-second or PCM memory budget.',
            );
          const outputWave = waveLayout(sampleCount);
          if (render && outputWave.fileBytes > limits.maxTempBytes)
            overBudget(
              'limits.maxTempBytes',
              'WAV exceeds temporary storage budget.',
            );
          const reports: RoomReport[] = [];
          const readSource = async ({ path }: { path: string }) => {
            const metadata =
              plan.sourceMetadata.get(path) ?? (await probeMedia(path, signal));
            if (
              metadata.audio &&
              metadata.audio.channels !== 1 &&
              metadata.audio.channels !== 2
            )
              failure(
                'UNSUPPORTED_LAYOUT',
                'scope',
                'Room processing supports mono and stereo sources.',
              );
            return metadata;
          };
          for (const clip of selected) await readSource(clip);
          const appliedEnhancementIds = new Set<string>();
          const denoiseReports: DenoiseReport[] = [];
          const pitchReports: import('@opencut/media').PitchReport[] = [];
          const vocalMixReports: Record<string, unknown>[] = [];
          let neuralScratch: string | undefined;
          const scratch = async () => {
            if (
              !master &&
              !inspectMix &&
              !analyze &&
              (!render || !options.output)
            )
              failure(
                'UNSUPPORTED',
                'operation',
                'Use audio render for neural processing with a private output directory.',
              );
            signal.throwIfAborted();
            const parent =
              master || inspectMix || analyze
                ? tmpdir()
                : dirname(resolve(options.output!));
            return (neuralScratch ??= await mkdtemp(
              join(parent, '.opencut-audio-'),
            ));
          };
          if (
            (delivery || professional) &&
            total * 48 + 8388608 > limits.maxMemoryBytes
          )
            overBudget(
              'limits.maxMemoryBytes',
              'Full master exceeds the PCM memory budget.',
            );
          if (
            render &&
            (delivery ||
              professional ||
              selected.some((clip) => clip.vocalMix) ||
              plannedDenoise.some((report) => report.reason === 'PLANNED') ||
              scopedStages.some(
                (stage) =>
                  (stage.type === 'declip' || stage.type === 'pitch') &&
                  !bypass.has(stage.id),
              ))
          ) {
            const outputBytes = outputWave.fileBytes;
            accountRenderBytes(outputBytes);
            declipBudget.remainingBytes -= outputBytes;
          }
          let pcm: Float32Array;
          const analysisRange = { startSample, endSample };
          const locateAnalysis = (range: typeof analysisRange) => {
            const entities = new Map<string, { kind: string; id: string }>();
            const sourceRanges = new Map<
              string,
              typeof analysisRange & { sourceId: string }
            >();
            const add = (kind: string, id: string | undefined) => {
              if (id) entities.set(kind + ':' + id, { kind, id });
            };
            add(scope.kind, scope.id ?? 'mix');
            for (const [index, clip] of selected.entries()) {
              if (clip.muted || clip.volume === 0) continue;
              const window = mapping[index]!;
              const routes =
                clip.vocalMix?.routes.filter(
                  (route) =>
                    route.enabled &&
                    route.inputs.some((input) => input.clipId === clip.clipId),
                ) ?? [];
              const paths = routes.length ? routes : [undefined];
              for (const route of paths) {
                const shift = route?.offsetSamples ?? 0;
                const from = Math.max(
                  window.timelineStart,
                  range.startSample - shift,
                );
                const to = Math.min(
                  window.timelineEnd,
                  range.endSample - shift,
                );
                if (to <= from) continue;
                add('clip', clip.clipId);
                add('bus', clip.audioBus?.id);
                add('route', route?.id);
                for (const input of clip.stemRoute?.inputs ?? []) {
                  if (
                    input.muted ||
                    (scope.kind === 'stem' && input.id !== scope.id)
                  )
                    continue;
                  if (
                    route &&
                    !route.inputs.some(
                      (item) =>
                        item.clipId === clip.clipId &&
                        (!item.stemId || item.stemId === input.id),
                    )
                  )
                    continue;
                  if (
                    !route &&
                    clip.stemRoute?.mode !== 'both' &&
                    clip.stemRoute?.mode !== input.role
                  )
                    continue;
                  add('stem', input.id);
                }
                if (clip.retiming) continue;
                const sourceId = result.sources.find(
                  (source) => source.path === clip.path,
                )?.sha256;
                const first = window.sourceStart + from - window.timelineStart;
                const last = Math.min(
                  window.sourceEnd,
                  window.sourceStart + to - window.timelineStart,
                );
                if (sourceId && last > first)
                  sourceRanges.set(`${sourceId}:${first}:${last}`, {
                    sourceId,
                    startSample: first,
                    endSample: last,
                  });
              }
            }
            return {
              entities: [...entities.values()],
              sourceRanges: [...sourceRanges.values()],
            };
          };
          try {
            const roles: { voice?: Float32Array; bed?: Float32Array } = {};
            const activeMix = selected.find((clip) =>
              clip.vocalMix?.routes.some((route) => route.enabled),
            )?.vocalMix;
            const needRoles =
              analyze?.categories.some(
                (category) => category === 'balance' || category === 'masking',
              ) && activeMix !== undefined;
            if (
              needRoles &&
              total * (delivery || professional ? 64 : 48) + 8388608 >
                limits.maxMemoryBytes
            )
              overBudget(
                'limits.maxMemoryBytes',
                'Aligned role measurements exceed the PCM memory budget.',
              );
            const engineeringRoles = needRoles
              ? (voice: Float32Array, bed: Float32Array) => {
                  signal.throwIfAborted();
                  if (
                    voice.length !== total * 2 ||
                    bed.length !== total * 2 ||
                    roles.voice
                  )
                    processingFailed(
                      'vocalMix',
                      'Expected one complete pair of aligned role signals.',
                    );
                  roles.voice = voice.subarray(startSample * 2, endSample * 2);
                  roles.bed = bed.subarray(startSample * 2, endSample * 2);
                }
              : undefined;
            const control = {
              signal,
              scratch,
              denoiseReports,
              declipReports,
              declipBudget,
              vocalMixReports,
              engineeringRoles,
              maxMemoryBytes: limits.maxMemoryBytes,
              ...(render || inspectMix
                ? { reports, appliedEnhancementIds, pitchReports }
                : {}),
            };
            const graph = {
              frameRate: plan.frameRate,
              audioClips: selected,
              signal,
            };
            const professionalInput = professional
              ? await renderProfessionalPremaster(
                  graph,
                  professional,
                  await scratch(),
                  readSource,
                  total,
                  control,
                  master?.audioRate ?? 48000,
                  master?.audioChannels ?? 2,
                )
              : undefined;
            if (professionalInput) {
              for (const message of professionalInput.warnings)
                result.warnings.push({ code: 'PROFESSIONAL_MIX', message });
              pcm = delivery
                ? new Float32Array(0)
                : (
                    await renderProfessionalPcm(
                      professionalInput.path,
                      professional?.delivery,
                      await scratch(),
                      total,
                      signal,
                    )
                  ).subarray(startSample * 2, endSample * 2);
            } else {
              pcm = await renderRoomScope(
                graph,
                readSource,
                total,
                delivery ? 0 : startSample,
                delivery ? total : endSample,
                control,
              );
            }
            if (activeMix && vocalMixReports.length !== 1)
              processingFailed(
                'vocalMix',
                'Expected exactly one measured vocal mix.',
              );
            const measured = vocalMixReports[0];
            if (measured && activeMix) {
              result.vocalMix = measured;
              for (const field of [
                'routes',
                'processingOrder',
                'sends',
                'activity',
                'duckingCurve',
                'headroomDb',
                'appliedTrimDb',
                'beforeTrimDbtp',
                'truePeakDbtp',
                'stereoCorrelation',
                'monoLossDb',
                'tailSamples',
                'compensationSamples',
                'samplePeakDbfs',
                'peakMethod',
                'tailMethod',
              ]) {
                if (field in measured) result[field] = measured[field];
              }
              if (typeof measured.tailSamples === 'number')
                result.warnings = result.warnings.filter(
                  (item) =>
                    !(
                      item &&
                      typeof item === 'object' &&
                      'code' in item &&
                      item.code === 'UNVERIFIED_TAIL'
                    ),
                );
              if (Array.isArray(measured.warnings))
                for (const warning of measured.warnings) {
                  result.warnings.push(
                    typeof warning === 'string'
                      ? { code: warning, stageId: activeMix.stageId }
                      : warning,
                  );
                }
            } else if (vocalMix) {
              result.routes = [];
              result.sends = [];
              result.appliedTrimDb = 0;
              result.vocalMix = {
                stageId: vocalMix.stageId,
                applied: false,
                reason: 'BYPASSED',
              };
            }
            if (delivery) {
              const rendered = await renderDeliveryMaster(
                professionalInput?.path ?? pcm,
                await scratch(),
                delivery,
                {
                  audioSampleRate: master?.audioRate ?? 48000,
                  audioChannels: master?.audioChannels ?? 2,
                  audioBitrateKbps: master?.audioBitrateKbps ?? 192,
                  signal,
                },
                total,
              );
              const report = rendered.report;
              result.master = report;
              Object.assign(result, report, { warnings: result.warnings });
              result.cacheKey = identity({
                graph: result.cacheKey,
                delivery,
                format: [
                  report.audioRate,
                  report.audioChannels,
                  report.audioBitrateKbps,
                ],
                processor: report.processor,
                resolved: report.resolved,
              });
              if (report.outcome !== 'met') {
                const code =
                  report.outcome === 'unmeasurable'
                    ? 'UNMEASURABLE'
                    : 'INFEASIBLE_TARGET';
                result.warnings.push({ code, compromises: report.compromises });
                if (render)
                  failure(
                    code,
                    'master',
                    'Master failed delivery verification. Inspect the measurements before revising the target.',
                  );
              }
              if (master) {
                const existing = stages.find(
                  (stage) => stage.type === 'master',
                );
                const id = existing?.id ?? `master-${original.slice(0, 12)}`;
                const next = [
                  ...stages.filter((stage) => stage.type !== 'master'),
                  {
                    id,
                    type: 'master',
                    enabled: true,
                    scope: { kind: 'mix' },
                    settings: { ...delivery, resolved: report.resolved },
                  },
                ];
                result.proposal = audioRevisionSchema.parse({
                  version: 1,
                  expectedRevisionId: original,
                  stages: next,
                });
                result.proposedOrder = next
                  .filter((stage) => stage.enabled !== false)
                  .map((stage) => stage.id);
              }
              if (render || analyze) {
                const bytes = await readFile(rendered.pcmPath, { signal });
                if (bytes.byteLength !== total * 8)
                  processingFailed('master', 'Incomplete master PCM.');
                pcm = new Float32Array(
                  bytes.buffer,
                  bytes.byteOffset,
                  total * 2,
                ).subarray(startSample * 2, endSample * 2);
              }
            }
            if (analyze) {
              signal.throwIfAborted();
              if (pcm.length !== sampleCount * 2 || !pcm.every(Number.isFinite))
                processingFailed(
                  'scope',
                  'Missing or invalid rendered analysis samples.',
                );
              const categories = engineeringCategories.filter((category) =>
                analyze.categories.includes(category),
              );
              const roleIdentity =
                roles.voice && roles.bed
                  ? [roles.voice, roles.bed].map((samples) =>
                      createHash('sha256').update(samples).digest('hex'),
                    )
                  : null;
              const key = engineeringKey(
                identity({
                  graph: result.cacheKey,
                  categories,
                  roleIdentity,
                  pitchTarget: analyze.pitchTarget,
                  delivery: analyze.delivery,
                  roomVersion,
                  pitchVersion,
                  declipVersion,
                  enhancement: 'enhance-48k-v1',
                  mix: vocalMix ?? null,
                  professional: professional ?? null,
                  denoiseReports,
                }),
                pcm,
              );
              const capture = qualityCaptures.get(options);
              if (capture)
                Object.assign(capture, {
                  pcm,
                  start: startSample,
                  end: endSample,
                });
              const hit = capture ? undefined : cachedEngineering(key, signal);
              const evidence = engineeringEvidence(
                key,
                analysisRange,
                categories,
                locateAnalysis,
              );
              if (!hit) {
                for (const category of categories) {
                  checkAnalysisTime();
                  try {
                    if (category === 'pitch') {
                      if (sampleCount < 1536) {
                        evidence.cover(
                          category,
                          'unavailable',
                          'Pitch tracking requires at least 32 ms of audio.',
                        );
                      } else {
                        const tracking = analyzePitch(
                          pcm,
                          startSample,
                          440,
                          10,
                          signal,
                        );
                        const notes = analyze.pitchTarget
                          ? pitchNotes(analyze.pitchTarget)
                          : [];
                        measureEngineeringPitch(
                          tracking.frames,
                          notes,
                          tracking.version,
                          analysisRange,
                          evidence,
                          signal,
                        );
                        if (analyze.pitchTarget?.mode === 'curves')
                          evidence.cover(
                            category,
                            'partial',
                            'A curve mode alone provides no time-local pitch targets. Supply notes or a scale for deviation analysis.',
                          );
                      }
                    }
                    if (category === 'delivery') {
                      const reading = await meterEngineeringPcm(
                        pcm,
                        await scratch(),
                        signal,
                      );
                      signal.throwIfAborted();
                      measureEngineeringDelivery(
                        reading,
                        analyze.delivery ?? delivery,
                        analysisRange,
                        evidence,
                      );
                    }
                    if (category === 'noise')
                      measureEngineeringNoise(
                        measureEnhancement(pcm, startSample, signal).blocks,
                        analysisRange,
                        evidence,
                        signal,
                        pcm,
                      );
                    if (category === 'balance' || category === 'masking') {
                      if (roles.voice && roles.bed)
                        measureEngineeringRoles(
                          category,
                          roles.voice,
                          roles.bed,
                          analysisRange,
                          evidence,
                          signal,
                        );
                      else if (
                        needRoles &&
                        activeMix?.routes.some(
                          (route) => route.enabled && route.role === 'vocal',
                        ) &&
                        activeMix.routes.some(
                          (route) =>
                            route.enabled && route.role === 'accompaniment',
                        )
                      )
                        evidence.cover(
                          category,
                          'unavailable',
                          'The active mix did not provide aligned role signals.',
                        );
                      else
                        evidence.cover(
                          category,
                          'inapplicable',
                          'The selected scope has no paired active vocal and accompaniment routes.',
                        );
                    }
                    if (category === 'clipping')
                      measureEngineeringClipping(
                        pcm,
                        analysisRange,
                        evidence,
                        signal,
                      );
                    if (category === 'dynamics')
                      measureEngineeringDynamics(
                        pcm,
                        analysisRange,
                        evidence,
                        signal,
                      );
                    if (category === 'echo' || category === 'reverb')
                      measureEngineeringRoom(
                        category,
                        pcm,
                        analysisRange,
                        evidence,
                        signal,
                        checkAnalysisTime,
                      );
                  } catch (error) {
                    signal.throwIfAborted();
                    if (error instanceof AudioFailure) throw error;
                    const reason = errorMessage(error);
                    evidence.cover(category, 'partial', reason);
                    result.warnings.push({
                      code: 'ANALYSIS_INCOMPLETE',
                      category,
                      message: reason,
                    });
                  }
                  result.coverage = evidence.finish().coverage;
                }
              }
              const report = hit ?? evidence.finish();
              await verifyInputs();
              checkAnalysisTime();
              if (recommendation) {
                const preferences = recommendation;
                if (!report.analysisId) {
                  Object.assign(result, {
                    decision: 'abstain',
                    proposal: null,
                    steps: [],
                    alternatives: [],
                    skipped: [],
                    requiredAssets: [],
                    estimatedTimeMs: 0,
                    estimatedTempBytes: 0,
                    reasons: ['Required analysis did not complete.'],
                  });
                } else {
                  if (
                    preferences.analysisId !== undefined &&
                    preferences.analysisId !== report.analysisId
                  )
                    staleInput(
                      'analysisId',
                      'Analysis does not match the current revision, range, sources or measurement settings.',
                    );
                  const authored = stages;
                  const backendFor = (type: string) => {
                    const id = type === 'denoise' ? 'deepfilternet' : 'ffmpeg';
                    if (type === 'denoise') {
                      const clip =
                        scope.kind === 'clip' && clips.length === 1
                          ? clips[0]
                          : undefined;
                      const stream =
                        clip && plan.sourceMetadata.get(clip.path)?.audio;
                      const reason = denoiseLayoutIssue(stream);
                      if (reason) return { id, available: false, reason };
                    }
                    const capability = result.backends.find(
                      (item) => item.id === id,
                    );
                    if (capability?.state !== 'available')
                      return {
                        id,
                        available: false,
                        reason:
                          capability?.reason ??
                          `No available ${id} capability was discovered.`,
                      };
                    return { id, available: true };
                  };
                  const { stages: proposedStages, ...decision } =
                    planRecommendation(
                      preferences,
                      authored,
                      report.findings,
                      scope,
                      total,
                      limits,
                      backendFor,
                      failure,
                    );
                  const proposal =
                    decision.decision === 'abstain'
                      ? null
                      : audioRevisionSchema.parse({
                          version: 1,
                          expectedRevisionId: original,
                          stages: proposedStages,
                        });
                  if (proposal)
                    parseVideoDefinition({
                      ...video.definition,
                      audioProcessing: { version: 1, stages: proposal.stages },
                    });
                  const recommendationId = identity({
                    version: 1,
                    analysisId: report.analysisId,
                    revisionId: result.revisionId,
                    preferences,
                    limits,
                    recommendation: decision,
                    proposal,
                  });
                  Object.assign(result, decision, {
                    recommendationId,
                    proposal,
                  });
                }
              }
              if (!hit && report.analysisId) pendingAnalysis = report;
              Object.assign(result, report, {
                cacheHit: Boolean(hit),
                limitations: [
                  'Source intervals describe direct timeline overlap. Retimed source intervals and effect-tail attribution are omitted.',
                ],
              });
            }
          } finally {
            if (neuralScratch)
              await rm(neuralScratch, { recursive: true, force: true });
          }
          if (
            (render || inspectMix || master) &&
            (declipReports.length ||
              scopedStages.some((stage) => stage.type === 'declip'))
          )
            reportClipping(declipReports);
          for (const actual of denoiseReports) {
            const expected = plannedDenoise.find(
              (item) => item.stageId === actual.stageId,
            );
            if (
              expected &&
              (actual.modelSha256 !== expected.modelSha256 ||
                actual.executableSha256 !== expected.executableSha256)
            )
              staleInput(
                'stages',
                'DeepFilterNet identity changed after discovery.',
              );
          }
          if (plannedDenoise.length || denoiseReports.length) {
            result.denoise = plannedDenoise.map(
              (item) =>
                denoiseReports.find(
                  (actual) => actual.stageId === item.stageId,
                ) ?? {
                  ...item,
                  reason:
                    item.reason === 'PLANNED'
                      ? 'INACTIVE_ROUTE'
                      : (item.reason ?? 'BYPASSED'),
                },
            );
            result.denoise.push(
              ...denoiseReports.filter(
                (actual) =>
                  !plannedDenoise.some(
                    (item) => item.stageId === actual.stageId,
                  ),
              ),
            );
          }
          if (room)
            reports.push(
              ...roomMeasurements(pcm, startSample, 'analysis', signal, room),
            );
          if (pitchReports.length) {
            result.pitchReports = pitchReports;
            for (const report of pitchReports)
              for (const code of report.warnings) {
                result.warnings.push({
                  code,
                  stageId: report.stageId,
                  clipId: report.clipId,
                  stemId: report.stemId,
                });
              }
          }
          result.measurements = [
            ...reports,
            ...(result.denoise ?? []),
            ...(result.declip ?? []),
            ...pitchReports,
            ...vocalMixReports,
            ...(result.master ? [result.master] : []),
          ];
          result.room = reports;
          for (const report of reports)
            if (report.confidence < 0.45 && report.reason !== 'BYPASSED')
              result.warnings.push({
                code: 'LOW_CONFIDENCE',
                kind: report.kind,
                stageId: report.stageId,
                reason: report.reason,
                startSample: report.startSample,
                endSample: report.endSample,
              });
          if (render) {
            const destination = resolve(options.output!);
            if (pcm.length !== sampleCount * 2)
              processingFailed('output', 'Incomplete stereo PCM render.');
            const { file: data, samples } = outputWave.allocate();
            for (let i = 0; i < pcm.length; i++)
              samples.writeFloatLE(pcm[i]!, i * 4);
            const sha256 = createHash('sha256').update(data).digest('hex');
            const relevant = stages.filter((stage) =>
              stage.type === 'master' || stage.type === 'vocal-mix'
                ? scope.kind === 'mix'
                : clips.some((clip) => ownsStage(clip, stage.scope)),
            );
            const appliedStageIds = relevant
              .filter((stage) => {
                if (bypass.has(stage.id) || render.audition === 'dry')
                  return false;
                if (
                  stage.scope.kind === 'clip' &&
                  !selected.some(
                    (clip) =>
                      clip.clipId === stage.scope.id &&
                      !clip.muted &&
                      clip.volume > 0,
                  )
                )
                  return false;
                if (stage.type === 'master')
                  return Boolean(delivery && result.master);
                if (stage.type === 'vocal-mix')
                  return (
                    vocalMixReports.length === 1 &&
                    selected.some((clip) => clip.vocalMix?.stageId === stage.id)
                  );
                if (stage.type === 'pitch')
                  return pitchReports.some(
                    (report) =>
                      report.stageId === stage.id &&
                      report.frames.some(
                        (frame) => frame.appliedShiftCents !== 0,
                      ),
                  );
                if (stage.type === 'tone' || stage.type === 'level')
                  return appliedEnhancementIds.has(stage.id);
                if (
                  stage.type === 'echo-reduction' ||
                  stage.type === 'dereverb'
                )
                  return reports.some(
                    (report) => report.stageId === stage.id && report.applied,
                  );
                if (stage.type === 'declip')
                  return (
                    result.declip?.some(
                      (report) =>
                        report.stageId === stage.id &&
                        report.repairedSamples > 0,
                    ) ?? false
                  );
                if (stage.type === 'denoise')
                  return denoiseReports.some(
                    (report) => report.stageId === stage.id && report.applied,
                  );
                if (stage.scope.kind === 'stem') {
                  const stemId = stage.scope.id;
                  return selected.some(
                    ({ stemRoute, muted, volume }) =>
                      !muted &&
                      volume > 0 &&
                      stemRoute?.inputs.some(
                        (input) =>
                          input.id === stemId &&
                          !input.muted &&
                          (stemRoute.mode === 'both' ||
                            stemRoute.mode === input.role),
                      ),
                  );
                }
                return stage.type === 'stems' || stage.type === 'effect';
              })
              .map((stage) => stage.id);
            const bypassedStageIds = relevant
              .filter((stage) => !appliedStageIds.includes(stage.id))
              .map((stage) => stage.id);
            const scratch = await mkdtemp(
              join(dirname(destination), '.opencut-room-'),
            );
            try {
              const staged = join(scratch, 'audio.wav');
              await writeFile(staged, data, { flag: 'wx', signal });
              await verifyInputs();
              signal.throwIfAborted();
              await link(staged, destination);
            } finally {
              await rm(scratch, { recursive: true, force: true });
            }
            const output = {
              path: destination,
              sha256,
              sampleRateHz: 48000,
              channels: 2,
              sampleCount,
              ...(remixIds && { stemIds: remixIds }),
              revisionId: original,
              appliedStageIds,
              bypassedStageIds,
            };
            result.outputs.push(output);
            Object.assign(result, output, { processingOrder: appliedStageIds });
            return;
          }
        }
        await verifyInputs();
        signal.throwIfAborted();
      },
    );
    if (analyze) {
      checkAnalysisTime();
      if (pendingAnalysis) rememberEngineering(pendingAnalysis, signal);
    }
    result.status = analyze && !result.analysisId ? 'incomplete' : 'complete';
  } catch (error) {
    const message = errorMessage(error);
    const nativeCode = (error as NodeJS.ErrnoException | undefined)?.code;
    if (signal.aborted) {
      result.status = 'incomplete';
      result.diagnostics.push({
        code: timer.signal.aborted ? 'BUDGET' : 'CANCELLED',
        path: timer.signal.aborted ? 'limits.maxTimeMs' : 'signal',
        message: timer.signal.aborted
          ? 'Time budget exhausted.'
          : 'Operation cancelled.',
      });
    } else if (error instanceof z.ZodError) {
      result.diagnostics = error.issues.map((issue) => ({
        code:
          /^(DUPLICATE_MASTER|DUPLICATE_ID|DUPLICATE_TIME|OVERLAP|INVALID_ANCHOR|TARGET_CONFLICT|UNKNOWN_ID|DUPLICATE_ROUTE|INVALID_AUTOMATION|ROUTE_CYCLE):/.exec(
            issue.message,
          )?.[1] ??
          (issue.path.at(-1) === 'anchor'
            ? 'INVALID_ANCHOR'
            : issue.path.includes('routes') && issue.path.includes('automation')
              ? 'INVALID_AUTOMATION'
              : 'INVALID_REQUEST'),
        path: issue.path.join('.'),
        message: issue.message,
      }));
    } else if (error instanceof AudioFailure)
      result.diagnostics.push({ code: error.code, path: error.field, message });
    else {
      const stemCode =
        /\b(DUPLICATE_MASTER|INFEASIBLE_TARGET|UNMEASURABLE|MODEL_MISSING|MODEL_INVALID|MODEL_INCOMPATIBLE|INFERENCE_FAILED|UNSUPPORTED_LAYOUT|STALE_INPUT|MISSING_ASSET|UNAVAILABLE|DUPLICATE_ROUTE|INVALID_AUTOMATION|ROUTE_CYCLE|UNKNOWN_ID|DURATION_LIMIT|BUDGET|UNSUPPORTED_DOMAIN|UNSUPPORTED|COLLISION|INVALID_REQUEST):/.exec(
          message,
        )?.[1];
      const code =
        stemCode ??
        (/UNSUPPORTED_LAYOUT/.test(message)
          ? 'UNSUPPORTED_LAYOUT'
          : nativeCode === 'ENOENT'
            ? 'MISSING_ASSET'
            : nativeCode === 'EEXIST'
              ? 'COLLISION'
              : nativeCode === 'SCRATCH_BUDGET_EXCEEDED' ||
                  /memory budget/i.test(message)
                ? 'BUDGET'
                : /source changed/i.test(message)
                  ? 'STALE_INPUT'
                  : error instanceof Error &&
                      error.name === 'VideoDefinitionError'
                    ? 'INVALID_REQUEST'
                    : 'PROCESSING_FAILED');
      const stageId = (error as { stageId?: unknown } | undefined)?.stageId;
      result.diagnostics.push({
        code,
        path:
          typeof stageId === 'string'
            ? 'audioProcessing.stages'
            : code === 'COLLISION'
              ? 'output'
              : 'definition',
        message,
        ...(typeof stageId === 'string' && { stageId }),
      });
    }
    if (operation === 'quality') {
      result.valid = false;
      result.improvement = 'unknown';
      result.analysisId = null;
      delete result.evaluationId;
    }
    if (operation === 'recommend') {
      result.analysisId = null;
      result.proposal = null;
      delete result.recommendationId;
      delete result.steps;
      delete result.decision;
    }
    if (operation === 'analyze') {
      result.analysisId = null;
      for (const diagnostic of result.diagnostics) {
        if (
          diagnostic.path === 'scope.startSample' ||
          diagnostic.path === 'scope.endSample'
        )
          diagnostic.code = 'INVALID_RANGE';
        if (
          [
            'UNAVAILABLE',
            'UNSUPPORTED',
            'UNSUPPORTED_LAYOUT',
            'MODEL_MISSING',
            'MODEL_INCOMPATIBLE',
            'BUDGET',
            'PROCESSING_FAILED',
          ].includes(diagnostic.code)
        )
          result.status = 'incomplete';
      }
      result.coverage ??= engineeringCategories.map((category) => ({
        category,
        state: 'unavailable',
        reason: message,
      }));
      result.findings ??= [];
    }
    delete result.cacheKey;
  } finally {
    if (timeout) clearTimeout(timeout);
    result.usage.elapsedMs = Math.ceil(performance.now() - started);
  }
  return result;
}
