"""Bounded document text projection. No network, filesystem extraction or macros."""
import io
import base64
import json
import os
import posixpath
import stat
import sys
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile

MAX_INPUT = 16 * 1024 * 1024
MAX_EXPANDED = 64 * 1024 * 1024
MAX_ENTRY = 16 * 1024 * 1024
MAX_FILES = 2048
MAX_CHARS = 1_000_000
MAX_XML_DEPTH = 128
MAX_XML_NODES = 200_000

def fail():
    raise ValueError("Document not safely extractable")

def limits():
    # The serving backend runs Linux. Apply process-local resource limits to
    # XML/ZIP parsing and the exec-replaced PDF parser, not the main server.
    if os.name == "posix":
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (384 * 1024 * 1024,) * 2)
        resource.setrlimit(resource.RLIMIT_CPU, (12, 12))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

def safe_name(name):
    if (not name or len(name) > 1024 or "\\" in name or
            name.startswith("/") or ":" in name or
            any(ord(c) < 32 or ord(c) == 127 for c in name)):
        fail()
    parts = name.rstrip("/").split("/")
    if any(x in ("", ".", "..") for x in parts):
        fail()
    return name

def archive(data):
    z = zipfile.ZipFile(io.BytesIO(data))
    entries = z.infolist()
    if len(entries) > MAX_FILES:
        fail()
    names = set()
    total = 0
    for entry in entries:
        name = safe_name(entry.filename)
        if entry.orig_filename != entry.filename:
            fail()
        mode = (entry.external_attr >> 16) & 0xffff
        if (name in names or entry.flag_bits & 1 or
                entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) or
                stat.S_ISLNK(mode) or entry.file_size > MAX_ENTRY):
            fail()
        names.add(name)
        total += entry.file_size
        if total > MAX_EXPANDED:
            fail()
    return z

def read_entry(z, path):
    path = safe_name(path)
    entry = z.getinfo(path)
    if entry.is_dir():
        fail()
    with z.open(entry) as f:
        data = f.read(MAX_ENTRY + 1)
    if len(data) != entry.file_size or len(data) > MAX_ENTRY:
        fail()
    return data

def xml(z, path):
    raw = read_entry(z, path)
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        text = raw.decode("utf-16")
    else:
        text = raw.decode("utf-8-sig")
    # Do not permit XML entity declarations or DTDs, even internal ones.
    if "<!DOCTYPE" in text.upper() or "<!ENTITY" in text.upper():
        fail()
    root = ET.fromstring(text)
    stack = [(root, 1)]
    nodes = 0
    while stack:
        el, depth = stack.pop()
        nodes += 1
        if depth > MAX_XML_DEPTH or nodes > MAX_XML_NODES:
            fail()
        stack.extend((child, depth + 1) for child in el)
    return root

class Output:
    def __init__(self):
        self.parts = []
        self.length = 0
    def add(self, text):
        if not isinstance(text, str):
            fail()
        self.length += len(text)
        if self.length > MAX_CHARS:
            fail()
        self.parts.append(text)
    def text(self):
        return "".join(self.parts)

def local(tag):
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""

def word_text(root, warnings):
    out = Output()
    for node in root.iter():
        tag = local(node.tag)
        if tag in ("ins", "del", "moveFrom", "moveTo"):
            warnings.add("TRACKED_CHANGES_REVIEW")
        elif tag in ("tbl",):
            warnings.add("TABLE_FLATTENED")
        elif tag in ("drawing", "pict", "object", "altChunk"):
            warnings.add("NON_TEXT_ELEMENT")
        elif tag in ("footnoteReference", "endnoteReference"):
            warnings.add("ANCILLARY_TEXT_SEPARATE")
        elif tag == "p":
            for part in node.iter():
                p = local(part.tag)
                if p == "t":
                    out.add(part.text or "")
                elif p == "delText":
                    warnings.add("TRACKED_CHANGES_REVIEW")
                elif p == "tab":
                    out.add("\t")
                elif p in ("br", "cr"):
                    out.add("\n")
                elif p == "noBreakHyphen":
                    out.add("\u2011")
                elif p == "softHyphen":
                    out.add("\u00ad")
            out.add("\n\n")
    return out.text()

def docx(z):
    # A real WordprocessingML document must have its package content types
    # and actual main body. Original bytes remain the authoritative snapshot.
    xml(z, "[Content_Types].xml")
    root = xml(z, "word/document.xml")
    if root.tag not in (
        "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}document",
        "{http://purl.oclc.org/ooxml/wordprocessingml/main}document",
    ):
        fail()
    body = next((el for el in root if local(el.tag) == "body"), None)
    if body is None:
        fail()
    warnings = {"DOCX_TEXT_PROJECTION"}
    text = word_text(body, warnings)
    ancillary = []
    total = len(text)
    for name in z.namelist():
        base = posixpath.basename(name)
        if (name.startswith("word/") and "/" not in name[5:] and
            (base in ("footnotes.xml", "endnotes.xml", "comments.xml") or
             (base.startswith(("header", "footer")) and base.endswith(".xml")))):
            part = word_text(xml(z, name), warnings)
            total += len(part)
            if total > MAX_CHARS or len(ancillary) >= 128:
                fail()
            ancillary.append({"type": "docx-part", "id": name, "text": part})
    if ancillary:
        warnings.add("ANCILLARY_TEXT_SEPARATE")
    return {"text": text, "warnings": sorted(warnings), "ancillary": ancillary}

def package_path(base, href):
    if not isinstance(href, str) or not href:
        fail()
    u = urllib.parse.urlsplit(href)
    if u.scheme or u.netloc or u.query:
        fail()
    path = urllib.parse.unquote(u.path, errors="strict")
    if path.startswith("/") or "\\" in path:
        fail()
    return safe_name(posixpath.normpath(posixpath.join(base, path)))

def xhtml_text(root, warnings):
    body = next((n for n in root.iter() if local(n.tag) == "body"), None)
    if body is None:
        fail()
    out = Output()
    blocks = {"p", "div", "section", "article", "blockquote", "li", "dt", "dd",
              "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table", "pre", "hr"}
    def walk(el):
        tag = local(el.tag)
        if tag in ("script", "style", "svg", "math", "img", "audio", "video", "object"):
            warnings.add("NON_TEXT_ELEMENT")
            return
        if tag == "br":
            out.add("\n")
        if el.text:
            out.add(el.text)
        for child in el:
            walk(child)
            if child.tail:
                out.add(child.tail)
        if tag in blocks:
            out.add("\n\n")
        elif tag in ("td", "th"):
            out.add("\t")
    walk(body)
    return out.text()

def epub(z):
    if read_entry(z, "mimetype") != b"application/epub+zip":
        fail()
    if "META-INF/encryption.xml" in z.namelist():
        # Do not claim success on protected or partially unreadable content.
        fail()
    container = xml(z, "META-INF/container.xml")
    roots = [n.get("full-path") for n in container.iter() if local(n.tag) == "rootfile"]
    if len(roots) != 1 or not roots[0]:
        fail()
    opf_path = safe_name(roots[0])
    opf = xml(z, opf_path)
    manifest = next((n for n in opf if local(n.tag) == "manifest"), None)
    spine = next((n for n in opf if local(n.tag) == "spine"), None)
    if manifest is None or spine is None:
        fail()
    items = {}
    for node in manifest:
        if local(node.tag) != "item":
            continue
        id = node.get("id")
        if not id or id in items:
            fail()
        items[id] = (node.get("href"), node.get("media-type"))
    warnings = {"EPUB_SPINE_TEXT_PROJECTION"}
    out = Output()
    count = 0
    for node in spine:
        if local(node.tag) != "itemref":
            continue
        count += 1
        if count > MAX_FILES:
            fail()
        href, mime = items[node.get("idref")]
        if mime not in ("application/xhtml+xml", "text/html"):
            fail()
        if node.get("linear") == "no":
            warnings.add("NONLINEAR_SPINE_INCLUDED")
        path = package_path(posixpath.dirname(opf_path), href)
        out.add(xhtml_text(xml(z, path), warnings))
        out.add("\n\n")
    if not count:
        fail()
    return {"text": out.text(), "warnings": sorted(warnings), "ancillary": []}

def folder_export(z):
    # One Drive-downloaded ZIP is a transport container, not a manuscript.
    # Keep every member's exact bytes and relative path. Do not extract to disk,
    # follow links, or recursively expand a ZIP member. Reserve one source
    # record for the original archive itself and enforce the same input cap.
    members = [entry for entry in z.infolist() if not entry.is_dir()]
    if not members or len(members) > 127:
        fail()
    total = 0
    result = []
    for entry in members:
        total += entry.file_size
        if total > MAX_INPUT:
            fail()
        path = safe_name(entry.filename)
        data = read_entry(z, path)
        result.append({
            "path": path.split("/"),
            "size": len(data),
            "base64": base64.b64encode(data).decode("ascii"),
        })
    return {"members": result}

def main():
    limits()
    if len(sys.argv) != 2:
        fail()
    fmt = sys.argv[1]
    if fmt == "pdf":
        # PDF parser is the maintained distro Poppler executable. Replace this
        # process so timeout and resource limits apply to the actual parser.
        os.execvp("pdftotext", ["pdftotext", "-enc", "UTF-8", "-layout", "-nopgbrk", "-", "-"])
    if fmt not in ("docx", "epub", "zip"):
        fail()
    data = sys.stdin.buffer.read(MAX_INPUT + 1)
    if len(data) > MAX_INPUT:
        fail()
    with archive(data) as z:
        result = docx(z) if fmt == "docx" else epub(z) if fmt == "epub" else folder_export(z)
    print(json.dumps(result, ensure_ascii=False))

if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Private filenames, provider text, parser details and input bytes
        # must not be printed into application or CI logs.
        sys.exit(1)
