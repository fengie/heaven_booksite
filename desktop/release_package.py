"""Package and recheck a source-bound portable Windows candidate without dependencies."""
import argparse
import hashlib
import json
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

MANIFEST = "candidate-manifest.json"
WINDOWS_RESERVED = {"con", "prn", "aux", "nul"} | {
    f"{device}{number}" for device in ("com", "lpt") for number in range(1, 10)
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(stream):
    h = hashlib.sha256()
    while chunk := stream.read(1024 * 1024):
        h.update(chunk)
    return h.hexdigest()


def hash_file(path):
    with path.open("rb") as stream:
        return digest(stream)


def package_name(product, version, source):
    require(re.fullmatch(r"[A-Za-z][A-Za-z0-9.-]{0,79}", product), "Invalid product")
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version), "Invalid version")
    require(re.fullmatch(r"[a-f0-9]{40}", source), "Invalid source")
    return f"{product}-v{version}-win-x64.zip"


def manifest_files(raw, product, version, source):
    data = json.loads(raw.decode("utf-8-sig"))
    expected = {"schema": "heaven-desktop-candidate/v1", "product": product,
                "version": version, "source": source, "architecture": "win-x64",
                "packaged_policy_tests": "passed", "publication": "candidate-only"}
    require(all(data.get(k) == v for k, v in expected.items()), "Candidate identity or test status mismatch")
    files = {}
    seen = {MANIFEST.casefold()}
    directories = set()
    require(isinstance(data.get("files"), list), "Invalid candidate inventory")
    for item in data["files"]:
        name = item["path"]
        require(isinstance(name, str) and all(re.fullmatch(r"[A-Za-z0-9_. -]+", p) and p not in (".", "..") and p[-1] not in ". " for p in name.split("/")), "Unsafe package path")
        parts = name.split("/")
        require(all(part.split(".", 1)[0].rstrip(" ").casefold() not in WINDOWS_RESERVED
                    for part in parts), "Reserved Windows package path")
        key = name.casefold()
        require(key not in seen, "Duplicate Windows package path")
        prefixes = {"/".join(parts[:index]).casefold() for index in range(1, len(parts))}
        require(key not in directories and not prefixes.intersection(seen),
                "Windows file/directory collision")
        seen.add(key)
        directories.update(prefixes)
        require(type(item["bytes"]) is int and item["bytes"] >= 0, "Invalid file size")
        require(re.fullmatch(r"[a-f0-9]{64}", item["sha256"]), "Invalid file digest")
        files[name] = item
    require(product + ".exe" in files and files[product + ".exe"]["bytes"] > 2, "Executable missing")
    return files


def verify(output, product, version, source):
    name = package_name(product, version, source)
    archive = output / name
    sums = output / "SHA256SUMS.txt"
    require({p.name for p in output.iterdir()} == {name, sums.name}, "Unexpected release assets")
    require(sums.read_text(encoding="ascii") == f"{hash_file(archive)}  {name}\n", "Archive digest mismatch")
    with ZipFile(archive) as z:
        names = z.namelist()
        require(names.count(MANIFEST) == 1, "Manifest missing or duplicated")
        require(z.getinfo(MANIFEST).file_size <= 1024 * 1024, "Manifest too large")
        files = manifest_files(z.read(MANIFEST), product, version, source)
        require(len(names) == len(files) + 1 and set(names) == set(files) | {MANIFEST}, "Archive inventory mismatch")
        for path, item in files.items():
            require(z.getinfo(path).file_size == item["bytes"], "File size mismatch: " + path)
            with z.open(path) as stream:
                require(digest(stream) == item["sha256"], "File digest mismatch: " + path)
        with z.open(product + ".exe") as stream:
            require(stream.read(2) == b"MZ", "Invalid executable header")
    return archive


def pack(candidate, output, product, version, source):
    name = package_name(product, version, source)
    manifest = candidate / MANIFEST
    require(manifest.stat().st_size <= 1024 * 1024, "Manifest too large")
    files = manifest_files(manifest.read_bytes(), product, version, source)
    entries = list(candidate.rglob("*"))
    require(not any(p.is_symlink() or getattr(p, "is_junction", lambda: False)() for p in entries), "Linked package entry")
    actual = {p.relative_to(candidate).as_posix() for p in entries if p.is_file()}
    require(actual == set(files) | {MANIFEST}, "Candidate inventory mismatch")
    for path, item in files.items():
        file = candidate / path
        require(file.stat().st_size == item["bytes"] and hash_file(file) == item["sha256"], "Candidate file mismatch: " + path)
    output.mkdir(parents=True, exist_ok=False)
    archive = output / name
    with ZipFile(archive, "x", compression=ZIP_DEFLATED, compresslevel=6) as z:
        for path in sorted(actual):
            z.write(candidate / path, path)
    (output / "SHA256SUMS.txt").write_text(f"{hash_file(archive)}  {name}\n", encoding="ascii", newline="\n")
    return verify(output, product, version, source)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["pack", "verify"])
    parser.add_argument("--product", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--source", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--candidate", type=Path)
    args = parser.parse_args()
    if args.action == "pack":
        require(args.candidate is not None, "Candidate directory required")
        archive = pack(args.candidate, args.output, args.product, args.version, args.source)
    else:
        archive = verify(args.output, args.product, args.version, args.source)
    print(f"Verified Windows package: {archive.name}")


if __name__ == "__main__":
    main()
