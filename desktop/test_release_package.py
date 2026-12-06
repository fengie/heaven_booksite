import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile
import release_package as package


class ReleasePackageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.candidate = self.root / "candidate"
        self.candidate.mkdir()
        self.output = self.root / "release"
        self.source = "a" * 40
        self.product = "Example"
        self.version = "1.2.3"
        payload = b"MZ-fixture"
        (self.candidate / "Example.exe").write_bytes(payload)
        self.manifest = dict(schema="heaven-desktop-candidate/v1", product=self.product,
                             version=self.version, source=self.source, architecture="win-x64",
                             packaged_policy_tests="passed", publication="candidate-only",
                             files=[dict(path="Example.exe", bytes=len(payload), sha256=hashlib.sha256(payload).hexdigest())])
        self.save()

    def save(self):
        (self.candidate / package.MANIFEST).write_text(json.dumps(self.manifest), encoding="utf-8-sig")

    def pack(self):
        return package.pack(self.candidate, self.output, self.product, self.version, self.source)

    def test_package_exact_bytes(self):
        archive = self.pack()
        self.assertEqual(package.verify(self.output, self.product, self.version, self.source), archive)
        with ZipFile(archive) as z:
            self.assertEqual(z.read("Example.exe"), b"MZ-fixture")

    def test_wrong_source(self):
        self.manifest["source"] = "b" * 40
        self.save()
        with self.assertRaisesRegex(ValueError, "identity"):
            self.pack()

    def test_wrong_version(self):
        self.manifest["version"] = "1.2.4"
        self.save()
        with self.assertRaisesRegex(ValueError, "identity"):
            self.pack()

    def test_unverified_build(self):
        self.manifest["packaged_policy_tests"] = "failed"
        self.save()
        with self.assertRaisesRegex(ValueError, "test status"):
            self.pack()

    def test_changed_candidate(self):
        (self.candidate / "Example.exe").write_bytes(b"MZ-altered")
        with self.assertRaisesRegex(ValueError, "Candidate file mismatch"):
            self.pack()

    def test_unlisted_file(self):
        (self.candidate / "unexpected.txt").write_text("extra")
        with self.assertRaisesRegex(ValueError, "inventory mismatch"):
            self.pack()

    def test_case_collision(self):
        self.manifest["files"].append(dict(self.manifest["files"][0], path="example.exe"))
        self.save()
        with self.assertRaisesRegex(ValueError, "Duplicate Windows"):
            self.pack()

    def test_unsafe_path(self):
        self.manifest["files"].append(dict(self.manifest["files"][0], path="../escape"))
        self.save()
        with self.assertRaisesRegex(ValueError, "Unsafe package path"):
            self.pack()

    def test_archive_tampering(self):
        archive = self.pack()
        with archive.open("ab") as f:
            f.write(b"tamper")
        with self.assertRaisesRegex(ValueError, "Archive digest mismatch"):
            package.verify(self.output, self.product, self.version, self.source)


if __name__ == "__main__":
    unittest.main()
