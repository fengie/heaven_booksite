import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from zipfile import ZipFile

restore = runpy.run_path(str(Path(__file__).with_name("restore-booksite.py")))["restore"]
BUILD = "local-000000000001"


class Recovery(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.zip = self.root / "retired.zip"

    def make(self, extra=None, damaged=False):
        key = hashlib.sha256(b"same").hexdigest()
        paths = ["BooksiteLocal.exe", "runtime/node.exe", "runtime/ffmpeg.exe",
                 "runtime/local-app/local.mjs"]
        if extra:
            paths.append(extra)
        with ZipFile(self.zip, "w") as z:
            z.writestr(key, b"bad" if damaged else b"same")
            index = {BUILD + "/" + p: key for p in paths}
            index["local-000000000002/other"] = key
            z.writestr("manifest.json", json.dumps(index))
        return hashlib.sha256(self.zip.read_bytes()).hexdigest()

    def test_one_build_only_and_no_overwrite(self):
        pin = self.make()
        path = restore(self.zip, pin, BUILD, self.root)
        self.assertEqual((path / "runtime/node.exe").read_bytes(), b"same")
        self.assertFalse((self.root / "local-000000000002").exists())
        exe = path / "BooksiteLocal.exe"
        exe.write_bytes(b"changed")
        with self.assertRaises(FileExistsError):
            restore(self.zip, pin, BUILD, self.root)
        self.assertEqual(exe.read_bytes(), b"changed")

    def test_wrong_pin_corrupt_bytes_or_missing_runtime_leave_no_output(self):
        for fault in ("pin", "missing", "damaged"):
            pin = self.make(damaged=fault == "damaged")
            if fault == "pin":
                pin = "0" * 64
            build = "local-000000000002" if fault == "missing" else BUILD
            with self.assertRaises(ValueError):
                restore(self.zip, pin, build, self.root)
            self.assertEqual(list(self.root.iterdir()), [self.zip])

    def test_unsafe_and_case_colliding_paths(self):
        for name in ["../outside", r"..\outside", "/root", "file:stream",
                     "COM1.txt", "file.", "runtime/Node.exe"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                restore(self.zip, self.make(name), BUILD, self.root)
            self.assertEqual(list(self.root.iterdir()), [self.zip])


if __name__ == "__main__":
    unittest.main()
