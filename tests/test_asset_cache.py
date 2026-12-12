import gzip
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from ipcollect import asset, irr, util


class DumpTests(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.dir = Path(d.name)
        self.dest = self.dir / "radb.db.gz"
        self.url = "ftp://example.invalid/radb.db.gz"
        self.good = gzip.compress(b"as-set: AS-TEST\nmembers: AS123\nsource: RADB\n\n")
        self.cfg = {"asset_sources": [("RADB", self.url)]}

    @patch("ipcollect.util._download_ftp_gzip")
    def test_repair_large_truncated_cache(self, get):
        self.dest.write_bytes(gzip.compress(os.urandom(2048))[:-4])
        get.side_effect = lambda url, out, timeout: out.write(self.good)
        self.assertTrue(util.download_file(self.url, self.dest, reuse=True))
        self.assertTrue(util.download_file(self.url, self.dest, reuse=True))
        self.assertEqual(self.dest.read_bytes(), self.good)
        get.assert_called_once()

    @patch("ipcollect.util._download_ftp_gzip")
    def test_bad_refresh_keeps_old_dump(self, get):
        self.dest.write_bytes(self.good)
        os.utime(self.dest, (0, 0))
        get.side_effect = lambda url, out, timeout: out.write(self.good[:-3])
        with patch("ipcollect.irr.IRR_DIR", self.dir):
            sets, sources = asset._collect_peeras(self.cfg)
        get.assert_called_once()
        self.assertEqual(sources, ["RADB"])
        self.assertIn(("AS-TEST", "RADB"), sets)
        self.assertEqual(self.dest.read_bytes(), self.good)
        self.assertEqual(list(self.dir.iterdir()), [self.dest])

    @patch("ipcollect.util._download_ftp_gzip")
    def test_corrupt_download_not_published(self, get):
        get.side_effect = lambda url, out, timeout: out.write(self.good[:-2])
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

    @patch("requests.get", side_effect=OSError("offline"))
    def test_route_fallback_requires_complete_gzip(self, get):
        cfg = {"irr_sources": [("TEST", "https://example.invalid/test.db.gz")]}
        dump = self.dir / "test.db.gz"
        route = gzip.compress(b"route: 192.0.2.0/24\norigin: AS123\nsource: TEST\n\n")
        with patch.multiple(irr, IRR_DIR=self.dir, ROUTE_CSV=self.dir / "route.csv",
                            META_JSON=self.dir / "meta.json"):
            dump.write_bytes(route[:-4])
            self.assertIsNone(irr.refresh(cfg))
            dump.write_bytes(route)
            meta = irr.refresh(cfg)
            self.assertEqual(meta["count"], 1)
            self.assertEqual(meta["cached_files"], [dump.name])
            self.assertIn(",123,TEST", irr.ROUTE_CSV.read_text())

    @patch("time.sleep")
    @patch("ftplib.FTP")
    def test_ftp_resume_checks_remote_identity(self, factory, sleep):
        ftp = factory.return_value.__enter__.return_value
        ftp.size.return_value = len(self.good)
        for stamp, expected in (("213 1", 10), ("213 2", None)):
            with self.subTest(stamp=stamp):
                ftp.sendcmd.side_effect = ["213 1", stamp]
                offsets = []

                def transfer(cmd, write, rest):
                    offsets.append(rest)
                    if len(offsets) == 1:
                        write(self.good[:10])
                        raise TimeoutError()
                    write(self.good[rest:])

                ftp.retrbinary.side_effect = transfer
                out = io.BytesIO()
                util._download_ftp_gzip(self.url, out, 90)
                self.assertEqual(offsets, [None, expected])
                self.assertEqual(out.getvalue(), self.good)
