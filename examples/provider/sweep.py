import json
import sys
from pathlib import Path

palette = None
for line in sys.stdin:
    request = json.loads(line)
    if palette is None:
        palette = json.loads(Path(request["resources"]["palette"]).read_text())
    width, height = request["width"], request["height"]
    time = request["sourceTime"]
    center = time["numerator"] / time["denominator"] * request["props"]["speed"]
    row = bytearray()
    for x in range(width):
        weight = max(0, 1 - abs(x / width - center) * 6) ** 2
        for a, b in zip(palette["base"], palette["light"]):
            row.append(round(a + (b - a) * weight))
        row.append(255)
    sys.stdout.buffer.write(row * height)
    sys.stdout.buffer.flush()
