"""Rebuild the submitted sources and run the eight probes against a built checkout."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import ZipFile

here = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("repo", type=Path, help="OpenCut checkout with built packages and locked dependencies")
parser.add_argument("--expect", choices=("baseline", "pass"), default="baseline",
                    help="Verify the recorded baseline or require all eight checks to pass")
args = parser.parse_args()
repo = args.repo.resolve()
compiler = repo / "node_modules/typescript/bin/tsc"
trials = json.loads((here / "trials.json").read_text())
mismatches = []
with ZipFile(here / "blind-artifacts.zip") as packets:
    for trial in trials:
        label = trial["packet"]
        diff = packets.read(f"{label}/change.diff").decode().splitlines(keepends=True)
        assert diff[:2] == ["--- /dev/null\n", "+++ b/examples/video/insert.ts\n"]
        assert all(line.startswith("+") for line in diff[3:])
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work / "node_modules").symlink_to(repo / "node_modules")
            (work / "package.json").write_text('{"type":"module"}')
            (work / "insert.ts").write_text("".join(line[1:] for line in diff[3:]))
            shutil.copyfile(here / "consumer.ts.txt", work / "consumer.ts")
            shutil.copyfile(here / "probe.mjs", work / "probe.mjs")
            compile_result = subprocess.run([
                "node", compiler, "--ignoreConfig", "--target", "ES2023",
                "--module", "NodeNext", "--strict", "--exactOptionalPropertyTypes",
                "--noUncheckedIndexedAccess", "--verbatimModuleSyntax", "--skipLibCheck",
                "--declaration", "--rootDir", ".", "--outDir", "dist", "consumer.ts", "insert.ts",
            ], cwd=work, text=True, capture_output=True)
            results = [compile_result.returncode == 0]
            runtime = subprocess.run(["node", "probe.mjs", work / "dist/insert.js"],
                                     cwd=work, text=True, capture_output=True)
            results.extend(json.loads(runtime.stdout) if runtime.returncode == 0 else [False] * 7)
            if compile_result.returncode:
                print(compile_result.stdout.strip())
            if runtime.returncode:
                print(runtime.stderr.strip())
            print(label, "".join("+" if result is True else "-" for result in results))
            outcomes = [result is True for result in results]
            expected = trial["automated"] if args.expect == "baseline" else [True] * 8
            if outcomes != expected:
                mismatches.append(label)
                print("  expected", expected)
                print("  observed", results)
if mismatches:
    raise SystemExit("Probe mismatch for " + ", ".join(mismatches))
