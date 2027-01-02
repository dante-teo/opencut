from concurrent.futures import ThreadPoolExecutor
import json
import re
import os
from pathlib import Path
import resource
import signal
import tempfile
import urllib.request
import urllib.parse
import uuid
import subprocess
import sys
import time

root = Path(sys.argv[1]).resolve()
root.mkdir(exist_ok=True)
label = sys.argv[2]
cli = Path('apps/cli/dist/index.js').resolve()
if not label.replace('-', '').isalnum():
    raise ValueError('Choose an alphanumeric run label')


def fixture(path, contents):
    if path.exists():
        if path.read_text() != contents:
            raise ValueError(f'Unexpected fixture {path}. Use an empty benchmark directory.')
    else:
        with path.open('x') as dst:
            dst.write(contents)


def monitor(process):
    usage = 0
    while process.poll() is None:
        rows = subprocess.check_output(['ps', '-axo', 'pid=,ppid=,rss=']).splitlines()
        tree = {}
        for row in rows:
            pid, parent, rss = map(int, row.split())
            tree.setdefault(parent, []).append((pid, rss))
        stack = [(process.pid, 0)]
        total = sum(rss for group in tree.values() for pid, rss in group if pid == process.pid)
        while stack:
            pid, _ = stack.pop()
            for child, rss in tree.get(pid, []):
                stack.append((child, rss))
                total += rss
        usage = max(usage, total)
        time.sleep(.05)
    return round(usage / 1024)


def live(path):
    client = str(uuid.uuid4())
    start = time.monotonic()
    with tempfile.TemporaryDirectory() as cache, ThreadPoolExecutor(1) as pool:
        p = subprocess.Popen(['node', str(cli), 'preview', str(path), '--watch', '--ui',
                              '--no-open', '--json', '--size', '960', '--fps', '30'],
                             stdout=subprocess.PIPE, env={**os.environ, 'XDG_CACHE_HOME': cache})
        usage = pool.submit(monitor, p) if label == 'play' else None
        try:
            base = json.loads(p.stdout.readline())['url']
            origin = urllib.parse.urlsplit(base)
            def fetch(route, data=None):
                req = urllib.request.Request(urllib.parse.urljoin(base, route),
                      json.dumps(data).encode() if data else None,
                      {'Origin': f'{origin.scheme}://{origin.netloc}', 'Content-Type': 'application/json'})
                return urllib.request.urlopen(req, timeout=60).read()
            while True:
                snapshot = json.loads(fetch('snapshot'))
                assert not snapshot['error'], snapshot
                version = snapshot['candidate'] or snapshot['lastGood']
                if version and version['revision']:
                    break
                assert time.monotonic() - start < 30
                time.sleep(.01)
            common = dict(protocol=1, clientId=client, generation=version['generation'])
            print('resolved', round(time.monotonic()-start, 3), flush=True)
            if label == 'play':
                began = time.monotonic()
                result = json.loads(fetch('preview', dict(common, requestId=1, kind='window',
                                                          frame=0, leadFrames=0)))
                movie = fetch('media/' + result['resource'])
                assert b'ftyp' in movie[:32]
                print('opening', result['start'], result['end'], round(time.monotonic()-began, 3))
                fetch('lease', dict(common, hold=[], release=[result['resource']]))
            frames = [] if label == 'play' else [0, 41, 5, 29, 30, 31, 32, 33, 34, 35, 36, 37]
            for i, frame in enumerate(frames):
                began = time.monotonic()
                result = json.loads(fetch('preview', dict(common, requestId=i+1, kind='frame', frame=frame)))
                png = fetch('media/' + result['resource'])
                assert png.startswith(b'\x89PNG')
                print(frame, round(1000*(time.monotonic()-began)), flush=True)
                fetch('lease', dict(common, hold=[], release=[result['resource']]))
            while not json.loads(fetch('status'))['playbackReady']:
                assert time.monotonic() - start < 60
                time.sleep(.02)
            print('ready by', round(time.monotonic()-start, 3))
        finally:
            p.send_signal(signal.SIGINT)
            p.wait(timeout=10)
            if usage:
                print('peak MiB', usage.result())


if label in ('live', 'play'):
    live(root / 'layers.sequence.ts')
    sys.exit()


def compare(name):
    paths = [root / f'{name}-{part}.mp4' for part in sys.argv[3:5]]
    def audio(path):
        return subprocess.check_output(['ffmpeg', '-v', 'error', '-i', path, '-map', '0:a:0',
                                        '-c', 'copy', '-f', 'hash', '-hash', 'sha256', '-'])
    def timing(path):
        return subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries',
                'stream=time_base,duration_ts,color_range,color_space,color_transfer,color_primaries,'
                'chroma_location:frame=stream_index,pts,nb_samples', '-of', 'json', path])
    assert timing(paths[0]) == timing(paths[1]), f'Timing or color metadata differs for {name}'
    assert audio(paths[0]) == audio(paths[1]), f'Audio differs for {name}'
    result = subprocess.run(['ffmpeg', '-hide_banner', '-i', paths[0], '-i', paths[1],
                             '-lavfi', 'ssim', '-f', 'null', '-'], stderr=subprocess.PIPE,
                            text=True, check=True)
    print(name, 'matching audio, timestamps and tags, SSIM',
          re.search(r'All:([0-9.]+)', result.stderr).group(1))


def run(name, width, height, fps, layers, titles):
    frames = fps * 2
    video = root / f'{width}.mp4'
    if not video.exists():
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                        f'testsrc2=s={width}x{height}:r={fps}:d=2', '-f', 'lavfi',
                        '-i', 'sine=frequency=997:sample_rate=48000:d=2',
                        '-preset', 'ultrafast', '-crf', '16', '-g', str(fps),
                        '-colorspace', 'bt709', '-color_trc', 'bt709',
                        '-color_primaries', 'bt709', str(video)], check=True)
    tracks = []
    for i in range(layers):
        visual = {} if not i else dict(scale=0.4, opacity=0.7,
                                       x=width * (-0.25 if i % 2 else 0.25),
                                       y=height * (-0.25 if i < 3 else 0.25))
        tracks.append(dict(type='video', clips=[dict(asset='v', at=0, sourceOut=frames,
                                                     visual=visual, muted=i > 0)]))
    for i in range(titles):
        keys = [dict(time=dict(numerator=t, denominator=1), value=v, easing='linear')
                for t, v in enumerate([0.1, 1, 0.2])]
        tracks.append(dict(type='text', clips=[dict(at=0, duration=frames,
                           visual=dict(y=100 * (i - titles // 2)),
                           text=dict(content=f'OpenCut {i}', fontSize=84),
                           keyframes=dict(opacity=keys))]))
    fixture(root / 'opencut.json', json.dumps({'name':'Benchmark'}))
    project = root / f'{name}.sequence.ts'
    assets = dict(v=dict(kind='video', path=video.name))
    if name == 'independent':
        for index in range(1, layers):
            key = f'inset{index}'
            source = root / f'{key}.mp4'
            if not source.exists():
                subprocess.run(['ffmpeg', '-v', 'error', '-i', video, '-an', '-vf',
                                f'hue=h={index * 53}', '-preset', 'ultrafast', '-crf', '16',
                                '-g', str(fps), '-colorspace', 'bt709', '-color_trc', 'bt709',
                                '-color_primaries', 'bt709', source], check=True)
            assets[key] = dict(kind='video', path=source.name)
            tracks[index]['clips'][0]['asset'] = key
    if name == 'react':
        fixture(root / 'Lower.tsx', '''import { useGraphicFrame } from '@opencut/graphics/react';
export default function Lower() {
  const n = useGraphicFrame();
  return <svg width="960" height="540">
    <rect x={25 + n * 3} y="400" width="510" height="96" rx="18" fill="#002455" opacity=".75"/>
    <circle cx={75 + n * 3} cy="448" r={24 + 5 * Math.cos(n/5)} fill="#53ffaf"/>
    <text x={120 + n * 3} y="472" fontSize="60" fill="white">Frame {n}</text>
  </svg>
}
''')
        assets['lower'] = dict(kind='graphic', renderer='react', path='Lower.tsx',
                               width=960, height=540, durationFrames=frames)
        tracks.append(dict(type='video', clips=[dict(asset='lower', at=0, sourceOut=frames)]))
    fixture(project, 'export default ' + json.dumps(dict(
        canvas=dict(width=width, height=height, frameRate=fps, durationFrames=frames),
        assets=assets, tracks=tracks)))
    out = root / f'{name}-{label}.mp4'
    log = out.with_suffix('.log')
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    start = time.monotonic()
    with log.open('x') as stderr, out.with_suffix('.json').open('x') as stdout:
        p = subprocess.Popen(['node', str(cli), 'render', str(project), '--output',
                              str(out), '--encoder', os.getenv('ENCODER', 'videotoolbox'),
                              '--json'], stdout=stdout, stderr=stderr)
        peak = monitor(p)
        status = p.wait()
    wall = time.monotonic() - start
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    if status:
        print(log.read_text()[-1200:], out.with_suffix('.json').read_text()[-1200:])
        raise SystemExit(status)
    print(json.dumps(dict(name=name, label=label, seconds=round(wall, 3),
                          fps=round(frames / wall, 2),
                          cpu_seconds=round(after.ru_utime + after.ru_stime
                                            - before.ru_utime - before.ru_stime, 3),
                          peak_mib=peak, bytes=out.stat().st_size)), flush=True)


for case in [('hd', 1920, 1080, 30, 1, 0), ('layers', 1920, 1080, 30, 5, 3),
             ('titles', 1920, 1080, 30, 1, 2), ('uhd', 3840, 2160, 60, 1, 0),
             ('uhd-title', 3840, 2160, 60, 1, 1), ('react', 1920, 1080, 30, 1, 0),
             ('independent', 1920, 1080, 30, 5, 3)]:
    if label == 'compare':
        if len(sys.argv) == 5 or case[0] in sys.argv[5:]:
            compare(case[0])
    elif len(sys.argv) == 3 or case[0] in sys.argv[3:]:
        run(*case)
