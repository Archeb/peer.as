import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from ipcollect import mrt, peeringdb


def rendezvous(root, name, other):
    # Fail a serialized implementation without relying on precise timings.
    (root / name).touch()
    end = time.monotonic() + 10
    while not (root / other).exists():
        if time.monotonic() > end:
            raise TimeoutError(other)
        time.sleep(.01)


def snapshot(cfg, pinned):
    rendezvous(Path(cfg["root"]), "snapshot", "rib")
    return pinned, {(1, "192.0.2.1"): "IX"}


def download(url, dest, collector):
    rendezvous(Path(dest).parent, "rib", "snapshot")
    return dest


def parse(path, collector, family, limit, servers):
    return path, len(servers), servers[(1, "192.0.2.1")]


class SnapshotTests(unittest.TestCase):
    def test_parallel_download(self):
        with tempfile.TemporaryDirectory() as root, patch.object(peeringdb, "prepare_snapshot", snapshot), \
                patch.object(mrt, "download", download), patch.object(mrt, "_parse_to_csv", parse):
            tasks = [(c, f"https://example.invalid/{c}", str(Path(root) / c)) for c in ("first", "second")]
            loaded = []
            name = mrt._process_ribs(tasks, {"root": root}, "pinned", None, None,
                                     lambda *result: loaded.append(result))
            self.assertEqual(name, "pinned")
            self.assertEqual(sorted(loaded), [(*task, 1, "IX") for task in tasks])

    def test_pinned_export_and_disabled_profile(self):
        with tempfile.TemporaryDirectory() as root, patch.object(peeringdb, "_cache_dir", return_value=Path(root)), \
                patch.object(peeringdb, "ensure_dump", side_effect=AssertionError("unexpected download")):
            name = "peeringdb_2_dump_2026_12_10.json"
            self.assertEqual(peeringdb._snapshot({}, name), Path(root) / name)
            self.assertIsNone(peeringdb._snapshot({}, ""))
            self.assertIsNone(peeringdb._snapshot({"site": "dn42"}, name))
            self.assertIsNone(peeringdb._snapshot({"peeringdb_enabled": False}, name))
