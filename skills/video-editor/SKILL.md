---
name: video-editor
description: Select takes, edit raw footage, design motion graphics and animation, preview, render and review OpenCut .video.ts projects.
---

Follow the cut restrictions and preserve the originals. Run `opencut --help` for commands and `opencut skills show --help` for the editing, motion, audio and review guides.

[Video definition reference](https://github.com/dante-teo/opencut/blob/main/docs/VIDEO_DEFINITIONS.md)

For flag types and examples use `opencut help timeline patch --json`. Use matching IDs and revision digests. A dry run can locate invalid fields via `error.issues[].path` and `operationIndex`. Check `keys` for unknown fields. Separate batch clocks with commas and use decimal points for fractions (`--timestamps 00:00:01.500,2`). Treat `audioPresence: unknown` as unconfirmed. Inspect multiple project frames with `timeline inspect --frames 59,60,61 --view sources` or select `layers` or `boundary`. Match delivery samples by compositionFrame. For dialogue, `media window --transcript take.json --words` adds existing words in the requested source interval.
