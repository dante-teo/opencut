# OpenCut architecture review

The largest measured improvements were in operations that repeated the same work for every frame or copied an entire timeline to report a small change. The ordinary software export still spends most of its time outside those paths.

## Where the work happens

| Area                      | Responsibility and findings                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI and SDK               | Both use the same project compiler. Version reporting and argument errors now start without loading the compiler, renderer, or media diagnostics. The SDK retains its existing public exports.                                                                                                                                                                                                                                        |
| Project compiler          | Core validates definitions, resolves assets and timing, and turns tracks into renderable layers. Read-only inspection can borrow a compiled plan. Public render-plan requests return detached copies. Subtitle layout now appends final word and cue segments directly to each lane. The most expensive sampled operation in the original 20,000-caption planning profile was converting caption times into integer frame boundaries. |
| Shared types and graphics | Shared defines motion, geometry and color behavior. Graphics compiles authored components and supplies frames. Held graphics now convert shutter samples to source frames once per exposure. A held image is reusable only when the entire exposure lies inside its declared range.                                                                                                                                                   |
| Media and native workers  | Media prepares FFmpeg inputs, controls resource use and verifies the finished export. Rust handles frame indexing, packet inspection and worker lifetimes. Objective-C handles VideoToolbox processing. Enhancement and interpolation now share lossless encoding and audio placement while retaining their respective pixel formats, color tags and packet timing.                                                                   |
| Live Preview              | The web client limits timeline drawing to visible rows and clips. The Rust service manages playback requests, revisions and leases on media. Publishing a status snapshot used to copy the tracks, items and revision diff for both the candidate and last good revision. Snapshots now share those immutable objects.                                                                                                                |
| Build and packaging       | The CLI and media package now use the same Cargo and macOS build routines. Each native executable is compiled or copied to a staging file and published with a rename. A failed system-probe build preserves the last working executable.                                                                                                                                                                                             |
| Optional processing       | The Python beauty worker handles analysis, tracking, geometry changes and quality checks. Its model-dependent acceptance tests need additional inputs and a pinned runtime. Synthetic and hardware-independent coverage has a different scope from those acceptance tests.                                                                                                                                                            |

Three circular chains in the TypeScript dependency graph were removed. Frame decoding now belongs with the MP4 frame index, so export verification can decode pictures without importing contact-sheet rendering. Memory monitoring imports its error type directly. Binding sources to a render plan now lives beside plan construction, so compilation can build layers without importing the code that executes them.

## Separating decisions from side effects

Render planning takes a snapshot of inputs before it estimates resource use. The following boundaries let tests exercise decisions without launching a renderer or opening a browser.

- [Storage estimates](../packages/core/src/render-storage.ts) take measured byte counts and output settings. Each stage describes what it writes and which files survive failure or cancellation. The caller supplies paths and measures free space.
- [Picture range planning](../packages/core/src/render-range-plan.ts) decides whether a range needs a cache lookup. The inspector checks the filesystem only when requested. A repeated key can reuse an earlier scheduled rebuild.
- [Preview layers](../packages/media/src/preview-layers.ts) keep authored geometry available for child renders. [Playback timing](../packages/media/src/playback-timing.ts) selects a decode stride only when the requested cadence divides the range evenly.
- [Browser state](../apps/preview-web/src/protocol.ts) selects a revision and derives status text from a snapshot. The browser adapter owns the DOM and playback requests. The Rust session plans evictions before dropping resources because dropping a resource removes its backing file.
- [Batch planning](../packages/core/src/video-batch.ts) shares the host budget across admitted jobs. The batch runner samples memory pressure and owns cancellation, progress callbacks and output publication.

The [picture sampler](../packages/media/src/picture-seek.ts) selects a filter and its matching seek together. It shares timestamp probes across repeated cuts in one render. Ordinary exports verify eligible cuts starting at ten seconds or later. Cached ranges and live playback verify every eligible seek. An inconclusive check keeps sequential decoding.

The browser keeps up to three recently displayed images within a budget of about six million decoded pixels. Each cached image keeps a server lease. Switching to playback or a different revision releases the cached images. If the server rejects a lease renewal because a resource expired, the browser clears the cached images and retries with just the displayed resource. If that resource has also expired, the browser requests new media at the current position. [Browser cache and lease handling](../apps/preview-web/src/app.ts)

Single-frame renders check the staged PNG's format and dimensions and decode its pixels before publishing. This catches a truncated pixel stream even when the header is intact. Live Preview can use faster lossless compression for previews rendered at display size. [Frame rendering](../packages/media/src/render.ts)

The SDK keeps these helpers internal. Render preparation still owns input numbering, staging, source probing and the order in which FFmpeg filters run.

## Measurements

The baseline was built from commit `c89cee1`. Both checkouts used the same locked dependencies, Node 24.12.0 and FFmpeg 9.1 on the same 10-logical-CPU Apple Silicon host. Export numbers are medians of three separate CLI invocations and include startup and verification.

| Workload                                                    | Baseline | Refactored |
| ----------------------------------------------------------- | -------: | ---------: |
| Validate a ten-minute static text layout, first call        |   151 ms |     143 ms |
| Validate the same layout after warm-up                      | 4.783 ms |   0.036 ms |
| Compile the 20,000-caption definition after warm-up         |   484 ms |     379 ms |
| Build its render plan after warm-up                         |   169 ms |      96 ms |
| Software 1080p export, 72 frames                            |  1.426 s |    1.420 s |
| Software 4K export, 72 frames                               |  2.069 s |    2.071 s |
| Start CLI and print version, median of nine fresh processes |   164 ms |      39 ms |
| Start CLI and reject an unknown option, same method         |   177 ms |      38 ms |

A separate 36,000-frame SDK benchmark checked a target against a static reference. With both visible throughout, the warm median fell from 8.42 ms to 0.038 ms. The entire report matched the baseline for four reference intervals, including gaps before and after the reference.

The layout benchmark checks the first worst frame, all 36,000 covered frames and zero deviation. Animation, transitions and moving references still take the per-frame path. Both export resolutions produced the same decoded-picture hashes across builds. All measured large-project plans produced the same JSON hash. Three export runs show the costs of these fixtures and are too few to establish a small throughput change.

A subsequent export change lets the final frame-count check decode up to four frames in parallel on workers with a memory allocation limit of at least 1 GiB. Smaller and unbudgeted jobs keep the original decoder setting. Six alternating pairs per resolution compared the settings on the same checkout, using the same probe instrumentation on both sides. At 1080p the median verification count fell from 115 to 61 ms and the full export from 1.539 to 1.483 s. At 4K the count fell from 315 to 121 ms and the export from 2.151 to 1.963 s. The decoder used more memory, with median peak RSS rising from 26 to 45 MiB at 1080p and from 53 to 126 MiB at 4K. Five additional uninstrumented exports per resolution produced the baseline decoded-picture hashes. H.264 and HEVC fixtures returned the same one-frame and 67-frame counts at all three tested budget settings.

Export verification now uses exact frame-position arithmetic once the decoded timestamps have passed the constant-rate check. Authored contact sheets use the same calculation. MP4 contact sheets and irregular clocks still search the observed timestamps. On a 36,000-frame timeline, 6,006 lower and upper boundary lookups took 6.6–7.1 ms across 24, 30000/1001 and 60 fps, down from 49–56 ms (median of five). These times exclude decoding and image generation. Four end-to-end CLI comparisons against the baseline matched the exit status, JSON output and all 45 report and image files across regular, mixed and variable frame rates.

Contact sheets now discard boundaries outside the requested frame range before searching for adjacent clips. The CLI also processes each cut and caption directly without collecting the full list of boundary events. On a synthetic 240-frame MP4 with a report containing 128 overlapping clips and 5,000 captions, three narrow ranges fell from 2.08–2.10 s to 0.88–0.91 s end to end (median of three runs per range). All three PNGs, manifests and command outputs matched. Four additional variable-rate ranges matched the baseline with a nonzero project start, including the first and last video frames.

Project inspection now returns the detached snapshot produced by semantic validation and separately validates the inspection fields. Timeline listing compares already-validated rational times directly. On the 20,000-caption, 128-track fixture, warm median listing time fell from 8.84 to 1.62 ms with a declared duration and from 8.74 to 1.65 ms with an inferred duration. Complete project inspection fell from 60.8 to 33.6 ms and 62.7 to 34.7 ms respectively (nine runs after two warm-ups). All four serialized result hashes matched. Editing a returned inspection preserved the source project. The CLI project and frame inspection outputs also matched byte for byte on a 120-caption fixture.

Project validation checks parsed subtitle intervals in the same pass as cue IDs. Ordinary unannotated intervals avoid duration reduction when their positive difference is provably representable. Seven alternating warm runs on 20,000 cues reduced median validation time from 35.1 to 21.9 ms on a common time base, from 34.3 to 22.7 ms on mixed time bases, and from 111.4 to 77.5 ms with word timing. Baseline and current snapshots or ordered diagnostics matched for all four workloads, including the invalid-input fixture. A separate 20,000-interval precision check reproduced all 15,996 diagnostics. The current compiler and render-plan timings above use 15 warm observations across three processes. All 18 plans, including cold runs, matched the baseline hash.

Two additional checks covered media verification and subtitle placement.

- Verifying an MP4 against itself dropped from four FFprobe invocations to two, including one decoded-frame index scan in place of two. The JSON report and three sample PNGs matched the baseline. The sampler now reuses decoded tiles when both sides share the verified frame index. On a 96-frame synthetic H.264 video, comparing four samples fell from 166.0 to 94.4 ms (median of five runs, excluding indexing). Separate indices took 164.4 and 164.8 ms. Combined report and evidence-image hashes matched the previous implementation for identical, separate, remapped and partially overlapping selections.
- A 20,000-cue subtitle workload included word highlights, pop animations, style overrides and multi-line text. Direct lane assembly reduced warm median layer-construction time from 49.7 to 47.2 ms for sequential cues and from 49.9 to 46.6 ms for overlapping cues. The complete layer outputs matched their previous SHA-256 hashes.

Source identity checks now share the same comparison across media snapshots, graphics capture, recipe processing and compilation. Revision and export reviews share directory reservation, manifest writing, publication and cleanup. A concurrent publisher received an existing-directory error, and a cancelled publisher left no output or staging directory in the synthetic check.

A separate release-mode Rust benchmark copied a snapshot containing two versions of a 20,000-caption timeline. The median cost per copy fell from 4.37 ms to 0.00010 ms. Both snapshots serialized to the same bytes as checked by their hash. The timed operation excludes JSON serialization, network delivery, decoding and browser painting.

The packaged Live Preview server now serializes each publication on first request and shares its bytes across HTTP snapshot and event subscribers. On a 20,000-caption project, fetching an unchanged 2,236,090-byte snapshot over localhost fell from 3.31 ms to 0.70 ms (warm median of 26 requests). Connecting a new event subscriber and reading its first snapshot fell from 8.94 ms to 2.37 ms (median of 15 connections). The timeline hash matched across both archives and both endpoints. This cache retains one serialized response for the current publication, plus any still being sent. These figures measure repeat delivery and exclude browser painting.

Live Preview revision comparison now identifies the trailing items that shifted by the same amount, both globally and on each track. On 20,000 captions with 125 inserted clips, the complete in-memory diff fell from 81.1 to 11.3 ms (release build, median of seven alternating measurements). A single insertion took 9.4 and 9.6 ms respectively. A separate algorithm stress test with 1,000 edit anchors fell from 527 to 10.4 ms. Serialized diffs matched the original implementation on 2,000 generated revision pairs, including insertions, deletions, track changes and equal start times. These timings exclude adapter compilation, HTTP delivery and browser rendering. The native workers also share the already-locked integer library for exact fraction reduction in source durations, thumbnails and subtitle diagnostics.

For revisions that preserve every item and the ID order, Live Preview can return marker, settings and track changes after building only the previous revision's lookup table. Item lookups now reserve space from the known track lengths. On 20,000 synthetic items the complete marker-only diff fell from 5.20 to 2.00 ms, a settings edit from 5.54 to 2.02 ms, and a removal from 7.41 to 6.61 ms (release build, median of 15 alternating runs). Complete serialized diffs matched for eight targeted cases, including repeated IDs and reordering, and 2,000 generated revision pairs.

The macOS enhancement and interpolation workers now share argument parsing and decoded-frame metadata checks. All 22 native integration tests passed. The old and new executables matched on 118 command-line comparisons and 14 synthetic frame-stream comparisons. The frame-stream check compared exit codes, output pixels and diagnostic text after removing timestamps and process identifiers from system log prefixes.

Trimming an animation now locates the starting key once and visits consecutive keys in order. Before the subsequent immutable-edit refactor, on a synthetic 2,048-key opacity animation at 60 fps, the complete in-memory motion edit, including cloning and definition validation, fell from 1,085 to 7.44 ms for a trim and from 1,065 to 7.24 ms for a split. These are medians of seven alternating measurements against the previous implementation and exclude project compilation and media rendering. Both resulting definitions matched exactly. A separate comparison matched all 1,379 curve slices across fractional time representations, spring and Bézier curves, and ranges extending beyond the keys. Both native animation integration tests passed, including rendered split continuity.

Timeline playback now uses a binary search on validated volume keys. Gain interpolation uses exact rational time differences before converting the ratio to a number. Previously, two distinct keys could round to the same time in seconds and yield a non-finite gain. On a synthetic 128-key clip, 2,048 out-of-order timeline evaluations took 203 ms, down from 266 ms (warm median of seven batches). Both runs summed to the same gain. The indexed and linear searches agreed on 4,096 additional samples, and the regression test covers both the public gain function and playback.

Release packaging now streams checksums and excludes temporary native executables from staging. On the 72 MiB macOS arm64 archive, five fresh Node processes per method put median peak memory for checksumming at 70.8 MiB, down from 116.1 MiB. Median checksum time increased from 41 to 58 ms. The archive, formula and checksum manifest matched the previous packager byte for byte even with an incomplete synthetic worker present. Outside the checkout, the extracted CLI loaded the native engine and rendered the bundled opening card at 640×360, 24 fps and 48 decoded frames.

The CLI build, release packager and Rust preview server share the asset list in `apps/preview-web/assets.json`. The final archive retained all 3,668 package paths. From the extracted CLI, all ten preview assets returned the baseline bytes and content types, an unknown asset returned HTTP 404, and the opening-card render matched all 48 decoded frames. The source metric below excludes the 12-line JSON manifest and release tooling.

Source changes, disk budget failures, uncovered picture trims and beauty coverage failures share cycle-safe error lookup. A CLI publication test injects a failed MP4 commit and a failed report rollback in the same render. Its JSON diagnostic retains both the rollback message and the original disk budget details. All four publication tests passed.

Motion editing now builds new tracks, clip arrays and transition values. All five operations passed a comparison against the earlier packaged implementation with frozen inputs. Twenty valid edits produced identical detached definitions, and sixteen invalid edits produced identical diagnostics. Both native animation tests passed, including rendered split continuity. The two CLI option parsers now use the command parser’s inferred types and share numeric lookup with batch, review and render. All 946 parser comparisons, 20 CLI diagnostic comparisons and nine native batch and recipe tests passed.

Compilation, delivery, recipe inspection and contact sheets share ordered track-ID resolution. Seven frame-rate conversions now use one pure function. Across 64 synthetic timelines with named and repeated anonymous tracks, both clip descriptions and asset-to-clip mappings matched the previous package.

4K delivery now transforms markers, group clip rectangles, blur settings and layout assertions into new values. Across four canvas sizes, 16 complete delivery definitions and four blur diagnostics matched the previous package. All six focused delivery tests passed.

Compilation, transition validation and timeline trimming now share the same one-microsecond allowance when checking a clip against the measured source duration. Two targeted CLI tests verified rejection of invalid ripple trims and preservation of detached-audio padding.

Declared and compiled graphics now share one pure asset metadata function. Twelve declared-project comparisons matched the earlier package byte for byte across static and timed graphics and integer and fractional frame rates.

Run the SDK and export measurements after building the checkout.

```sh
pnpm build
python3 scripts/media-engine-benchmark.py --case layout --case planning --case render --runs 3
```

### Source seeks and export performance

The export performance pass compared the working tree immediately before and after the optimization on the same Apple Silicon host. Each project delivered six seconds of synthetic 1080p30 footage using software H.264 and the `fast` preset. Times are medians of three complete CLI invocations, including startup and delivery verification.

| Workload                                                       |  Before |  After | Speedup |
| -------------------------------------------------------------- | ------: | -----: | ------: |
| One continuous clip                                            |  2.40 s | 1.83 s |   1.31× |
| Six reverse-order cuts                                         |  3.24 s | 2.54 s |   1.28× |
| Six-second trim starting at frame 7000 of a four-minute source | 23.76 s | 2.24 s |   10.6× |

All nine MP4s matched their corresponding baseline output byte for byte. The late trim benefits most because the renderer can avoid decoding most of the source before the cut. The other workloads show the smaller gains from bounded decoder and filter parallelism. To sample these workloads on another machine, run the `cut-export` benchmark. [Benchmark instructions](CLI.md#performance-benchmarks)

## Implementation size

At the December 9 review, the working tree measured 71,816 implementation lines, down 742 (1.02%) from 72,558 at baseline commit `c89cee1`. The 50% target is 36,279 lines, leaving 35,537 to remove. Core accounts for 25,922 lines, media for 19,041 and the CLI app for 6,563.

The count includes tracked and new TypeScript, JavaScript, Rust, Python, Objective-C, C, CSS and HTML files under `apps/`, `packages/` and `native/`, plus `scripts/native-build.mjs`. It includes inline Rust tests and excludes standalone test files, documentation and generated build products.

The SDK and core share the public authoring exports. Contact sheets and export verification share frame-boundary lookup and render-report validation. Revision and export reviews use one publisher to reserve a new destination, prepare the review on the same filesystem, and clean up on failure. Source comparison reserves its destination after rechecking the inputs.

Export verification reuses the contact timeline frame-rate schema while accepting extra report fields. All nine native export-verification tests passed. CLI frame indices and positive integer options share decimal parsing while retaining their respective zero and error handling. All 286 value and diagnostic comparisons matched the previous implementation. The CLI dispatcher checks exhaustiveness at compile time, so a new command requires a handler. The CLI now derives accepted flags and positional argument counts from the same command declarations used to print help. This removed 204 lines. A before-and-after comparison covered all 48 commands and 5,280 argument cases, including command-specific help and rejection of unsupported flags.

Framing and layout now share the same rectangle corner and bounds calculations. All 180 before-and-after framing reports matched. Three native integration tests passed, covering subtitle placement, title opacity and source cropping across preview and export.

## Remaining engineering work

- **Render preparation.** The timeline renderer selects inputs, constructs picture filters and arranges staging. Audio preparation now owns its sample ranges, music selection, mastering, channel checks and filter graph in `packages/media/src/timeline-audio.ts`. The renderer owns shared FFmpeg input numbering so picture and audio can still use the same input. Transition validation and indexing now live in render-validation.ts. The renderer builds one clip-ID set for transition membership checks. Cross-dissolve preview/export parity and fractional-rate cache reuse passed native integration tests. Picture preparation remains the largest function.
- **Large edits.** Compiling a 20,000-caption definition still takes about 0.4 seconds. The CPU profile also identified subtitle placement, semantic validation and allocation. Changes to placement need to preserve overlapping lanes, fractional frame boundaries and word highlighting.
- **End-to-end performance.** Parallel decoding reduced verification time on the software export fixture. Encoding and the remaining checks still dominate total time. The current refactoring target is to reduce implementation size while retaining all features. Source-size comparisons should account for code moved into new files and keep tests, examples and generated output separate.
