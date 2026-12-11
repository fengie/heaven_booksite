import hashlib
import json
import os
import subprocess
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

    def verify_extra_paths(self, paths):
        """Create ZIP entries without touching reserved Windows filesystem names."""
        name = package.package_name(self.product, self.version, self.source)
        self.output.mkdir(exist_ok=True)
        archive = self.output / name
        payload = b"synthetic fixture"
        manifest = dict(self.manifest, files=self.manifest["files"] + [
            dict(path=path, bytes=len(payload), sha256=hashlib.sha256(payload).hexdigest())
            for path in paths
        ])
        with ZipFile(archive, "w") as z:
            z.writestr(package.MANIFEST, json.dumps(manifest))
            z.writestr("Example.exe", b"MZ-fixture")
            for path in paths:
                z.writestr(path, payload)
        (self.output / "SHA256SUMS.txt").write_text(
            f"{package.hash_file(archive)}  {name}\n", encoding="ascii", newline="\n")
        return package.verify(self.output, self.product, self.version, self.source)

    def test_reserved_windows_device_paths(self):
        for path in ("CON", "aux.txt", "sub/NUL.dll", "COM1.log", "Lpt9/data", "PRN .txt"):
            with self.subTest(path=path):
                with self.assertRaisesRegex(ValueError, "Reserved Windows"):
                    self.verify_extra_paths([path])

    def test_file_directory_collisions(self):
        for paths in (["assets", "ASSETS/file.txt"], ["ASSETS/file.txt", "assets"],
                      ["candidate-manifest.json/extra.txt"]):
            with self.subTest(paths=paths):
                with self.assertRaisesRegex(ValueError, "Windows file/directory collision"):
                    self.verify_extra_paths(paths)

    def test_similar_non_reserved_paths_remain_valid(self):
        self.assertEqual(self.verify_extra_paths(["COM10.dll", "assets/auxiliary.txt"]),
                         self.output / "Example-v1.2.3-win-x64.zip")

    def test_archive_tampering(self):
        archive = self.pack()
        with archive.open("ab") as f:
            f.write(b"tamper")
        with self.assertRaisesRegex(ValueError, "Archive digest mismatch"):
            package.verify(self.output, self.product, self.version, self.source)

    @unittest.skipUnless(os.name == "nt", "The release builder runs on Windows")
    def test_default_origin_requires_a_backend_revision_before_creating_output(self):
        project = self.root / "origin-fixture.csproj"
        project.write_text(
            "<Project><PropertyGroup><AssemblyName>Example</AssemblyName><Version>1.2.3</Version>"
            "<BooksiteDefaultOrigin>https://books.example.test</BooksiteDefaultOrigin>"
            "</PropertyGroup></Project>",
            encoding="utf-8",
        )
        builder = Path(__file__).with_name("Build-Windows.ps1")
        for revision in ("", "main"):
            with self.subTest(revision=revision):
                result = subprocess.run(
                    ["pwsh", "-NoProfile", "-NonInteractive", "-File", str(builder),
                     "-ProjectPath", str(project), "-OutputDirectory", str(self.output)],
                    env={**os.environ, "BOOKSITE_WINDOWS_BACKEND_SHA": revision},
                    capture_output=True, text=True, timeout=20,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("requires the exact verified Booksite backend source revision", result.stderr)
                self.assertFalse(self.output.exists())

    @unittest.skipUnless(os.name == "nt", "The release builder runs on Windows")
    def test_releasable_build_requires_a_configured_default_origin(self):
        project = self.root / "origin-fixture.csproj"
        project.write_text(
            "<Project><PropertyGroup><AssemblyName>Example</AssemblyName><Version>1.2.3</Version>"
            "</PropertyGroup></Project>",
            encoding="utf-8",
        )
        builder = Path(__file__).with_name("Build-Windows.ps1")
        result = subprocess.run(
            ["pwsh", "-NoProfile", "-NonInteractive", "-File", str(builder),
             "-ProjectPath", str(project), "-OutputDirectory", str(self.output), "-RequireDefaultOrigin"],
            capture_output=True, text=True, timeout=20,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("A Windows release requires a configured Booksite default address", result.stderr)
        self.assertFalse(self.output.exists())

    @unittest.skipUnless(os.name == "nt", "The release builder runs on Windows")
    def test_deployment_address_is_validated_before_building(self):
        builder = Path(__file__).with_name("Build-Windows.ps1")
        for origin, reason in (
            ("https://192.0.2.15", "requires the exact verified Booksite backend source revision"),
            ("https://[2001:db8::1]", "requires the exact verified Booksite backend source revision"),
            ("https://192.0.2.15/path", "Enter a plain HTTPS origin"),
            ("https://owner@192.0.2.15", "Enter a plain HTTPS origin"),
            ("https://192.0.2.15;Injected=true", "Enter a plain HTTPS origin"),
        ):
            with self.subTest(origin=origin):
                result = subprocess.run(
                    ["pwsh", "-NoProfile", "-NonInteractive", "-File", str(builder),
                     "-OutputDirectory", str(self.output), "-RequireDefaultOrigin"],
                    env={**os.environ, "BOOKSITE_WINDOWS_ORIGIN": origin, "BOOKSITE_WINDOWS_BACKEND_SHA": ""},
                    capture_output=True, text=True, timeout=20,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(reason, result.stderr)
                self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
