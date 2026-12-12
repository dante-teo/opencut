"""Paired synthetic six-cut delivery benchmark. See docs/COMPETITIVE.md."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import signal
import subprocess
import tempfile
import time

from benchmark_provenance import benchmark_provenance

CLI = Path(__file__).resolve().parents[1] / "apps/cli/dist/index.js"
PIN = "f1b011dd253f25dcd2048ab1198321e6c3de7fa5"
ORDER = [5, 4, 3, 2, 1, 0]
MAX_LUMA_MAE = 10


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def output(*args):
    return subprocess.check_output(args, timeout=120)


def inputs(root, width, height):
    size = dict(width=width, height=height)
    # Each shot lights a different sixth of the top band. Even two otherwise
    # identical shots differ across enough pixels to exceed the MAE limit.
    markers = ["drawbox=w=iw:h=ih/4:color=black:t=fill"]
    for i in range(6):
        markers.append(f"drawbox=x=iw*{i}/6:w=iw/6:h=ih/4:color=white:t=fill:"
                       f"enable='between(n,{30*i},{30*i+29})'")
    output("ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
           f"testsrc2=s={width}x{height}:r=30:d=6", "-f", "lavfi", "-i",
           "sine=frequency=440:sample_rate=48000:duration=6", "-vf", ",".join(markers), "-c:v", "libx264",
           "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-threads", "2", "-preset", "veryfast", "-c:a", "aac", root/"source.mp4")
    clips = [dict(asset="plate", at=i*30, sourceIn=s*30, sourceOut=(s+1)*30)
             for i, s in enumerate(ORDER)]
    project = dict(canvas=dict(**size, frameRate=30, durationFrames=180),
                   assets=dict(plate=dict(kind="video", path="source.mp4")),
                   tracks=[dict(type=t, clips=clips) for t in ("video", "audio")])
    edl = {"schema": "edl/1", "title": "Cuts", "timeline": dict(**size, fps="30/1"),
           "renditions": [dict(id="wide", **size)], "sources": {"plate": {"path": "source.mp4"}},
           "video": [{"id": f"v{i}", "kind": "clip", "source": "plate", "in": s,
                      "out": s+1, "audio": "voice", "reason": "Reverse shot order."}
                     for i, s in enumerate(ORDER)]}
    (root/"edit.video.ts").write_text("export default " + json.dumps(project))
    (root/"edit.json").write_text(json.dumps(edl))


def disk_bytes(work):
    size = 0
    for folder, _, names in os.walk(work):
        for name in names:
            if name != "source.mp4":
                try:
                    size += (Path(folder)/name).stat().st_size
                except FileNotFoundError:
                    pass  # published or deleted between listing and stat
    return size


def measure(args, work, env):
    start = time.monotonic()
    peak = 0
    with tempfile.TemporaryFile() as log:
        child = subprocess.Popen(args, cwd=work, env=env, start_new_session=True,
                                 stdout=log, stderr=subprocess.STDOUT)
        try:
            while True:
                pid, status, usage = os.wait4(child.pid, os.WNOHANG)
                if pid:
                    child.returncode = os.waitstatus_to_exitcode(status)
                    break
                peak = max(peak, disk_bytes(work))
                if time.monotonic()-start > 180 or peak > 4*1024**3 or log.tell() > 8*1024**2:
                    raise RuntimeError("benchmark time, disk or log limit exceeded")
                time.sleep(.05)
        finally:
            if child.returncode is None:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
        if child.returncode:
            log.seek(0)
            raise RuntimeError(log.read(3000).decode(errors="replace"))
        return dict(seconds=round(time.monotonic()-start, 3), cpuSeconds=round(
            usage.ru_utime+usage.ru_stime, 3), maxRssBytes=usage.ru_maxrss * (
                1 if platform.system()=="Darwin" else 1024), sampledWorkBytes=max(peak,disk_bytes(work)),
            logBytes=log.tell(), cliCalls=1, modelTokens=None, modelUsd=None)


def tiles(file):
    return output("ffmpeg", "-v", "error", "-xerror", "-i", file, "-vf",
                  "scale=32:18:flags=area,format=gray", "-fps_mode", "passthrough",
                  "-f", "rawvideo", "-")


def worst_frame_error(actual, expected):
    return max(sum(abs(a-b) for a, b in zip(actual[i:i+576], expected[i:i+576])) / 576
               for i in range(0, len(actual), 576))


def verify(file, expected, width, height):
    streams = json.loads(output("ffprobe", "-v", "error", "-show_streams", "-of", "json", file))["streams"]
    video, = [s for s in streams if s["codec_type"]=="video"]
    audio, = [s for s in streams if s["codec_type"]=="audio"]
    actual = tiles(file)
    pcm = output("ffmpeg", "-v", "error", "-xerror", "-i", file, "-map", "0:a:0",
                 "-ac", "1", "-ar", "8000", "-f", "s16le", "-")
    if len(pcm)<95000 or any(not any(pcm[i:i+16000]) for i in range(0,96000,16000)):
        raise RuntimeError("missing audio")
    if ((video["width"], video["height"], video["avg_frame_rate"], video["codec_name"])
            != (width, height, "30/1", "h264") or audio["codec_name"]!="aac"
            or abs(float(audio["duration"])-6)>1/30 or len(actual)!=180*576):
        raise RuntimeError("delivery shape mismatch")
    error = worst_frame_error(actual, expected)
    if error > MAX_LUMA_MAE:
        raise RuntimeError(f"unexpected picture order or level, worst frame MAE {error}")
    return dict(worstFrameLumaMae=round(error, 3), outputBytes=file.stat().st_size)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cutscene", required=True, type=Path)
    parser.add_argument("--runs", type=int, choices=range(1, 11), default=3)
    parser.add_argument("--hd", action="store_true")
    options = parser.parse_args()
    repo = options.cutscene.resolve()
    if output("git", "-C", repo, "rev-parse", "HEAD").decode().strip()!=PIN or output(
            "git", "-C", repo, "status", "--porcelain"):
        raise RuntimeError(f"Use a clean cutscene checkout at {PIN}")
    width, height = (1920, 1080) if options.hd else (640, 360)
    with tempfile.TemporaryDirectory(prefix="opencut-paired-") as temp:
        root = Path(temp)
        inputs(root, width, height)
        source = tiles(root/"source.mp4")
        if len(source) != 180*576:
            raise RuntimeError("synthetic fixture frame count mismatch")
        chunk = 30*576
        expected = b"".join(source[i*chunk:(i+1)*chunk] for i in ORDER)
        unedited_error = worst_frame_error(source, expected)
        if unedited_error <= MAX_LUMA_MAE:
            raise RuntimeError("negative control failed: unedited source passes picture check")
        provenance = benchmark_provenance(CLI, None)
        provenance["cli"] = "apps/cli/dist/index.js"
        print(json.dumps(dict(opencut=provenance, cutscene=PIN,
              platform=platform.platform(), cpu=output("sysctl","-n","machdep.cpu.brand_string").decode().strip() if platform.system()=="Darwin" else platform.processor(), cores=os.cpu_count(),
              ffmpeg=output("ffmpeg", "-version").decode().splitlines()[0],
              node=output("node","-v").decode().strip(), size=[width,height],
              python=output(repo/".venv/bin/python", "-V").decode().strip(),
              uneditedWorstFrameLumaMae=round(unedited_error, 3), maxLumaMae=MAX_LUMA_MAE,
              sourceSha256=digest(root/"source.mp4"), driverSha256=digest(Path(__file__)),
              editSha256=[digest(root/f) for f in ("edit.video.ts","edit.json")])), flush=True)
        commands = {"opencut": ["node", CLI, "render", "edit.video.ts", "-o", "final.mp4", "--json"],
                    "cutscene": [repo/".venv/bin/python", "-B", "-m", "cutscene", "render",
                                 "edit.json", "--out-dir", "out/final", "--no-draft"]}
        for run in range(options.runs):
            for name in list(commands)[::1 if run%2==0 else -1]:
                with tempfile.TemporaryDirectory(dir=root) as folder:
                    work = Path(folder)
                    for item in ("source.mp4","edit.video.ts","edit.json"):
                        shutil.copyfile(root/item, work/item)
                    env = dict(os.environ, XDG_CACHE_HOME=str(work/"cache"), TMPDIR=folder,
                               PYTHONPATH=str(repo/"src"))
                    env.pop("CUTSCENE_CACHE_DIR", None)
                    result = measure(commands[name], work, env)
                    if digest(work/"source.mp4") != digest(root/"source.mp4"):
                        raise RuntimeError("input changed during render")
                    file, = (work/"out/final").glob("*.mp4") if name=="cutscene" else [work/"final.mp4"]
                    if name=="opencut":
                        for label, flags in (("baseline", []), ("scan", ["--scan-picture","all","--compact"])):
                            result[label] = measure(["node", CLI, "verify", "export", file,
                                "--against", file, "--output", label, "--json", *flags], work, env)
                    print(json.dumps(dict(run=run+1, editor=name, **result,
                          **verify(file, expected, width, height))), flush=True)


if __name__ == "__main__":
    main()
