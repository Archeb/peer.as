import gzip
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from ipcollect import asset, util


class DumpTests(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.dir = Path(d.name)
        self.dest = self.dir / "radb.db.gz"
        self.url = "ftp://example.invalid/radb.db.gz"
        self.good = gzip.compress(b"as-set: AS-TEST\nmembers: AS123\nsource: RADB\n\n")
        self.cfg = {"asset_sources": [("RADB", self.url)]}

    @patch("urllib.request.urlopen")
    def test_repair_large_truncated_cache(self, get):
        self.dest.write_bytes(gzip.compress(os.urandom(2048))[:-4])
        get.return_value = io.BytesIO(self.good)
        self.assertTrue(util.download_file(self.url, self.dest, reuse=True))
        self.assertTrue(util.download_file(self.url, self.dest, reuse=True))
        self.assertEqual(self.dest.read_bytes(), self.good)
        get.assert_called_once()

    @patch("urllib.request.urlopen")
    def test_bad_refresh_keeps_old_dump(self, get):
        self.dest.write_bytes(self.good)
        os.utime(self.dest, (0, 0))
        get.return_value = io.BytesIO(self.good[:-3])
        with patch("ipcollect.irr.IRR_DIR", self.dir):
            sets, sources = asset._collect_peeras(self.cfg)
        get.assert_called_once()
        self.assertEqual(sources, ["RADB"])
        self.assertIn(("AS-TEST", "RADB"), sets)
        self.assertEqual(self.dest.read_bytes(), self.good)
        self.assertEqual(list(self.dir.iterdir()), [self.dest])

    @patch("urllib.request.urlopen")
    def test_corrupt_download_not_published(self, get):
        get.return_value = io.BytesIO(self.good[:-2])
        self.assertFalse(util.download_file(self.url, self.dest))
        self.assertFalse(self.dest.exists())

    @patch("requests.get")
    def test_interrupted_http(self, get):
        self.dest.write_bytes(self.good)
        def stream(*args, **kwargs):
            yield self.good[:20]
            raise OSError("connection lost")
        get.return_value.__enter__.return_value.iter_content.side_effect = stream
        self.assertFalse(util.download_file("https://example.invalid/db.gz", self.dest))
        self.assertEqual(self.dest.read_bytes(), self.good)
        self.assertEqual(list(self.dir.iterdir()), [self.dest])

    @patch("ipcollect.asset._collect_peeras", return_value=({("AS-X", "TEST"): {}}, ["TEST"]))
    def test_keep_last_complete_snapshot(self, collect):
        meta = self.dir / "meta.json"
        meta.write_text('{"sources":["TEST","RADB"]}')
        for name in ("sets", "members", "reverse"):
            (self.dir / name).write_text("previous")
        with patch.multiple(asset, ASSET_DIR=self.dir, META_JSON=meta,
                            SET_CSV=self.dir / "sets", MEMBER_CSV=self.dir / "members",
                            MEMBEROF_CSV=self.dir / "reverse"):
            self.assertIn("RADB", asset.refresh(self.cfg)["sources"])
        self.assertEqual((self.dir / "sets").read_text(), "previous")
