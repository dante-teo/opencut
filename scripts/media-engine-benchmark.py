#!/usr/bin/env python3
"""Measure the audio-dependent preview, MP4 index and software export workflows."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
import platform
from pathlib import Path
import re
import resource
import runpy
import select
import shutil
import signal
import statistics
import subprocess
import time
import tempfile
from urllib.error import HTTPError
from urllib.parse import quote
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
GENERATED = ROOT / "tests/fixtures/generated"
CASES = ("spectrum", "index", "render", "authoring", "planning", "embedded", "picture-selection")


def ffmpeg(*options):
    return subprocess.check_output(["ffmpeg", "-v", "error", "-nostdin", *options])


def write_definition(path, value):
    path.write_text("export default " + json.dumps(value) + ";\n", encoding="utf-8")


def benchmark_module(entry, package, filename="index.js"):
    cli = entry.parent.parent
    candidates = [entry.parent / "node_modules" / "@opencut" / package,
                  cli / "node_modules" / "@opencut" / package]
    if cli.name == "cli" and cli.parent.name == "apps":
        candidates.append(cli.parent.parent / "packages" / package)
    for candidate in candidates:
        module = candidate / "dist" / filename
        if module.is_file():
            return json.dumps(module.resolve().as_uri())
    raise FileNotFoundError(f"The selected CLI build has no built @opencut/{package}/{filename}.")


def make_projects(cases):
    frames = 30 * 480
    if "spectrum" in cases:
        ffmpeg("-f", "lavfi", "-i", "sine=f=221:sample_rate=48000:d=480", "tōne.wav")
    if {"render", "render-process-starts", "render-cancellation", "codec-waits",
        "rotated-video", "animated-video"}.intersection(cases):
        ffmpeg(
            "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30000/1001:d=3",
            "-threads", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "plate.mp4",
        )
    if "cut-export" in cases:
        ffmpeg("-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=6",
               "-f", "lavfi", "-i", "sine=d=6", "-c:v", "libx264",
               "-preset", "veryfast", "cuts.mp4")
        ffmpeg("-stream_loop", "39", "-i", "cuts.mp4", "-map", "0:v",
               "-c", "copy", "late.mp4")
        # Compare equal output work while varying decoder lead-in and input count.
        for name, starts in (("single", [0]), ("reverse-cuts", [150, 120, 90, 60, 30, 0]),
                             ("late", [7000])):
            length = 180 // len(starts)
            source = "late.mp4" if name == "late" else "cuts.mp4"
            write_definition(Path(name + ".video.ts"), {
                "version": 3,
                "canvas": {"width": 1920, "height": 1080, "frameRate": 30, "durationFrames": 180},
                "assets": {"plate": {"kind": "video", "path": source}},
                "tracks": [{"id": "picture", "type": "video", "clips": [
                    {"asset": "plate", "at": i * length, "sourceIn": start, "sourceOut": start + length}
                    for i, start in enumerate(starts)
                ]}],
            })
    if "portrait-render" in cases:
        ffmpeg(
            "-f", "lavfi", "-i", "testsrc2=s=360x640:r=30000/1001:d=3",
            "-threads", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "portrait.mp4",
        )
    if "index" in cases:
        ffmpeg(
            "-f", "lavfi", "-i", "testsrc2=s=32x32:r=30:d=300",
            "-threads", "2", "-c:v", "libx264", "long.mp4",
        )
    if "asset-probes" in cases:
        assets = [f"source-{index:02}" for index in range(24)]
        ffmpeg("-f", "lavfi", "-i", "testsrc2=s=96x64:r=24:d=1",
               "-threads", "1", "-c:v", "libx264", f"{assets[0]}.mp4")
        for asset in assets[1:]:
            shutil.copyfile(f"{assets[0]}.mp4", f"{asset}.mp4")
        write_definition(Path("asset-probes.video.ts"), {
            "canvas": {"width": 192, "height": 108, "frameRate": 24,
                       "durationFrames": len(assets)},
            "assets": {asset: {"kind": "video", "path": f"{asset}.mp4"} for asset in assets},
            "tracks": [{"type": "video", "clips": [
                {"asset": asset, "at": i, "sourceOut": 1} for i, asset in enumerate(assets)
            ]}],
        })
    write_definition(Path("spectrum.video.ts"), {
        "version": 3,
        "canvas": {
            "width": 192, "height": 108, "frameRate": 30,
            "durationFrames": frames, "backgroundColor": "#101818",
        },
        "assets": {
            "input": {"kind": "audio", "path": "tōne.wav"},
            "view": {
                "kind": "graphic", "renderer": "scene", "durationFrames": frames,
                "audioAnalysis": {
                    "version": 1, "source": "mix", "window": 4096,
                    "hop": 256, "waveform": 16, "bins": 48,
                },
                "scene": {
                    "version": 1, "units": "px",
                    "children": [{
                        "id": "fft", "type": "audio", "mode": "spectrum",
                        "x": 0, "y": 10, "width": 192, "height": 90,
                        "gain": 10, "color": "#55ffee",
                    }],
                },
            },
        },
        "tracks": [
            {"id": "picture", "type": "video", "clips": [
                {"asset": "view", "at": 0, "sourceOut": frames},
            ]},
            {"id": "sound", "type": "audio", "clips": [
                {"asset": "input", "at": 0, "sourceOut": frames},
            ]},
        ],
    })
    ordinary_cuts = {
        "version": 3,
        "canvas": {"width": 640, "height": 360, "frameRate": 30, "durationFrames": 72},
        "assets": {"plate": {"kind": "video", "path": "plate.mp4"}},
        "tracks": [{"id": "picture", "type": "video", "clips": [
            {"asset": "plate", "at": 0, "sourceIn": 6, "sourceOut": 42},
            {"asset": "plate", "at": 36, "sourceIn": 30, "sourceOut": 66},
        ]}],
    }
    write_definition(Path("media.video.ts"), ordinary_cuts)
    if "codec-waits" in cases:
        clips = ordinary_cuts["tracks"][0]["clips"]
        write_definition(Path("codec-waits.video.ts"), {
            **ordinary_cuts,
            "tracks": [{"id": "picture", "type": "video", "clips": [
                {**clip, "visual": {"rotation": 7, "opacity": 0.8}}
                for clip in clips
            ]}],
        })
    if "render-cancellation" in cases:
        clip = ordinary_cuts["tracks"][0]["clips"][0]
        write_definition(Path("cancellation.video.ts"), {
            **ordinary_cuts,
            "canvas": {**ordinary_cuts["canvas"], "durationFrames": 720},
            "tracks": [{"id": "picture", "type": "video", "clips": [
                {**clip, "at": index * 36} for index in range(20)
            ]}],
        })
    if "portrait-render" in cases:
        write_definition(Path("portrait.video.ts"), {
            **ordinary_cuts,
            "canvas": {**ordinary_cuts["canvas"], "width": 360, "height": 640},
            "assets": {"plate": {"kind": "video", "path": "portrait.mp4"}},
        })
    for variant in ("rotated-video", "animated-video"):
        if variant not in cases:
            continue
        for width, height in ((1920, 1080), (3840, 2160)):
            inset = {
                "id": "inset", "asset": "plate", "at": 0, "sourceOut": 48,
                "visual": {"x": -width / 4, "y": height / 6, "scale": 0.31,
                           "rotation": 17, "opacity": 0.76,
                           "crop": {"left": 0.07, "top": 0.09, "right": 0.12, "bottom": 0.11}},
            }
            if variant == "animated-video":
                inset["keyframes"] = {
                    channel: [
                        {"time": {"numerator": 0, "denominator": 1}, "value": first,
                         "easing": "ease-in-out"},
                        {"time": {"numerator": 3, "denominator": 2}, "value": last,
                         "easing": "linear"},
                    ]
                    for channel, (first, last) in {
                        "x": (-width / 3, -width / 4), "y": (height / 6, height / 4),
                        "scale": (0.25, 0.32), "rotation": (17, -21),
                    }.items()
                }
            write_definition(Path(f"{variant}-{height}.video.ts"), {
                "canvas": {"width": width, "height": height, "frameRate": 24, "durationFrames": 48,
                           "backgroundColor": "#203750"},
                "assets": ordinary_cuts["assets"],
                "tracks": [{"id": "picture", "type": "video", "clips": [inset]}],
            })
    if "held-transform" in cases:
        write_definition(Path("held-transform.video.ts"), {
            "canvas": {"width": 1920, "height": 1080, "frameRate": 24, "durationFrames": 72},
            "tracks": [
                {"id": f"track-{track}", "type": "text", "clips": [
                    {"id": f"title-{track}-{index}", "at": index * 24, "duration": 24,
                     "visual": {"x": track * 76 - 115, "y": track * 100 - 150,
                                "rotation": 7 - track * 3, "opacity": 0.65},
                     "text": {"content": f"Title {track} / {index}", "fontSize": 90}}
                    for index in range(3)
                ]}
                for track in range(4)
            ],
        })
    if "held-overlay" in cases:
        Path("overlay.svg").write_text(
            '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">'
            '<rect x="12" y="10" width="288" height="152" rx="10" fill="#ec38ab" opacity=".57"/>'
            '<circle cx="88" cy="60" r="34" fill="#feda29" opacity=".34"/></svg>',
            encoding="utf-8",
        )
        ffmpeg("-f", "lavfi", "-i", "color=0x81beed@0.43:s=160x96,format=rgba",
               "-frames:v", "1", "-threads", "1", "overlay.png")
        write_definition(Path("held-overlay.video.ts"), {
            "canvas": {"width": 1920, "height": 1080, "frameRate": 24, "durationFrames": 72},
            "assets": {
                "panel": {"kind": "graphic", "renderer": "svg", "path": "overlay.svg"},
                "image": {"kind": "image", "path": "overlay.png"},
            },
            "tracks": [
                {"id": f"overlay-{track}", "type": "video", "clips": [
                    {"asset": ("panel", "image")[track % 2], "at": index * 24,
                     "duration": 24,
                     "visual": {"x": track * 185 - 300, "y": track * 77 - 106,
                                "scale": 0.55, "rotation": 3 + track * 7}}
                    for index in range(3)
                ]}
                for track in range(4)
            ],
        })


def authoring_benchmark(entry, work, runs):
    # Keep a real local module allocation reachable from each imported namespace.
    # The result itself is small and every iteration compiles the public SDK entry.
    (work / "local.ts").write_text(
        "export const values = new Array(131072).fill(42);\n", encoding="utf-8",
    )
    (work / "authoring.video.ts").write_text(
        "import { values } from './local.ts';\n"
        "export default { name: String(values[0]), canvas: { width: 192, height: 108, "
        "frameRate: 30, durationFrames: 1 }, tracks: [] };\n", encoding="utf-8",
    )
    script = work / "authoring.mjs"
    script.write_text("""
import assert from 'node:assert/strict';
import { compileVideo } from """ + benchmark_module(entry, "sdk") + """;

const retained = [];
const compileMs = [];
for (let i = 1; i <= 160; i++) {
  const started = performance.now();
  const video = await compileVideo('authoring.video.ts', {
    processing: { cacheDirectory: 'authoring-cache' },
  });
  assert.equal(video.project.metadata.name, '42');
  if (i > 20) compileMs.push(performance.now() - started);
  if (i % 20 === 0) {
    global.gc();
    const { heapUsed, rss } = process.memoryUsage();
    retained.push({ compilations: i, heapUsed, rss });
  }
}
console.log(JSON.stringify({ retained, compileMs }));
""", encoding="utf-8")
    rows = []
    for _ in range(runs):
        started = time.monotonic()
        row = json.loads(subprocess.check_output(["node", "--expose-gc", str(script)]))
        row["elapsedSeconds"] = time.monotonic() - started
        row["compileMedianMs"] = statistics.median(row["compileMs"])
        row["compileP95Ms"] = statistics.quantiles(row["compileMs"], n=100, method="inclusive")[94]
        rows.append(row)
    return rows


def make_maximum_timeline(work):
    def at(frame):
        return {"numerator": frame * 1001, "denominator": 60_000}

    write_definition(work / "maximum.video.ts", {
        "canvas": {"width": 1080, "height": 1920,
                   "frameRate": {"numerator": 60_000, "denominator": 1001},
                   "durationFrames": 35_964},
        "tracks": [{"type": "text", "clips": [{
            "id": f"title-{index}", "at": index * 120, "duration": 120,
            "text": {"content": f"Title {index}"},
        }]} for index in range(128)],
        "subtitles": {
            "style": {"fontSize": 32},
            "cues": [{"id": f"caption-{index}", "text": f"Caption {index}",
                      "start": at(index), "end": at(index + 1)} for index in range(20_000)],
        },
    })


def planning_benchmark(entry, work, runs):
    make_maximum_timeline(work)
    script = work / "planning.mjs"
    script.write_text("""
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compileVideo } from """ + benchmark_module(entry, "sdk") + """;
import { planProjectRender } from """ + benchmark_module(entry, "core") + """;

const rows = [];
for (let i = 0; i < 6; i++) {
  const before = performance.now();
  const video = await compileVideo('maximum.video.ts', {
    preview: true,
    processing: { cacheDirectory: 'planning-cache' },
  });
  const compiled = performance.now();
  const plan = planProjectRender(video.project);
  const planned = performance.now();
  assert.equal(plan.frameCount, 35964);
  assert.equal(plan.visualClips.length, 20128);
  rows.push({
    compileMs: compiled - before,
    planMs: planned - compiled,
    planSha256: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
  });
}
console.log(JSON.stringify(rows));
""", encoding="utf-8")
    return [json.loads(subprocess.check_output(["node", str(script)])) for _ in range(runs)]


def layout_benchmark(entry, work, runs):
    write_definition(work / "layout.video.ts", {
        "canvas": {"width": 320, "height": 180, "frameRate": 60, "durationFrames": 36000},
        "tracks": [{"type": "text", "clips": [
            {"id": "title", "at": 0, "duration": 36000, "text": {"content": "OpenCut", "fontSize": 24}},
        ]}],
        "layoutAssertions": [{"id": "inside", "kind": "inside", "target": {"clip": "title"}}],
    })
    script = work / "layout.mjs"
    script.write_text("""
import assert from 'node:assert/strict';
import { compileVideo, inspectVideoLayout } from """ + benchmark_module(entry, "sdk") + """;
const video = await compileVideo('layout.video.ts');
const samples = [];
for (let i = 0; i < 11; i++) {
  const start = performance.now();
  const { ok, checks: [check] } = await inspectVideoLayout(video);
  samples.push(performance.now() - start);
  assert.ok(ok);
  assert.deepEqual([check.frame, check.framesChecked, check.deviationPixels], [0, 36000, 0]);
}
console.log(JSON.stringify(samples));
""", encoding="utf-8")
    rows = []
    for _ in range(runs):
        samples = json.loads(subprocess.check_output(["node", str(script)]))
        rows.append({"firstMs": samples[0], "warmMedianMs": statistics.median(samples[1:])})
    return rows


def timeline_sample_benchmark(entry, work, runs):
    make_maximum_timeline(work)
    script = work / "timeline-sample.mjs"
    script.write_text("""
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compileVideo, previewVideo } from """ + benchmark_module(entry, "sdk") + """;

const video = await compileVideo('maximum.video.ts', { preview: true });
const preview = previewVideo(video);
const hash = createHash('sha256');
const samplesMs = [];
for (let i = 0; i < 40; i++) {
  const frame = (i * 2039) % 20000;
  const before = performance.now();
  const sample = preview.inspectFrame(frame);
  samplesMs.push(performance.now() - before);
  assert.equal(sample.frame, frame);
  assert.ok(sample.visualClips.some((clip) => clip.id === `caption-${frame}`));
  hash.update(JSON.stringify(sample, (key, value) => key === 'path' ? undefined : value));
}
console.log(JSON.stringify({ samplesMs, sha256: hash.digest('hex') }));
""", encoding="utf-8")
    rows = []
    for _ in range(runs):
        row = json.loads(subprocess.check_output(["node", str(script)]))
        row["warmMedianMs"] = statistics.median(row["samplesMs"][1:])
        row["warmP95Ms"] = statistics.quantiles(row["samplesMs"][1:], n=100, method="inclusive")[94]
        rows.append(row)
    return rows


def live_timeline_benchmark(entry, work, runs):
    make_maximum_timeline(work)
    script = work / "live-timeline.mjs"
    script.write_text("""
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compileVideo } from """ + benchmark_module(entry, "sdk") + """;
import { liveTimeline } from """ + benchmark_module(entry, "core", "video-live.js") + """;

const { project, definition } = await compileVideo('maximum.video.ts', {
  preview: true,
  processing: { cacheDirectory: 'live-timeline-cache' },
});
const samplesMs = [];
const hashes = new Set();
for (let i = 0; i < 16; i++) {
  const started = performance.now();
  const timeline = liveTimeline(project, definition);
  samplesMs.push(performance.now() - started);
  assert.equal(timeline.frameCount, 35964);
  const subtitles = timeline.tracks.filter(({ kind }) => kind === 'subtitle');
  assert.equal(subtitles.length, 1);
  assert.equal(subtitles[0].items.length, 20000);
  assert.equal(subtitles[0].items.at(-1).end, 20000);
  hashes.add(createHash('sha256').update(JSON.stringify(timeline)).digest('hex'));
}
assert.equal(hashes.size, 1);
console.log(JSON.stringify({ samplesMs, sha256: [...hashes][0] }));
""", encoding="utf-8")
    rows = []
    for _ in range(runs):
        row = json.loads(subprocess.check_output(["node", str(script)]))
        row["warmMedianMs"] = statistics.median(row["samplesMs"][1:])
        row["warmP95Ms"] = statistics.quantiles(row["samplesMs"][1:], n=100, method="inclusive")[94]
        rows.append(row)
    return rows


def embedded_benchmark(entry, work, runs):
    source = work / "embedded.mp4"
    ffmpeg(
        "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=3",
        "-vf", r"select=not(between(n\,18\,31))", "-fps_mode", "vfr",
        "-threads", "2", "-c:v", "libx264", "-bf", "3", str(source),
    )
    script = work / "embedded.mjs"
    script.write_text("""
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as media from """ + benchmark_module(entry, "media") + """;
const { createEmbeddedMediaSampler, decodeStillFrame, probeMedia } = media;

const source = await probeMedia('embedded.mp4');
const clock = [0n, 15n, 22n, 37n, 8n, 57n];
const sequential = Array.from({length: 60}, (_, frame) => BigInt(frame));
const results = {};
for (const mode of process.argv.slice(2)) {
  const useSampler = mode === 'cached' || mode === 'sequentialWindow';
  if (useSampler && !createEmbeddedMediaSampler) {
    results[mode] = { skipped: 'The selected build predates reusable embedded sampling.' };
    continue;
  }
  const sample = createEmbeddedMediaSampler?.();
  const started = performance.now();
  const hash = createHash('sha256');
  const forward = mode.startsWith('sequential');
  for (let pass = 1n; pass <= (forward ? 1n : 5n); pass++) {
    for (const frame of forward ? sequential : clock) {
      const time = { numerator: frame * pass, denominator: 24n * pass };
      const resource = useSampler
        ? await sample(source, 'benchmark-source', time)
        : 'data:image/png;base64,' + (await decodeStillFrame(source, time, false)).toString('base64');
      hash.update(resource);
    }
  }
  results[mode] = { elapsedMs: performance.now() - started, sha256: hash.digest('hex') };
}
if (createEmbeddedMediaSampler) {
  assert.equal(results.cached.sha256, results.oneShot.sha256);
  assert.equal(results.sequentialWindow.sha256, results.sequentialOneShot.sha256);
}
console.log(JSON.stringify(results));
""", encoding="utf-8")
    cases = ("oneShot", "cached", "sequentialOneShot", "sequentialWindow")
    return [json.loads(subprocess.check_output(
        ["node", str(script), *(cases if index % 2 == 0 else reversed(cases))]
    )) for index in range(runs)]


def picture_selection_benchmark(entry, work, runs):
    script = work / "picture-selection.mjs"
    script.write_text("""
import { createHash } from 'node:crypto';
import { nativeKernels } from """ + benchmark_module(entry, "media", "native-kernels.js") + """;

const kernels = nativeKernels();
if (!kernels.PictureInputIndex && !kernels.selectPictureInputs) {
  console.log(JSON.stringify({ skipped: 'The selected build predates indexed picture selection.' }));
  process.exit(0);
}
const ranges = Array.from({ length: 600 }, (_, frame) => ({
  startFrame: frame * 100, endFrame: frame * 100 + 100,
}));
const clips = [
  ...Array.from({ length: 128 }, (_, i) => ({
    id: 'clip-' + i, startFrame: i * 460, endFrame: (i + 1) * 460,
  })),
  ...Array.from({ length: 20_000 }, (_, i) => ({
    id: 'cue-' + i, startFrame: i * 3, endFrame: i * 3 + 3,
  })),
];
const transitions = Array.from({ length: 127 }, (_, i) => ({
  startFrame: (i + 1) * 460 - 12, endFrame: (i + 1) * 460 + 12,
  members: ['clip-' + i, 'clip-' + (i + 1)],
}));
const rows = [];
for (let round = 0; round <= Number(process.argv[2]); round++) {
  const started = performance.now();
  const index = kernels.PictureInputIndex
    ? new kernels.PictureInputIndex(clips, transitions)
    : undefined;
  const selected = ranges.map((range) => index
    ? index.select(range)
    : kernels.selectPictureInputs(clips, transitions, range));
  const elapsedMs = performance.now() - started;
  if (round > 0) rows.push({
    elapsedMs,
    sha256: createHash('sha256').update(JSON.stringify(selected)).digest('hex'),
  });
}
console.log(JSON.stringify(rows));
""", encoding="utf-8")
    return json.loads(subprocess.check_output(["node", str(script), str(runs)]))


def watch_idle_benchmark(entry, work, runs):
    if platform.system() != "Linux" or not shutil.which("strace"):
        return {"skipped": "Idle stat counts require Linux and strace."}
    inputs = work / "watch-inputs"
    inputs.mkdir()
    imports = []
    for i in range(96):
        name = f"source-{i}.ts"
        (inputs / name).write_text(f"export const value = {i};\n", encoding="utf-8")
        imports.append(f"import {{ value as source{i} }} from './{name}';")
    fixture = inputs / "watch.video.ts"
    fixture.write_text("\n".join(imports) + "\nexport default " + json.dumps({
        "canvas": {"width": 96, "height": 64, "frameRate": 24, "durationFrames": 1},
        "tracks": [],
    }) + ";\n", encoding="utf-8")
    rows = []
    for i in range(runs):
        trace = work / f"watch-{i}.trace"
        with (work / f"watch-{i}.stderr").open("w+") as diagnostics:
            process = subprocess.Popen([
                "strace", "-f", "-qq", "-ttt", "-e", "trace=statx,newfstatat,stat,lstat",
                "-o", str(trace), "node", str(entry), "preview", str(fixture),
                "--watch", "--ui", "--no-open", "--json",
            ], stdout=subprocess.PIPE, stderr=diagnostics, start_new_session=True)
            try:
                if not select.select([process.stdout], [], [], 15)[0]:
                    raise RuntimeError("Timed out waiting for the watch URL.")
                session = process.stdout.readline()
                if not session:
                    diagnostics.seek(0)
                    reason = diagnostics.read()
                    if "ptrace" in reason and "Operation not permitted" in reason:
                        return {"skipped": "The execution environment denied ptrace."}
                    raise RuntimeError(reason)
                status_url = json.loads(session)["statusUrl"]
                deadline = time.monotonic() + 15
                while True:
                    with urllib.request.urlopen(status_url, timeout=2) as response:
                        status = json.load(response)
                    if status["buildStatus"] == "succeeded":
                        break
                    if status["buildStatus"] == "failed" or time.monotonic() >= deadline:
                        raise RuntimeError(f"Watch benchmark did not build its fixture: {status}")
                    time.sleep(0.05)
                time.sleep(1)
                started = time.time()
                time.sleep(4)
                finished = time.time()
            finally:
                if process.poll() is None:
                    children = Path(f"/proc/{process.pid}/task/{process.pid}/children")
                    pids = children.read_text().split() if children.exists() else []
                    for pid in pids:
                        try:
                            os.kill(int(pid), signal.SIGTERM)
                        except ProcessLookupError:
                            pass
                    try:
                        process.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait()
        timestamps = (
            line.split(maxsplit=2)[1]
            for line in trace.read_text().splitlines()
            if str(inputs) in line and len(line.split(maxsplit=2)) == 3
        )
        stats = sum(started <= float(stamp) < finished for stamp in timestamps)
        rows.append({"seconds": finished - started, "sourceStatCalls": stats})
    return rows


def watch_decodes_benchmark(entry, work, runs, helpers, shared_source=False):
    """Keep the first playback render busy while a timeline requests clip media."""
    if not Path("preview-4k.mp4").exists():
        ffmpeg("-f", "lavfi", "-i", "testsrc2=s=3840x2160:r=24:d=1.5",
               "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2", "preview-4k.mp4")
        ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=3", "preview-tone.wav")
    count = 7 if shared_source else 6
    footage = [f"view-{index}" for index in range(count)]
    for name in footage:
        shutil.copyfile("preview-4k.mp4", name + ".mp4")
    label = "watch-source-queue" if shared_source else "watch-decodes"
    definition = work / (label + ".video.ts")
    offsets = [at * 2 if shared_source and at < 6 else 0 for at in range(count)]
    if shared_source:
        tools = work / "slow-preview-probe"
        tools.mkdir()
        probe = tools / "ffprobe"
        probe.write_text('''#!/bin/sh
case " $* " in
  *" -show_entries frame=best_effort_timestamp "*)
    if mkdir "$OPENCUT_BENCH_PROBE_STARTED" 2>/dev/null; then sleep 2; fi
    ;;
esac
exec "$OPENCUT_BENCH_FFPROBE" "$@"
''', encoding="utf-8")
        probe.chmod(0o755)
    write_definition(definition, {
        "canvas": {"width": 3840, "height": 2160, "frameRate": 24, "durationFrames": count * 24},
        "assets": {**{name: {"kind": "video", "path": name + ".mp4"} for name in footage},
                   "tone": {"kind": "audio", "path": "preview-tone.wav"}},
        "tracks": [
            {"type": "video", "clips": [{"id": "clip-" + name,
                                           "asset": footage[0] if shared_source and at < 6 else name,
                                           "at": at * 24, "sourceIn": offsets[at], "sourceOut": offsets[at] + 24,
                                           "visual": {"scale": 0.7, "rotation": 7 - at * 2}}
                                          for at, name in enumerate(footage)]},
            {"type": "audio", "clips": [{"id": "sound-a", "asset": "tone", "at": 0, "sourceOut": 36},
                                        {"id": "sound-b", "asset": "tone", "at": 36, "sourceIn": 36, "sourceOut": 72}]},
        ],
    })

    def get(url):
        with urllib.request.urlopen(url, timeout=4) as response:
            return json.load(response)

    def decode(url):
        started = time.monotonic()
        for retry in range(7):
            try:
                with urllib.request.urlopen(url, timeout=18) as response:
                    data = response.read()
                    if response.status != 200 or not data:
                        raise RuntimeError(f"Invalid clip preview at {url}")
                    return {"ms": (time.monotonic() - started) * 1000,
                            "retries": retry, "sha256": hashlib.sha256(data).hexdigest()}
            except HTTPError as error:
                if error.code != 503 or retry == 6:
                    raise
                time.sleep(min(0.1 * (2 ** retry), 1))

    rows = []
    for run in range(runs):
        scratch = work / f"{label}-{run}"
        scratch.mkdir()
        env = {**os.environ, "TMPDIR": str(scratch)}
        if shared_source:
            marker = scratch / "probe-started"
            env.update(PATH=str(tools) + os.pathsep + env["PATH"],
                       OPENCUT_BENCH_PROBE_STARTED=str(marker),
                       OPENCUT_BENCH_FFPROBE=shutil.which("ffprobe"))
        observed = set()
        peak_rss = 0
        with (work / f"{label}-{run}.stderr").open("w+") as diagnostics:
            child = subprocess.Popen([
                "node", str(entry), "preview", str(definition), "--watch", "--ui", "--no-open",
                "--quality", "fast", "--size", "1920", "--json", "--recipe-cache", str(scratch / "recipes"),
            ], stdout=subprocess.PIPE, stderr=diagnostics, start_new_session=True,
                env=env)
            try:
                if not select.select([child.stdout], [], [], 15)[0]:
                    raise RuntimeError("Timed out waiting for the clip decode benchmark URL.")
                line = child.stdout.readline()
                if not line:
                    diagnostics.seek(0)
                    raise RuntimeError(diagnostics.read())
                url = json.loads(line)["url"]
                deadline = time.monotonic() + 40
                while True:
                    snapshot = get(url + "snapshot")
                    version = snapshot.get("candidate") or snapshot.get("lastGood")
                    if version and version.get("revision"):
                        break
                    if snapshot.get("error") or time.monotonic() > deadline:
                        raise RuntimeError(f"Clip decode benchmark did not resolve: {snapshot}")
                    time.sleep(0.05)
                endpoints = {}
                for track in version["timeline"]["tracks"]:
                    for item in track["items"]:
                        path = f"/{version['generation']}/{quote(item['id'], safe='')}"
                        for kind in ("thumbnail", "waveform"):
                            available = "hasThumbnails" if kind == "thumbnail" else "hasWaveform"
                            if item.get(available):
                                suffix = "/1" if kind == "thumbnail" else ""
                                endpoints[item["id"]] = url + kind + path + suffix
                if len(endpoints) != count + 2:
                    raise RuntimeError(f"Unexpected clip previews: {list(endpoints)}")
                started = time.monotonic()
                with ThreadPoolExecutor(max_workers=len(endpoints)) as pool:
                    if shared_source:
                        first = "clip:clip-view-0"
                        decoding = pool.submit(decode, endpoints.pop(first))
                        deadline = time.monotonic() + 10
                        while not marker.exists():
                            if decoding.done() or time.monotonic() > deadline:
                                raise RuntimeError("Expected a slow thumbnail index.")
                            time.sleep(0.02)
                        independent = endpoints.pop("clip:clip-view-6")
                    futures = {name: pool.submit(decode, address) for name, address in endpoints.items()}
                    if shared_source:
                        time.sleep(0.15)  # Let the same-source requests join the in-flight probe.
                        futures[first] = decoding
                        futures["clip:clip-view-6"] = pool.submit(decode, independent)
                    while not all(task.done() for task in futures.values()):
                        peak_rss = max(peak_rss, helpers["rss"](child.pid, observed))
                        time.sleep(0.05)
                    decoded = {name: future.result() for name, future in futures.items()}
                rows.append({"elapsedSeconds": time.monotonic() - started,
                             "treePeakRssBytes": peak_rss, "clipMedia": decoded})
            finally:
                child.send_signal(signal.SIGINT)
                try:
                    child.wait(timeout=12)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
                    raise
    return rows


def recipe_pipe_benchmark(entry, work, runs, measure):
    # Forward real raw frames and check the paired scene/timing records through
    # the same descriptor that a VideoToolbox worker receives.
    worker = work / "recipe-passthrough.py"
    worker.write_text('''import os, sys
from pathlib import Path
size = 640 * 360 * 3 // 2
frames = 0
with os.fdopen(3, "r") as timing:
    while line := timing.readline():
        assert f"frame:{frames:<4}" in line, line
        assert timing.readline().startswith("lavfi.scd.score=")
        frame = sys.stdin.buffer.read(size)
        assert len(frame) == size
        sys.stdout.buffer.write(frame)
        frames += 1
assert frames == 48 and not sys.stdin.buffer.read(1)
Path(sys.argv[1]).write_text(str(frames))
''', encoding="utf-8")
    scenario = work / "recipe-pipe.mjs"
    scenario.write_text(r'''
import { runRecipeProcess } from ''' + benchmark_module(entry, "media", "recipe-process.js") + r''';
const [python, worker, output, frameCount] = process.argv.slice(2);
let events = 0;
await runRecipeProcess({
  label: 'synthetic recipe pipeline', timingPipe: output + '.frames',
  decoder: ['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24:d=2', '-vf',
    "scdet,metadata=mode=print:key=lavfi.scd.score:file='pipe\\:3':direct=1",
    '-f', 'rawvideo', 'pipe:1'],
  worker: { executable: python, args: [worker, frameCount] },
  encoder: ['-f', 'rawvideo', '-pixel_format', 'yuv420p', '-video_size', '640x360',
    '-framerate', '24', '-i', 'pipe:0', '-c:v', 'ffv1', '-threads:v', '1', output],
}, { maxTemporaryBytes: 64 * 1024 ** 2, maxNativeBytes: 512 * 1024 ** 2,
  maxBufferedFrames: 24, maxPixels: 640 * 360, timeoutMs: 10000 },
  new AbortController().signal, () => events++);
console.log(JSON.stringify({ events }));
''', encoding="utf-8")
    rows = []
    python = shutil.which("python3")
    for index in range(runs):
        output = work / f"recipe-pipe-{index}.mkv"
        count = work / f"recipe-pipe-{index}.frames"
        row = measure(["node", str(scenario), python, str(worker), str(output), str(count)],
                      work, work / "scratch", f"recipe-pipe-{index}", 2 * 1024**3, 2 * 1024**3)
        if row["exitCode"] or count.read_text() != "48":
            raise RuntimeError((work / f"recipe-pipe-{index}.stderr").read_text())
        row["picture"] = ffmpeg("-i", str(output), "-map", "0:v:0", "-f", "hash", "-").decode().strip()
        rows.append(row)
    return rows


def render_process_starts(entry, work, runs, project="media"):
    if platform.system() != "Linux" or not shutil.which("strace"):
        return {"skipped": "Render process counts require Linux and strace."}
    rows = []
    for i in range(runs):
        trace = work / f"render-execs-{project}-{i}.trace"
        output = work / f"render-execs-{project}-{i}.mp4"
        result = subprocess.run([
            "strace", "-ff", "-qq", "-y", "-e",
            "trace=execve,openat,read,pread64,readv,write,pwrite64,writev,copy_file_range,wait4,waitid",
            "-o", str(trace),
            "node", str(entry), "render", project + ".video.ts", "--encoder", "software",
            "--quality", "fast", "--width", "1920", "--height", "1080",
            "--output", str(output), "--json",
        ], capture_output=True, text=True, timeout=60)
        if result.returncode:
            if "ptrace" in result.stderr and "Operation not permitted" in result.stderr:
                return {"skipped": "The execution environment denied ptrace."}
            raise RuntimeError(result.stderr)
        processes = [
            file.read_text(errors="replace").splitlines()
            for file in work.glob(trace.name + ".*")
        ]
        lines = [line for events in processes for line in events]
        execs = [line for line in lines if "execve(\"" in line]
        plan_opens = [
            line for line in lines
            if re.search(r'openat\(.*\.opencut-picture-[\da-f-]+\.json"', line)
        ]
        plan_writes = [
            int(match[1]) for line in lines
            if (match := re.search(r'write\(\d+<[^>]*\.opencut-picture-[\da-f-]+\.json>.* = (\d+)$', line))
        ]
        engine_processes = [
            events for events in processes
            if any(re.search(r'^execve\("[^"]*/opencut-media-engine"', line) for line in events)
        ]
        file_read, file_written = trace_file_bytes(lines, work)
        rows.append({
            "execveCalls": len(execs),
            "rssSamplerStarts": sum('execve("/bin/ps",' in line for line in execs),
            "picturePlanCreates": sum("O_CREAT" in line for line in plan_opens),
            "picturePlanReads": sum("O_RDONLY" in line for line in plan_opens),
            "picturePlanBytesWritten": sum(plan_writes),
            "codecNonblockingWaits": sum(
                line.startswith("wait4(") and "WNOHANG" in line
                for events in engine_processes for line in events
            ),
            "workspaceFileBytesRead": file_read,
            "workspaceFileBytesWritten": file_written,
            "picture": ffmpeg("-i", str(output), "-map", "0:v:0", "-f", "hash", "-").decode().strip(),
        })
    return rows


def trace_file_bytes(lines, work):
    root = str(work) + os.sep
    transfer = re.compile(r'^(read|pread64|readv|write|pwrite64|writev)\(\d+<([^>]+)>.* = (\d+)$')
    copy = re.compile(r'^copy_file_range\(\d+<([^>]+)>, [^,]+, \d+<([^>]+)>.* = (\d+)$')
    read = written = 0
    for line in lines:
        if match := transfer.search(line):
            operation, path, count = match.groups()
            if path.startswith(root):
                if operation.startswith(("read", "pread")):
                    read += int(count)
                else:
                    written += int(count)
        elif match := copy.search(line):
            source, destination, count = match.groups()
            if source.startswith(root):
                read += int(count)
            if destination.startswith(root):
                written += int(count)
    return read, written


def benchmark(entry, repeats, work, cases):
    helpers = runpy.run_path(str(ROOT / "tests/reference-motion/measure.py"))
    measure = helpers["run"]
    scratch = work / "scratch"
    scratch.mkdir()
    make_projects(cases)
    rows = {}

    def run(case, repeat, command, extension):
        name = f"{repeat}-{case}"
        delivery = scratch / name
        delivery.mkdir()
        output = delivery / f"{name}.{extension}"
        before = resource.getrusage(resource.RUSAGE_CHILDREN)
        result = measure(
            ["node", str(entry), *command, "--output", str(output), "--json"],
            work, scratch, name, 8 * 2**30, 10 * 2**30,
        )
        after = resource.getrusage(resource.RUSAGE_CHILDREN)
        result["childCpuSeconds"] = round(
            after.ru_utime - before.ru_utime + after.ru_stime - before.ru_stime, 3,
        )
        if result["exitCode"]:
            raise RuntimeError((work / (name + ".stderr")).read_text())
        if extension == "png":
            result["picture"] = hashlib.sha256(output.read_bytes()).hexdigest()
        else:
            result["picture"] = ffmpeg(
                "-i", str(output), "-map", "0:v:0", "-f", "hash", "-",
            ).decode().strip()
        # Include adjacent publication staging in the sample, and remove each
        # completed delivery before taking the next case's peak.
        shutil.rmtree(delivery)
        events = (work / (name + ".stderr")).read_text().splitlines()
        result["stageWork"] = [
            event for line in events if line.startswith("{")
            for event in [json.loads(line)]
            if event.get("event") == "progress" and event.get("percent") == 100
        ]
        rows.setdefault(case, []).append(result)

    for repeat in range(repeats):
        if "asset-probes" in cases:
            name = f"{repeat}-asset-probes"
            result = measure([
                "node", str(entry), "validate", "asset-probes.video.ts", "--json",
            ], work, scratch, name, 8 * 2**30, 10 * 2**30)
            if result["exitCode"]:
                raise RuntimeError((work / (name + ".stderr")).read_text())
            rows.setdefault("asset-probes", []).append(result)
        if "spectrum" in cases:
            for mode in ("cold", "warm"):
                run(f"spectrum-{mode}", repeat, [
                    "preview", "frame", "spectrum.video.ts", "--frame", "7500",
                    "--recipe-cache", f"recipe-{repeat}",
                ], "png")
        if "index" in cases:
            run("index", repeat, [
                "preview", "contact-sheet", "long.mp4", "--frames", "0,4500,8999",
            ], "png")
        if "cut-export" in cases:
            for name in ("single", "reverse-cuts", "late"):
                run(name, repeat, [
                    "render", name + ".video.ts", "--encoder", "software", "--quality", "fast",
                ], "mp4")
        if "render" in cases:
            for name, width, height in [("1080p", "1920", "1080"), ("4K", "3840", "2160")]:
                run(name + "-render", repeat, [
                    "render", "media.video.ts", "--encoder", "software",
                    "--quality", "fast", "--width", width, "--height", height,
                ], "mp4")
        for held in ("held-transform", "held-overlay"):
            if held in cases:
                run(held, repeat, [
                    "render", held + ".video.ts", "--encoder", "software", "--quality", "fast",
                ], "mp4")
        for variant in ("rotated-video", "animated-video"):
            if variant not in cases:
                continue
            for height in (1080, 2160):
                name = f"{variant}-{height}"
                run(name, repeat, [
                    "render", name + ".video.ts", "--encoder", "software", "--quality", "fast",
                ], "mp4")
        if "portrait-render" in cases:
            for name, width, height in [("1080p", "1080", "1920"), ("4K", "2160", "3840")]:
                run(name + "-portrait", repeat, [
                    "render", "portrait.video.ts", "--encoder", "software", "--quality", "fast",
                    "--width", width, "--height", height,
                ], "mp4")
        if "render-cancellation" in cases:
            name = f"{repeat}-render-cancellation"
            output = scratch / f"{name}.mp4"
            result = measure([
                "node", str(entry), "render", "cancellation.video.ts", "--encoder",
                "software", "--quality", "fast", "--width", "3840", "--height", "2160",
                "--output", str(output), "--json",
            ], work, scratch, name, 8 * 2**30, 10 * 2**30, stop_after=2)
            if (result["cancelReason"] != "requested" or result["exitCode"] != 130
                    or result["ownedRssAfterExit"] or output.exists()):
                raise RuntimeError(f"Render cancellation did not stop cleanly: {result}")
            rows.setdefault("render-cancellation", []).append(result)
    for case, measure in (("authoring", authoring_benchmark), ("planning", planning_benchmark),
                          ("layout", layout_benchmark), ("timeline-samples", timeline_sample_benchmark), ("live-timeline", live_timeline_benchmark),
                          ("embedded", embedded_benchmark),
                          ("picture-selection", picture_selection_benchmark)):
        if case in cases:
            try:
                rows[case] = measure(entry, work, repeats)
            except FileNotFoundError as error:
                rows[case] = {"skipped": str(error)}
    if "watch-idle" in cases:
        rows["watch-idle"] = watch_idle_benchmark(entry, work, repeats)
    if "watch-decodes" in cases:
        rows["watch-decodes"] = watch_decodes_benchmark(entry, work, repeats, helpers)
    if "watch-source-queue" in cases:
        rows["watch-source-queue"] = watch_decodes_benchmark(entry, work, repeats, helpers, shared_source=True)
    if "recipe-pipe" in cases:
        rows["recipe-pipe"] = recipe_pipe_benchmark(entry, work, repeats, helpers["run"])
    if "render-process-starts" in cases:
        rows["render-process-starts"] = render_process_starts(entry, work, repeats)
    if "codec-waits" in cases:
        rows["codec-waits"] = render_process_starts(entry, work, repeats, "codec-waits")
    fixtures = {}
    for name in ("tōne.wav", "plate.mp4", "long.mp4", "spectrum.video.ts", "media.video.ts", "held-transform.video.ts",
                 "portrait.mp4", "portrait.video.ts", "cancellation.video.ts", "codec-waits.video.ts",
                 "cuts.mp4", "late.mp4", "single.video.ts", "reverse-cuts.video.ts", "late.video.ts",
                 "held-overlay.video.ts", "overlay.png", "overlay.svg",
                 "rotated-video-1080.video.ts", "rotated-video-2160.video.ts",
                 "animated-video-1080.video.ts", "animated-video-2160.video.ts",
                 "watch-decodes.video.ts", "watch-source-queue.video.ts", "preview-4k.mp4", "preview-tone.wav",
                 "recipe-passthrough.py", "recipe-pipe.mjs",
                 "asset-probes.video.ts", "source-00.mp4",
                 "authoring.video.ts", "local.ts", "maximum.video.ts", "layout.video.ts", "embedded.mp4"):
        file = work / name
        if file.is_file():
            with file.open("rb") as source:
                fixtures[name] = hashlib.file_digest(source, "sha256").hexdigest()
    return {
        "host": {"platform": platform.platform(), "logicalCPUs": len(os.sched_getaffinity(0))
                 if hasattr(os, "sched_getaffinity") else os.cpu_count()},
        "node": subprocess.check_output(["node", "--version"], text=True).strip(),
        "ffmpeg": subprocess.check_output(["ffmpeg", "-version"], text=True).splitlines()[0],
        "fixtureSha256": fixtures,
        "cases": rows,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, default=ROOT / "apps/cli/dist/index.js")
    parser.add_argument("--source-revision", help="Git commit of a CLI built from a source archive.")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--case", action="append", choices=(*CASES, "layout", "timeline-samples", "live-timeline", "watch-idle", "watch-decodes", "watch-source-queue",
                        "render-process-starts", "render-cancellation", "held-transform", "held-overlay", "cut-export",
                        "portrait-render", "codec-waits", "asset-probes", "rotated-video", "animated-video", "recipe-pipe"),
                        help="Select a workload. Repeat to run several (default: core workloads).")
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be positive")
    if GENERATED.is_symlink():
        parser.error("The generated fixture directory must not be a symlink")
    entry = args.cli.resolve(strict=True)
    provenance = runpy.run_path(str(ROOT / "scripts/benchmark_provenance.py"))["benchmark_provenance"]
    try:
        identity = provenance(entry, args.source_revision)
    except ValueError as error:
        parser.error(str(error))
    GENERATED.mkdir(parents=True, exist_ok=True)
    cwd = Path.cwd()
    with tempfile.TemporaryDirectory(dir=GENERATED, prefix="media-bench-") as directory:
        work = Path(directory)
        os.chdir(work)
        try:
            print(json.dumps({**identity, **benchmark(entry, args.runs, work, args.case or CASES)}, indent=2))
        finally:
            os.chdir(cwd)


if __name__ == "__main__":
    main()
