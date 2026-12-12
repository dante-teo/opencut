# Professional Dialogue Mix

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
