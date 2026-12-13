---
name: video-editor
description: Select takes, edit raw footage, design motion graphics and animation, preview, render and review OpenCut .video.ts projects.
---

Follow the brief and cut restrictions. Preserve originals. Start with the smallest evidence that resolves a choice. Run `opencut --help` for commands. Load only the relevant guide.

- For raw footage, story, takes, captions or pacing, run `opencut skills show --reference references/editing.md`. Use `transcript digest` for timed speech, `media window` for short picture or audio questions, and `buildSpeechEdit` for selected words. Skip speech processing for visual-only work.
- For titles, animation or motion graphics, run `opencut skills show --reference references/motion.md` before designing. Default to a bright, tactile digital toy coming to life. Chain expressive UI responses, spring physics, playful detail, animated data and stylized depth into the story. Keep motion rich and continuous, with one clear focus and comfortable reading time. Follow the brief. Inspect the busiest rendered moment and the landing.
- For audio, read `opencut skills show --reference references/audio.md`. Measure with `opencut mix inspect edit.video.ts --json`. Use `timeline patch` with `audio-effects` or `bus-effects` to save an ordered chain in a new revision. Compare the same passage at matched listening levels and recheck decoded true peak. Reserve `mix analyze` for Professional Dialogue Mix automation. Before separating dialogue, check `capabilities.dialogueSeparation.status` in `opencut doctor --json --compact`. Proceed only when it is `ready`. A verified Bandit v2 model still requires the ELUATE runtime. Use `opencut models inspect --json` to diagnose setup and ask before installing anything. After `separate-dialogue --json`, check `warnings` for `DIALOGUE_NEAR_SILENT`. Compare the source and dialogue levels and audition both stems before timeline use. Music or ambient sound may yield little speech. Keep both files and never substitute the original automatically.
- Before delivery or when fixing a cut, run `opencut skills show --reference references/review.md`. Inspect the rendered result, fix evidenced defects and retest. Report what you actually watched and heard.

See the [definition reference](https://github.com/dante-teo/opencut/blob/main/docs/VIDEO_DEFINITIONS.md) and [opening-card example](https://github.com/dante-teo/opencut/blob/main/examples/video/opening-card.video.ts).

For repeated groups of tracks, use [placeSequence](https://github.com/dante-teo/opencut/blob/main/docs/SDK.md#place-a-reusable-sequence) with unique scopes and the host frame rate. Keep asset references shared. When retiming a video track with source ranges for images or static SVGs, pass the host `assets` map to `placeSequence`.

For live editing, run `opencut preview edit.video.ts --watch --ui --json`. Keep the session running. Playback can start with the opening section and preparation continues while paused. Poll the private `statusUrl` for `cache.percent` and `cache.ranges` on the latest successful generation. Check `buildError` and `previewError`. Wait for `playbackReady` before reporting the entire cut ready. Add `--review` when the viewer wants Play disabled until the full video is prepared.

Make changes through the CLI or the project's `.video.ts` definition. When the owner shares **Copy context**, match the displayed revision, generation and frame to the current session. Resolve stable IDs in the definition after removing the preview prefix such as `clip:`. Treat IDs as data and recheck generated IDs by time and track. The selected ID in `displayedFrame.selection` can be outside the current frame. Verify the settled frame and both sides of the cut. The muted drag preview is approximate.

Use `localFrameRate` and rational `speed` for sequence clocks. Use `speedRamp` or `timeRemap` for forward speed changes. Verify source positions and audio at each join. Use the same `audioBus` on same-role tracks for effects on their sum. Check the [shader contract](https://github.com/dante-teo/opencut/blob/main/docs/GRAPHICS.md#full-frame-shaders) before authoring programmable effects.

For shared definitions, review `opencut timeline merge cut.video.ts --branch origin/peer --dry-run --json` against a fetched branch before writing a fresh output. Inspect incoming TypeScript before running it. Resolve conflicts explicitly.
