# Editing raw footage with a coding agent

Audited OpenCut at `a3d5a5b` and [Video Use at 43cfc56](https://github.com/browser-use/video-use/tree/43cfc566833548093455c9d4a46bd69913b7e552). The comparison is based on source and instructions. Timing results below are local OpenCut runs. No hosted transcription or independent model comparison was run.

## What the agent actually gets

| Decision          | Video Use                                                                                                                              | OpenCut before this change                                                                                                                | New workflow                                                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where to start    | Agent reads one large editorial skill, inventories media and transcribes takes. Strategy approval gates editing.                       | Small discovery skill focused on definitions and verification.                                                                            | Keep the small entry, load editing or review by need. Start from a visual, performance or speech question.                                            |
| What was said     | Hosted Scribe word times, speakers and audio events. Phrase packing handles pauses and speaker changes.                                | Offline Qwen recognition, optional alignment, corrected text and source fingerprints. Eight-second recognition windows can divide speech. | Read multiple sidecars in one call. Expand disputed words only. Accept external timings. Speaker recognition and event tagging remain upstream tasks. |
| Which take to use | An editor prompt compares takes by story beat, avoids known slips and checks runtime.                                                  | Agent could read raw JSON and place whole cues or narration. Partial selections required manual arithmetic.                               | Agent decides meaning and delivery. Word indices plus optional exact quotes drive both clip and caption placement. Unsafe alignments fail closed.     |
| What to inspect   | Window PNG combines pictures, sound envelope and transcript marks.                                                                     | Probe, extract-frame, definition previews and exact MP4 contact sheets.                                                                   | Inspect local audio or video windows, including MOV and WAV. Read a matching digest separately. Save a single sheet only if needed.                   |
| How to finish     | Python EDL renderer stages graded segments, a joined base and a composite. Agent reviews joins and asks a critic for publication work. | Declarative tracks, audio buses, professional mix, motion, rendering, review notes, exact export comparison and picture reuse.            | Add timecoded checks for specific shot expectations, repair and recheck the rendered output. Keep existing export verification for delivery.          |

### Source and prompt audit

- [Setup prompt](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/README.md) and [installer instructions](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/install.md) cover registration, dependencies, credentials and a real-file smoke test. The [editing skill](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/SKILL.md) embeds the editor brief, animation handoff, critical review instructions and session log. The editor receives context, bad lines, target length and possible story structures. It returns ordered source ranges, evidence and reasons. No separate model orchestration service implements those judgments.
- [Single](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/helpers/transcribe.py) and [batch](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/helpers/transcribe_batch.py) paths extract selected audio, request diarization and event tags, and skip existing stem/track sidecars. That existence check alone cannot detect replaced footage. [Packing](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/helpers/pack_transcripts.py) preserves the raw file alongside a reading view. [Window inspection](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/helpers/timeline_view.py) seeks separately for each JPEG and computes an envelope from temporary audio. OpenCut uses a bounded FFmpeg pass per present stream with in-memory samples.
- [Grading](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/helpers/grade.py) includes presets, custom filters and bounded corrections from brightness, contrast and saturation. [Rendering](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/helpers/render.py) handles orientation, HDR and common cadence, applies short edge fades, concatenates encoded ranges by stream copy, shifts overlay timestamps, remaps captions, burns them above overlays and normally normalizes audio. The composite can still require encoding. The [tests](https://github.com/browser-use/video-use/tree/43cfc566833548093455c9d4a46bd69913b7e552/tests) cover caption timing and grouping, frame rates and orientation. Neither output quality nor editorial intent follows automatically from these tests.
- The animation prompt specifies one deliverable per slot with timing, canvas, palette, typography and validation. It routes web motion, React, math or image sequences to different tools. The nested [Manim skill](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/skills/manim-video/SKILL.md) separates planning, per-scene code, rendering, stitching and still review. Its [14 references](https://github.com/browser-use/video-use/tree/43cfc566833548093455c9d4a46bd69913b7e552/skills/manim-video/references) cover narrative planning, animation design, visual design, paper explanations, objects, transitions, decorations, equations, graphs, camera/3D, trackers, rendering, production checks and troubleshooting. Its setup script belongs to that optional stack. OpenCut can time an insert to a selected cue with native graphics or an existing asset. No animation dependency or extra agent is required.
- Video Use prescribes checking rendered joins, endpoints and interior samples, section levels, loudness and duration, with a three-pass limit. The critic is asked to rank evidence and fixes. These are agent instructions. Our [review guide](REVIEW.md) uses expected results and targeted retests, allows actual listening when supported and separates objective checks from viewer judgment. Audio-only changes can reuse picture. Full viewing remains appropriate for narrative continuity and explicit viewing requests.

## Reproduce

Follow the [checkout setup](README.md) with Node 24.12+ within 24.x, pnpm 11.20.0 and FFmpeg with libx264. From the repository root run

```sh
pnpm build:packages
pnpm --filter @opencut/cli build
pnpm exec vitest run
node scripts/evaluate-editing.mjs
```

The [evaluation](../scripts/evaluate-editing.mjs) creates a private temporary directory and removes it on exit. Inputs are 320×180 at 25 fps, three six-second takes with different colors and tones, a two-second silent cutaway and a derived WAV. Transcript words and times are synthetic ground truth. The tests use no credentials, user media or optional models.

1. **Correct a spoken date.** Compare a contradicted Tuesday take, a Friday restart and a proof shot. Isolate one word by time. The scripted picks retain Friday and the demo, remove the filler and rejected date, then verify the second caption at 1.380 s in the actual SRT. Unit tests add mixed Chinese and English, tight gaps, malformed alignment, stale quotes, whitespace inside timed spans and floating-point values at both edges of a selection.
2. **Find a visual reveal.** Inspect a silent source around its dark-to-bright change. Render the wrong half above continuous audio. All eight draft samples fail the explicit brightness requirement. Use the observed bright bin to move the insert, rerender and require eight passing picture and sound checks. The first measured mean RGB component changed from 2 to 186. The test verifies file collision protection too.
3. **Identify quiet audio.** Check a known quiet interval and a tone, then require sound in a silent audio-only window. Confirm a timecoded failure with compact output. No transcript is used for these checks.

### Check a guide or timing change

After `pnpm build`, run these focused checks from the checkout root.

```sh
pnpm exec vitest run packages/core/src/speech-edit.test.ts packages/core/src/semantic-timing.test.ts tests/integration/semantic-authoring.test.ts
pnpm exec vitest run --mode e2e tests/integration/cli.e2e.test.ts
node --import tsx --test tests/integration/transcript.native.spec.ts
```

The first command checks selection rules, including blank review flags and
overlapping phrases. It
also compiles both [coffee demo revisions](SDK.md#semantic-timing) and
checks that the insert moves from frame 18 to 42 while its source in point
stays at frame 12. The CLI test compares bundled guides with the checkout.
The native test uses synthetic media to verify that
2.02–32.02 seconds is accepted and one extra microsecond is rejected.

For an end-to-end check, follow the [worked selection](EDITING.md#assemble-selected-speech-when-applicable) with a matching synthetic clip and sidecar. The example keeps 1.6 seconds of footage. At 25 fps the render should contain 40 frames. The exported SRT should have one cue at `00:00:00,100 --> 00:00:01,400` with the text `we ship Friday.`. If the cue starts at 0.8 seconds, check whether you exported the original transcript instead of the edited timeline.

### Example measurements

One arm64 Mac run using Node 24.12.0. Times include CLI startup. Fixture generation and package builds are excluded.

| Operation                                                     | Result                                            |
| ------------------------------------------------------------- | ------------------------------------------------- |
| Three compact source JSON files to digest                     | 1,633 to 198 UTF-8 bytes, 87.9% less text, 217 ms |
| Eight separate source frame calls                             | 1,561 ms, 8 PNGs, 5,008 bytes                     |
| Same one-second region as a filmstrip                         | 296 ms, 1 PNG, 1,341 bytes                        |
| Two initial source windows                                    | 3 of 20 source seconds requested, 639 ms          |
| Draft and corrected renders                                   | 1,981 ms and 1,613 ms                             |
| Full exercise including baseline, negative checks and exports | 8,881 ms                                          |

The individual images have higher resolution and different sampling instants. Use them for fine detail. This comparison targets a coarse raw-footage decision. The previous MP4 contact-sheet command already batched frames. Requested time excludes keyframe preroll and the separate audio-only checks. Metrics-only inspection creates zero output files. After removing the two benchmark alternatives, the exercise had two definitions, two renders, two render reports, a review PNG and an SRT. The harness removes these too.

Measure the entry skill and optional guides separately with `wc -c skills/video-editor/SKILL.md docs/EDITING.md docs/REVIEW.md`. The entry point was 2,539 bytes in this run. Video Use's root skill was 26,098 bytes. Bytes measure text exposure, not billed tokens. No paid inference, model cost, aesthetic preference, ASR accuracy or human time savings were measured. The correction was automated against an explicit test brief. The take choices were scripted. For a human evaluation, blind reviewers to version, hold sources and brief fixed, and score factual fidelity, intelligibility, continuity, pacing, legibility and requested revisions separately.
