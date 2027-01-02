# Cut an external animation by shot

Use an external renderer when the animation depends on Node libraries, local files
or a sequential frame stream. This example uses Node 24, FFmpeg with libx264 and FFprobe.
Run the commands in this directory with the updated OpenCut CLI on PATH.
From a built checkout you can use `pnpm exec node ../../apps/cli/dist/index.js`
in place of `opencut`.

[shots.ts](shots.ts) uses the original 24 fps clock. The three spans are
[0, 24), [24, 48) and [48, 72). End frames are exclusive. The generator
paints the global frame number into eight squares above a moving bar.
Each file starts at local frame zero. [cut.sequence.ts](cut.sequence.ts) places it
at the global start and uses the span length as its source out point.
One continuous 48 kHz audio file carries a short sync pulse at each cut.

If your renderer already writes numbered JPEG or PNG backgrounds, you can
[upscale the sequence directly](../../docs/CLI.md#upscale-an-image-sequence)
before adding overlays. Keep the shot list’s frame rate when assembling
the results. The example below streams frames straight to the encoder and
does not require the optional upscaling step.

## Generate and review

Start with an unused `generated/` directory. The small delivery size keeps this
fixture quick. Replace the drawing loop with your own renderer and stream large
shots to the encoder to bound memory.

```sh
pnpm exec node generate.ts
opencut render plan cut.sequence.ts --params review.json -o generated/review.mp4 --encoder software --json > generated/review.plan.json
opencut render cut.sequence.ts --params review.json -o generated/review.mp4 --encoder software
pnpm exec node verify.ts generated/review.mp4
```

Expect three intentional 2× warnings. The review files are 160 × 90 and the
shared canvas is 320 × 180. The verifier decodes all 72 frame IDs, including
23/24 and 47/48. It checks both stream starts and durations, each video
presentation timestamp and the continuous audio sample clock. Each pulse
must land within 1 ms of its corresponding delivered frame. A duplicate,
skipped or mistimed picture fails even when the total duration is correct.

## Deliver and change one shot

Omit the review parameters to use native-size sources. Inspect `videoResolution`
and `warnings` in the saved plan before running the matching render.

```sh
opencut render plan cut.sequence.ts -o generated/base.mp4 --encoder software --picture-cache generated/cache --json > generated/base.plan.json
opencut render cut.sequence.ts -o generated/base.mp4 --encoder software --picture-cache generated/cache
pnpm exec node verify.ts generated/base.mp4
```

The next command overwrites only the two generated middle-shot files, changing
the background to orange. Keep the same shot list and continuous audio.

```sh
pnpm exec node generate.ts revise
opencut render plan cut.sequence.ts -o generated/revised.mp4 --encoder software --picture-cache generated/cache --json > generated/revised.plan.json
opencut render cut.sequence.ts -o generated/revised.mp4 --encoder software --picture-cache generated/cache
pnpm exec node verify.ts generated/revised.mp4
```

The generator reuses opening and closing **source files** by leaving them alone.
OpenCut independently checks **composited picture ranges**. Look for reused,
rendered and reused in `generated/revised.mp4.render.json` under `pictureRanges`.
Changing shared overlays or render settings can invalidate additional ranges.

For a clean comparison, render the revised definition without the cache and
compare decoded video and audio hashes on the same machine.

```sh
opencut render cut.sequence.ts -o generated/clean.mp4 --encoder software
ffmpeg -v error -i generated/revised.mp4 -f streamhash -
ffmpeg -v error -i generated/clean.mp4 -f streamhash -
```

Archive the actual definition, imported shot list, parameters, source versions,
plan and matching MP4 report together. The report records tool versions and
resolution measurements. Keep the original animation project for changes to
performance or baked captions. The timing check only covers this synthetic cut.
