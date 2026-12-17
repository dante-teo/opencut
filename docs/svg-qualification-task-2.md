# Frame-driven SVG qualification — task 2

Baseline: `7e44f4c` (examples on `85541e8`), OpenCut 1.14.0, Node 24.12.0, pnpm 11.20.0. [Task 1](svg-authoring-task-1.md) established source-local timing and ordinary React authoring with substitutes, not browser compatibility. **No core changes**: no generic defect was demonstrated. No new renderer, dependency, workflow, permission or review UI capability.

## Local evidence

- `tests/svg-revision.test.ts`: a controlled bundler and probe exercise actual capture, layer keys, persistent sample receipts and revision comparison. At one fixed sample, changing nested code, palette or runtime bytes independently missed the actor and hit the rail. An unchanged repeat hit both. Picture edits affected the actor's full 30-frame placement; replacing the music key affected audio only. This does not measure real compiler or encoder reuse.
- `tests/svg-watch.test.ts` and `packages/graphics/src/svg-lifetime.test.ts`: explicitly delayed obsolete work cannot publish; recovery, rejected image decoding, unmount, seek cancellation and adapter disposal are checked separately. The internal adapter is not the React renderer.
- `tests/integration/svg-evidence.ts` and `tests/svg-evidence.test.ts`: synthetic positive and negative controls for pixel differences, sparse motion, high-frequency detail, contact, transient timing and decoded music tone discrimination.

After `pnpm install --offline --frozen-lockfile`, `pnpm test tests/svg-*.test.ts packages/graphics/src/svg-lifetime.test.ts` passed 12 tests with empty Vitest PATH and no example installs. Combined verification is separate.

## Scheduled evidence only — pending

Use an Apple Silicon macOS host for the release runtime staging helper (`scripts/release/stage.mjs`), the [daily prerequisites](INSTALL.md#running-tests), built packages, matching sandboxed Chromium, FFmpeg and generated synthetic fixtures. The existing media remainder glob discovers `tests/integration/svg-consumers.native.spec.ts`. Shared setup in `tests/integration/svg-consumer.ts` prepares each consumer outside checkout ancestry with a frozen pnpm install and scripts disabled **before** rendering. Registry access or a populated store is needed for setup only. Reproduce in that environment:

```sh
pnpm build
pnpm fixtures:generate
node --import tsx --test tests/integration/svg-consumers.native.spec.ts
node --import tsx --test tests/integration/{graphics-qualification,video-graphics,video-watch,picture-cache,anime-graphics}.native.spec.ts
pnpm test:live-preview
```

The existing suites cover mapped imported-source/frame errors in both locations, ordinary footage and static SVG with unavailable Chromium, other renderers, stalled-browser cancellation and cleanup. `live-preview.browser.spec.ts` holds frame 41 at image decode until 42 is visible, waits for disposal, then checks invalid and corrected shield edits on that page. Rapid saves are tested separately with the gated watch substitute, not by assuming filesystem timing. The new watch case edits the nested shield outside the UI, retains playback through invalid syntax and checks the corrected color and disposal.

Collect TAP diagnostics on the same machine at project size, 30 fps, quality preset. Compare frame 42 to range index 2, export and relocated output using the staged CLI after deleting the author tree, consumer modules and picture cache. RGB24 limits: mean 4, p95 18, at most 4% of pixels over 48 in any channel. Moving channels differing by at least 80 must favor the target over frame 41. Compare delivery frame 84 area-reduced 3:1; require native half-unit bars to exceed 100 contrast versus under 10 for enlarged design pixels. Check half-alpha gray over black and white video plates, transparent and opaque controls and duplicate masks, clips and gradients. The flash and 48 kHz RMS onset must each track frames 42 and 51, one another and the nine-frame shift within one frame.

Record compile wall time and bundle keys separately from graphics progress/hits, picture ranges, composition and encoding progress for palette and music edits. Stage entries retain successive counter observations (including resets), not additive timings; missing counters are unknown. Require a rendered range and cyan line after editing the chart dependency, and picture reuse plus a decoded 220 to 330 Hz change for music. SDK cold includes compile; `precompiledCaptureMs` starts a fresh capture. Live cold runs from server startup to first visible still; warm measures the seek to frame 40 on that same page at size 1280. Record edit latency separately to watch readiness and to visible shield correction. Export wall time includes verification; peak RSS is the Node process high-water mark, not the child process tree. No real pixels, consumer compatibility, timings, memory, portable render or production invalidation results were obtained locally.
