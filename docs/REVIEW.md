# Review the actual cut

1. Predict what should happen at specific output times from the brief. Check the opening promise, joins with little breathing room, handoffs, B-roll returns, caption and overlay collisions, quiet sections, payoff and last frame. Check the cut length against the brief. Use `opencut render plan edit.sequence.ts -o planned.mp4 --json` for unexpected trim or cadence. Check [source resolution and peak enlargement](CLI.md#video-resolution-and-enlargement) before approving a master made from review footage.
2. Check decoded output. Use `opencut preview contact-sheet draft.mp4 --definition edit.sequence.ts --around cuts,captions --output joins.png` for exact adjacent frames. Limit large sheets with `--from` and `--to` in frames. Open them. Inspect tiny text at delivery size. For a suspicious join use `opencut media window draft.mp4 --start 4 --end 6 --output join.png --json`. Compare the source only when needed.
3. Assert only what the shot requires. For example, if every sampled bin must carry sound, run `opencut media window draft.mp4 --start 4 --end 6 --min-rms-dbfs=-45 --compact --json`. A failing bin gives exit 1, `review-required`, time and value. Choose thresholds from comparable material. Intentional darkness, quiet and letterboxing can trigger checks. An unchecked window says `sampled`. Sparse samples can miss a one-frame flash.
4. Play problem ranges with picture and sound. Check words against the recording, pacing, continuity, pops, masking and end tails. A waveform cannot confirm pronunciation or musical fit. Watch the whole result when required or when the story depends on it. Distinguish observed, measured and unreviewed aspects.
5. Rank defects by viewer impact. Keep a short record of output time, expected result, evidence, smallest change and retest. Repair the definition, render a new version, recheck the failed range and both neighbors. Recalculate later marks after duration changes. Reuse approved picture for audio-only revisions when eligible. Stop when the checks pass or a repeated failure needs new evidence. Report unresolved issues with timecodes.
6. Probe the delivery. If an approved reference exists, use `opencut verify export final.mp4 --against approved.mp4 --render-report final.mp4.render.json --output verification --json`. Read status and open flagged pairs. Verify the final file after any last change. Report actual dimensions, cadence, duration and review limits. Keep originals, decisions and reusable sidecars. Avoid saving redundant extracts or removing user files.

## Audit a delivery and retest a finding

```sh
opencut review audit final.mp4 --definition edit.sequence.ts --output audit --json
jq '.findings[] | select(.status != "pass") | {id,reason,reviewWindow}' audit/index.json
opencut review export final.mp4 --marks audit/marks.json --output watch
opencut preview contact-sheet final.mp4 --frames 599,600,601 --output join.png
```

Use the actual flagged frames for the sheet. Open the player, watch the
window and listen before changing the edit. For a weak sound match, compare
both correlation attempts and check for identical neighboring sounds.
A repeating tone can match at several delays. If timing is inconclusive,
listen for a distinct onset before moving the cue. For a silent excerpt,
check the source mapping and selected music before diagnosing missing audio.
Record notes in the player. After an authorized correction, render to a
new path, audit it against the revised definition and compare cue IDs,
offsets and evidence. A missing or skipped cue needs investigation even
if the old warning disappeared. See [delivery audit](CLI.md#delivery-audit)
for thresholds, external boundaries, marker declarations and strict mode.

### Check a caption against dialogue

For a line with a distinct audio clip, save the following as `checks.json`.
Use the subtitle cue ID and the audio clip ID from the definition. Choose
a tolerance for the edit. Here 80 ms is about two frames at 24 fps.

```json
{
  "captionLinks": [{ "cueId": "caption", "clipId": "line", "toleranceMs": 80 }]
}
```

```sh
opencut review audit final.mp4 --definition edit.sequence.ts --audit-options checks.json --json > findings.json
jq '.findings[] | select(.check == "caption-audio-start" or .check == "duplicate-audio") |
  {check, status, cueId, clipId, affectedClips, offsetMilliseconds, reviewWindow}' findings.json
```

A positive `offsetMilliseconds` means the caption starts after the matched
audio. For example, +200 ms is six frames at 30 fps. Listen for leading
silence before moving the caption. If the result is `inconclusive`, check
the definition, adjacent render report and audio match first.

For `duplicate-audio`, compare the listed clips in the definition. A quieter
copy with a fade can still double the same sound. Confirm whether the
layering was intentional before removing a clip.

### Check a sample peak warning

Measure the exported file with its original channels. On the same synthetic
stereo MP4, the original CLI reported +1.0 dBFS and warned above the limit.
The fixed CLI reported −2.0 dBFS without a warning. FFmpeg measured −2.0 dBFS
in stereo and +1.0 dBFS after a mono downmix. All four readings were −2.0 LUFS.
The audit now converts to mono for analysis only after measuring the delivery
channels. See the [measurement report and reproduction steps](review-audio-measurements.md).

## Prepare a cut for someone to watch

For feedback while editing, start Live Preview in the project directory
and keep the process running.

```sh
opencut preview edit.sequence.ts --watch --ui --no-open --json
```

Open the private `url` on the same machine. The viewer can start watching
as soon as the opening is ready. Pausing gives OpenCut time to prepare
the rest of the cut. For a screening where Play should stay disabled until
the complete video is available, add `--review` at launch.

Keep that session open while correcting captions. OpenCut can reuse
unchanged picture sections and audio between saves. A font change may
also affect captions elsewhere in the cut. The player switches only
when the complete replacement is ready.

When reviewing together, check the header in each tab. **Showing v1 · v2 ready**
means that tab still shows v1. Wait for **Showing v2 · ready** to discuss
the new cut. Version numbers apply within one session.

For automated checks, poll the printed `statusUrl` for `playbackReady`
before reporting that the whole cut is ready. At 100% cached, OpenCut may
still be assembling the playback file. Check `buildError` and `previewError`
if preparation fails.
[Confirm the tab's displayed generation](CLI.md#confirming-what-a-viewer-sees) before
acting on feedback about a new save.

The [edit queue](CLI.md#reading-timeline-changes) can still be showing an
earlier change after the picture updates. For frame-specific feedback, pause,
click the clip, step with **Left** or **Right** and choose **Copy context**.
Use the displayed revision and frame in that note to identify the shot.

The preview can have a lower frame rate and resolution than the export.
Verify the delivered MP4 separately.

## Diagnose a failed preview

A buffering timer means the player is still waiting. A red section on
the ruler means rendering failed. When playback reaches it, the player
pauses and opens **Preview error**. You can seek past the section to
review the rest of the edit.

During a live edit, the previous video can keep playing while OpenCut
requests the replacement. The panel identifies the requested frame and
the clips active there. A graphic can fail later in that section. For
example, on a 24 fps timeline you might see these two locations.

```text
Preview request failed at 02:15.000 · frame 3240 · v2
Graphic 'lesson-title' failed at 02:15.083 (timeline frame 3242): empty caption
```

Inspect `lesson-title` at project frame 3242. Save the correction or choose
**Retry preview** after resolving a temporary problem. Play across the
same interval in the updated revision to verify the fix.

For unattended review, poll [the status endpoint](CLI.md#session-status)
and match the generation to the save you are checking. A successful build
can still have `playbackReady: false`. If `cache.ranges` contains a
`failed` section for that generation, stop waiting for full playback.
`previewError` gives the earliest failed section's start frame and message
unless another preview error takes precedence. The server reports this
even when no browser is connected.

## Compare versions and mixes offline

Use [Export Review](CLI.md#review-an-exact-export) when you want to keep
two versions available while the edit continues. The export you pass to
the command becomes A and receives the review notes. For example, to get
feedback on a revised opening, start with the revised file.

```sh
opencut review export revised.mp4 --output opening-review
```

1. Open `opening-review/index.html`, expand **Compare local versions and mixes**
   and choose the old export under **Video B**. Use **Picture** to switch
   between single views and **A and B**. A is on the left in the split view.
2. Set **Start** and **End** around the cut, click **Jump to start** and
   enable **Loop range**. Pause and scrub to compare the same elapsed time.
   If one version has a longer intro, the same time can show different shots.
3. To hear B, also add its file under **Alternate mixes or solo tracks** and
   select it under **Audio**. Switching pictures alone keeps the sound unchanged.
   You can also load [dry and processed WAVs](AUDIO_MIX.md#propose-and-audition-conservative-enhancement)
   or a separately rendered solo track. Keep any leading silence so the files
   start on the same timeline.
4. Return to **A · Export** and a bundled audio source to add a note. Download
   notes before closing the tab. To attach notes to B, create a separate
   review with B as the export.

For the next pass, keep the approved MP4 and its render report together.
See [audio-only revisions](CLI.md#audio-only-revisions) for a mix change or
[local picture revisions](CLI.md#local-picture-revisions) for a caption fix.

## Check a rebuilt delivery

Keep the delivered MP4 and report intact and render to a new path. To
check the rebuild against the delivery and review it against an earlier
preview in one run, choose a new report directory.

```sh
opencut verify export rebuilt.mp4 --rebuild-against final.mp4 \
  --against approved-preview.mp4 --scan-picture all \
  --output rebuild-check --compact --json
```

Read `checks.rebuild.status` separately from the overall `status`. A rebuild
can pass while a shared freeze still needs review. If the rebuild passes
and `rebuild.fileBytes.identical` is false, report that the checked media
matches but the files differ. If byte identity is required, check that
field explicitly. See [exact rebuild checks](CLI.md#compare-an-exact-rebuild)
for coverage and [closeout](CLI.md#delivered-project-closeout) for the
external inputs needed to repeat the export.

## Trace a flagged span

Suppose the delivery is 30 fps and both files are between 1 and 60 seconds long.
Use a new output directory for each check. The scan reads the delivery
independently of the approved preview.

```sh
opencut verify export final.mp4 --against approved.mp4 \
  --render-report final.mp4.render.json --scan-picture all \
  --output scan-01 --compact --json
```

If `pictureScan.findings` reports `possible-freeze` from frame 6 to 21,
frames 6 through 20 cover exactly half a second. Frame 21 is the first
frame after the span. Both verification commands exit 1 with
`status: "review-required"` when this is the only finding. Read the JSON
before deciding whether to change the cut. Inspect both sides and trace them
using the same definition revision, parameters and delivery rate.
With a distinct reference, look at `pictureScan.reviewFirst` first.
These are holds where the reference appears to move. For
`matching-low-motion`, confirm the intended duration of a title or pause.
A defect shared by both files can still appear here.

```sh
opencut verify export final.mp4 --against approved.mp4 \
  --frames 5,6,20,21 --scan-picture 5:22 --output join-01 --json
opencut render plan edit.sequence.ts -o planned.mp4 --fps 30 \
  --source-samples --frames 5,6,20,21 --skip-encoder-probe --json
```

Open the paired PNGs in `join-01`. Compare the planned `sourceFrame` and
`sourcePts` in the shot and transition samples. Repeated source frames can
be intentional when converting frame rates. If the source advances but the
picture looks static, inspect the original and any covering layers before
changing the edit. Neither command renders a replacement MP4.

The second check covers only a short scan and selected pairs. After a
revision, check the final file again with the required audio and subtitle
options. See [verification results](CLI.md#verification-results).
