---
name: video-editor
description: Select takes, edit raw footage, design motion graphics and animation, preview, render and review OpenCut channel projects.
---

MP4 exports try VideoToolbox hardware encoding by default. Check `encoder.selected` and report any `encoder.fallbackReason`. Use `--encoder videotoolbox` when hardware is required. Metal composition is automatic for eligible timelines.

Use one project per channel. Start with `opencut project init Channel` or locate `opencut.json`. Read `opencut skills show --reference references/projects.md`. Run `opencut project graph .` on trusted code before changing shared inputs. Import rendered media once, reference its ID, author independent shots and assemble sequences. Validate and preview the smallest affected target, then render the sequence with the requested profile. Protect deliveries and active edits.

When checking a delivery with `--definition`, repeat the original profile, parameters and any custom recipe cache. Keep the render report alongside the master. On a read-only checkout use `timeline inspect --metadata-only` for authored timing. It cannot establish media coverage.

Only run housekeeping when requested. Review `opencut project clean .` with the user. Each action needs explicit approval for its subject and stage. Never rewrite managed source paths by hand or infer retirement from age. Stop active sessions before project writes. Replan after each approved action. Record the returned `archiveId` and restore archived sources before changing their dependencies.

Follow the cut restrictions and preserve the originals. Run `opencut --help` for commands and `opencut skills show --help` for the editing, motion, audio and review guides.

[Video definition reference](https://github.com/dante-teo/opencut/blob/main/docs/DESIGNS.md#video-as-code)

For flag types and examples use `opencut help timeline patch --json`. Use matching IDs and revision digests. A dry run can locate invalid fields via `error.issues[].path` and `operationIndex`. Check `keys` for unknown fields. Separate batch clocks with commas and use decimal points for fractions (`--timestamps 00:00:01.500,2`). Treat `audioPresence: unknown` as unconfirmed. Inspect multiple project frames with `timeline inspect --frames 59,60,61 --view sources` or select `layers` or `boundary`. Match delivery samples by compositionFrame. For dialogue, `media window --transcript take.json --words` adds existing words in the requested source interval.
