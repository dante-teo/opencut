# A channel in one OpenCut project

Use one directory for a whole channel. The nearest `opencut.json` names the project. TypeScript files ending in `.shot.ts` and `.sequence.ts` are render targets. A target path selects both the project and the cut. No registry update is required when adding an episode.

```sh
opencut project init Channel
cd Channel
opencut project graph . --json
opencut validate shots/title.shot.ts
opencut preview shots/title.shot.ts --watch --ui
opencut preview sequences/episode.sequence.ts --watch --ui
opencut render sequences/episode.sequence.ts --profile youtube -o deliveries/episode.mp4
```

Run `project init` once in the parent directory. It creates a new folder with a title shot, an episode that imports it and a YouTube delivery profile. Stop each watch command with Ctrl+C before running the next command in the same terminal.

| Path                      | What belongs here                                              |
| ------------------------- | -------------------------------------------------------------- |
| `opencut.json`            | Channel name, retired target paths and lifecycle policy        |
| `shots/` and `sequences/` | TypeScript targets, optionally grouped into episode subfolders |
| `assets/<id>.json`        | One catalog record per reusable image, video or audio asset    |
| `sources/`                | Verified copies created by `project import`                    |
| `profiles/<name>.json`    | Shared delivery settings selected by `--profile <name>`        |
| `deliveries/`             | Finished masters and their adjacent render reports             |
| `archives/`               | Compressed sources and the receipts needed to restore them     |
| `.opencut/cache/`         | Local build receipts, locks and reusable media                 |

OpenCut creates managed storage as needed. Keep backups of your masters separately. The starter `.gitignore` excludes both `deliveries/` and `.opencut/`.

Only open trusted work. Graph inspection, housekeeping and playback execute project code. Keep modules deterministic and side-effect free. Declare all media through the catalog. Import local TypeScript dependencies explicitly. Avoid filesystem reads, environment-based variants and generators that read managed storage. An import trace cannot see arbitrary external programs.

## Move an existing production

Standalone `.video.ts` files are no longer entry points. Keep a copy of the original production and a reference export. Start a channel beside it, then move one episode at a time.

1. Put the complete edit in a `.sequence.ts` file. Remove the old top-level definition `version` field. Keep version fields required by embedded formats such as graphic scenes.
2. Import shared media once. Replace each corresponding inline media declaration with its catalog ID on the clips. Check paths on remaining graphics, fonts and recipe inputs.
3. Extract reusable shots once the sequence works. Compare the original export with the new cut at the first and last frames, transitions, captions and audio cues. Keep lifecycle stages disabled during migration.

## Author once

Keep episode-specific code together in subdirectories. Put common functions in ordinary TypeScript modules. Store finished masters in `deliveries/`. Copy the entire project including `assets/`, `sources/`, `profiles/` and `archives/` to move it. Cache data under `.opencut/` is disposable. Keep backups of all other files.

```sh
opencut project import . --asset-id outro --media-kind video --input-file ../Studio.renders/outro.mp4
```

The import copies a completed movie, still or audio file, verifies its SHA-256 and creates `assets/outro.json`. The input stays untouched. No ASD3D runtime or source tree is needed. For media you manage yourself, a catalog record such as `{"kind":"image","path":"branding/mark.png"}` resolves from the project root and stays outside cleanup. Never hand-author a managed receipt.

For a movie with at least two seconds of footage, use the ID directly in `shots/end.shot.ts`. The example selects frames 0 through 59 on the 30 fps timeline.

```ts
import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  canvas: {
    width: 1280,
    height: 720,
    frameRate: 30,
    durationFrames: 60,
    backgroundColor: '#182032',
  },
  tracks: [
    {
      type: 'video',
      id: 'card',
      clips: [
        { id: 'logo', asset: 'outro', at: 0, sourceIn: 0, sourceOut: 60 },
      ],
    },
  ],
});
```

In `sequences/episode.sequence.ts` combine shots without rendering intermediates.

```ts
import { sequence } from '@opencut/sdk';
import title from '../shots/title.shot.ts';
import end from '../shots/end.shot.ts';

export default sequence(title, end);
```

Give tracks and clips IDs. Concatenation scopes IDs per placement, shifts markers, captions and transitions, and requires matching canvases and explicit durations. Keep finishing and global mixing on the host. For offsets, overlaps and retiming use [placeSequence](SDK.md). Keep inline recipe and graphics paths relative to the final target. Use catalog IDs for portable shots. A sequence rejects an inline asset whose ID another shot uses for a catalog asset.

## Preview and verify a delivery

Without a profile the authored canvas is used. A named profile like `profiles/review.json` contains `{"longEdge":640,"frameRate":30}`. The output must preserve aspect ratio with even dimensions and an integer multiple of the authored rate. Optional `nativeSources` and `interpolateShots` select timed video sources and individual clip IDs. In the SDK wrap a compile or render in `withDeliveryProfile('review', () => compileVideo(path))`.

Use the same profile for planning, export and checks that recompile the target. For example, after adding the review profile above, run these commands from the channel root.

```sh
opencut render plan sequences/episode.sequence.ts --profile review -o deliveries/review.mp4 --json
opencut render sequences/episode.sequence.ts --profile review -o deliveries/review.mp4
opencut review audit deliveries/review.mp4 --definition sequences/episode.sequence.ts --profile review --json
```

Keep the render report with the MP4. When using `verify export` with `--definition`, supply the profile used for the delivered file, even when the approved preview has a different frame rate.

## Find affected edits

Run `opencut project graph . --json` from the project root. Find a catalog entry in `assets` and read its `consumers`. For a shared TypeScript module, look for its project-relative path in each node’s `inputs`. In the [channel example](../examples/channel), editing `shots/signoff.shot.ts` affects both `episode.sequence.ts` and `trailer.sequence.ts`. Editing `shots/title.shot.ts` affects only the episode.

Keep other projects and portable packages outside the channel tree. The graph rejects nested manifests and symlinks. Unenumerated parameters and external graphic inputs can block housekeeping across the project.

Preview watches transitive inputs, including the selected profile. Rendering keeps native recipe and picture reuse. Use `--picture-cache .opencut/cache` for reusable lossless picture ranges. `inspect dependencies` and `render plan` expose target-level details.

## Project storage

Run `opencut project storage . --json` or call `inspectProjectStorage(root)`
to inspect a trusted project. This evaluates the same TypeScript targets as
`project graph`. The report shows logical file bytes for catalog sources, `sources/`, `archives/`,
`deliveries/`, `.opencut/cache/`, `.opencut/tmp/` and other project files.
The report excludes Git metadata, node_modules and external storage.
It lists catalog assets used by multiple targets. File sizes count each
path once, so hard links and filesystem compression can affect disk savings.

Optionally set `"cacheBudgetBytes": 10737418240` in `opencut.json` for a
10 GiB advisory budget. Compare `overBudgetBytes` with
`estimatedCacheSavingsBytes` for verified cache and recipe artifacts
eligible under the current retention policy. Going over budget never
deletes anything. With no budget, `overBudgetBytes` is `null`. A value
of zero means the cache is within the configured budget.

For example, a 12 GiB cache with a 10 GiB budget is 2 GiB over budget.
If only 1 GiB is eligible, the current policy cannot bring it under budget.
Check `blockers` and review the [cleanup plan](#retention-and-recovery)
before applying any action. Run `project storage` again afterward to
measure the change.

## Retention and recovery

Omitted stages are off. Enabling a stage only makes actions eligible for review. There is no scheduler. The following example in `opencut.json` offers cache cleanup after seven elapsed days and leaves source management off.

```json
{
  "name": "Channel",
  "retired": [],
  "lifecycle": {
    "cache": { "enabled": true, "days": 7 },
    "artifacts": { "enabled": false },
    "deduplicate": { "enabled": false },
    "trim": { "enabled": false },
    "archive": { "enabled": false },
    "expire": { "enabled": false }
  }
}
```

Each enabled stage requires its own nonnegative `days` value. Fractions and zero are accepted. The threshold must have passed. Source operations require all consuming targets to be listed in `retired`, for example `["shots/end.shot.ts","sequences/episode.sequence.ts"]`. Retire a target only after checking external consumers. Remove it from the list when reopening. A changed target or imported helper resets eligibility. Active targets, authored files, unowned files and masters stay in place.

```sh
opencut project clean . --json
opencut project clean . --apply <reviewed-action-id> --json
opencut project restore . --archive-id <receipt-stem>
```

Read `blockers` first. Any blocker suppresses the entire plan. The `skipped` list explains individual exclusions. Each proposed action has a `stage`, `subject`, `consumers`, `estimatedBytes` and `actionId`. A trim also includes its frame range. Use the selected `actionId` for `--apply`. Save the returned `archiveId` for restoration. The two IDs serve different purposes.

Source age is measured from the most recent import, restoration or modification of any consuming target or its authored inputs. Listing a target in `retired` does not start a new waiting period. Cache and artifact age use file modification times. Two proposed actions may refer to the same bytes, so treat the total as an estimate.

Obtain explicit authorization before applying each action. Stop active jobs before importing, applying cleanup or restoring. These writes share a project lock. Apply recomputes the plan under an exclusive lease. Replan after every change. Estimated savings can be zero when compression is uncertain. Actual logical savings may be negative. Filesystem allocation and snapshots affect free space.

- **deduplicate** redirects byte-identical managed assets to one verified source. IDs and authored offsets stay stable.
- **trim** accepts one simple placement per consuming target with identical frame bounds across all of them. It checks aligned PCM or matching constant-rate video, compares decoded hashes, and rejects changes to timing, format or color. The catalog preserves the source origin. Complex timing, differing ranges, videos sampled by scene graphics through `mediaFrames` and unsupported streams are deferred. Published revisions preserve exact rational source times when restoring the original offset. Requires FFmpeg and ffprobe on PATH.
- **archive** compresses a managed source once all its consumers are retired, verifies decompression, and records rebuild dependency hashes for every consuming shot and sequence. Source code and the catalog remain live. The archive ID is the filename stem in `archives/`. Restore before previewing the archived target. Restore refuses changed dependencies and occupied paths.
- **expire** uses archive creation time. Only a redundant verified archive with an intact live source can expire. The last rebuild copy is never eligible.
- **cache** handles verified picture, graphics and live preview entries. **artifacts** handles verified derived recipe media. Custom storage, unknown files and publish destinations are outside this policy.

### Reopen an archived episode

1. Stop active sessions. Locate each required source’s `archiveId` in the saved apply result or the matching `archives/<archiveId>.json` receipt. The receipt’s `id` field identifies the catalog asset.
2. Run `opencut project restore . --archive-id <archiveId>` for each archived source. Keep the receipt and its matching `.gz` together. Restoration checks the catalog and rebuild inputs before publishing a verified copy.
3. Remove the reopened targets from `retired`, validate the sequence and preview it. Restore the media before editing shared helpers because a changed dependency can prevent restoration.

Archiving retains the authored project in place. To preserve a particular edit independently, back up its TypeScript, profiles, catalog, source media and archive receipts together. Keep the original backup until you have reviewed the restored edit. If dependencies are missing, linked, parameterized or otherwise ambiguous, resolve them before cleanup. Do not force a cleanup by deleting a catalog record.
