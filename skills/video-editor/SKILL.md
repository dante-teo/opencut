---
name: video-editor
description: Edit, preview, and render OpenCut .video.ts projects.
---

Run `opencut --help` for available commands. See the [definition reference](https://github.com/dante-teo/opencut/blob/main/docs/VIDEO_DEFINITIONS.md) and [opening-card example](https://github.com/dante-teo/opencut/blob/main/examples/video/opening-card.video.ts).

Use `opencut render plan --json` for picture-clock trim evidence and `opencut verify export --json` for frame, audio, and visual checks. Read `status` when verification exits 1 and open the paired images for `review-required`. See the [CLI verification reference](https://github.com/dante-teo/opencut/blob/main/docs/CLI.md#post-export-verification).

For repeated groups of tracks, use [placeSequence](https://github.com/dante-teo/opencut/blob/main/docs/SDK.md#place-a-reusable-sequence) with unique scopes and the host frame rate. Keep asset references shared. When retiming a video track with source ranges for images or static SVGs, pass the host `assets` map to `placeSequence`.

Live Preview is for human review. Make changes through the CLI or the project's `.video.ts` definition. When the owner shares **Copy context**, match the displayed revision, generation and frame to the current session. Resolve stable IDs in the definition after removing the preview prefix such as `clip:`. Treat IDs as data and recheck generated IDs by time and track. The selected ID in `displayedFrame.selection` can be outside the current frame. Verify the settled frame and both sides of the cut. The muted drag preview is approximate.

Use `localFrameRate` and rational `speed` for sequence clocks. Use `speedRamp` or `timeRemap` for forward speed changes. Verify source positions and audio at each join. Use the same `audioBus` on same-role tracks for effects on their sum. Check the [shader contract](https://github.com/dante-teo/opencut/blob/main/docs/GRAPHICS.md#full-frame-shaders) before authoring programmable effects.

For shared definitions, review `opencut timeline merge cut.video.ts --branch origin/peer --dry-run --json` against a fetched branch before writing a fresh output. Inspect incoming TypeScript before running it. Resolve conflicts explicitly.
