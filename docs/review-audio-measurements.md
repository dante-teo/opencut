# Review audit audio measurements

The fix removed the false peak warning and brought the CLI sample peak into agreement with FFmpeg's stereo measurement. Integrated loudness was unchanged.

These dBFS values are sample peaks, not true peaks. The reported -2.02 dBTP from the user's render report is a true-peak measurement and is not directly interchangeable with the sample peaks here. Neither render true peak nor the user's original delivery was measured in this reproduction; the results below concern only the synthetic fixture.

Both CLI runs read the same two-second stereo AAC MP4 with identical left and right tones. For the original run, a Node loader supplied the transpiled `packages/media/src/audit-audio.ts` from base `09c7bfd7128d6ff6724aa4b108b9d6d463fb57a5` to the built CLI. This was the only production source difference. The fixed run used the build directly. Both decoded 96,000 samples.

| Source        | Sample peak (dBFS) | Integrated loudness (LUFS) | Peak warning |
| ------------- | -----------------: | -------------------------: | ------------ |
| Original CLI  |               +1.0 |                       -2.0 | above-limit  |
| Fixed CLI     |               -2.0 |                       -2.0 | none         |
| FFmpeg stereo |               -2.0 |                       -2.0 | n/a          |
| FFmpeg mono   |               +1.0 |                       -2.0 | n/a          |

## Root cause

FFmpeg could propagate the final `aformat=channel_layouts=mono` constraint upstream through `ebur128`. Mixing the correlated channels before metering raised the sample peak by 3 dB. Integrated loudness happened to stay the same for this tone. An explicit `aresample=ochl=mono:osf=flt` after the meter now produces mono PCM for analysis while the meter reads the delivered channels. The warning limit remains 0 dBFS.

## Reproduction

Generate once in an empty directory with FFmpeg 9.1. Run both reference measurements there.

```sh
ffmpeg -v error -f lavfi -i testsrc2=s=160x90:d=2 \
  -f lavfi -i 'aevalsrc=0.79*sin(2*PI*1000*t)|0.79*sin(2*PI*1000*t):c=stereo:s=48000:d=2' \
  -c:v libx264 -c:a aac -b:a 320k delivery.mp4
for prefix in '' 'aresample=ochl=mono,'; do
  ffmpeg -nostats -i delivery.mp4 -map 0:a:0 \
    -af "${prefix}ebur128=peak=sample:framelog=verbose" -f null -
done
```

After `pnpm build` in each revision, run `node apps/cli/dist/index.js review audit /absolute/path/to/delivery.mp4 --json` from each repository root. Compare the `audio-stream` fields `samplePeakDbfs` and `integratedLufs` and look for a `sample-peak` warning with reason `above-limit`.
