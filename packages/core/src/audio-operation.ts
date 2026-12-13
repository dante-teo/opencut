import { z } from 'zod';
import { renderDeliveryMaster, renderProfessionalPremaster } from '@opencut/media';
import { lstat, link, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { separateStems, stemModels, type StemManifest, inspectRoom, renderRoomScope, roomVersion, probeMedia, type RoomReport, type DenoiseReport, accountRenderBytes } from '@opencut/media';
import { detectClipDamage, cropClipping, declipVersion, resolveDeclip, type DeclipReport, measureEnhancement, enhancementLevelKeys, analyzePitch, pitchVersion } from '@opencut/media';
import { effectiveMaster, masterRequestSchema, pitchRequestSchema, enhancementRequestSchema, clippingRequestSchema, roomRequestSchema, roomRenderRequestSchema } from './audio-processing.js';
import { audioSampleAtFrame, discoverAudioBackends, planAudioSamples, withRenderBudget, type AudioCapability } from '@opencut/media';
import { compileCachedVideo } from './video-files.js';
import { parseVideoDefinition } from './video-definition.js';
import { compileRevisionDefinition, prepareRevisionOutput } from './video-revision-output.js';
import { fingerprintFile, hashJson } from './video-integrity.js';
import { audioRequestSchema, audioRevisionSchema, curveRevisionSchema, revisePitchCurves, defaultAudioLimits, resolveAudioStage, type AudioScope } from './audio-processing.js';

export interface AudioOperationOptions {
  definition?: string | undefined;
  params?: unknown;
  request?: unknown;
  output?: string | undefined;
  signal?: AbortSignal | undefined;
}
export interface AudioDiagnostic { code: string; path: string; message: string; stageId?: string }
export interface AudioSource { path: string; sha256: string; bytes: number }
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
  constructor(readonly code: string, readonly field: string, message: string) { super(message); }
}
function failure(code: string, field: string, message: string): never { throw new AudioFailure(code, field, message); }
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]));
  return value;
}
const identity = (value: unknown) => hashJson(canonical(value));
const foundationCommit = '446f784d69b3441e00f182c5436fa1bbd24b3b8e';
const operations = ['capabilities', 'inspect', 'revise', 'room', 'render', 'separate', 'clipping', 'enhance', 'pitch', 'master'];
const separationSchema = audioRequestSchema.extend({
  scope: z.strictObject({ kind: z.literal('clip'), id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/) }),
  domain: z.enum(['speech', 'singing']),
  backend: z.enum(['bandit-v2', 'htdemucs']),
  authorizeDerived: z.literal(true),
});
const stageTypes = ['effect', 'echo-reduction', 'dereverb', 'stems', 'denoise', 'declip', 'tone', 'level', 'pitch', 'vocal-mix', 'master'];

function floatWave(pcm: Float32Array) {
  const data = Buffer.alloc(56 + pcm.byteLength);
  data.write('RIFF', 0); data.writeUInt32LE(data.length - 8, 4); data.write('WAVE', 8);
  data.write('fmt ', 12); data.writeUInt32LE(16, 16); data.writeUInt16LE(3, 20);
  data.writeUInt16LE(2, 22); data.writeUInt32LE(48000, 24); data.writeUInt32LE(384000, 28);
  data.writeUInt16LE(8, 32); data.writeUInt16LE(32, 34);
  data.write('fact', 36); data.writeUInt32LE(4, 40); data.writeUInt32LE(pcm.length / 2, 44);
  data.write('data', 48); data.writeUInt32LE(pcm.byteLength, 52);
  for (let i = 0; i < pcm.length; i++) data.writeFloatLE(pcm[i]!, 56 + i * 4);
  return data;
}

export async function runAudioOperation(operation: string, options: AudioOperationOptions = {}): Promise<AudioResult> {
  const started = performance.now();
  const result: AudioResult = { version: 1, operation, status: 'error', revisionId: null, scope: null, sources: [], stages: [], backends: [], measurements: [], warnings: [], diagnostics: [], outputs: [], usage: { elapsedMs: 0, hashedBytes: 0 } };
  const timer = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, timer.signal]) : timer.signal;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    signal.throwIfAborted();
    if (!operations.includes(operation)) failure('UNSUPPORTED', 'operation', 'Unsupported audio operation.');
    const revise = operation === 'revise';
    const rawRequest = options.request === undefined ? { version: 1 } : options.request;
    const master = operation === 'master' ? masterRequestSchema.parse(rawRequest) : undefined;
    const pitch = operation === 'pitch' ? pitchRequestSchema.parse(rawRequest) : undefined;
    const enhance = operation === 'enhance' ? enhancementRequestSchema.parse(rawRequest) : undefined;
    if (enhance?.isolation) {
      if (enhance.scope.kind !== 'clip') failure('INVALID_REQUEST', 'isolation', 'Isolation requires the original clip.');
      if ((enhance.isolation.domain === 'speech') !== (enhance.isolation.backend === 'bandit-v2')) failure('UNSUPPORTED_DOMAIN', 'isolation.backend', 'Use bandit-v2 for speech and htdemucs for singing.');
    }
    const clipping = operation === 'clipping' ? clippingRequestSchema.parse(rawRequest) : undefined;
    const room = operation === 'room' ? roomRequestSchema.parse(rawRequest) : undefined;
    const render = operation === 'render' ? roomRenderRequestSchema.parse(rawRequest) : undefined;
    const separate = operation === 'separate' ? separationSchema.parse(rawRequest) : undefined;
    if (separate && (separate.domain === 'speech') !== (separate.backend === 'bandit-v2')) failure('UNSUPPORTED_DOMAIN', 'backend', 'Use bandit-v2 for speech and htdemucs for singing.');
    const request = revise ? (typeof options.request === 'object' && options.request !== null && 'curveEdits' in options.request ? curveRevisionSchema.parse(options.request) : audioRevisionSchema.parse(options.request)) : master ?? separate ?? pitch ?? enhance ?? clipping ?? room ?? render ?? audioRequestSchema.parse(rawRequest);
    const limits = {
      maxTimeMs: request.limits?.maxTimeMs ?? defaultAudioLimits.maxTimeMs,
      maxTempBytes: request.limits?.maxTempBytes ?? defaultAudioLimits.maxTempBytes,
      maxMemoryBytes: request.limits?.maxMemoryBytes ?? defaultAudioLimits.maxMemoryBytes,
      maxThreads: request.limits?.maxThreads ?? defaultAudioLimits.maxThreads,
    };
    if (limits.maxTimeMs > 2147483647) failure('INVALID_REQUEST', 'limits.maxTimeMs', 'Maximum supported timer is 2147483647 ms.');
    timeout = setTimeout(() => timer.abort(), limits.maxTimeMs);
    if (limits.maxMemoryBytes < 1048576) failure('BUDGET', 'limits.maxMemoryBytes', 'At least 1 MiB is required for bounded probes.');
    if (separate) {
      if (!options.output?.trim()) failure('INVALID_REQUEST', 'output', 'Choose a new stem directory.');
      const exists = await lstat(resolve(options.output)).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return false; });
      if (exists) failure('COLLISION', 'output', 'Choose a new stem directory.');
    }
    if (options.output !== undefined && !revise && !render && !separate) failure('INVALID_REQUEST', 'output', 'This operation is read-only.');
    if (render) {
      if (!options.output?.trim() || !/\.wav$/i.test(options.output)) failure('INVALID_REQUEST', 'output', 'Choose a new WAV output.');
      const exists = await lstat(options.output).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return false; });
      if (exists) failure('COLLISION', 'output', 'Choose a new output path.');
    }
    if (operation === 'capabilities' && (options.definition !== undefined || options.params !== undefined || 'scope' in request && request.scope || request.expectedRevisionId)) failure('INVALID_REQUEST', 'request', 'Discovery does not load a definition.');
    await withRenderBudget({ maxTemporaryBytes: limits.maxTempBytes, maxNativeBytes: limits.maxMemoryBytes, measureTemporaryBytes: true }, async () => {
      if (operation === 'capabilities') {
        const capabilities = await discoverAudioBackends(signal);
        signal.throwIfAborted();
        Object.assign(result, { contractVersion: 1, applicationVersion: '1.9.0', foundationCommit, operations, stageTypes, master: { version: 1, scope: 'mix', integratedLufs: [-40, -8], truePeakDbtp: [-8, -0.1], toleranceLu: [0.1, 2], maxGainDb: [0, 24], maxReductionDb: [0, 12], maxLraLossLu: [0, 10], defaults: { toleranceLu: 0.5, maxGainDb: 12, maxReductionDb: 3, maxLraLossLu: 2, audioRate: 48000, audioChannels: 2, audioBitrateKbps: 192 }, measurement: 'BS.1770 / EBU R128', codec: 'aac' }, vocalMix: { version: 1, scope: 'mix', inputs: ['clip', 'track', 'stem'], roles: ['vocal', 'accompaniment'], sampleRateHz: 48000, layouts: ['mono', 'stereo'], offsetUnit: 'samples', gainDb: [-96, 24], pan: [-1, 1], sendGainDb: [-96, 0], headroomDb: [0, 12], defaultHeadroomDb: 3, automation: 'timeline-linear-db', maxEffects: 12, duckingDefaults: { depthDb: 6, attackMs: 80, holdMs: 200, releaseMs: 400 } }, pitch: { version: pitchVersion, scopes: ['clip', 'voice-stem'], layouts: ['mono', 'stereo'], maxSeconds: 600, tuningHz: [400, 480], hopMs: [5, 50], strength: [0, 1], transitionMs: [0, 500], maxShiftCents: [1, 600], defaults: { tuningHz: 440, hopMs: 10, strength: 0.6, transitionMs: 80, preserveFormants: true, maxShiftCents: 200 }, targets: ['notes', 'scale', 'curves'], curves: { version: 1, anchors: ['source', 'timeline'], sampleRateHz: 48000, timeUnits: ['sample', 'seconds'], units: { midi: [0, 127], cents: [-600, 600] }, interpolation: ['hold', 'linear'], rampMs: [0, 250], defaultRampMs: 10, actions: ['add', 'replace', 'remove', 'enable'] }, scales: ['major', 'minor', 'chromatic'] }, enhancement: { version: 'enhance-48k-v1', scopes: ['clip', 'stem'], defaultStrength: 0.35, strengthRange: [0, 1], blockSamples: 4800, maxSeconds: 600, level: { targetLufs: -23, maxGainDb: 6, targetRangeLufs: [-40, -12], gainRangeDb: [0, 12], interpolation: 'linear-db' }, tone: { effects: ['eq'] } }, declip: { version: declipVersion, scopes: ['clip', 'stem'], layouts: ['mono', 'stereo'], maxSeconds: 600, maxRegions: 65536, defaults: { ...resolveDeclip({}), thresholdDbfs: 'automatic' }, sensitivity: [0, 1], maxRepairMs: [0.1, 10], thresholdDbfs: [-24, 0] }, denoise: { backend: 'deepfilternet', models: ['builtin', 'local'], defaultModel: 'builtin', defaultStrength: 0.35, strengthRange: [0, 1], scopes: ['clip', 'voice-stem'], layouts: ['mono'], sampleRateHz: 48000, maxSeconds: 600 }, separation: { models: stemModels, domains: { speech: 'bandit-v2', singing: 'htdemucs' }, maxSeconds: 600, layouts: ['mono', 'stereo'], gainDb: [-96, 24], modes: ['both', 'voice', 'accompaniment'] }, metrics: [], limits: defaultAudioLimits, capabilities, backends: capabilities, sampleRateHz: 48000, room: { version: roomVersion, layouts: ['mono', 'stereo'], maxSeconds: 600, echo: { strength: 0.4, minDelayMs: 30, maxDelayMs: 500 }, dereverb: { strength: 0.3 }, strengthRange: [0, 1], delayRangeMs: [10, 1000] } });
        return;
      }
      const file = options.definition;
      if (!file?.trim()) return failure('INVALID_REQUEST', 'definition', 'Choose a .video.ts definition.');
      if ('stages' in request && Boolean(options.output) === Boolean(request.dryRun)) failure('INVALID_REQUEST', 'output', 'Choose either dryRun or one new output file.');
      const initial = await fingerprintFile(resolve(file), signal);
      result.usage.hashedBytes += initial.bytes;
      const video = await compileCachedVideo(file, { signal, params: options.params });
      const plan = await video.resolveRender();
      const paths = [...new Set([...plan.sourceMetadata.keys(), ...plan.audioClips.map((clip) => clip.path)])].sort();
      const fingerprint = async (path: string) => {
        signal.throwIfAborted();
        const expectedIdentity = video.sourceIdentity(path);
        const data = await fingerprintFile(path, signal);
        if (expectedIdentity !== undefined && data.identity !== expectedIdentity)
          failure('STALE_INPUT', 'sources', 'Source identity changed after compilation.');
        result.usage.hashedBytes += data.bytes;
        return { path, sha256: data.sha256, bytes: data.bytes };
      };
      for (const path of paths) result.sources.push(await fingerprint(path));
      const revision = (definition: unknown) => identity({ version: 1, definition, sources: result.sources.map(({ sha256, bytes }) => ({ sha256, bytes })) });
      const original = revision(video.definition);
      result.revisionId = original;
      if (request.expectedRevisionId && request.expectedRevisionId !== original) failure('STALE_INPUT', 'expectedRevisionId', 'The definition or source content changed.');
      const verifyRoutes = async (compiled: Pick<typeof video, 'sourceIdentity'>, clips: NonNullable<import('@opencut/media').VideoTimelineOptions['audioClips']>) => {
        const checked = new Set<string>();
        for (const { stemRoute } of clips) {
          if (!stemRoute) continue;
          for (const path of [stemRoute.manifest, ...stemRoute.inputs.map((input) => input.path)]) {
            if (checked.has(path)) continue;
            const data = await fingerprintFile(path, signal);
            result.usage.hashedBytes += data.bytes;
            if (compiled.sourceIdentity(path) !== data.identity || stemRoute.inputs.some((input) => input.path === path && input.sha256 !== data.sha256))
              failure('STALE_INPUT', 'sources', 'A derived stem input changed after compilation.');
            checked.add(path);
          }
        }
      };
      const verifyInputs = async () => {
        await verifyRoutes(video, plan.audioClips);
        const checked = await fingerprintFile(resolve(file), signal);
        result.usage.hashedBytes += checked.bytes;
        if (checked.identity !== initial.identity || checked.sha256 !== initial.sha256)
          failure('STALE_INPUT', 'definition', 'Definition changed during processing.');
        for (const source of result.sources) if ((await fingerprint(source.path)).sha256 !== source.sha256) failure('STALE_INPUT', 'sources', 'Source changed during processing.');
      };
      const stages = video.definition.audioProcessing?.stages ?? [];
      result.stages = stages.map(resolveAudioStage);
      if ('stages' in request || 'curveEdits' in request) {
        const revisedStages = 'curveEdits' in request ? revisePitchCurves(stages, curveRevisionSchema.parse(request), failure) : request.stages;
        const next = parseVideoDefinition({ ...video.definition, audioProcessing: { version: 1, stages: revisedStages } });
        if (Object.values(next.assets ?? {}).some((asset) => asset.kind !== 'graphic' && asset.recipe)) failure('UNSUPPORTED', 'definition.assets', 'Revision compilation cannot materialize recipes in a read-only operation.');
        const size = Buffer.byteLength('export default ' + JSON.stringify(next, null, 2) + ';\n');
        if (!request.dryRun && size > limits.maxTempBytes) failure('BUDGET', 'limits.maxTempBytes', 'Revision exceeds temporary storage budget.');
        if (options.output) {
          const exists = await lstat(options.output).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return false; });
          if (exists) failure('COLLISION', 'output', 'Choose a new output path.');
        }
        const publish = options.output ? await prepareRevisionOutput(video.path, options.output) : undefined;
        const candidate = await compileRevisionDefinition(video.path, next, { signal });
        await verifyInputs();
        if (revisedStages.some((stage) => (stage.type === 'stems' || stage.type === 'vocal-mix') && stage.enabled !== false))
          await verifyRoutes(candidate, (await candidate.resolveRender()).audioClips);
        const previous = new Map<string, string>(stages.map((stage, index) => [stage.id, identity([index, stage])] as const));
        const current = new Map<string, string>(revisedStages.map((stage, index) => [stage.id, identity([index, stage])] as const));
        result.changedStageIds = [...new Set([...previous.keys(), ...current.keys()])].filter((id) => previous.get(id) !== current.get(id));
        result.previousRevisionId = original;
        result.stages = revisedStages.map(resolveAudioStage);
        result.revisionId = revision(next);
        result.dryRun = Boolean(request.dryRun);
        signal.throwIfAborted();
        if (publish) result.outputs.push({ path: await publish(next, signal) });
        return;
      }
      if (separate) {
        result.scope = separate.scope;
        const clip = plan.audioClips.find((item) => item.clipId === separate.scope.id);
        if (!clip) failure('INVALID_REQUEST', 'scope.id', 'Choose an existing audio clip.');
        const source = result.sources.find((item) => item.path === clip.path);
        if (!source) failure('MISSING_ASSET', 'scope.id', 'Missing original source.');
        const media = await probeMedia(clip.path, signal, { localMediaOnly: true });
        const stream = media.audio;
        if (!stream) failure('MISSING_ASSET', 'scope.id', 'Source has no audio stream.');
        if (stream.channelLayout && stream.channelLayout !== (stream.channels === 1 ? 'mono' : 'stereo')) failure('UNSUPPORTED_LAYOUT', 'scope.id', 'Expected mono or stereo channel order.');
        const destination = resolve(options.output!);
        const { manifest, bytes } = await separateStems({
          path: clip.path, index: stream.index, channels: stream.channels ?? 0, rate: stream.sampleRate ?? 0,
          duration: stream.durationSeconds ?? media.durationSeconds ?? 0, backend: separate.backend,
          revisionId: original, sourceSha256: source.sha256, destination, memory: limits.maxMemoryBytes,
          maxTempBytes: limits.maxTempBytes, signal, verifyInputs,
        });
        Object.assign(result, manifest, { revisionId: original, manifest });
        result.backends = [{
          id: separate.backend, ...stemModels[separate.backend], state: 'available',
          reason: 'Verified checkpoint and completed local inference for this source. Isolation quality requires independent references.',
          modelSha256: manifest.modelSha256, license: separate.backend === 'bandit-v2' ? 'CC-BY-SA-4.0' : null,
          formats: ['pcm_f32le'], layouts: ['mono', 'stereo'], limits: { maxDurationSeconds: 600 },
        }];
        for (const stem of manifest.stems) {
          if (stem.state !== 'present') result.warnings.push({ code: 'STEM_UNCERTAIN', id: stem.id, state: stem.state, message: 'Audition this component before routing it. Energy alone cannot establish its content.' });
        }
        Object.assign(result.usage, { outputBytes: bytes });
        result.outputs.push(...['manifest.json', 'voice.wav', 'accompaniment.wav'].map((name) => ({ path: join(destination, name) })));
        result.measurements.push({ reconstructionResidualDbfs: manifest.reconstructionResidualDbfs, stems: manifest.stems });
        return;
      }
      const total = audioSampleAtFrame(video.frameCount, plan.frameRate);
      const scope: AudioScope = ('scope' in request ? request.scope : undefined) ?? { kind: 'mix' };
      const windows = planAudioSamples(plan);
      type RoutedClip = NonNullable<import('@opencut/media').VideoTimelineOptions['audioClips']>[number];
      const routeFor = (clip: RoutedClip) => clip.stemRoute;
      const clips = plan.audioClips.filter((clip) => scope.kind === 'mix' || (scope.kind === 'clip' ? clip.clipId === scope.id : scope.kind === 'stem' ? routeFor(clip)?.inputs.some((input) => input.id === scope.id) : clip.audioBus?.id === scope.id));
      if (scope.kind !== 'mix' && !clips.length) failure('INVALID_REQUEST', 'scope.id', 'Unknown audio entity.');
      const startSample = scope.startSample ?? 0;
      const endSample = scope.endSample ?? total;
      if (endSample > total || startSample >= endSample) failure('INVALID_REQUEST', 'scope.endSample', 'Range is outside the timeline.');
      result.scope = { ...scope, startSample, endSample };
      const mapping = clips.map((clip) => {
        const window = windows(clip);
        return { clipId: clip.clipId, assetId: clip.assetId, ...(routeFor(clip) && { stemRoute: routeFor(clip) }), ...window, retiming: clip.retiming ?? null, muted: clip.muted, volume: clip.volume, gainKeys: clip.gainKeys ?? [], fadeIn: clip.fadeIn ?? null, fadeOut: clip.fadeOut ?? null, effects: (clip.effects ?? []).map((effect) => ({ ...effect, enabled: effect.enabled ?? true })), bus: clip.audioBus ?? null, channelMode: clip.channelMode ?? 'source', role: clip.role ?? null };
      });
      result.mapping = mapping;
      const vocalMix = scope.kind === 'mix' ? (clips[0] as RoutedClip | undefined)?.vocalMix : undefined;
      if (vocalMix) {
        Object.assign(result, {
          routes: vocalMix.routes,
          headroomDb: vocalMix.headroomDb,
          compensationSamples: 0,
          sends: vocalMix.routes.flatMap(route => route.enabled && route.send ? [{ routeId: route.id, ...route.send }] : []),
        });
      }
      result.context = { sampleRateHz: 48000, startSample: 0, endSample: total, cropStartSample: startSample, cropEndSample: endSample };
      const activeStemIds = new Set(clips.flatMap((clip) => {
        const route = routeFor(clip);
        if (!route) return [];
        return route.inputs.filter((input) => scope.kind === 'stem' ? input.id === scope.id : route.mode === 'both' || route.mode === input.role).map((input) => input.id);
      }));
      const inScope = (stage: AudioResult['stages'][number]) => scope.kind === 'mix' || stage.type !== 'vocal-mix' && stage.type !== 'master' && clips.some((clip) =>
        stage.scope.kind === 'clip' ? clip.clipId === stage.scope.id : routeFor(clip)?.inputs.some((input) => input.id === stage.scope.id),
      );
      const effective = (stage: AudioResult['stages'][number]) => stage.enabled &&
        (stage.type !== 'pitch' && stage.type !== 'denoise' && stage.type !== 'echo-reduction' && stage.type !== 'dereverb' || stage.settings.strength > 0) &&
        (stage.type !== 'level' || stage.settings.maxGainDb > 0) &&
        (stage.type !== 'tone' || stage.settings.bands.some((band) => band.enabled && band.db !== 0)) &&
        (stage.scope.kind !== 'stem' || activeStemIds.has(stage.scope.id));
      const scopedStages = result.stages.filter(inScope);
      result.processingOrder = scopedStages.filter(effective).map((stage) => stage.id);
      result.bypassedStageIds = scopedStages.filter((stage) => !effective(stage)).map((stage) => stage.id);
      result.professionalMix = plan.professionalMix ?? null;
      result.delaySamples = 0;
      result.tailSamples = null;
      result.warnings.push({ code: 'UNVERIFIED_TAIL', message: 'The final mix is bounded by the project duration. Individual legacy tail lengths have not been measured.' });
      result.backends = await discoverAudioBackends(signal);
      const declipReports: DeclipReport[] = [];
      const declipBudget = { remainingBytes: limits.maxTempBytes, remainingRegions: Math.min(65536, Math.floor(limits.maxMemoryBytes / 8192)) };
      const reportClipping = (raw: DeclipReport[]) => {
        const reports = raw.map((item) => cropClipping(item, startSample, endSample));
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
        result.repairedSamples = reports.reduce((sum, report) => sum + report.repairedSamples, 0);
        result.unresolvedSamples = reports.reduce((sum, report) => sum + report.unresolvedSamples, 0);
        for (const report of reports) {
          const reasons = new Set(report.regions.map((region) => region.reason));
          for (const code of reasons) if (code) result.warnings.push({ code, stageId: report.stageId, clipId: report.clipId, stemId: report.stemId, message: 'Peak left unresolved. Inspect the reported intervals and compare against the source.' });
        }
      };
      if (pitch) {
        if ((scope.kind !== 'clip' && scope.kind !== 'stem') || clips.length !== 1 || !scope.id)
          failure('INVALID_REQUEST', 'scope', 'Choose one clip or verified voice stem for pitch analysis.');
        const clip = clips[0]!;
        const stemId = scope.kind === 'stem' ? scope.id : undefined;
        if (stemId && !routeFor(clip)?.inputs.some((input) => input.id === stemId && input.role === 'voice'))
          failure('INVALID_REQUEST', 'scope.id', 'Pitch analysis requires a voice stem.');
        const window = windows(clip);
        const from = Math.max(startSample, window.timelineStart);
        const to = Math.min(endSample, window.timelineEnd);
        if (from >= to) failure('INVALID_REQUEST', 'scope', 'The requested range misses the selected audio.');
        if (to - from > 48000 * 600) failure('DURATION_LIMIT', 'scope', 'Pitch analysis is limited to 600 seconds.');
        const { tuningHz, hopMs } = pitch;
        const metadata = plan.sourceMetadata.get(clip.path) ?? await probeMedia(clip.path, signal, { localMediaOnly: true });
        await verifyRoutes(video, [clip]);
        let analysis: ReturnType<typeof analyzePitch> | undefined;
        await detectClipDamage(clip, plan.frameRate, metadata, stemId, resolveDeclip({}),
          { signal, maxMemoryBytes: limits.maxMemoryBytes, declipBudget }, (pcm, origin) => {
            signal.throwIfAborted();
            if (from < origin || to > origin + pcm.length / 2)
              failure('PROCESSING_FAILED', 'scope', 'Incomplete isolated audio for pitch analysis.');
            analysis = analyzePitch(pcm.subarray((from - origin) * 2, (to - origin) * 2), from, tuningHz, hopMs, signal);
          });
        if (!analysis) failure('PROCESSING_FAILED', 'scope', 'Pitch analysis did not complete.');
        await verifyInputs();
        signal.throwIfAborted();
        result.processingOrder = [];
        result.cacheKey = identity({ operation, pitchVersion, revisionId: original, mapping, scope: result.scope, from, to, tuningHz, hopMs });
        result.measurements.push(analysis);
        Object.assign(result, { pitch: analysis, tuningHz: analysis.tuningHz, hopSamples: analysis.hopSamples, frames: analysis.frames, limitations: analysis.limitations });
        for (const code of analysis.warnings) result.warnings.push({ code, clipId: clip.clipId, stemId, message: code === 'POLYPHONIC_INPUT' ? 'Possible overlapping pitches. Use an isolated monophonic voice.' : 'Pitch tracking was uncertain. Inspect the affected frames.' });
        return;
      }
      if (enhance) {
        if ((scope.kind !== 'clip' && scope.kind !== 'stem') || clips.length !== 1 || !scope.id)
          failure('INVALID_REQUEST', 'scope', 'Choose one clip or verified stem for enhancement.');
        const clip = clips[0]!;
        const window = windows(clip);
        const from = Math.max(startSample, window.timelineStart);
        const to = Math.min(endSample, window.timelineEnd);
        if (from >= to) failure('INVALID_REQUEST', 'scope', 'The requested range misses the selected audio.');
        const metadata = plan.sourceMetadata.get(clip.path) ?? await probeMedia(clip.path, signal, { localMediaOnly: true });
        await verifyRoutes(video, [clip]);
        const strength = enhance.strength ?? 0.35;
        const settings = resolveDeclip({ sensitivity: 0.25 + strength * 0.5, maxRepairMs: 1 + strength * 2 });
        let analysis: ReturnType<typeof measureEnhancement> | undefined;
        const rooms: RoomReport[] = [];
        const damage = await detectClipDamage(clip, plan.frameRate, metadata, scope.kind === 'stem' ? scope.id : undefined, settings,
          { signal, maxMemoryBytes: limits.maxMemoryBytes, declipBudget }, (pcm, origin) => {
            const input = pcm.subarray((from - origin) * 2, (to - origin) * 2);
            analysis = measureEnhancement(input, from, signal);
            signal.throwIfAborted();
            rooms.push(inspectRoom(input, { type: 'echo-reduction' }, from, 'enhanceEcho', true, signal).report);
            signal.throwIfAborted();
            rooms.push(inspectRoom(input, { type: 'dereverb' }, from, 'enhanceDiffuse', true, signal).report);
          });
        if (!analysis) failure('PROCESSING_FAILED', 'scope', 'Enhancement analysis did not complete.');
        await verifyInputs();
        signal.throwIfAborted();
        result.cacheKey = identity({ operation, version: 'enhance-48k-v1', declipVersion, roomVersion, revisionId: original, mapping, request: enhance, backends: result.backends });
        result.measurements.push(analysis.summary, ...rooms);
        result.room = rooms;
        reportClipping([damage]);
        const metrics = analysis.summary;
        const route = routeFor(clip);
        const stem = scope.kind === 'stem' ? route?.inputs.find((input) => input.id === scope.id) : undefined;
        const target = { kind: scope.kind, id: scope.id };
        const count = window.timelineEnd - window.timelineStart;
        const silent = metrics.peakDbfs < -75;
        const active = metrics.activeBlocks >= 4 && metrics.integratedLufs !== null;
        const speech = stem ? stem.role === 'voice' : clip.role !== 'music' && (clip.role === 'dialogue' || (metrics.activeDetail < 0.45 && metrics.activeSpreadDb >= 3));
        const preset = plan.professionalMix && plan.professionalMix.enabled !== false && clip.role === 'dialogue';
        const effects = stem ? stem.effects : clip.effects ?? [];
        const existing = new Set<string>([...effects, ...(stem ? clip.effects ?? [] : []), ...(clip.audioBus?.effects ?? [])].map((effect) => effect.type));
        for (const stage of scopedStages) {
          if (stage.scope.kind === 'stem' && stage.scope.id !== target.id) continue;
          existing.add(stage.type === 'effect' ? stage.settings.type : stage.type);
        }
        const used = new Set<string>([...stages.map((stage) => stage.id), ...Object.keys(video.definition.assets ?? {})]);
        if (video.definition.id) used.add(video.definition.id);
        for (const track of video.definition.tracks) {
          if (track.id) used.add(track.id);
          if ('audioBus' in track && track.audioBus) {
            used.add(track.audioBus.id);
            for (const effect of track.audioBus.effects) if (effect.id) used.add(effect.id);
          }
          for (const item of track.clips) {
            if (item.id) used.add(item.id);
            if ('effects' in item) for (const effect of item.effects ?? []) if (effect.id) used.add(effect.id);
          }
        }
        type Stage = import('./audio-processing.js').AudioStage;
        type Choice = NonNullable<typeof enhance.allowedStages>[number];
        const additions: Stage[] = [];
        const skipped: { type: Choice; reason: string }[] = [];
        const steps: { stageId: string; type: Choice; reason: string; evidence: unknown; confidence: number; estimatedTimeMs: number; estimatedTempBytes: number; risks: string[]; settings: Stage['settings'] }[] = [];
        const requiredAssets: unknown[] = [];
        const allowed = (type: Choice) => !enhance.allowedStages || enhance.allowedStages.includes(type);
        const skip = (type: Choice, reason: string, code?: string) => {
          skipped.push({ type, reason });
          if (code) result.warnings.push({ code, type, message: reason });
        };
        const isolation = enhance.isolation;
        const pendingIsolation = Boolean(isolation && allowed('stems') && !route && !existing.has('stems') && strength && !silent);
        if (!isolation) skip('stems', 'Isolation was not requested.');
        else if (!allowed('stems') || !strength || silent) skip('stems', 'Isolation excluded by stage selection, zero strength or silence.');
        else if (route || existing.has('stems')) skip('stems', 'Keep the existing separator and its bypass state. Select a verified voice stem to enhance it.', 'DUPLICATE_PROCESSING');
        else {
          const backend = result.backends.find((item) => item.id === isolation.backend);
          const duration = metadata.audio?.durationSeconds ?? metadata.durationSeconds ?? 0;
          const ready = backend?.state === 'available' && backend.domain === isolation.domain && duration > 0 && duration <= 600;
          const reason = ready ? 'Authorize separate on the original clip, bind its verified manifest and analyze the voice stem before cleanup.' : duration <= 0 || duration > 600 ? 'Isolation needs a known source duration of at most 600 seconds.' : !backend ? 'The requested separator was not discovered.' : backend.domain !== isolation.domain ? 'The backend does not support this domain.' : backend.reason;
          requiredAssets.push({ ...isolation, operation: 'separate', scope: target, expectedRevisionId: original, requiresAuthorization: true, manifestRequired: true, available: ready, modelSha256: backend?.modelSha256 ?? null, reason, risks: ['Voice leakage or missing content. Audition both components before routing.'] });
          skip('stems', reason, ready ? 'ARTIFACT_RISK' : 'UNAVAILABLE');
        }
        const duplicate: Partial<Record<Choice, string[]>> = {
          denoise: ['noise-reduction'], tone: ['eq'], level: ['compressor', 'limiter'],
          'echo-reduction': ['delay'], dereverb: ['reverb'],
        };
        let scratchBytes = 0;
        const suggest = (type: Exclude<Choice, 'stems'>, applicable: boolean, values: Stage['settings'], reason: string, evidence: unknown, confidence: number, risk: string, absent: string) => {
          if (!allowed(type)) return skip(type, 'Excluded by allowedStages.');
          if (!strength || silent) return skip(type, silent ? 'Silent or below the analysis floor.' : 'Zero strength.');
          if (pendingIsolation || (route && !stem)) return skip(type, 'Analyze the isolated component before applying source-based corrections.');
          if (existing.has(type) || duplicate[type]?.some((name) => existing.has(name)) || (preset && type !== 'declip'))
            return skip(type, 'Respect existing processing, preset or authored bypass.', 'DUPLICATE_PROCESSING');
          if (!applicable) return skip(type, absent);
          if (type === 'denoise' && metadata.audio?.channels !== 1) return skip(type, 'DeepFilterNet requires verified mono input.', 'UNAVAILABLE');
          const backendId = type === 'denoise' ? 'deepfilternet' : type === 'echo-reduction' || type === 'dereverb' ? 'ffmpeg' : type;
          const backend = result.backends.find((item) => item.id === backendId);
          if (backend?.state !== 'available') return skip(type, backend?.reason ?? 'Backend missing.', 'UNAVAILABLE');
          if (effects.length + additions.length >= 12 || stages.length + additions.length >= 256) return skip(type, 'No remaining effect or stage slots.', 'UNAVAILABLE');
          const estimatedTempBytes = type === 'declip' ? 44 + count * 8 : type === 'denoise' ? 4184 + count * 8 + 4 * (Math.ceil(count / 480) * 480 + 4800) : 0;
          if (estimatedTempBytes + scratchBytes > limits.maxTempBytes || (type === 'denoise' && count * 32 + 67108864 > limits.maxMemoryBytes)) return skip(type, 'Estimated processing exceeds the requested resource limits.', 'UNAVAILABLE');
          const estimatedTimeMs = Math.ceil(100 + count / 48000 * (type === 'denoise' ? 1000 : type === 'tone' ? 10 : 100));
          const base = `enhance-${type}-${identity(target).slice(0, 12)}`;
          let id = base;
          for (let suffix = 2; used.has(id); suffix++) id = `${base}-${suffix}`;
          used.add(id);
          scratchBytes += estimatedTempBytes;
          const stage = audioRevisionSchema.shape.stages.element.parse({ id, type, scope: target, enabled: true, settings: values });
          additions.push(stage);
          steps.push({ stageId: id, type, settings: stage.settings, reason, evidence, confidence, estimatedTimeMs, estimatedTempBytes, risks: [risk] });
          result.warnings.push({ code: 'ARTIFACT_RISK', stageId: id, message: risk });
        };
        const detected = (result.clipping?.regions ?? []).filter((region) => region.state === 'detected');
        if (detected.length && effects.some((effect) => effect.enabled !== false && effect.type !== 'declip')) {
          existing.add('declip');
          result.warnings.push({ code: 'LOW_CONFIDENCE', type: 'declip', message: 'Existing effects may change the damaged peaks. Review their order before adding declipping.' });
        }
        suggest('declip', detected.length > 0, settings, 'Estimate damaged peaks before changing their shape.', { recoverableRegions: detected.length, unresolvedSamples: damage.unresolvedSamples }, detected.reduce((sum, region) => sum + region.confidence, 0) / Math.max(1, detected.length), 'Compare reconstructed peaks for overshoot and distortion.', 'No recoverable clipped peaks.');
        const echo = rooms[0]!, diffuse = rooms[1]!;
        suggest('echo-reduction', echo.confidence >= 0.45, { strength: Math.min(0.65, strength), minDelayMs: 30, maxDelayMs: 500 }, 'Reduce the dominant delayed copy before estimating the remaining room decay.', echo, echo.confidence, 'Check attacks and intentional repetitions for cancellation.', 'No stable delayed copy.');
        suggest('dereverb', diffuse.confidence >= 0.45, { strength: Math.min(0.5, strength * 0.85) }, 'Attenuate decaying energy after isolated attacks.', diffuse, diffuse.confidence, 'Check the ends of words and musical sustains for gating.', 'Insufficient evidence of diffuse decay.');
        const noisy = metrics.quietBlocks >= 3 && metrics.quietDbfs !== null && metrics.quietDbfs > -62 && metrics.quietSpreadDb < 5 && metrics.quietDetail > 0.08 && metrics.quietDetail > metrics.activeDetail * 1.5;
        suggest('denoise', active && speech && noisy, { backend: 'deepfilternet', model: 'builtin', strength: Math.min(0.6, strength) }, 'Steady broadband energy in pauses contrasts with speech-like active blocks.', metrics, clip.role === 'dialogue' ? 0.78 : 0.55, 'Compare consonants and natural pauses for lost detail or watery sound.', 'No reliable speech and steady broadband noise contrast.');
        suggest('tone', active && speech && metrics.lowFraction > 0.38, { bands: [{ type: 'eq', shape: 'low-shelf', frequency: 100, q: 0.7, db: -4 * strength }] }, 'Reduce strong low-frequency energy before measuring the working level.', { lowFraction: metrics.lowFraction }, 0.58, 'Check low voices for lost warmth.', 'No clear excess bass in speech-like material.');
        const keys = enhancementLevelKeys(analysis, strength);
        suggest('level', active && speech && metrics.activeSpreadDb >= 7 && keys.some((key) => Math.abs(key.db) >= 0.1), { targetLufs: -23, maxGainDb: Math.min(8, 12 * strength), automation: keys }, 'Smooth uneven active levels after cleanup using timeline gain keys.', { activeSpreadDb: metrics.activeSpreadDb, integratedLufs: metrics.integratedLufs, medianActiveLufs: metrics.medianActiveLufs }, 0.7, 'Compare quiet passages for pumping and raised background noise.', 'No sustained level imbalance with enough active audio.');
        const uncertain = !silent && (!active || (noisy && !speech) || damage.unresolvedSamples > 0 || echo.reason === 'AMBIGUOUS_REPEAT');
        if (uncertain) result.warnings.push({ code: 'LOW_CONFIDENCE', message: 'Ambiguous source, repeats or damaged peaks. Review the measured intervals and compare dry and processed audio.' });
        const replacement = [...stages];
        if (stem) {
          const provider = stages.findIndex((stage) => stage.type === 'stems' && stage.scope.id === clip.clipId && stage.enabled !== false);
          if (provider < 0) failure('STALE_INPUT', 'scope.id', 'Missing verified stem provider.');
          const downstream = stages.findIndex((stage, index) => index > provider && stage.scope.kind === 'clip' && stage.scope.id === clip.clipId && stage.type !== 'stems');
          const mixIndex = stages.findIndex(stage => stage.type === 'master' || stage.type === 'vocal-mix' && stage.enabled !== false);
          replacement.splice(Math.min(downstream < 0 ? stages.length : downstream, mixIndex < 0 ? stages.length : mixIndex), 0, ...additions);
        } else {
          const mixIndex = replacement.findIndex(stage => stage.type === 'master' || stage.type === 'vocal-mix' && stage.enabled !== false);
          replacement.splice(mixIndex < 0 ? replacement.length : mixIndex, 0, ...additions);
        }
        const proposal = { expectedRevisionId: original, stages: audioRevisionSchema.shape.stages.parse(replacement) };
        const decision = steps.length ? 'propose' : strength && !silent && (uncertain || pendingIsolation || result.warnings.some((warning) => typeof warning === 'object' && warning !== null && 'code' in warning && warning.code === 'UNAVAILABLE')) ? 'abstain' : 'unchanged';
        Object.assign(result, { decision, proposal, steps, skipped, requiredAssets, proposedOrder: replacement.filter((item) => item.enabled !== false).map((item) => item.id) });
        return;
      }
      if (clipping) {
        if ((scope.kind !== 'clip' && scope.kind !== 'stem') || clips.length !== 1) failure('INVALID_REQUEST', 'scope', 'Select one original clip or verified stem for clipping inspection.');
        const clip = clips[0]!;
        const settings = resolveDeclip(clipping.settings ?? {});
        const metadata = plan.sourceMetadata.get(clip.path) ?? await probeMedia(clip.path, signal, { localMediaOnly: true });
        await verifyRoutes(video, [clip]);
        const report = await detectClipDamage(clip, plan.frameRate, metadata, scope.kind === 'stem' ? scope.id : undefined, settings, { signal, maxMemoryBytes: limits.maxMemoryBytes, declipBudget });
        await verifyInputs();
        signal.throwIfAborted();
        result.processingOrder = [];
        result.cacheKey = identity({ operation, declipVersion, revisionId: original, mapping, scope: result.scope, settings });
        reportClipping([report]);
        return;
      }
      const neuralStages = scopedStages.filter((stage) => stage.type === 'denoise');
      const plannedDenoise: DenoiseReport[] = [];
      for (const stage of neuralStages) {
        if (stage.type !== 'denoise') continue;
        const owner = clips.find((clip) => stage.scope.kind === 'clip' ? clip.clipId === stage.scope.id : routeFor(clip)?.inputs.some((input) => input.id === stage.scope.id));
        const window = owner && windows(owner);
        const count = window ? window.timelineEnd - window.timelineStart : 0;
        const engine = result.backends.find((item) => item.id === 'deepfilternet');
        const model = stage.settings.model === 'builtin' ? engine : result.backends.find((item) => item.id === 'deepfilternet-local');
        const providerBypassed = stage.scope.kind === 'stem' && stages.some((item) => item.type === 'stems' && item.scope.id === owner?.clipId && render?.bypassStageIds?.includes(item.id));
        const reason = !stage.enabled || !stage.settings.strength || render?.audition === 'dry' || render?.bypassStageIds?.includes(stage.id) ? 'BYPASSED' : !effective(stage) || providerBypassed || owner?.muted || owner?.volume === 0 ? 'INACTIVE_ROUTE' : 'PLANNED';
        if (reason === 'PLANNED') {
          const rejectStage = (code: string, message: string): never => {
            throw Object.assign(new Error(`${code}: ${message}`), { stageId: stage.id });
          };
          const channels = owner && plan.sourceMetadata.get(owner.path)?.audio?.channels;
          if (channels !== undefined && channels !== 1) rejectStage('UNSUPPORTED_LAYOUT', 'DeepFilterNet requires a mono source.');
          if (stage.settings.model === 'local') {
            if (!model?.modelSha256) rejectStage('MODEL_MISSING', 'Configure an absolute readable OPENCUT_DEEPFILTER_MODEL.');
            if (model?.state === 'incompatible') rejectStage('MODEL_INCOMPATIBLE', model.reason);
          }
          if (engine?.state !== 'available' || !engine.sha256) rejectStage('UNAVAILABLE', engine?.reason ?? 'DeepFilterNet is unavailable.');
          if (count > 28800000) rejectStage('DURATION_LIMIT', 'Denoise supports up to 600 seconds per clip.');
          if (render && count * 32 + 67108864 > limits.maxMemoryBytes) rejectStage('BUDGET', 'Denoise exceeds the PCM memory budget.');
        }
        plannedDenoise.push({ stageId: stage.id, backend: 'deepfilternet', version: engine?.version ?? null, executableSha256: engine?.sha256 ?? null, modelId: stage.settings.model, modelSha256: model?.modelSha256 ?? null, strength: stage.settings.strength, inputSamples: count, outputSamples: count, delaySamples: 0, compensatedSamples: 0, channels: owner ? plan.sourceMetadata.get(owner.path)?.audio?.channels ?? 0 : 0, applied: false, reason });
      }
      if (plannedDenoise.length) {
        result.denoise = plannedDenoise;
        result.measurements.push(...plannedDenoise);
      }
      result.cacheKey = identity({ version: 1, ...(scopedStages.some((stage) => stage.type === 'pitch') && { pitchVersion }), ...(scopedStages.some((stage) => stage.type === 'level' || stage.type === 'tone') && { enhancementVersion: 'eq-k-weighted-level-48k-v1' }), ...(scopedStages.some((stage) => stage.type === 'declip') && { declipVersion }), ...(plannedDenoise.length && { denoiseVersion: 'df-0.5.6-mono-48k-v1', plannedDenoise }), revisionId: original, scope: result.scope, context: result.context, mapping, stages: result.stages, backends: result.backends, ...((room || render || stages.some((stage) => stage.type !== 'effect')) && { roomVersion, room, render }) });
      const authoredMaster = scopedStages.find(stage => stage.type === 'master' && stage.enabled);
      const inspectMix = Boolean(master) || operation === 'inspect' && Boolean(vocalMix || authoredMaster);
      if (room || render || inspectMix) {
        const professional = plan.professionalMix?.enabled === false ? undefined : plan.professionalMix;
        if (professional && master && professional.delivery !== undefined) failure('DUPLICATE_MASTER', 'professionalMix.delivery', 'Remove explicit professional mix delivery before proposing a master.');
        if (professional && (room || scope.kind !== 'mix')) failure('UNSUPPORTED', 'professionalMix', 'Professional processing requires a full mix operation.');
        if (plan.musicComparison?.matchLoudness) failure('UNSUPPORTED', 'musicComparison', 'Room PCM operations require an explicitly resolved music gain.');
        const requestedBypass = new Set(render?.bypassStageIds ?? []);
        for (const id of requestedBypass) if (!stages.some((stage) => stage.id === id)) failure('INVALID_REQUEST', 'bypassStageIds', `Unknown stage '${id}'.`);
        // A solo stem needs its verified source even when auditioning the unprocessed part.
        const bypass = new Set(result.stages.filter((stage) =>
          requestedBypass.has(stage.id) || !effective(stage) ||
          (render?.audition === 'dry' && !(scope.kind === 'stem' && stage.type === 'stems')),
        ).map((stage) => stage.id));
        const delivery = scope.kind !== 'mix' || room ? undefined : master ? effectiveMaster(master.settings) : authoredMaster?.type === 'master' && !bypass.has(authoredMaster.id) ? effectiveMaster(authoredMaster.settings) : undefined;
        if (professional && !delivery) failure('UNSUPPORTED', 'professionalMix', 'Professional PCM operations require an active delivery master.');
        const selected = clips.map((source) => {
          const clip: RoutedClip = { ...source };
          delete clip.deliveryMaster;
          if (delivery && scope.kind === 'mix') clip.deliveryMaster = delivery;
          if (clip.vocalMix && (scope.kind !== 'mix' || bypass.has(clip.vocalMix.stageId))) delete clip.vocalMix;
          const route = clip.stemRoute;
          if (route) {
            const provider = stages.find((stage) => stage.type === 'stems' && stage.enabled !== false && stage.scope.id === source.clipId);
            if (!provider) failure('STALE_INPUT', 'stages', 'Stem route has no matching provider.');
            if (bypass.has(provider.id)) {
              if (scope.kind === 'stem') failure('INVALID_REQUEST', 'scope', 'A bypassed separator has no solo stem. Use clip scope for the original.');
              if (clip.vocalMix?.routes.some(item => item.enabled && item.inputs.some(input => input.clipId === clip.clipId && input.stemId !== undefined)))
                failure('INVALID_REQUEST', 'bypassStageIds', 'Bypass the dependent vocal mix when bypassing its stem provider.');
              delete clip.stemRoute;
            } else {
              const solo = scope.kind === 'stem' ? route.inputs.find((input) => input.id === scope.id) : undefined;
              clip.stemRoute = { ...route, mode: solo?.role ?? route.mode, inputs: route.inputs.map((input) => ({ ...input, ...(solo && render?.audition === 'dry' && { gainDb: 0 }), effects: input.effects.filter((effect) => !effect.id || !bypass.has(effect.id)) })) };
            }
          }
          const additions = stages.filter((stage) => stage.type !== 'stems' && stage.scope.kind === 'clip' && stage.scope.id === clip.clipId && stage.enabled !== false);
          if (!additions.length || !clip.effects) return clip;
          const originalCount = clip.effects.length - additions.length;
          if (originalCount < 0) failure('STALE_INPUT', 'stages', 'Compiled stage chain is incomplete.');
          const effects = clip.effects.filter((effect, index) => {
            if (index < originalCount) return true;
            const stage = additions[index - originalCount]!;
            if (effect.id !== stage.id) failure('STALE_INPUT', 'stages', 'Compiled stage order differs from the definition.');
            return !bypass.has(stage.id);
          });
          return { ...clip, effects };
        });
        const sampleCount = endSample - startSample;
        if (total > 48000 * 600 || sampleCount * 32 + 8388608 > limits.maxMemoryBytes) failure('BUDGET', 'limits.maxMemoryBytes', 'Room operation exceeds the 600-second or PCM memory budget.');
        if (render && sampleCount * 8 + 56 > limits.maxTempBytes) failure('BUDGET', 'limits.maxTempBytes', 'WAV exceeds temporary storage budget.');
        const reports: RoomReport[] = [];
        const readSource = async ({ path }: { path: string }) => {
          const metadata = plan.sourceMetadata.get(path) ?? await probeMedia(path, signal);
          if (metadata.audio && metadata.audio.channels !== 1 && metadata.audio.channels !== 2) failure('UNSUPPORTED_LAYOUT', 'scope', 'Room processing supports mono and stereo sources.');
          return metadata;
        };
        for (const clip of selected) await readSource(clip);
        const appliedEnhancementIds = new Set<string>();
        const denoiseReports: DenoiseReport[] = [];
        const pitchReports: import('@opencut/media').PitchReport[] = [];
        const vocalMixReports: Record<string, unknown>[] = [];
        let neuralScratch: string | undefined;
        const scratch = async () => {
          if (!master && !inspectMix && (!render || !options.output)) failure('UNSUPPORTED', 'operation', 'Use audio render for neural processing with a private output directory.');
          signal.throwIfAborted();
          const parent = master || inspectMix ? tmpdir() : dirname(resolve(options.output!));
          return neuralScratch ??= await mkdtemp(join(parent, '.opencut-audio-'));
        };
        if ((delivery || professional) && total * 48 + 8388608 > limits.maxMemoryBytes) failure('BUDGET', 'limits.maxMemoryBytes', 'Full master exceeds the PCM memory budget.');
        if (render && (delivery || professional || selected.some(clip => clip.vocalMix) || plannedDenoise.some((report) => report.reason === 'PLANNED') || scopedStages.some((stage) => (stage.type === 'declip' || stage.type === 'pitch') && !bypass.has(stage.id)))) {
          const outputBytes = sampleCount * 8 + 56;
          accountRenderBytes(outputBytes);
          declipBudget.remainingBytes -= outputBytes;
        }
        let pcm: Float32Array;
        try {
          const control = { signal, scratch, denoiseReports, declipReports, declipBudget, vocalMixReports, maxMemoryBytes: limits.maxMemoryBytes, ...(render || inspectMix ? { reports, appliedEnhancementIds, pitchReports } : {}) };
          const graph = { frameRate: plan.frameRate, audioClips: selected, signal };
          const professionalInput = professional && delivery
            ? await renderProfessionalPremaster(graph, professional, await scratch(), readSource, total, control, master?.audioRate ?? 48000, master?.audioChannels ?? 2)
            : undefined;
          if (professionalInput) {
            for (const message of professionalInput.warnings) result.warnings.push({ code: 'PROFESSIONAL_MIX', message });
            // The professional graph already rendered the complete wet mix. Only a
            // requested WAV needs an in-memory copy of the verified output below.
            pcm = new Float32Array(0);
          } else {
            pcm = await renderRoomScope(graph, readSource, total, delivery ? 0 : startSample, delivery ? total : endSample, control);
          }
          const activeMix = selected.find(clip => clip.vocalMix?.routes.some(route => route.enabled))?.vocalMix;
          if (activeMix && vocalMixReports.length !== 1) failure('PROCESSING_FAILED', 'vocalMix', 'Expected exactly one measured vocal mix.');
          const measured = vocalMixReports[0];
          if (measured && activeMix) {
            result.vocalMix = measured;
            for (const field of ['routes', 'processingOrder', 'sends', 'activity', 'duckingCurve', 'headroomDb', 'appliedTrimDb', 'beforeTrimDbtp', 'truePeakDbtp', 'stereoCorrelation', 'monoLossDb', 'tailSamples', 'compensationSamples', 'samplePeakDbfs', 'peakMethod', 'tailMethod']) {
              if (field in measured) result[field] = measured[field];
            }
            if (typeof measured.tailSamples === 'number') result.warnings = result.warnings.filter(item => !(item && typeof item === 'object' && 'code' in item && item.code === 'UNVERIFIED_TAIL'));
            if (Array.isArray(measured.warnings)) for (const warning of measured.warnings) {
              result.warnings.push(typeof warning === 'string' ? { code: warning, stageId: activeMix.stageId } : warning);
            }
          } else if (vocalMix) {
            result.routes = [];
            result.sends = [];
            result.appliedTrimDb = 0;
            result.vocalMix = { stageId: vocalMix.stageId, applied: false, reason: 'BYPASSED' };
          }
          if (delivery) {
            const rendered = await renderDeliveryMaster(professionalInput?.path ?? pcm, await scratch(), delivery, {
              audioSampleRate: master?.audioRate ?? 48000, audioChannels: master?.audioChannels ?? 2,
              audioBitrateKbps: master?.audioBitrateKbps ?? 192, signal,
            }, total);
            const report = rendered.report;
            result.master = report;
            Object.assign(result, report, { warnings: result.warnings });
            result.cacheKey = identity({ graph: result.cacheKey, delivery, format: [report.audioRate, report.audioChannels, report.audioBitrateKbps], processor: report.processor, resolved: report.resolved });
            if (report.outcome !== 'met') {
              const code = report.outcome === 'unmeasurable' ? 'UNMEASURABLE' : 'INFEASIBLE_TARGET';
              result.warnings.push({ code, compromises: report.compromises });
              if (render) failure(code, 'master', 'Master failed delivery verification. Inspect the measurements before revising the target.');
            }
            if (master) {
              const existing = stages.find(stage => stage.type === 'master');
              const id = existing?.id ?? `master-${original.slice(0, 12)}`;
              const next = [...stages.filter(stage => stage.type !== 'master'), {
                id, type: 'master', enabled: true, scope: { kind: 'mix' }, settings: { ...delivery, resolved: report.resolved },
              }];
              result.proposal = audioRevisionSchema.parse({ version: 1, expectedRevisionId: original, stages: next });
              result.proposedOrder = next.filter(stage => stage.enabled !== false).map(stage => stage.id);
            }
            if (render) {
              const bytes = await readFile(rendered.pcmPath, { signal });
              if (bytes.byteLength !== total * 8) failure('PROCESSING_FAILED', 'master', 'Incomplete master PCM.');
              pcm = new Float32Array(bytes.buffer, bytes.byteOffset, total * 2).subarray(startSample * 2, endSample * 2);
            }
          }
        } finally {
          if (neuralScratch) await rm(neuralScratch, { recursive: true, force: true });
        }
        if ((render || inspectMix || master) && (declipReports.length || scopedStages.some((stage) => stage.type === 'declip'))) reportClipping(declipReports);
        for (const actual of denoiseReports) {
          const expected = plannedDenoise.find((item) => item.stageId === actual.stageId);
          if (expected && (actual.modelSha256 !== expected.modelSha256 || actual.executableSha256 !== expected.executableSha256)) failure('STALE_INPUT', 'stages', 'DeepFilterNet identity changed after discovery.');
        }
        if (plannedDenoise.length || denoiseReports.length) {
          result.denoise = plannedDenoise.map((item) => denoiseReports.find((actual) => actual.stageId === item.stageId) ?? { ...item, reason: item.reason === 'PLANNED' ? 'INACTIVE_ROUTE' : item.reason ?? 'BYPASSED' });
          result.denoise.push(...denoiseReports.filter((actual) => !plannedDenoise.some((item) => item.stageId === actual.stageId)));
        }
        if (room) {
          reports.push(inspectRoom(pcm, { type: 'echo-reduction', ...room.echo }, startSample, 'analysisEcho', true, signal).report);
          reports.push(inspectRoom(pcm, { type: 'dereverb', ...room.dereverb }, startSample, 'analysisDiffuse', true, signal).report);
        }
        if (pitchReports.length) {
          result.pitchReports = pitchReports;
          for (const report of pitchReports) for (const code of report.warnings) {
            result.warnings.push({ code, stageId: report.stageId, clipId: report.clipId, stemId: report.stemId });
          }
        }
        result.measurements = [...reports, ...(result.denoise ?? []), ...(result.declip ?? []), ...pitchReports, ...vocalMixReports, ...(result.master ? [result.master] : [])];
        result.room = reports;
        for (const report of reports) if (report.confidence < 0.45 && report.reason !== 'BYPASSED') result.warnings.push({ code: 'LOW_CONFIDENCE', kind: report.kind, stageId: report.stageId, reason: report.reason, startSample: report.startSample, endSample: report.endSample });
        if (render) {
          const destination = resolve(options.output!);
          const data = floatWave(pcm);
          const sha256 = createHash('sha256').update(data).digest('hex');
          const relevant = stages.filter((stage) => stage.type === 'master' || stage.type === 'vocal-mix' ? scope.kind === 'mix' : clips.some((clip) => stage.scope.kind === 'clip' ? clip.clipId === stage.scope.id : routeFor(clip)?.inputs.some((input) => input.id === stage.scope.id)));
          const appliedStageIds = relevant.filter((stage) => {
            if (bypass.has(stage.id) || render.audition === 'dry') return false;
            if (stage.scope.kind === 'clip' && !selected.some((clip) => clip.clipId === stage.scope.id && !clip.muted && clip.volume > 0)) return false;
            if (stage.type === 'master') return Boolean(delivery && result.master);
            if (stage.type === 'vocal-mix') return vocalMixReports.length === 1 && selected.some(clip => clip.vocalMix?.stageId === stage.id);
            if (stage.type === 'pitch') return pitchReports.some((report) => report.stageId === stage.id && report.frames.some((frame) => frame.appliedShiftCents !== 0));
            if (stage.type === 'tone' || stage.type === 'level') return appliedEnhancementIds.has(stage.id);
            if (stage.type === 'echo-reduction' || stage.type === 'dereverb') return reports.some((report) => report.stageId === stage.id && report.applied);
            if (stage.type === 'declip') return result.declip?.some((report) => report.stageId === stage.id && report.repairedSamples > 0) ?? false;
            if (stage.type === 'denoise') return denoiseReports.some((report) => report.stageId === stage.id && report.applied);
            if (stage.scope.kind === 'stem') {
              const stemId = stage.scope.id;
              return selected.some(({ stemRoute, muted, volume }) =>
                !muted && volume > 0 && stemRoute?.inputs.some((input) =>
                  input.id === stemId && (stemRoute.mode === 'both' || stemRoute.mode === input.role),
                ),
              );
            }
            return stage.type === 'stems' || stage.type === 'effect';
          }).map((stage) => stage.id);
          const bypassedStageIds = relevant.filter((stage) => !appliedStageIds.includes(stage.id)).map((stage) => stage.id);
          const scratch = await mkdtemp(join(dirname(destination), '.opencut-room-'));
          try {
            const staged = join(scratch, 'audio.wav');
            await writeFile(staged, data, { flag: 'wx', signal });
            await verifyInputs();
            signal.throwIfAborted();
            await link(staged, destination);
          } finally { await rm(scratch, { recursive: true, force: true }); }
          const output = { path: destination, sha256, sampleRateHz: 48000, channels: 2, sampleCount, revisionId: original, appliedStageIds, bypassedStageIds };
          result.outputs.push(output);
          Object.assign(result, output, { processingOrder: appliedStageIds });
          return;
        }
      }
      await verifyInputs();
      signal.throwIfAborted();
    });
    result.status = 'complete';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const nativeCode = (error as NodeJS.ErrnoException | undefined)?.code;
    if (signal.aborted) {
      result.status = 'incomplete';
      result.diagnostics.push({ code: timer.signal.aborted ? 'BUDGET' : 'CANCELLED', path: timer.signal.aborted ? 'limits.maxTimeMs' : 'signal', message: timer.signal.aborted ? 'Time budget exhausted.' : 'Operation cancelled.' });
    } else if (error instanceof z.ZodError) {
      result.diagnostics = error.issues.map((issue) => ({ code: /^(DUPLICATE_MASTER|DUPLICATE_ID|DUPLICATE_TIME|OVERLAP|INVALID_ANCHOR|TARGET_CONFLICT|UNKNOWN_ID|DUPLICATE_ROUTE|INVALID_AUTOMATION|ROUTE_CYCLE):/.exec(issue.message)?.[1] ?? (issue.path.at(-1) === 'anchor' ? 'INVALID_ANCHOR' : issue.path.includes('routes') && issue.path.includes('automation') ? 'INVALID_AUTOMATION' : 'INVALID_REQUEST'), path: issue.path.join('.'), message: issue.message }));
    } else if (error instanceof AudioFailure) result.diagnostics.push({ code: error.code, path: error.field, message });
    else {
      const stemCode = /\b(DUPLICATE_MASTER|INFEASIBLE_TARGET|UNMEASURABLE|MODEL_MISSING|MODEL_INVALID|MODEL_INCOMPATIBLE|INFERENCE_FAILED|UNSUPPORTED_LAYOUT|STALE_INPUT|MISSING_ASSET|UNAVAILABLE|DUPLICATE_ROUTE|INVALID_AUTOMATION|ROUTE_CYCLE|UNKNOWN_ID|DURATION_LIMIT|BUDGET|UNSUPPORTED_DOMAIN|UNSUPPORTED|COLLISION|INVALID_REQUEST):/.exec(message)?.[1];
      const code = stemCode ?? (/UNSUPPORTED_LAYOUT/.test(message) ? 'UNSUPPORTED_LAYOUT' : nativeCode === 'ENOENT' ? 'MISSING_ASSET' : nativeCode === 'EEXIST' ? 'COLLISION' : nativeCode === 'SCRATCH_BUDGET_EXCEEDED' || /memory budget/i.test(message) ? 'BUDGET' : /source changed/i.test(message) ? 'STALE_INPUT' : error instanceof Error && error.name === 'VideoDefinitionError' ? 'INVALID_REQUEST' : 'PROCESSING_FAILED');
      const stageId = (error as { stageId?: unknown } | undefined)?.stageId;
      result.diagnostics.push({ code, path: typeof stageId === 'string' ? 'audioProcessing.stages' : code === 'COLLISION' ? 'output' : 'definition', message, ...(typeof stageId === 'string' && { stageId }) });
    }
    delete result.cacheKey;
  } finally {
    if (timeout) clearTimeout(timeout);
    result.usage.elapsedMs = Math.ceil(performance.now() - started);
  }
  return result;
}
