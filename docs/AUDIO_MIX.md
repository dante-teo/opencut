# Professional Dialogue Mix

## Versioned local audio operations

Run `opencut audio capabilities --json` without a project. Run `opencut audio inspect lesson.video.ts --json` to inspect the compiled timeline. The SDK exposes the same operations through `await runAudioOperation('inspect', { definition: 'lesson.video.ts' })` from `@opencut/sdk`.

The foundation supports `capabilities`, `inspect` and `revise`. Discovery reads executable versions, hashes local files, queries the FFmpeg filter list and reads installed Python package metadata. It does not install software, download checkpoints or load checkpoint code. It can take time proportional to the size of local binaries and checkpoints. A null license means the license has not been established. An available executable does not establish model quality or domain support.

| Resource | Discovery evidence | Limits |
| --- | --- | --- |
| FFmpeg and FFprobe | Executable digest and version, FFmpeg audio filter inventory | Local executables only |
| DeepFilterNet | Absolute `OPENCUT_DEEPFILTER`, embedded executable digest and optional `OPENCUT_DEEPFILTER_MODEL` digest | Existing adapter uses 48 kHz signed 16-bit WAV. Stereo and inference require qualification. |
| HTDemucs | `OPENCUT_AUDIO_PYTHON` package metadata and cached checkpoint under `TORCH_HOME` | 600 seconds. Domain and inference remain unverified. |
| Bandit v2 | ELUATE metadata and pinned multilingual checkpoint digest | 600 seconds. Model license CC-BY-SA-4.0. |

`available` means the reported probe succeeded. `unavailable` means a resource was missing or inaccessible. `incompatible` means the observed identity or version failed a check. `unverified` means more evidence is needed. The `denoise` stage uses the local DeepFilterNet speech model.

### Denoise speech

Inspect `opencut audio capabilities --json` for `deepfilternet` and `deepfilternet-local`. The embedded model is identified by the SHA-256 of the DeepFilterNet 0.5.6 executable at `OPENCUT_DEEPFILTER`. The authorized Python runtime at `OPENCUT_AUDIO_PYTHON` sets a hard output file limit before starting the executable. All paths must be absolute. Selecting `local` explicitly requires a compatible DeepFilterNet model at `OPENCUT_DEEPFILTER_MODEL`. Discovery hashes the file. Only inference can establish whether an unverified model works. Builtin processing ignores that setting. Neither path downloads a model or substitutes a conventional filter.

Add this entry to `audioProcessing.stages` or the full replacement list in `audio revise`.

```ts
{ id: 'speech-clean', type: 'denoise', scope: { kind: 'clip', id: 'voice-take' },
  settings: { backend: 'deepfilternet', model: 'builtin', strength: 0.35 } }
```

For a separated voice, use `scope: { kind: 'stem', id: voiceId }` after the provider and before clip processing. Select the voice ID from the manifest. Only mono sources with identical channels after timeline mapping are supported. Stereo inference remains unqualified. Strength is the fraction of aligned wet signal from 0 to 1. The default is 0.35 with the built-in model. Zero or `enabled: false` leaves the stage dry without inference. Avoid combining this with professional dialogue AI enhancement. Approved master reuse cannot verify external model identity.

Run `opencut audio inspect lesson.video.ts --json` to see planned settings and identities. Run `opencut audio render lesson.video.ts --request '{"version":1}' --output clean.wav --json` and repeat with `{"version":1,"bypassStageIds":["speech-clean"]}` and a different WAV name. SDK callers use `runAudioOperation('render', { definition, request, output })`. Inspect `denoise` for application state, model and executable digests, channel count and sample counts. Inspection reports planned lengths and zero compensation before inference. Rendering processes the full clip before range cropping. Each pass uses CPU inference, a padded mono 48 kHz signed 16-bit WAV, a bounded wet WAV and an aligned stereo float intermediate. Allow roughly 12 bytes of scratch per sample plus headers, padding and the final output. The maximum is 600 seconds subject to memory, disk and time limits. DeepFilterNet `-D` compensates delay before blending. The report records the number of frames removed from the padded input and zero additional timeline delay.

`MODEL_MISSING`, `MODEL_INVALID` and `MODEL_INCOMPATIBLE` identify model problems. Check the configured path, model format and digest. `UNSUPPORTED_LAYOUT` requires a mono input. `UNAVAILABLE` indicates missing runtime support. `INFERENCE_FAILED` includes invalid or incomplete inference output. Strong suppression may soften consonants or introduce musical noise. Compare pauses, attacks and fricatives against the dry take before deciding on strength. Read-only room analysis cannot allocate neural render scratch. Use a separate render for that combination.

For synthetic qualification, retain separate clean speech-like and noise tracks. Include voiced harmonics with changing pitch, short high-frequency fricatives, isolated attacks, noise-only pauses and digital silence. Render the same mixture at strengths 0, 0.35 and 1 and with the stage disabled. Compare aligned pause RMS in dBFS, voiced energy relative to the clean track, fricative band energy from 4 to 10 kHz, attack lag in samples and silence peak. Check that intermediate strength follows the aligned linear blend and that both bypass paths preserve dry PCM. Repeat with missing, corrupt and incompatible local models, cancellation and changed model identities. Compare decoded preview and export over matching ranges at clip boundaries and report codec differences separately. These checks do not establish listening quality.

### Separate a recording and remix its stems

Use `opencut audio separate lesson.video.ts --request '{"version":1,"scope":{"kind":"clip","id":"voice-take"},"domain":"speech","backend":"bandit-v2","authorizeDerived":true,"limits":{"maxMemoryBytes":8589934592}}' --output take-stems --json`. The SDK equivalent is `runAudioOperation('separate', { definition: 'lesson.video.ts', request, output: 'take-stems' })`. Include `expectedRevisionId` from inspection to pin a revision. Choose an unused directory name under an existing parent. Separation reads the entire original audio stream, including material outside the edit. The limit is 600 seconds of mono or stereo. CPU inference and checkpoint verification can be expensive. The example allows 8 GiB. Check the reported limits and local resources first.

Use `speech` with `bandit-v2` for dialogue and `singing` with `htdemucs` for musical vocals. These are intended domains. Checkpoint availability alone cannot establish isolation quality. A mismatched pair returns `UNSUPPORTED_DOMAIN`. A missing or incompatible model stops processing. No download or fallback is attempted. The existing `separate-dialogue` command remains independent.

On complete success, keep `manifest.json`, `voice.wav` and `accompaniment.wav` together. The float WAVs follow the decoded source sample rate, length and channel count. Supported rates in Hz are 8000, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200 and 96000. Other rates are rejected to bound resampling memory. Decoding preserves timestamp gaps relative to the first audio sample. The timeline applies the original audio offset relative to picture once. Copy the returned `manifestId` into a stage like this one, using the manifest path relative to the definition.

```ts
{ id: 'parts', type: 'stems', scope: { kind: 'clip', id: 'voice-take' },
  settings: { manifest: 'take-stems/manifest.json', manifestId: result.manifestId,
    mode: 'both', voiceGainDb: 0, accompanimentGainDb: -3 } }
```

Put this stage first for the clip in `audioProcessing.stages` or the complete `revise` list. The stage replaces the original route once. Overlapping duplicate routes can return `DUPLICATE_ROUTE`. Mode defaults to `both` and also accepts `voice` or `accompaniment`. Each gain defaults to 0 dB and accepts −96 through +24 dB. Positive gains can overload the mix. Put `effect` stages scoped to `{ kind: 'stem', id: result.stems[0].id }` after the provider and before clip processing. Inspect `mapping` for bound IDs and settings. For solo playback use `audio render` with that stem scope and a fresh WAV path. For a comparison with the original use clip scope and `bypassStageIds: ['parts']`. Keep the original definition and sources. Changes to the manifest or WAVs invalidate the binding.

The voice WAV contains the model estimate. Accompaniment contains the original minus that estimate, including any remaining speech, effects or noise. Alignment searches up to 256 source samples in either direction and shifts both channels together only with strong evidence. A null delay leaves the native alignment intact. Reconstruction residual measures summation error in dBFS, with null for exact zero. Leakage estimates describe shared linear energy and can include intentional correlation. Zero or undefined projection yields null. Confidence and presence describe output energy and cannot identify the content reliably. Loss is unknown without independent references.

For synthetic qualification, retain clean voice and backing tracks separately. Compare each solo against both clean tracks on the original sample grid. Measure missing target energy and unwanted component energy by fitting both independent references to each output, then check remaining error, channel polarity, lag and the unity sum separately. Include silence, each component alone, overlap, different stereo placement, splits, bypass, stale files, cancellation and decoded preview/export comparisons. A small summation error alone cannot establish separation quality.

### Detect and repair clipped peaks

Run `opencut audio clipping lesson.video.ts --request '{"version":1,"scope":{"kind":"clip","id":"voice-take"},"settings":{"sensitivity":0.5,"maxRepairMs":2}}' --json` for read-only detection. SDK callers use `runAudioOperation('clipping', { definition: 'lesson.video.ts', request })`. Clip inspection reads the original audio before effects. To inspect a separated part, use `kind: 'stem'` with its verified manifest stem ID.

Add this stage to `audioProcessing.stages` or the full list for `audio revise`.

```ts
{ id: 'repair-peaks', type: 'declip', scope: { kind: 'clip', id: 'voice-take' },
  settings: { sensitivity: 0.5, maxRepairMs: 2 } }
```

Place a stem repair after its provider and before clip processing. Both stem roles are supported. Render with `opencut audio render lesson.video.ts --request '{"version":1}' --output repaired.wav --json`. Compare with a fresh output path and `{"version":1,"bypassStageIds":["repair-peaks"]}`. Set `enabled: false` to keep the stage disabled in the definition. Render measurements describe the signal entering the stage, which can differ from dry inspection after upstream processing.

Sensitivity ranges from 0 to 1 and defaults to 0.5. Higher values admit more suspected damage. `maxRepairMs` ranges from 0.1 to 10 milliseconds and defaults to 2. Omit `thresholdDbfs` for automatic positive and negative peak estimation per channel or supply a magnitude in dBFS from −24 to 0. Invalid controls return `INVALID_REQUEST`. Channel indices start at zero. Timeline and source intervals include the first sample and exclude the end, on a 48000 Hz clock. Counts sum across channels. Confidence describes waveform evidence, with no guarantee of recovering the original peak.

The predictor uses intact samples on both sides of short damaged runs. `LONG_DAMAGE`, `INSUFFICIENT_CONTEXT` and `AMBIGUOUS_CLIP` identify spans left unchanged. Flat-topped instruments, resampling and lossy encoding can obscure clipping. Reconstructed peaks can exceed full scale. The stage adds no gain change, limiter, delay or tail. Check headroom separately because downstream mixing and delivery can limit peaks. Normal-speed mono and stereo clips up to 600 seconds are supported subject to resource limits. Each active pass decodes full clip context before cropping and a repaired intermediate costs about eight bytes per timeline sample plus its WAV header.

For synthetic qualification, retain a clean float waveform and independently clamp positive and negative peaks at known levels. Include isolated and consecutive damaged samples, long runs, cuts through peaks, a clean square wave and stereo with one untouched channel. Compare squared error inside known recoverable spans and harmonic distortion over whole cycles against the clean reference. Check unchanged samples outside repairs, channel order, sample count, zero lag, unresolved reasons and bypass. Compare full and cropped renders and decoded preview and export at the same offsets, accounting separately for codec differences.

### Room restoration

Run `opencut audio room lesson.video.ts --request '{"version":1,"scope":{"kind":"clip","id":"voice-take"},"echo":{"minDelayMs":30,"maxDelayMs":500},"dereverb":{"strength":0.3}}' --json` to measure the current audio without writing a file. The SDK accepts the same request through `runAudioOperation('room', { definition, request })`.

Add either or both entries to `audioProcessing.stages` in the intended order.

```ts
{ id: 'reflection', type: 'echo-reduction', scope: { kind: 'clip', id: 'voice-take' }, settings: { strength: 0.4, minDelayMs: 30, maxDelayMs: 500 } },
{ id: 'room-tail', type: 'dereverb', scope: { kind: 'clip', id: 'voice-take' }, settings: { strength: 0.3 } }
```

Strength ranges from 0 to 1. The defaults are 0.4 for echo and 0.3 for diffuse decay. Zero strength or `enabled: false` bypasses each stage independently. Delay limits default to 30 and 500 milliseconds. Each must be between 10 and 1000 milliseconds and the maximum must exceed the minimum. Invalid requests return `INVALID_REQUEST` with a field path. Existing professional mix dereverb and noise controls retain their original behavior.

Echo analysis searches for one dominant delayed copy using channel-linked, pre-emphasized autocorrelation over at most six windows. A finite inverse applies four bounded cancellation taps. Strong competing peaks, periodic sounds and insufficient evidence can prevent cancellation. Diffuse analysis looks for decaying energy after isolated attacks, protects the first 50 milliseconds after each detected peak and applies smoothly varying linked gains to complementary frequency bands. The symmetric filter compensates its one-sample delay. Sustained notes and overlapping attacks can conceal room decay. Confidence is an estimate from the signal, with 0.45 as the intervention threshold. Low confidence leaves the signal unchanged and returns `LOW_CONFIDENCE`. Repeated material can produce `AMBIGUOUS_REPEAT`.

Use `opencut audio render lesson.video.ts --request '{"version":1}' --output restored.wav --json` for a new 48 kHz stereo float WAV. Use a different output path with `"audition":"dry"` or `"bypassStageIds":["reflection"]` for comparison. The SDK operation is `render`. Clip processing uses full clip context before cropping the requested timeline range. Reports describe the analyzed interval in samples, estimated delays in milliseconds, normalized delayed correlation, late-to-early energy in dB, confidence, application state, reason and limitations. Read-only analysis leaves output measurements null. Render measurements use the actual stage output. Missing estimates remain null.

Room PCM operations accept mono and stereo sources, with the existing stereo timeline mapping. Other layouts return `UNSUPPORTED_LAYOUT`. A registered stem provider is required for stem scopes. Standalone room PCM operations reject active professional mastering and automatic music matching. The ordinary timeline renderer retains its existing mastering path. Processing is bounded to 600 seconds, available PCM memory and a 120000-byte filter graph. Each active stage needs an input decode and render reporting requires an additional decode for applied stages. Analysis uses no persistent PCM cache. Outputs require a new path and are linked only after source revalidation.

Qualification should measure delayed correlation, late-to-early energy, aligned direct-signal error, attack retention, interchannel phase and duration against synthetic known sources. Include bypass, steady noise, dry audio, periodic notes and ranges crossing decays. Compare decoded preview and export for the same revision and range. No listening or release approval follows from these measurements.

### Propose and audition conservative enhancement

Run `opencut audio enhance lesson.video.ts --request '{"version":1,"scope":{"kind":"clip","id":"voice-take"},"strength":0.35}' --json`. The SDK uses `runAudioOperation('enhance', { definition: 'lesson.video.ts', request })`. Select one explicitly named clip or a verified stem. Analysis reads the original clip or isolated stem before effects. Optional timeline bounds select evidence within that item. Proposed stages apply to the whole item, so split first for a local edit. Review the rest of the item before applying a proposal based on an excerpt.

Strength runs from 0 to 1 and defaults to 0.35. Zero requests no additions. Restrict suggestions with `allowedStages`, a list drawn from `declip`, `echo-reduction`, `dereverb`, `denoise`, `stems`, `tone` and `level`. Omit `isolation` unless separation is intended. For example, `"isolation":{"domain":"speech","backend":"bandit-v2"}` asks about dialogue separation. Use `singing` with `htdemucs` for vocals. Enhancement never creates these files. Review `requiredAssets` before separately authorizing `audio separate` with `authorizeDerived:true` and a new directory. Bind its verified manifest as described above and analyze the resulting voice stem again.

Review `decision`, `steps`, `skipped` and warnings. For `propose`, copy both fields of `proposal` into a request with `version:1` and `dryRun:true`. The stages are the entire replacement list. Validate with `opencut audio revise lesson.video.ts --request change.json --json`. Remove `dryRun` and add `--output lesson-v2.video.ts` to save a new revision. Keep the original for `unchanged` or `abstain`.

For a matched comparison run `opencut audio render lesson-v2.video.ts --request '{"version":1,"audition":"dry"}' --output dry.wav --json` and repeat with `processed` and `wet.wav`. Dry bypasses the added processing list and keeps original clip effects. For one change at a time use `bypassStageIds` with IDs from the proposal. Keep scope and timeline bounds identical. Check reported applied IDs, peak headroom, quiet gaps, consonants, tails and cut boundaries. Use a new file for each pass.

```ts
{ id: 'bass-cut', type: 'tone', scope: { kind: 'clip', id: 'voice-take' },
  settings: { bands: [{ type: 'eq', shape: 'low-shelf', frequency: 100, db: -1.5, q: 0.7 }] } },
{ id: 'steady', type: 'level', scope: { kind: 'clip', id: 'voice-take' },
  settings: { targetLufs: -23, maxGainDb: 6, automation: [{ sample: 0, db: 0 }, { sample: 48000, db: -2 }] } }
```

Tone applies 1–12 existing EQ bands in order. Each accepts 20–20000 Hz, −18 to +18 dB and Q 0.1–30 (default 1). Shape defaults to `bell` and also accepts `low-shelf` and `high-shelf`. Level targets −40 to −12 LUFS (default −23) with a gain bound of 0–12 dB (default 6). Zero bound bypasses level. Optional automation accepts 1–128 strictly increasing absolute timeline sample positions at 48 kHz with corrections from −12 to +12 dB. Values interpolate linearly in dB and hold at either end. These are working levels before downstream fades, routing and mastering. Check delivery separately.

Level measures the incoming signal after preceding effects using 400 ms K-weighted windows with a 100 ms step. It bounds the target correction first, adds the interpolated automation and bounds the combined gain again. Positive gain also respects the measured sample peak with 1 dB of headroom. This does not guarantee a delivery true peak. Silence and material without a usable loudness estimate pass through unchanged.

Automatic leveling requires sustained differences across at least two groups of active blocks. Groups cover at least 400 ms and grow for long clips to keep the curve within 128 keys. Sparse groups receive a downward offset at their key to prevent a positive base correction there. Interpolation can still raise background sound between keys. Speech, bass and noise estimates are heuristics. Review the proposed curve and compare pauses before saving a revision. A selected analysis range informs whole-clip or whole-stem stages. Automation uses absolute timeline positions and holds its first and last values beyond the keys.

Enhancement analyzes normal-speed material up to 600 seconds. DeepFilterNet requires mono input. The read-only proposal estimates processing time and scratch bytes per step without running neural inference. Actual costs depend on the local processor and material. An active professional master or unresolved music loudness matching prevents standalone PCM audition. Use the existing timeline preview and export paths for those mixes.

### Inspect a range

Pass `--request` a JSON file or an inline JSON object. Audio command requests and parameters are limited to 1 MiB each. Inspection lists active stage IDs in `processingOrder` and disabled IDs in `bypassedStageIds`. The default scope is the whole mix. For example, `{"version":1,"scope":{"kind":"clip","id":"voice-take","startSample":48000,"endSample":96000}}` selects the second second of the timeline. Clip and bus scopes require an ID. Stem scopes require a registered stem provider. Sample positions are nonnegative safe integers at 48000 Hz. Start is included and end is excluded. Frame conversion rounds to the nearest sample with ties upward. Inspection retains full-project context and reports the native clip windows, retiming, gain, fades, effects and bus routing. Tail lengths that have not been measured are null. Source files are hashed before the report is returned and checked again for changes.

Optional positive integer limits default to `{"maxTimeMs":600000,"maxTempBytes":2147483648,"maxMemoryBytes":1073741824,"maxThreads":1}`. Discovery runs probes sequentially. The native render budget accounts for registered child processes. These controls do not establish a hard memory ceiling for the Node process or a thread ceiling inside every external executable. No persistent audio analysis cache is written by inspection.

### Author and revise

Add the following property to the example definition to append an EQ stage after the existing clip effects. The clip needs an explicit stable ID.

```ts
audioProcessing: {
  version: 1,
  stages: [{
    id: 'speech-presence',
    type: 'effect',
    scope: { kind: 'clip', id: 'voice-take' },
    settings: { type: 'eq', frequency: 2500, db: 1, q: 1 },
  }],
},
```

Stage IDs must be unique. `enabled` defaults to true. Set it to false to bypass the stage. Existing effects also accept an optional ID. The combined active additions and authored chain must fit the existing 12-effect limit. Effect controls and ranges follow the effect-chain reference below. This foundation supports whole-clip stages only. The compiled clip passes through the existing preview and export graph.

Read `revisionId` from inspection. Save a request containing `version: 1`, `expectedRevisionId` set to that digest, and `stages` containing the complete replacement list. Set `dryRun: true` to validate without writing. Run `opencut audio revise lesson.video.ts --request change.json --json`. To save, omit `dryRun` and add `--output lesson-v2.video.ts`. The output must be a new sibling file. The saved definition contains the evaluated composition. Keep the original script for parameterized authoring. An empty list removes the added stages. Existing clip effects remain intact. Revision of recipe-backed definitions is currently unsupported.

The equivalent timeline edit file contains `{"operations":[{"operation":"audio-processing","expectedRevisionId":"REPLACE_WITH_INSPECTED_SHA256","stages":[]}]}`. Use `opencut timeline patch lesson.video.ts --edit edit.json --dry-run --json` or replace `--dry-run` with `--output lesson-v2.video.ts`.

Results include the operation, status, revision, scope, sources, stages, backends, measurements, warnings, diagnostics, outputs and usage. A noncomplete result exits nonzero. Check diagnostic paths for invalid requests, unsupported operations, missing assets, stale input, collisions, resource exhaustion, cancellation and processing failures. Reinspect a saved revision before reuse. Automated inspection does not establish decoded preview/export equivalence or release approval.

For manual control, start with [effect chains](#effect-chains) or
[measure and compare mixes](#measure-and-revise). Both work without a preset.
For automatic speech cleanup, music ducking and delivery normalization,
enable the mixer by adding `professionalMix` to a `.video.ts` definition. Assign `audioRole: 'dialogue'` to spoken tracks and `audioRole: 'music'` to music tracks. Audio and video tracks both support roles. Unassigned tracks and tracks marked `other` retain their original mix routing. Authored mute, gain, fades, effects and playback speed still apply.

**Natural Cinematic Dialogue** uses lighter cleanup and dynamics processing suitable for interviews and narrative work. **Clear Professional Voiceover** uses stronger cleanup, presence, consistency and music ducking.

## Definition

Save this example as `lesson.video.ts` beside `voice.wav` (at least 7 seconds)
and `music.flac` (at least 10 seconds). The commands below use these names.

```ts
import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  canvas: { width: 1920, height: 1080, frameRate: 30, durationFrames: 300 },
  assets: {
    spoken: { path: 'voice.wav', kind: 'audio' },
    score: { path: 'music.flac', kind: 'audio' },
  },
  tracks: [
    {
      id: 'speech',
      type: 'audio',
      audioRole: 'dialogue',
      clips: [{ id: 'voice-take', asset: 'spoken', at: 30, sourceOut: 210 }],
    },
    {
      id: 'music',
      type: 'audio',
      audioRole: 'music',
      volume: 0.5,
      clips: [{ asset: 'score', at: 0, sourceOut: 300 }],
    },
  ],
  professionalMix: {
    preset: 'natural-cinematic',
    cleanup: 0.45,
    clarity: 0.35,
    ducking: { depthDb: 12, attackMs: 180, holdMs: 300, releaseMs: 700 },
    delivery: { preset: 'broadcast' },
  },
});
```

## Advanced settings

| Field                                         | Behavior                                                                                                                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preset`, `enabled`                           | Choose `natural-cinematic` or `clear-voiceover`. Use `enabled: false` to bypass the mixer and delivery processing.                                                                                                                                            |
| `cleanup`, `warmth`, `clarity`, `consistency` | Intensities from 0 to 1. Cleanup adapts spectral reduction to estimated floor and applies gentle downward expansion. The leveling intensity scales gain corrections in detected phrases.                                                                      |
| `highPassHz`, `eq`, `deEsser`                 | High-pass cutoff in Hz (0–250, 0 disables it), up to eight parametric EQ bands (`frequency`, `q`, `db`), and de-essing intensity (0–1).                                                                                                                       |
| `compressor`                                  | Set `thresholdDb`, `ratio`, `attackMs`, `releaseMs`. A ratio of 1 bypasses compression. Limiting and delivery headroom remain active.                                                                                                                         |
| `dialogueLufs`, `matching`                    | Set the internal phrase target or let the preset choose. `matching.amount` (0–1) scales tonal matching. Set `matching.referenceClip` to the ID of an audible dialogue clip to use its tone and inform the default leveling target.                            |
| `crossfadeMs`                                 | Range 0–250 ms. Adjacent same-track dialogue clips use available source handles for equal-power overlap. OpenCut keeps the incoming dialogue in sync with its picture. When handles are unavailable it uses short edge fades. Authored fades take precedence. |
| `ducking`                                     | `depthDb` (0–36), `attackMs` (20–2000), `holdMs` (0–5000) and `releaseMs` (50–5000). The music bus starts fading ahead of detected speech and stays down through short pauses.                                                                                |
| `ai`, `dereverb`                              | `ai: 'deepfilternet'` selects local speech enhancement in place of spectral noise reduction. `dereverb` (0–1) attenuates low-level tails and can reduce light room sound. Strong reflections overlapping speech may remain.                                   |
| `delivery`                                    | Choose a delivery preset and optionally override `integratedLufs` (−40 to −8), `truePeakDbtp` (−8 to −0.1) and `loudnessRange` (1–50 LU).                                                                                                                     |
| `automation`                                  | Save or edit the generated `dialogue` and `music` curves.                                                                                                                                                                                                     |

Detection uses short K-weighted energy windows on tracks assigned to dialogue.
A brief phrase that rises clearly above steady room tone can trigger ducking
even when most of the clip is quiet. Overlapping speech from multiple dialogue
tracks contributes to the shared music curve. For whispers or other sounds near
the estimated noise floor, fine-tune the generated curves or author them directly.

The mixer reports `automation.dialogue` by clip ID and `automation.music` for the
whole music bus. Each point is `{ sample, db }` on a 48 kHz clock. Dialogue
samples are relative to the clip’s authored timeline start. Music samples are
relative to the start of the project. Keys interpolate in dB and hold the
closest value outside the key range. Supply a curve to replace automatic
analysis for that clip or bus. Supply `[]` to disable that curve. Omit the entry
to regenerate it. The mixer combines these curves with the original fades and
gain keys.

To reuse the generated curves, copy the report’s `automation` object into
`professionalMix.automation` in the definition or `mix.automation` in a mix
settings file.

## Delivery and inspection

| Delivery  | Integrated target | True-peak ceiling | Loudness range target |
| --------- | ----------------: | ----------------: | --------------------: |
| Web       |          −16 LUFS |         −1.5 dBTP |                 12 LU |
| Broadcast |          −23 LUFS |           −1 dBTP |                 15 LU |
| Film      |          −24 LUFS |           −2 dBTP |                 20 LU |

OpenCut measures integrated loudness, loudness range and true peak, applies gain or second-pass dynamic normalization as needed, then checks true peak on decoded AAC. The render report contains the measured input and output, targets, normalization mode and any loudness deviations. Very short or silent mixes may lack a measurable integrated value. The peak ceiling takes precedence when the configured goals compete. Composition and delivery use the same full timeline in preview and export. A range preview trims the normalized audio to the requested interval. AAC output supports mono or stereo, 44.1 or 48 kHz, using FFmpeg’s normal channel conversion for other input layouts.

```sh
opencut mix analyze lesson.video.ts --json
opencut render lesson.video.ts --output lesson.mp4 --json
opencut render lesson.video.ts --output comparison.mp4 --mix-comparison before
opencut preview clip lesson.video.ts --from 30 --to 150 --output preview.mp4
opencut render lesson.video.ts --output revision.mp4 --mix-settings mix.json
```

`mix analyze` measures audio and generates automation without composing or encoding picture. A mix-enabled `render --json` includes the audio report under `audioMix`. `--mix-settings` accepts `{ "mix": { "preset": "natural-cinematic" }, "roles": { "speech": "dialogue" } }`. Set `mix` to `null` to render through the standard audio path. The settings file does not change the source definition. With Professional Dialogue Mix enabled, `--mix-comparison before` bypasses automatic dialogue processing and ducking while keeping authored clip and bus effects. OpenCut tries to match the processed loudness within the delivery peak ceiling. The same controls apply to `preview --watch` and `preview clip`.

```ts
import {
  analyzeVideoMix,
  compileVideo,
  renderCompiledVideo,
} from '@opencut/sdk';

const video = await compileVideo('lesson.video.ts');
const report = await analyzeVideoMix(video);
const rendered = await renderCompiledVideo(video, 'lesson.mp4');
console.log(report.automation, rendered.audioMix?.output);
```

Pass `audioMixEdit` to `compileVideo` or `renderVideo` for the same JSON override. Set `audioComparison: 'before'` on analysis, render or clip preview for A/B playback.

Once the mix is approved, you can carry its exact AAC into a new master
with different picture settings. Use the approved MP4 and the same mix
settings for preflight. [Copy an approved audio mix](CLI.md#copy-an-approved-audio-mix)

For a delivery that intentionally changes the mix, use `verify export
--audio-checks` on the finished MP4. Choose the check that matches the brief.

- `silence` limits the peak in every channel during a planned pause.
- `level` checks the loudest sample across channels. Use short ranges to
  catch missing sound or peaks at the delivery ceiling. Music alone can
  satisfy the minimum even when dialogue is missing.
- `match` checks a specific passage against a reference and measures its
  timing offset. Use this for a line that must land on a cut.

See [decoded audio checks](CLI.md#decoded-audio-checks) for a manifest and thresholds.

## Local enhancement and caching

The two presets require only OpenCut’s existing FFmpeg installation. To enable [DeepFilterNet](https://github.com/Rikorose/DeepFilterNet), install its native `deep-filter` executable separately. OpenCut uses it on local 48 kHz audio with compensation for its model delay. The executable can be on PATH or set via the absolute `OPENCUT_DEEPFILTER` path. Set `OPENCUT_DEEPFILTER_MODEL` to use a compatible local model archive when the executable lacks a built-in model or when choosing a different one. The mixer runs without network access. An explicitly selected backend that cannot run produces an error so the same settings do not silently render with a different backend.

OpenCut reuses analyzed clip profiles within a process. For persistent AI-enhanced stems, pass `--mix-cache <directory>` to CLI commands or `audioMixCacheDirectory` to SDK analysis, render and video preview. Cached stems contain processed audio. Keep the cache private when working with private recordings and remove it when it is no longer needed.

## Centered mono dialogue

Set `channelMode: 'mono-center'` on the audio or video track carrying the
dialogue. The mix averages left and right and places the result in both
output channels. Mono sources stay centered. Leave the music and effects
tracks on the default `source` mode to preserve their stereo image.

Render or preview with `--mix-comparison before` to audition the source
channels, or `--mix-comparison after` to hear centered dialogue. When
Professional Dialogue Mix is enabled, the existing loudness-matched
comparison also includes its other processing. The render and clip preview
reports show the configured tracks, comparison selection and final channel
count in `audioChannelRouting`.
An export can carry stereo AAC with the dialogue centered inside it.
For stereo inputs, OpenCut checks up to six seconds at each clip's in point
and flags a loss of at least 15 dB from left/right cancellation.

## Compare music candidates

Choose two to eight candidates. Give each its own `audio` track with a
stable `id` and `audioRole: 'music'`. Author each track's placement, source
trim, volume, and fades independently. Keep the candidate clips within the
edit duration. OpenCut plays the selected candidate alongside the tracks
outside the comparison. Add a comparison to the definition using the track
IDs.

```ts
musicComparison: {
  selected: 'bright-bed',
  matchLoudness: true,
  candidates: [
    { trackId: 'bright-bed', ducking: { depthDb: 11 } },
    { trackId: 'soft-bed', ducking: { depthDb: 8 }, previouslyUsedIn: ['Spring delivery'] },
  ],
},
```

When Professional Dialogue Mix is active, any `ducking` fields specified for
the candidate override the corresponding base settings during rendering.
Explicit authored music automation takes precedence. Final mastering uses the
selected mix and may adjust the overall output level.

On the CLI, use `--music-candidate soft-bed --music-loudness matched` with
`preview clip`, `preview --watch` or `render`. Select `authored` to compare
the original gains. The JSON render report records the selection, sources
and available provenance in `musicComparison`. With matching enabled,
`musicLoudness` reports the target, applied gain and candidate measurements.
Repeated sources are flagged inside the current edit. The optional
`previouslyUsedIn` field records known earlier deliveries in the report.

## Shared track effects

Use a shared limiter when two voices sound fine individually but peak
too high together. This works with or without `professionalMix`. Define
the bus once, then put `audioBus` alongside `clips` on both tracks.
Save this example beside `host.wav` and `guest.wav`, each at least two
seconds long. The explicit canvas duration gives this audio-only example
a two-second black picture.

```ts
import { defineVideo } from '@opencut/sdk';

const audioBus = {
  id: 'voices',
  effects: [{ type: 'limiter' as const, ceiling: -6 }],
};

const tracks = ['host', 'guest'].map((speaker) => ({
  id: speaker + '-track',
  type: 'audio' as const,
  audioRole: 'dialogue' as const,
  audioBus,
  clips: [{ id: speaker + '-take', asset: speaker, at: 0, sourceOut: 48 }],
}));

export default defineVideo({
  canvas: { width: 640, height: 360, frameRate: 24, durationFrames: 48 },
  assets: {
    host: { kind: 'audio', path: 'host.wav' },
    guest: { kind: 'audio', path: 'guest.wav' },
  },
  tracks,
});
```

With a bus ceiling of −6 dB,
the limiter responds to both voices together. Putting a limiter on each
clip instead leaves the sum free to exceed that ceiling.

All members must agree on audio role and the same ordered chain of one
to twelve clip-compatible effects. Clip processing, timing and track gain
happen first. OpenCut sums the members without normalization and runs the
chain once, before music automation and final output processing. Each
`placeSequence` instance scopes its own buses. Route tracks to one bus
only. Check the combined output when setting the threshold.

Revision comparisons flag the entire audio mix when an audible bus input
or its effects change. This covers reverb after a clip ends and filters that
carry state across clips. Ordinary edits outside the bus keep their local
change ranges.

## Effect chains

A clip or a shared `audioBus` can run up to 12 effects in array order.
Set `enabled: false` on any one to bypass it without losing settings.
For example, replace the `voice-take` clip in the [lesson definition](#definition)
with this one.

```ts
{
  id: 'voice-take', asset: 'spoken', at: 30, sourceOut: 210,
  effects: [
    { type: 'noise-reduction', floorDb: -55, reductionDb: 6, adaptive: false },
    { type: 'eq', frequency: 2800, q: 1.1, db: 2 },
    { type: 'de-esser', amount: 0.25 },
    { type: 'compressor', threshold: -21, ratio: 2.5, attackMs: 12, releaseMs: 110, makeupDb: 2 },
    { type: 'limiter', ceiling: -2 },
  ],
}
```

To apply only your own chain, omit `professionalMix`. For delivery
normalization alone, keep all roles unassigned and set
`professionalMix: { preset: 'natural-cinematic', delivery: { preset: 'web' } }`.
Dialogue tracks with the preset also receive automatic processing.
Listen for excess noise reduction or compression if combining the two.
Mastering measures the complete mix after the chains, so moving a limiter
earlier cannot guarantee the final AAC true peak.

| Effect            | Required controls                       | Optional controls and defaults                                                                                                                                |
| ----------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eq`              | `frequency` 20–20000 Hz, `db` −18 to 18 | `shape` defaults to `bell`, also `low-shelf` or `high-shelf`. `q` 0.1–30 defaults to 1. Higher Q narrows a bell. Repeat for more bands.                       |
| `compressor`      | `threshold` −50 to −1 dB, `ratio` 1–20  | `attackMs` 0.01–2000 (5), `releaseMs` 0.01–9000 (100), `makeupDb` 0–24 (0), `detection` defaults to `rms` or choose `peak`.                                   |
| `limiter`         | `ceiling` −20 to −1 dBFS                | `attackMs` 0.1–80 (5), `releaseMs` 1–8000 (50). Lookahead is compensated.                                                                                     |
| `de-esser`        | `amount` 0–1                            | `maximum` and `frequency` are FFmpeg controls normalized to 0–1, both default to 0.5.                                                                         |
| `noise-reduction` | `reductionDb` 0.01–40                   | `floorDb` −80 to −20 (−50), `adaptive` defaults to true. Set false for a measured steady floor.                                                               |
| `delay`           | integer `timeMs` 1–2000, `mix` 0–1      | Integer `repeats` 1–5 (1). Each repeat scales the previous echo by `feedback` 0–1 (0.5). Dry signal stays at unity.                                           |
| `reverb`          | `mix` 0–0.5                             | Integer `decayMs` 100–4000 selects convolution with a reproducible, damped noise response and 12 ms pre-delay. Omit for the original three early reflections. |

### Bypass and split clips

Set `enabled: false` on an **effect** to skip just that step. Omit the flag
or set it to `true` to hear it again. Setting `professionalMix.enabled` to
`false` instead turns off automatic mixing and delivery normalization.
Your clip and bus effects still run.

When you split a continuous take, adding a bypassed EQ to one side keeps
the tempo filter and compressor running across the cut. This applies when
the source, timing, speed, routing and active chain otherwise stay the same.
Enabling that EQ on just one side changes the active chain. Preview across
the cut to check the transition.

### Delay and reverb tails

`repeats` counts echoes, including the first. With `timeMs: 200`, `mix: 0.5`,
`repeats: 3` and `feedback: 0.5`, the echoes arrive at 200, 400 and 600 ms
at 50%, 25% and 12.5% of the input amplitude. Set `feedback: 0` for just
the first echo, even with more repeats configured. Set `mix: 0` for no echo.

Clip effects run after speed changes and before gain and fades.
Put delay or reverb on the bus for tails past clip ends. Leave room in
the canvas for the tail. For example, use
`audioBus: { id: 'room', effects: [{ type: 'delay', timeMs: 180, mix: 0.15, repeats: 2 }, { type: 'reverb', mix: 0.1, decayMs: 800 }] }`.
Range preview processes earlier audio before trimming, preserving filter history.

### Measure and revise

Save the [patch below](#chainjson) beside `lesson.video.ts`. Run these
commands in that directory. The dry run checks the edit before you save
a new definition. Both previews cover the same four seconds.

```sh
opencut mix inspect lesson.video.ts --json
opencut timeline patch lesson.video.ts --edit chain.json --dry-run --json
opencut timeline patch lesson.video.ts --edit chain.json --output revised.video.ts --json
opencut mix inspect revised.video.ts --json
opencut preview clip lesson.video.ts --from 30 --to 150 --output original.mp4
opencut preview clip revised.video.ts --from 30 --to 150 --output revised.mp4
```

#### chain.json

`audio-effects` replaces the entire chain on the clip with the given ID.
Include every effect you want to keep, in playback order. Use `[]` to
clear the clip’s effects.
For an existing shared bus use `bus-effects`, its bus ID and a nonempty
chain. The patch updates all members together.

```json
{
  "operations": [
    {
      "operation": "audio-effects",
      "id": "voice-take",
      "effects": [
        { "type": "eq", "shape": "low-shelf", "frequency": 150, "db": -2 },
        { "type": "compressor", "threshold": -20, "ratio": 2 }
      ]
    }
  ]
}
```

#### Read the inspection report

`mix inspect` encodes the timeline audio and measures the decoded AAC.
Use the same `--audio-rate`, `--audio-channels` and `--audio-bitrate` as
the intended export. The report covers the entire timeline, including
silence outside the preview range.

| JSON field                  | What it measures                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| `integratedLufs`            | Overall perceived loudness in LUFS. Compare this with the delivery target.                       |
| `loudnessRange`             | Variation in loudness over time, in LU.                                                          |
| `truePeakDbtp`              | Estimated peak between samples, in dBTP. Check this against the delivery ceiling.                |
| `samplePeakDbfs`, `rmsDbfs` | Highest sample level and root mean square level, in dBFS.                                        |
| `crestFactorDb`             | Sample peak minus RMS, in dB. A smaller value can indicate reduced transients.                   |
| `spectrum`                  | Ten overlapping octave bands from 31.25 Hz to 16 kHz. Each entry gives `centerHz` and `rmsDbfs`. |

OpenCut measures channel energy before combining channels so opposite-polarity
signals remain visible in the spectrum.
Silent levels can be null. Loudness range can read zero on short excerpts.
Use level-matched listening to check speech clarity, pumping and room tails.
`--mix-comparison before` retains authored effects, so compare separate
definitions to audition changes to the chain itself.

### Processing and resource costs

OpenCut uses the existing [FFmpeg filters](https://ffmpeg.org/ffmpeg-filters.html)
and 48 kHz floating-point graph in preview and delivery. This avoids a
second engine, plugin discovery and platform-specific plugin state.
Use the same FFmpeg build for repeatable comparisons. Reduced builds must
include the selected filters, including `afir` with `irnorm` for convolution.
Check [FFmpeg licensing](https://ffmpeg.org/legal.html) for the distribution
you use. No new binaries, trained models or impulse files ship with these effects.

Chains stream without a separate file per effect. Long convolution responses
cost more CPU and memory. Inspection encodes temporary audio without picture
and measures it in two decoding passes. Mastering can also stage multiple
float WAVs (about 23 MB per stereo minute each at 48 kHz). Temporary files
are removed after processing. An explicit mix cache persists separately.
Keep model-based restoration in the source-bound analysis stage, where
model versions and input settings can key cached results. Export automated
mix decisions as ordinary chains or editable gain curves.
