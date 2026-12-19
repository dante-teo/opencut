"""Read baseline statements and their classifications by repository path."""

import argparse
import csv
import gzip
import hashlib
import json
from pathlib import Path
import subprocess

here = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("path", help="Path in files.tsv")
parser.add_argument("--installed-root", type=Path, help="Pinned modern-web-guidance folder, if inspecting that installation")
parser.add_argument("--class", dest="category", choices=list("RMJENX"))
args = parser.parse_args()
with (here / "files.tsv").open() as stream:
    files = {r["path"]: r for r in csv.DictReader(stream, delimiter="\t")}
record = files.get(args.path)
if record is None:
    parser.error("path is absent from the baseline inventory")
if record["ownership"] == "installed":
    if args.installed_root is None:
        parser.error("supply --installed-root for a third-party file")
    relative = Path(args.path).relative_to(".agents/skills/modern-web-guidance")
    data = (args.installed_root / relative).read_bytes()
else:
    baseline = json.loads((here / "protocol.json").read_text())["baseline"]
    data = subprocess.check_output(["git", "-C", here, "show", f"{baseline}:{args.path}"])
if hashlib.sha256(data).hexdigest() != record["sha256"]:
    raise SystemExit("source differs from the audited bytes")
with gzip.open(here / "claims.tsv.gz", "rt", encoding="utf-8") as stream:
    for row in csv.DictReader(stream, delimiter="\t"):
        if row["path"] != args.path or args.category and args.category not in row["classes"]:
            continue
        span = data[int(row["startByte"]):int(row["endByte"])].decode()
        print(f'{row["line"]}\t{row["classes"]}\t{span}')
