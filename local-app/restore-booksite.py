"""Recover one retired local Windows playtest from an owner-pinned archive."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
from tempfile import TemporaryDirectory
from zipfile import ZipFile


def digest(stream):
    return hashlib.file_digest(stream, "sha256").hexdigest()


def unique(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ValueError("Duplicate manifest entry")
        result[name] = value
    return result


def restore(archive, pin, build, parent):
    if not re.fullmatch(r"local-[0-9a-f]{12}", build):
        raise ValueError("Expected local- followed by twelve lowercase hex digits")
    parent = parent.resolve(strict=True)
    target = parent / build
    if os.path.lexists(target):
        raise FileExistsError(target)
    with archive.open("rb") as source:
        if digest(source) != pin:
            raise ValueError("Archive does not match the recorded SHA-256")
        source.seek(0)
        with ZipFile(source) as z:
            if len(z.namelist()) != len(set(z.namelist())):
                raise ValueError("Ambiguous ZIP")
            index = json.loads(z.read("manifest.json"), object_pairs_hook=unique)
            files = {}
            seen = set()
            for name, key in index.items():
                if not name.startswith(build + "/"):
                    continue
                rel = name[len(build) + 1:]
                for part in rel.split("/"):
                    if (not re.fullmatch(r"[a-zA-Z0-9_@.+ -]+", part)
                            or part.endswith((" ", ".")) or PureWindowsPath(part).is_reserved()):
                        raise ValueError("Unsafe build member")
                if rel.casefold() in seen or not re.fullmatch("[0-9a-f]{64}", key):
                    raise ValueError("Invalid build manifest")
                seen.add(rel.casefold())
                files[rel] = key
            if not {"BooksiteLocal.exe", "runtime/node.exe", "runtime/ffmpeg.exe",
                    "runtime/local-app/local.mjs"}.issubset(files):
                raise ValueError("Missing local runtime")
            with TemporaryDirectory(dir=parent) as scratch:
                staged = Path(scratch) / build
                for rel, key in files.items():
                    path = staged / rel
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with z.open(key) as input_file, path.open("xb") as output:
                        shutil.copyfileobj(input_file, output, 1024 * 1024)
                    with path.open("rb") as saved:
                        if digest(saved) != key:
                            raise ValueError("Restored bytes do not match manifest")
                # Windows rename refuses a destination created during recovery.
                if os.path.lexists(target):
                    raise FileExistsError(target)
                staged.rename(target)
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("sha256")
    parser.add_argument("build")
    parser.add_argument("parent", type=Path)
    args = parser.parse_args()
    print(restore(args.archive, args.sha256, args.build, args.parent))
