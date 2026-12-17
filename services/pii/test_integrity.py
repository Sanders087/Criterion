"""Tiny, isolated detector-integrity fixtures; no model downloads or credentials."""
import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from services.pii import integrity


class IntegrityTests(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory(prefix="criterion-weights-")
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name)
        self.files = [self.root / key for key in (integrity.EMBEDDING, integrity.NER)]
        digests = {}
        for index, file in enumerate(self.files):
            file.parent.mkdir(parents=True, exist_ok=True)
            data = b"private-fixture-" + bytes([index])
            file.write_bytes(data)
            digests[file.relative_to(self.root).as_posix()] = hashlib.sha256(data).hexdigest()
        self.start(patch.dict(integrity.SHA256, digests, clear=True))
        self.versions = dict(integrity.VERSIONS)
        self.version = self.start(patch.object(integrity.metadata, "version", side_effect=self.versions.__getitem__))
        package = self.start(patch.object(integrity.metadata, "distribution"))
        package.return_value.locate_file.side_effect = self.root.joinpath

    def start(self, patcher):
        self.addCleanup(patcher.stop)
        return patcher.start()

    def assert_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "^PII_DETECTOR_INTEGRITY_FAILED$") as caught:
            integrity.verified_weights()
        self.assertIsNone(caught.exception.__context__)

    def test_correct_versions_and_archives_return_exact_load_paths(self):
        self.assertEqual(integrity.verified_weights(), tuple(map(str, self.files)))
        self.assertEqual({call.args[0] for call in self.version.call_args_list},
                         {"natasha", "slovnet", "navec", "presidio-analyzer", "regex", "numpy"})

    def test_same_size_substitution_of_either_archive_is_rejected(self):
        for file in self.files:
            with self.subTest(archive=file.name):
                original = file.read_bytes()
                file.write_bytes(original[:-1] + b"X")
                self.assert_rejected()
                file.write_bytes(original)

    def test_missing_archive_or_non_regular_file_is_rejected(self):
        self.files[1].unlink()
        self.assert_rejected()
        self.files[1].mkdir()
        self.assert_rejected()

    def test_single_version_change_stops_loading(self):
        for name, version in integrity.VERSIONS.items():
            with self.subTest(dependency=name):
                self.versions[name] = version + ".1"
                self.assert_rejected()
                self.versions[name] = version

    def test_metadata_and_read_failures_are_redacted(self):
        self.version.side_effect = integrity.metadata.PackageNotFoundError("private-fixture")
        self.assert_rejected()
        self.version.side_effect = self.versions.__getitem__
        with patch.object(Path, "open", side_effect=PermissionError("private-fixture")):
            self.assert_rejected()


if __name__ == "__main__":
    unittest.main()
