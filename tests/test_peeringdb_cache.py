import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from ipcollect import peeringdb


class PeeringDBCacheTests(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.cache = Path(d.name)
        self.pdb_dir = self.cache / "peeringdb"
        self.pdb_dir.mkdir(parents=True)
        self.payload = b"{" + b" " * (1024 * 1024) + b"}"

    def _write_dump(self, day: str, content: bytes | None = None) -> Path:
        p = self.pdb_dir / f"peeringdb_2_dump_{day}.json"
        p.write_bytes(self.payload if content is None else content)
        return p

    def test_prune_keeps_latest_n_and_reaps_stale_tmp(self):
        days = ["2026_12_27", "2026_12_28", "2026_12_29", "2026_12_30", "2026_12_31"]
        for day in days:
            self._write_dump(day)
        corrupt = self._write_dump("2026_12_26", b"{}")
        stale_tmp = self.pdb_dir / "peeringdb_2_dump_2026_12_20.tmp"
        stale_tmp.write_bytes(b"partial")
        old_ts = time.time() - 7 * 3600
        os.utime(stale_tmp, (old_ts, old_ts))
        fresh_tmp = self.pdb_dir / "peeringdb_2_dump_2027_01_01.tmp"
        fresh_tmp.write_bytes(b"downloading")

        with patch("ipcollect.util.CACHE_DIR", self.cache):
            removed = peeringdb._prune_cache(keep=3)

        self.assertEqual(
            sorted(p.name for p in self.pdb_dir.glob("peeringdb_2_dump_*.json")),
            [
                "peeringdb_2_dump_2026_12_29.json",
                "peeringdb_2_dump_2026_12_30.json",
                "peeringdb_2_dump_2026_12_31.json",
            ],
        )
        self.assertFalse(corrupt.exists())
        self.assertFalse(stale_tmp.exists())
        self.assertTrue(fresh_tmp.exists())
        self.assertEqual(len(removed), 4)

    def test_prune_protects_pinned_older_dump(self):
        pinned = self._write_dump("2026_01_01")
        for day in ("2026_12_29", "2026_12_30", "2026_12_31"):
            self._write_dump(day)

        with patch("ipcollect.util.CACHE_DIR", self.cache):
            peeringdb._prune_cache(keep=2, protect=pinned)

        self.assertEqual(
            sorted(p.name for p in self.pdb_dir.glob("peeringdb_2_dump_*.json")),
            [
                "peeringdb_2_dump_2026_01_01.json",
                "peeringdb_2_dump_2026_12_30.json",
                "peeringdb_2_dump_2026_12_31.json",
            ],
        )

    @patch("requests.get")
    def test_ensure_dump_prunes_after_download(self, get):
        for day in ("2026_12_28", "2026_12_29", "2026_12_30"):
            self._write_dump(day)
        resp = get.return_value.__enter__.return_value
        resp.iter_content.return_value = [self.payload]
        cfg = {
            "site": "peeras",
            "peeringdb_dump_url": "https://example.invalid/peeringdb_2_dump_2026_12_31.json",
            "peeringdb_cache_keep": 3,
        }
        with patch("ipcollect.util.CACHE_DIR", self.cache):
            out = peeringdb.ensure_dump(cfg)

        self.assertEqual(out.name, "peeringdb_2_dump_2026_12_31.json")
        self.assertEqual(
            sorted(p.name for p in self.pdb_dir.glob("peeringdb_2_dump_*.json")),
            [
                "peeringdb_2_dump_2026_12_29.json",
                "peeringdb_2_dump_2026_12_30.json",
                "peeringdb_2_dump_2026_12_31.json",
            ],
        )


if __name__ == "__main__":
    unittest.main()
