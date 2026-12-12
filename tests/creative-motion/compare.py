"""Run from a built checkout. Only writes synthetic outputs to a fresh directory."""
from pathlib import Path
from subprocess import run, PIPE
from math import atan2, pi
from shutil import copyfile
from sys import argv
from time import monotonic

root = Path("examples/motion/studies")
out = Path(argv[1]).resolve()
out.mkdir(parents=True)
cli = ["node", "apps/cli/dist/index.js"]


def render(definition, video, log_path):
    with log_path.open("w") as log:
        run([*cli, "render", definition, "--encoder", "software", "-o", video],
            stderr=log, check=True, timeout=120)


def side_by_side(left, right, output, *options):
    run(["ffmpeg", "-v", "error", "-i", left, "-i", right,
         "-filter_complex", "hstack", *options, output], check=True)


def rgb(path, *filters):
    return run(["ffmpeg", "-v", "error", "-i", path, *filters,
                "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
               stdout=PIPE, check=True).stdout


def metrics(path):
    pixels = rgb(path, "-vf", "crop=240:240:200:60")
    side = 240
    size = side * side * 3
    assert len(pixels) == 144 * size

    def frame(n):
        return pixels[n * size:(n + 1) * size]

    # Track the cream disc against the dark tiles and orange paper.
    visible = []
    for n in range(48, 96):
        data = frame(n)
        visible.append(sum(data[3 * (side * y + x) + 1] > 190
                           for y in range(70, 140) for x in range(100, 140)))
    # At the midpoint, count visible directions outside the central seed.
    data = frame(120)
    sectors = set()
    for y in range(-110, 110):
        for x in range(-110, 110):
            if x * x + y * y < 30**2:
                continue
            if data[3 * (side * (y + 120) + x + 120)] > 90:
                sectors.add(int((atan2(y, x) + pi) * 12 / pi) % 24)
    # First frame with 90% of the settled orange O's bright area.
    orange = rgb(path, "-vf", "crop=126:230:438:66", "-frames:v", "48")
    step = 126 * 230 * 3
    areas = [sum(v > 200 for v in orange[i:i+step:3]) for i in range(0, len(orange), step)]
    arrival = next(i for i, v in enumerate(areas) if v >= 0.9 * areas[-1])
    return dict(arrival=arrival, min_disc=min(visible), full_disc=sum(v >= 550 for v in visible),
                sectors=len(sectors))


results = {}
for arm in ("baseline", "manual", "studies"):
    video = out / (arm + ".mp4")
    start = monotonic()
    render(root / (arm + ".video.ts"), video, out / (arm + ".log"))
    elapsed = monotonic() - start
    source = (root / (arm + ".tsx")).read_text()
    results[arm] = metrics(video)
    print(arm, round(elapsed, 2), "seconds", len(source.encode()), "bytes",
          len("".join(source.split())), "nonspace", results[arm], flush=True)

assert results["studies"]["arrival"] < results["baseline"]["arrival"]
assert results["studies"]["sectors"] >= 22
assert results["studies"]["full_disc"] == 48
studies = out / "studies.mp4"
side_by_side(out / "baseline.mp4", studies, out / "pair.mp4", "-pix_fmt", "yuv420p")
run(["ffmpeg", "-v", "error", "-i", out / "pair.mp4", "-vf",
     "fps=12,scale=720:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer",
     out / "pair.gif"], check=True)
run(["ffmpeg", "-v", "error", "-i", out / "manual.mp4", "-i", studies,
     "-filter_complex", "psnr=stats_file=psnr.log", "-f", "null", "-"],
    cwd=out, check=True)
scores = (out / "psnr.log").read_text().splitlines()
assert len(scores) == 144
worst = min(float(line.split("psnr_avg:")[1].split()[0]) for line in scores)
print("Worst manual vs recipe PSNR", worst)
assert worst > 40
for i, n in enumerate((120, 65, 14, 120)):
    preview = out / f"seek-{i}.png"
    run([*cli, "preview", "frame", root / "studies.video.ts", "--frame", str(n),
         "-o", preview], check=True, timeout=60)
    if i == 3:
        assert rgb(preview) == rgb(out / "seek-0.png")
    decoded = rgb(studies, "-vf", f"select=eq(n\\,{n})", "-frames:v", "1")
    reference = rgb(preview)
    assert len(reference) == len(decoded) == 640 * 360 * 3
    error = sum(abs(a-b) for a, b in zip(reference, decoded)) / len(decoded)
    print("Frame", n, "mean RGB error", round(error, 3))
    assert error < 5

drafts = Path(__file__).parent / "first-drafts"


def render_draft(arm, definition, source):
    folder = out / arm
    folder.mkdir()
    video = out / (arm + ".mp4")
    copyfile(drafts / definition, folder / "film.video.ts")
    (folder / "Film.tsx").write_text(source)
    render(folder / "film.video.ts", video, folder / "render.log")
    return video


for definition, left, right, pair in [
    ("film.video.ts", "north", "south", "night-line.mp4"),
    ("badge.video.ts", "east", "west", "badge.mp4"),
]:
    left_source = (drafts / (left + ".tsx.txt")).read_text()
    right_source = (drafts / (right + ".tsx.txt")).read_text()
    original = render_draft(left, definition, left_source)
    guided = render_draft(right, definition, right_source)
    side_by_side(original, guided, out / pair)

    # Isolate the frame-hook mistake from the badge design decision.
    if left == "east":
        mistake = "{frame:f}=useGraphicFrame()"
        assert left_source.count(mistake) == 1
        corrected = left_source.replace(mistake, "f=useGraphicFrame()")
        fixed = render_draft("corrected", definition, corrected)
        side_by_side(fixed, guided, out / "badge-corrected.mp4")
