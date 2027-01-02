# Picture rendering on Apple Silicon

Export, single-frame preview and Live Preview send the same timeline samples
to the compositor. The CLI chooses a picture path independently of the
[delivery encoder](EXPORT.md). The default encoder is still software.
Use `--encoder auto` to allow the existing VideoToolbox encoder selection,
or `--encoder videotoolbox` to require it.

## Which path runs

- Metal handles eligible layered and animated SDR compositions at the
  working canvas size up to 8,294,400 pixels. Quick previews use their
  requested working size. The renderer accepts 2D graphics rasters, text,
  unprofiled RGB/RGBA PNG stills, and progressive, square-pixel, 8-bit
  limited-range H.264 or HEVC video in MOV or MP4. Video needs a zero
  start time, a supported matrix and matching nominal and average project
  frame rates. Each decoded timestamp must match the requested frame.
- The Rust and FFmpeg path handles other formats, retiming, source windows,
  freeze frames, grades, groups, transitions, delivery resizing and
  persistent lossless picture ranges. The same path handles exports below
  640×360 pixels by area, previews below 320×180 and ordinary single
  unanimated footage exports. On the test machine, sending plain footage
  through an extra process cost more than it saved.
- Unsupported plans bypass Metal. If Metal fails to decode a video sample
  or graphic, allocate a texture or use the GPU, automatic mode discards
  the scratch render and retries once on the software picture path.
  Cancellation and render budget failures still stop the job. Color checks, the audio
  graph, mux, delivery verification and publication rules remain in force.
  Planning reserves space for the software path, including its possible
  lossless intermediates.

To compare paths on a synthetic project, use separate output names.

```sh
OPENCUT_PICTURE_PROFILE=1 opencut render edit.sequence.ts -o automatic.mp4 --encoder auto
OPENCUT_PICTURE_BACKEND=rust opencut render edit.sequence.ts -o reference.mp4 --encoder auto
```

The profile writes Metal frame count, summed GPU command duration and
end-of-job Metal allocation to stderr. Use this diagnostic outside JSON
progress consumers. `OPENCUT_PICTURE_BACKEND=metal` also tries small and
simple eligible projects and surfaces worker errors. Unsupported features
still take the software path. Use `rust` when comparing against previous
software renders at pixel level. Metal and FFmpeg can give different
rounding, edge coverage and resampling, particularly on scaled layers.

If forced Metal reports `Metal raster decode failed`, Sharp rejected a PNG
before upload. Check the source image or the frame produced by the graphics
renderer. Unset `OPENCUT_PICTURE_BACKEND` to restore automatic retries.
FFmpeg may accept a PNG that Sharp rejects. Verify the affected frame
and regenerate damaged images even if the retry succeeds.

## Data flow

1. The timeline planner retains the authored rational clock and track order.
   It evaluates transforms only for active layers, sampling capped playback
   at a stride only when the timing grid allows it.
2. The native worker checks VideoToolbox hardware codec support. AVFoundation
   supplies NV12 pixel buffers. The system chooses the decoder implementation.
   Core Video maps the two planes into Metal without returning full video
   frames to JavaScript. Layers with matching source identity and timing
   share a reader. Identical sizes can reuse a scaled result within a frame.
3. Existing text, SVG, browser and external graphics renderers produce
   transparent rasters. The worker premultiplies alpha and keeps unchanged
   textures. Metal Performance Shaders handles downsampling. A render pass
   places and blends the layers over the canvas. Rotated and fractional
   placements use four-sample edge antialiasing in tile memory. A compute
   pass converts delivery pixels to limited-range BT.709 with centered 4:2:0 chroma.
4. Three shared buffers bound the queue. The worker sends ordered raw frames
   through a private FIFO to the existing FFmpeg encode and audio pipeline.
   This avoids a lossless encode and decode for each transformed layer.
   The FIFO still copies bytes. A requested still reads back RGBA once for
   PNG encoding and the normal frame validation.

### Caption memory

OpenCut measures text during planning and requests the PNG again when the
caption becomes active. The default text cache holds up to 64 entries and
16 MiB of PNG data, evicting the least recently used entries first. A long
subtitle track can therefore require a second rasterization. The Metal
plan keeps placement information without holding a PNG for every caption.

### Live Preview workers

On eligible systems, each Live Preview session warms its own Metal worker
at startup. Nearby seeks reuse decoder cursors. Changing the renderer or
backend invalidates both the revision and its cached playback sections.

For scrubbing, the Metal worker retains up to 32 MiB of PNG data between
requests to detect unchanged layers and avoid repeat uploads. The graphics
worker reuses up to four browser surfaces. Idle workers expire after five
seconds. A new source identity invalidates the decoder.

The browser coalesces uncached drag requests, and the scheduler can
interrupt speculative rendering for a requested frame. Playback with
audio still uses short MP4 windows and verified section reuse. Review mode
keeps its prepared movie. Cold browser startup, long GOP seeks, uncached
graphics and audio preparation can still delay playback.

## Reproduce the measurements

From a built checkout with FFmpeg, ffprobe, Python 3 and the existing
[React graphics browser](GRAPHICS.md#install-the-optional-react-browser),
use a fresh temporary directory. The script generates its own sources. It
runs each export in a separate CLI process with the VideoToolbox encoder.
Use a new label for each pass.

```sh
pnpm build
unset OPENCUT_PICTURE_BACKEND
work=$(mktemp -d)
export OPENCUT_PICTURE_PROFILE=1
OPENCUT_PICTURE_BACKEND=rust python3 scripts/benchmark-compositor.py "$work" reference
python3 scripts/benchmark-compositor.py "$work" automatic
python3 scripts/benchmark-compositor.py "$work" compare reference automatic
python3 scripts/benchmark-compositor.py "$work" live
python3 scripts/benchmark-compositor.py "$work" play
```

The inputs are two seconds of synthetic test patterns and 48 kHz sine
audio. HD runs at 1920×1080 and 30 fps. UHD runs at 3840×2160 and 60 fps.
Layers uses the same source on five tracks, four scaled translucent insets
and three opacity-animated titles. Titles uses two animated overlays at HD
and one at UHD. React draws a moving lower third with a per-frame label.
Independent uses the same layout as Layers with five separately encoded
videos, each inset using a distinct hue. The short tests include startup
and verification. They do not measure sustained encoding throughput.

The `compare` command checks decoded timestamps, sample counts, color tags,
compressed audio and video SSIM. The `live` run measures individual frame
requests. The `play` run requests the opening playback window immediately
after resolution. Set `OPENCUT_PICTURE_BACKEND=rust`
on either preview command for a software picture reference.

## Check rendering changes

From the built checkout, run these checks with the same browser installed.
Leave backend selection at its default so the tests can exercise fallback.

```sh
unset OPENCUT_PICTURE_BACKEND OPENCUT_PICTURE_PROFILE
node --import tsx --test tests/integration/metal-picture.native.spec.ts
node --import tsx --test tests/integration/anime-graphics.native.spec.ts tests/integration/video-graphics.native.spec.ts
pnpm test:live-preview
```

The Metal suite exercises 65 successive captions, one more than the text
cache entry limit, and checks the delivered frames after a PNG decode
failure. The graphics suites exercise cancellation, shutdown during startup
and Chromium crashes. Run the browser suite separately to check what the
viewer displays during scrubbing, playback and live edits.

## Results on one M1 Max

The test machine had 32 GiB of unified memory, macOS 27.2.1, Node 24.12.0
and FFmpeg 9.1. First, the unmodified checkout at `25d5cb10` was measured
before editing. Then the same fixtures ran with automatic selection.
These are single wall-clock observations in seconds.

| Export           | Original | Automatic |
| ---------------- | -------: | --------: |
| HD, plain video  |    1.438 |     2.371 |
| HD, eight layers |    5.020 |     2.373 |
| HD, two titles   |    3.441 |     1.878 |
| UHD, plain video |    3.111 |     3.156 |
| UHD, one title   |   11.058 |     3.405 |

In the original UHD title run, the CLI reported composition at 0.64 s,
encoding at 6.37 s and verification from 10.03 to 10.77 s. Preparing the
animated layer alone occupied 5.73 s before final encoding. With Metal the
corresponding markers were 0.63, 0.66, 2.40 and 3.14 s. Compositing now
overlaps encoding. Verification still took about 0.74 s. The GPU commands
in that run totaled 129 ms. Encoder input transfer, encoding and startup
remain significant. On React, browser capture still limits throughput.

### Repeated comparisons

Before the worker lifecycle refactor, three trials per path alternated
software and automatic selection in
A/B, B/A, A/B order **on the revised build**. This isolates path selection
while sharing the new scheduler and browser resource management. React and the
five-source case were added for this comparison. Both paths used H.264 VideoToolbox at the same
quality. Each wall time covers CLI launch through verified publication and
process exit. CPU seconds include the Python harness's child processes,
including the sampler. Peak RSS sums resident memory across the process
tree at roughly 50 ms intervals. It can double count shared pages and miss
brief peaks. GPU time is the sum of command buffer durations, and allocation
is the Metal device's reported allocation at the end of composition. It
overlaps unified memory. Values are medians. No power measurements were taken.

| Export                          | Wall seconds A → B | CPU seconds A → B | Peak MiB A → B | B frames/s | B GPU ms / MiB |   SSIM |
| ------------------------------- | -----------------: | ----------------: | -------------: | ---------: | -------------: | -----: |
| HD, plain                       |      1.448 → 1.532 |       1.96 → 2.11 |      341 → 319 |       39.2 |              — | 1.0000 |
| HD, eight layers                |      5.128 → 2.062 |      12.73 → 2.28 |      750 → 393 |       29.1 |       358 / 87 | 0.9926 |
| HD, five sources + three titles |      7.158 → 1.900 |      14.95 → 2.42 |      769 → 439 |       31.6 |      118 / 299 | 0.9917 |
| HD, two titles                  |      3.602 → 2.297 |       7.77 → 2.44 |      645 → 367 |       26.1 |       272 / 75 | 0.9955 |
| UHD, plain                      |      3.617 → 3.869 |       8.13 → 8.46 |      733 → 684 |       31.0 |              — | 1.0000 |
| UHD, one title                  |     11.371 → 5.710 |      28.61 → 6.72 |     1560 → 531 |       21.0 |      119 / 330 | 0.9965 |
| HD, React                       |      4.740 → 4.632 |       8.77 → 5.03 |      979 → 823 |       13.0 |        30 / 72 | 0.9959 |

Plain exports used FFmpeg in both columns and ran 6–7% slower in the
automatic samples. The timed ranges overlap. React wall time also overlapped.
UHD title times varied from 3.81 to 6.36 s on Metal and 10.85 to 11.56 s
on the reference path. Even the best UHD run was slower than real time.
The five-source trials ran separately and ranged from 5.58 to 7.20 s
on the software path and 1.84 to 2.93 s on Metal. Compare each row
against its own reference. Host load varied across the runs.

In the first repeated pair for each case, decoded video and audio timestamps,
audio frame sample counts, color tags and AAC payload hashes matched. SSIM
compares decoded output after encoding. At frame 29 the uncompressed RGB
PSNR against FFmpeg was 55.6 dB for HD with titles and 36.4 dB for the
scaled multilayer scene. The fractional-rate regression test compares
a rotated, cropped overlay on both sides of a cut, verifies the delivery
grid and requires identical decoded audio. It also exercises software retry after
a native decoder refusal and checks that forced Metal leaves no output or
scratch files on failure. These checks do not establish pixel identity
across all projects.

### Live Preview

Each trial started a new local server with an empty cache at 960×540 and
30 fps on the eight-layer timeline. Latencies include the HTTP request and
PNG bytes, excluding browser decode and paint. The original checkout took
429 ms for the first image, a median 380 ms for three seeks and 397 ms for
eight sequential requests. The repeated comparison below includes three
sessions per path, nine nonsequential seeks (41, 5, 29) and 24 sequential
requests (30 through 37). Playback was measured separately in three cold
sessions per path, requesting the first ten frames as a movie.

| Median                                           | Software picture | Automatic |
| ------------------------------------------------ | ---------------: | --------: |
| Resolve project on launch, scrub trials          |           545 ms |    704 ms |
| First PNG after resolution                       |           420 ms |    323 ms |
| Nonsequential PNG                                |           437 ms |     47 ms |
| Sequential PNG                                   |           467 ms |     23 ms |
| Opening movie after resolution                   |           670 ms |    457 ms |
| Launch to playback-ready status, playback trials |          2.715 s |   1.520 s |
| Playback process tree peak                       |          663 MiB |   450 MiB |

Cold startup remains a separate cost. The shorter frame times apply once
the session has the project and a warm worker. The playback-ready status
measures server readiness. Browser playback also needs buffering and decode.

In Chromium, the window-continuity test measured 0.0 ms of audio dropout
across two boundaries and 33.3 and 49.9 ms of extra video presentation
time. A separate test hid the playback movie and held a drag response
until pointer release. The browser requested one exact frame and used it
on release. The long-GOP variable-rate test took 212 ms to show a muted
scrub sample and another 76 ms after release to show the exact frame.
