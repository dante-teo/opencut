"""Identify the CLI build used by both OpenCut benchmark drivers."""

import hashlib
import re
import subprocess


def benchmark_provenance(entry, supplied_revision):
    if supplied_revision and not re.fullmatch(r"[0-9a-f]{40}", supplied_revision):
        raise ValueError("--source-revision must be a full lowercase Git commit ID")

    def checkout_git(*args):
        result = subprocess.run(
            ["git", *args], cwd=entry.parent, text=True, capture_output=True,
        )
        return result.stdout.strip() if result.returncode == 0 else None

    revision = checkout_git("rev-parse", "HEAD")
    if revision and supplied_revision and revision != supplied_revision:
        raise ValueError(f"--source-revision does not match the CLI checkout at {revision}")
    status = checkout_git("status", "--porcelain") if revision else None
    with entry.open("rb") as file:
        entry_hash = hashlib.file_digest(file, "sha256").hexdigest()
    return {
        "sourceRevision": revision or supplied_revision,
        "revisionSource": "checkout" if revision else "supplied" if supplied_revision else "unknown",
        "workingTreeChanges": None if status is None else bool(status),
        "cli": str(entry),
        "cliEntrySha256": entry_hash,
    }
